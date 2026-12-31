/*
  Foam cutter firmware v4: Arduino Mega 2560 + RAMPS 1.4
  4 independent stepper drivers (A4988 / DRV8825 / similar), hot wire on D8,
  fan on D9, one endstop switch per motor.

  Serial: 115200 baud, line based text protocol (end each command with \n).
  Every command gets exactly one reply: "ok ..." or "err ...".
  Send the next command only after the reply to the previous one.

  Commands
    PING                       -> ok foamcutter v4
    FAN <0-100>                -> ok fan <n>    fan speed in percent on RAMPS D9 (0 = off).
                                                "FAN" alone just reports the value. Off at
                                                boot; not changed by "!" or the watchdog.
    WIRE <0-100>               -> ok wire <n>   hot wire power in percent (0 = off).
                                                "WIRE" alone just reports the value.
                                                Wire is OFF at boot, on "!", on an endstop
                                                stop and if the host sends nothing for 3 s.
                                                The app sends a "." heartbeat byte every
                                                second (no reply, no newline).
    EN 0|1                     -> ok            (0 = motors off, 1 = motors on)
    MOVE lv lh rv rh F<sps>    -> ok            relative move in STEPS (signed),
                                                F = speed of the longest motor
                                                in steps/second. All 4 motors
                                                start and finish together.
    LIMIT l0 l1 l2 l3          -> ok            travel in steps per motor, SIGNED.
                                                l > 0: allowed range is 0..l, switch is on
                                                       the negative-step side.
                                                l < 0: allowed range is l..0, switch is on
                                                       the positive-step side.
                                                l = 0: no switch / no limit for this motor.
    HOME b0 b1 b2 b3 F<fast> S<slow>
                               -> ok            home the motors with b > 0 (b = back-off
                                                distance in steps). Needs LIMIT first.
                                                Position becomes 0 just off the switch.
    POS                        -> ok pos lv lh rv rh <homedMask> <switchMask>
    ZERO                       -> ok            reset step counters (clears "homed")
    !   (single byte, no \n)   -> stops a running MOVE/HOME immediately and turns the
                                  wire off. The command then replies "err stopped".

  Rules
    - Moving toward a pressed switch is refused, and a move stops (wire off) if its
      switch is hit while moving toward it. Only for motors with LIMIT != 0.
    - After HOME the soft limits are active: a MOVE that would leave the allowed
      range is refused ("err limit").

  Motors: LV = left vertical, LH = left horizontal,
          RV = right vertical, RH = right horizontal.
*/

struct Motor {
  uint8_t stepPin;
  uint8_t dirPin;
  uint8_t enPin;   // active LOW on RAMPS
};

// ---- Pin mapping (RAMPS 1.4 on Mega). Change here if your wiring differs. ----
//                 STEP DIR  EN
const Motor MOTORS[4] = {
  { 54, 55, 38 },   // LV -> X driver
  { 60, 61, 56 },   // LH -> Y driver
  { 46, 48, 62 },   // RV -> Z driver
  { 26, 28, 24 },   // RH -> E0 driver
};
// E1 driver is free for later: STEP 36, DIR 34, EN 30

// ---- Endstops: one switch per motor, wired between signal pin and GND ----
//   LV -> X-min (3), LH -> Y-min (14), RV -> Z-min (18), RH -> Y-max (15)
const uint8_t ENDSTOP_PINS[4] = { 3, 14, 18, 15 };
// Normally-closed (NC) switch + internal pull-up: pressed (or wire broken) reads HIGH.
// For normally-open switches change this to LOW.
const uint8_t ENDSTOP_TRIGGERED = HIGH;

const long  MAX_STEPS_PER_MOVE = 200000L;  // per motor, per command
const long  MAX_FEED_SPS       = 6000L;    // steps/second limit
const long  MIN_FEED_SPS       = 1L;
const long  MAX_LIMIT_STEPS    = 2000000L;
const char  FW_NAME[]          = "foamcutter v4";

// ---- Fan: RAMPS D9 (fan MOSFET output), PWM. Off at boot, not touched by STOP. ----
const uint8_t FAN_PIN = 9;

// ---- Hot wire: RAMPS D8 (heated bed MOSFET output), PWM ----
const uint8_t       WIRE_PIN         = 8;
const unsigned long WIRE_WATCHDOG_MS = 3000UL;  // wire off if host silent this long

// Motors switch off by themselves after this long without a move (stops the
// hum and heat; no holding torque while off). Set to 0 to keep them on.
const unsigned long IDLE_TIMEOUT_MS = 30000UL;

long position[4] = {0, 0, 0, 0};
long limitSteps[4] = {0, 0, 0, 0};   // signed travel, see LIMIT
uint8_t homedMask = 0;               // bit i set = motor i has been homed
bool motorsEnabled = false;
unsigned long lastActivity = 0;
uint8_t wirePercent = 0;       // 0 = off
unsigned long lastRx = 0;      // last time any byte arrived from the host

char   lineBuf[64];
uint8_t lineLen = 0;

void setWire(uint8_t pct) {
  if (pct > 100) pct = 100;
  wirePercent = pct;
  analogWrite(WIRE_PIN, (uint16_t)pct * 255 / 100);
}

uint8_t fanPercent = 0;        // 0 = off

void setFan(uint8_t pct) {
  if (pct > 100) pct = 100;
  fanPercent = pct;
  analogWrite(FAN_PIN, (uint16_t)pct * 255 / 100);
}

void setEnabled(bool on) {
  for (uint8_t i = 0; i < 4; i++) {
    digitalWrite(MOTORS[i].enPin, on ? LOW : HIGH);
  }
  motorsEnabled = on;
}

bool endstopHit(uint8_t i) {
  return digitalRead(ENDSTOP_PINS[i]) == ENDSTOP_TRIGGERED;
}

// Does a move of 'steps' on motor i go toward its switch? (only if a switch is configured)
bool headsToSwitch(uint8_t i, long steps) {
  if (limitSteps[i] == 0 || steps == 0) return false;
  return limitSteps[i] > 0 ? (steps < 0) : (steps > 0);
}

// Returns true if an immediate stop ('!') was received.
// Any other byte received during a move is discarded: the host must wait for
// the reply before sending the next command.
bool stopRequested() {
  bool stop = false;
  while (Serial.available() > 0) {
    lastRx = millis();
    if (Serial.read() == '!') stop = true;
  }
  return stop;
}

bool wireWatchdogExpired() {
  return wirePercent > 0 && (millis() - lastRx) > WIRE_WATCHDOG_MS;
}

void doMove(long steps[4], long feed) {
  long absSteps[4];
  bool toward[4];
  bool anyToward = false;
  long total = 0;

  // Checks before anything moves
  for (uint8_t i = 0; i < 4; i++) {
    absSteps[i] = labs(steps[i]);
    if (absSteps[i] > total) total = absSteps[i];
    toward[i] = headsToSwitch(i, steps[i]);
    if (toward[i]) anyToward = true;

    if (toward[i] && endstopHit(i)) {
      Serial.print(F("err refused: switch pressed, motor "));
      Serial.println(i);
      return;
    }
    if ((homedMask & (1 << i)) && limitSteps[i] != 0) {
      long target = position[i] + steps[i];
      long lo = limitSteps[i] > 0 ? 0 : limitSteps[i];
      long hi = limitSteps[i] > 0 ? limitSteps[i] : 0;
      if (target < lo || target > hi) {
        Serial.print(F("err limit, motor "));
        Serial.println(i);
        return;
      }
    }
  }
  for (uint8_t i = 0; i < 4; i++) {
    digitalWrite(MOTORS[i].dirPin, steps[i] >= 0 ? HIGH : LOW);
  }
  if (total == 0) {
    Serial.println(F("ok"));
    return;
  }
  if (!motorsEnabled) setEnabled(true);
  delayMicroseconds(5);  // DIR setup time

  const unsigned long interval = 1000000UL / (unsigned long)feed;  // us per tick
  long err[4] = {0, 0, 0, 0};
  unsigned long next = micros();
  bool stopped = false;
  bool timedOut = false;
  bool endHit = false;
  // Check for STOP / host silence every step on slow moves, every 16 steps on fast ones.
  const uint8_t checkMask = interval > 2000UL ? 0x00 : 0x0F;

  for (long n = 0; n < total; n++) {
    if ((n & checkMask) == 0) {
      if (stopRequested())        { stopped = true; setWire(0); break; }
      if (wireWatchdogExpired())  { timedOut = true; setWire(0); break; }
    }

    while ((long)(micros() - next) < 0) { /* wait for tick */ }
    next += interval;

    if (anyToward) {
      for (uint8_t i = 0; i < 4; i++) {
        if (toward[i] && endstopHit(i)) endHit = true;
      }
      if (endHit) { setWire(0); break; }
    }

    bool stepNow[4];
    for (uint8_t i = 0; i < 4; i++) {
      err[i] += absSteps[i];
      if (err[i] >= total) {
        err[i] -= total;
        stepNow[i] = true;
        digitalWrite(MOTORS[i].stepPin, HIGH);
      } else {
        stepNow[i] = false;
      }
    }
    delayMicroseconds(2);  // min STEP pulse width (A4988 1us, DRV8825 1.9us)
    for (uint8_t i = 0; i < 4; i++) {
      if (stepNow[i]) {
        digitalWrite(MOTORS[i].stepPin, LOW);
        position[i] += steps[i] >= 0 ? 1 : -1;
      }
    }
  }

  lastActivity = millis();
  if (stopped)       Serial.println(F("err stopped"));
  else if (timedOut) Serial.println(F("err watchdog: wire off"));
  else if (endHit)   Serial.println(F("err endstop hit: wire off"));
  else               Serial.println(F("ok"));
}

// Steps each motor independently, all at the same step rate.
// left[i] = max steps for motor i (0 = idle), dirs[i] = +1 / -1 (sign of steps).
// If untilSwitch is set, a motor stops (and its bit is set in hitMask) when its switch triggers.
// Returns 0 = done, 1 = stopped by '!', 2 = watchdog.
uint8_t runIndependent(const int8_t dirs[4], long left[4], long feed, bool untilSwitch, uint8_t &hitMask) {
  hitMask = 0;
  for (uint8_t i = 0; i < 4; i++) {
    digitalWrite(MOTORS[i].dirPin, dirs[i] > 0 ? HIGH : LOW);
  }
  if (!motorsEnabled) setEnabled(true);
  delayMicroseconds(5);

  const unsigned long interval = 1000000UL / (unsigned long)feed;
  const uint8_t checkMask = interval > 2000UL ? 0x00 : 0x0F;
  unsigned long next = micros();

  for (unsigned long n = 0; ; n++) {
    bool active = false;
    for (uint8_t i = 0; i < 4; i++) if (left[i] > 0) active = true;
    if (!active) return 0;

    if ((n & checkMask) == 0) {
      if (stopRequested())       { setWire(0); return 1; }
      if (wireWatchdogExpired()) { setWire(0); return 2; }
    }

    while ((long)(micros() - next) < 0) { /* wait for tick */ }
    next += interval;

    bool stepNow[4];
    for (uint8_t i = 0; i < 4; i++) {
      stepNow[i] = false;
      if (left[i] > 0) {
        if (untilSwitch && endstopHit(i)) {
          left[i] = 0;
          hitMask |= (1 << i);
        } else {
          stepNow[i] = true;
          digitalWrite(MOTORS[i].stepPin, HIGH);
        }
      }
    }
    delayMicroseconds(2);
    for (uint8_t i = 0; i < 4; i++) {
      if (stepNow[i]) {
        digitalWrite(MOTORS[i].stepPin, LOW);
        position[i] += dirs[i];
        left[i]--;
      }
    }
  }
}

bool homeStepFailed(uint8_t r) {
  if (r == 1) { Serial.println(F("err stopped")); return true; }
  if (r == 2) { Serial.println(F("err watchdog: wire off")); return true; }
  return false;
}

// back[i] > 0 selects motor i and gives its back-off distance in steps.
void doHome(const long back[4], long fast, long slow) {
  int8_t toSwitch[4], away[4];
  long left[4];
  uint8_t hit, bits = 0, r;

  for (uint8_t i = 0; i < 4; i++) {
    toSwitch[i] = limitSteps[i] > 0 ? -1 : 1;
    away[i] = -toSwitch[i];
    if (back[i] > 0) bits |= (1 << i);
  }
  if (bits == 0) { Serial.println(F("err nothing to home")); return; }

  setWire(0);                 // never home with a hot wire
  homedMask &= ~bits;

  // 1) fast approach to the switch
  for (uint8_t i = 0; i < 4; i++) {
    left[i] = (bits & (1 << i)) ? labs(limitSteps[i]) * 11 / 10 + back[i] + 200 : 0;
  }
  r = runIndependent(toSwitch, left, fast, true, hit);
  lastActivity = millis();
  if (homeStepFailed(r)) return;
  if ((hit & bits) != bits) {
    Serial.print(F("err home failed, no switch found, motors mask "));
    Serial.println(bits & ~hit);
    return;
  }

  // 2) back off until the switch releases
  for (uint8_t i = 0; i < 4; i++) left[i] = (bits & (1 << i)) ? back[i] : 0;
  r = runIndependent(away, left, fast, false, hit);
  if (homeStepFailed(r)) return;
  for (uint8_t i = 0; i < 4; i++) {
    if ((bits & (1 << i)) && endstopHit(i)) {
      Serial.print(F("err home failed, switch did not release, motor "));
      Serial.println(i);
      return;
    }
  }

  // 3) slow approach for an accurate trigger point
  for (uint8_t i = 0; i < 4; i++) left[i] = (bits & (1 << i)) ? back[i] * 2 + 50 : 0;
  r = runIndependent(toSwitch, left, slow, true, hit);
  if (homeStepFailed(r)) return;
  if ((hit & bits) != bits) {
    Serial.print(F("err home failed, switch lost, motors mask "));
    Serial.println(bits & ~hit);
    return;
  }

  // 4) back off again; this spot becomes position 0
  for (uint8_t i = 0; i < 4; i++) left[i] = (bits & (1 << i)) ? back[i] : 0;
  r = runIndependent(away, left, slow, false, hit);
  if (homeStepFailed(r)) return;

  for (uint8_t i = 0; i < 4; i++) {
    if (bits & (1 << i)) position[i] = 0;
  }
  homedMask |= bits;
  lastActivity = millis();
  Serial.println(F("ok homed"));
}

void handleLine(char *line) {
  char *cmd = strtok(line, " ");
  if (cmd == NULL) return;

  if (strcasecmp(cmd, "PING") == 0) {
    Serial.print(F("ok "));
    Serial.println(FW_NAME);
  } else if (strcasecmp(cmd, "EN") == 0) {
    char *arg = strtok(NULL, " ");
    if (arg == NULL || (arg[0] != '0' && arg[0] != '1')) {
      Serial.println(F("err usage: EN 0|1"));
      return;
    }
    setEnabled(arg[0] == '1');
    lastActivity = millis();
    Serial.println(F("ok"));
  } else if (strcasecmp(cmd, "MOVE") == 0) {
    long steps[4];
    for (uint8_t i = 0; i < 4; i++) {
      char *arg = strtok(NULL, " ");
      if (arg == NULL) { Serial.println(F("err usage: MOVE lv lh rv rh F<sps>")); return; }
      steps[i] = atol(arg);
      if (labs(steps[i]) > MAX_STEPS_PER_MOVE) { Serial.println(F("err move too long")); return; }
    }
    char *f = strtok(NULL, " ");
    if (f == NULL || (f[0] != 'F' && f[0] != 'f')) { Serial.println(F("err missing F<steps/s>")); return; }
    long feed = atol(f + 1);
    if (feed < MIN_FEED_SPS) { Serial.println(F("err bad feed")); return; }
    if (feed > MAX_FEED_SPS) feed = MAX_FEED_SPS;
    doMove(steps, feed);
  } else if (strcasecmp(cmd, "LIMIT") == 0) {
    long l[4];
    for (uint8_t i = 0; i < 4; i++) {
      char *arg = strtok(NULL, " ");
      if (arg == NULL) { Serial.println(F("err usage: LIMIT l0 l1 l2 l3")); return; }
      l[i] = atol(arg);
      if (labs(l[i]) > MAX_LIMIT_STEPS) { Serial.println(F("err limit too large")); return; }
    }
    for (uint8_t i = 0; i < 4; i++) {
      limitSteps[i] = l[i];
      if (l[i] == 0) homedMask &= ~(1 << i);   // no switch -> cannot be homed
    }
    Serial.println(F("ok"));
  } else if (strcasecmp(cmd, "HOME") == 0) {
    long back[4];
    for (uint8_t i = 0; i < 4; i++) {
      char *arg = strtok(NULL, " ");
      if (arg == NULL) { Serial.println(F("err usage: HOME b0 b1 b2 b3 F<fast> S<slow>")); return; }
      back[i] = atol(arg);
      if (back[i] < 0 || back[i] > 100000L) { Serial.println(F("err bad back-off")); return; }
    }
    char *f = strtok(NULL, " ");
    char *s = strtok(NULL, " ");
    if (f == NULL || s == NULL || (f[0] != 'F' && f[0] != 'f') || (s[0] != 'S' && s[0] != 's')) {
      Serial.println(F("err usage: HOME b0 b1 b2 b3 F<fast> S<slow>"));
      return;
    }
    long fast = atol(f + 1), slow = atol(s + 1);
    if (fast < MIN_FEED_SPS || slow < MIN_FEED_SPS) { Serial.println(F("err bad feed")); return; }
    if (fast > MAX_FEED_SPS) fast = MAX_FEED_SPS;
    if (slow > fast) slow = fast;
    for (uint8_t i = 0; i < 4; i++) {
      if (back[i] > 0 && limitSteps[i] == 0) {
        Serial.print(F("err no switch configured (LIMIT), motor "));
        Serial.println(i);
        return;
      }
    }
    doHome(back, fast, slow);
  } else if (strcasecmp(cmd, "FAN") == 0) {
    char *arg = strtok(NULL, " ");
    if (arg != NULL) {
      long p = atol(arg);
      if (arg[0] < '0' || arg[0] > '9' || p > 100) { Serial.println(F("err usage: FAN 0-100")); return; }
      setFan((uint8_t)p);
    }
    Serial.print(F("ok fan "));
    Serial.println(fanPercent);
  } else if (strcasecmp(cmd, "WIRE") == 0) {
    char *arg = strtok(NULL, " ");
    if (arg != NULL) {
      long p = atol(arg);
      if (arg[0] < '0' || arg[0] > '9' || p > 100) { Serial.println(F("err usage: WIRE 0-100")); return; }
      setWire((uint8_t)p);
    }
    Serial.print(F("ok wire "));
    Serial.println(wirePercent);
  } else if (strcasecmp(cmd, "POS") == 0) {
    uint8_t ends = 0;
    for (uint8_t i = 0; i < 4; i++) if (endstopHit(i)) ends |= (1 << i);
    Serial.print(F("ok pos"));
    for (uint8_t i = 0; i < 4; i++) { Serial.print(' '); Serial.print(position[i]); }
    Serial.print(' ');
    Serial.print(homedMask);
    Serial.print(' ');
    Serial.println(ends);
  } else if (strcasecmp(cmd, "ZERO") == 0) {
    for (uint8_t i = 0; i < 4; i++) position[i] = 0;
    homedMask = 0;
    Serial.println(F("ok"));
  } else {
    Serial.println(F("err unknown command"));
  }
}

void setup() {
  pinMode(WIRE_PIN, OUTPUT);
  setWire(0);  // hot wire starts OFF
  pinMode(FAN_PIN, OUTPUT);
  setFan(0);   // fan starts OFF
  for (uint8_t i = 0; i < 4; i++) {
    pinMode(MOTORS[i].stepPin, OUTPUT);
    pinMode(MOTORS[i].dirPin, OUTPUT);
    pinMode(MOTORS[i].enPin, OUTPUT);
    digitalWrite(MOTORS[i].stepPin, LOW);
    pinMode(ENDSTOP_PINS[i], INPUT_PULLUP);
  }
  setEnabled(false);  // motors start OFF
  Serial.begin(115200);
}

void loop() {
  if (IDLE_TIMEOUT_MS > 0 && motorsEnabled &&
      (millis() - lastActivity) > IDLE_TIMEOUT_MS) {
    setEnabled(false);
  }
  if (wireWatchdogExpired()) {
    setWire(0);
    Serial.println(F("wire off: host silent (watchdog)"));
  }
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    lastRx = millis();
    if (c == '.') {                 // heartbeat from the app, no reply
      continue;
    } else if (c == '!') {          // stop while idle: wire off, acknowledge
      lineLen = 0;
      setWire(0);
      Serial.println(F("ok stopped"));
    } else if (c == '\n' || c == '\r') {
      if (lineLen > 0) {
        lineBuf[lineLen] = '\0';
        lineLen = 0;
        handleLine(lineBuf);
      }
    } else if (lineLen < sizeof(lineBuf) - 1) {
      lineBuf[lineLen++] = c;
    } else {
      lineLen = 0;
      Serial.println(F("err line too long"));
    }
  }
}
