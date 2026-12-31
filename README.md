# CNC foam cutter controller

Browser control for a hot-wire foam cutter: Arduino Mega + RAMPS 1.4, four independent stepper drivers.

```
firmware/firmware.ino   Arduino sketch
web/index.html          Control app (open in Chrome or Edge)
images/                 Images of CNC machine
stl/                    Files for CNC Machine
```

## Motor mapping

| Motor | RAMPS driver | STEP | DIR | EN |
|---|---|---|---|---|
| Left vertical (LV) | X | 54 | 55 | 38 |
| Left horizontal (LH) | Y | 60 | 61 | 56 |
| Right vertical (RV) | Z | 46 | 48 | 62 |
| Right horizontal (RH) | E0 | 26 | 28 | 24 |

Change the `MOTORS` array at the top of the sketch if you wire it differently.
E1 (STEP 36, DIR 34, EN 30) is free. Endstop pins 3, 2, 14, 15, 18, 19 are unused for now.

## First run

1. **Power off, hot wire disconnected.**
2. Install the Arduino IDE, open `firmware/foamcutter/foamcutter.ino`, choose board *Arduino Mega or Mega 2560*, and upload.
3. Check each driver: Vref set for your motor current, and the 3 microstep jumpers under it. For a DRV8825, only the MS3 jumper gives 1/16 microstepping (3200 steps per revolution), and all three jumpers give 1/32 (6400). For an A4988, all three jumpers give 1/16. Full wiring: `WIRING.md`.
4. Connect 12 to 24 V power to the RAMPS board.
5. Open `web/index.html` in Chrome or Edge. Click **Connect** and pick the Arduino port. The Mega resets on connect, so this takes about 2 seconds.
6. Open *Settings* and set **steps/mm** for each motor (default 80). Use step size 1 mm and test each motor from the Left and Right pads.
7. If a motor goes the wrong way, tick **Invert** for it. Check that Up moves both sides up, and Forward moves both sides forward.
8. Measure the real travel for a 50 mm move and correct steps/mm if it is off.

No hardware at hand? Click **Simulator** to try the interface.

## Controls

- Main pad: Up, Down, Forward, Back move both sides together. Left and Right pads move one side only.
- **STOP** (or Space) halts a move immediately and drops any queued commands.
- Arrow keys jog. PageUp and PageDown change the step size.
- Enable and Disable switch the motor drivers. Motors are off at power-up and turn on with the first move.
- Settings are saved in your browser.

## Design and cut

The **Design and cut** panel cuts a closed outline on each face of the foam. If the two outlines differ, the wire is slanted and the towers follow different paths (tapered cut). If they are the same, it is a straight cut. No new firmware is needed beyond v4.

1. **Choose a shape for each face:** a built-in one (rectangle, rounded rectangle, circle, ellipse, polygon, NACA 4-digit airfoil) or a DXF file. Rotate and scale (%) are per face. A cone, for example, is the same circle at 100 % and 50 %.
2. **Describe the foam:** distance between the towers, distance from the left tower to the near face, and the foam thickness along the wire. Measure these. They only matter when the two faces differ.
3. **Set the cut:** speed, pre-heat time, lead-in length, start point, and a wire offset (positive = the wire runs outside the drawn outline, so the piece comes out at drawn size; the wire melts about 1 to 2 mm of foam).
4. **Check the preview.** Amber is the left side, teal the right. The right-hand plot shows what each tower does. Anything that leaves the travel is red and blocks the cut.
5. **Position mode:**
   - **Absolute** needs Home all first. Shapes are placed at the middle of the travel unless you set a centre.
   - **Relative** needs no switches. Jog the wire to the lead-in start point, outside the foam, then start. Nothing checks the travel unless the machine is homed.
6. **Go to start** moves the wire there with the wire off. **Start cut** needs a second click within 5 seconds. It pre-heats the wire, cuts, and turns the wire off. STOP or Space halts at once and turns the wire off. Tick **Dry run** to test the whole motion with the wire off.

The cut starts outside the foam, runs in along the lead-in, around the outline, and out along the same line, so the lead-in leaves a thin slit in the foam. Both faces use the same orientation: x is forward, y is up, seen along the wire from the left tower. Tick **Mirror** if the result is the wrong way round.

**DXF files:** ASCII DXF, with lines, arcs, circles, ellipses, polylines (including arcs) and splines. Separate lines and arcs are joined into outlines. Units come from the file (inches, mm, cm and m are converted). Only closed outlines can be cut. Text, hatches, dimensions and blocks are ignored. Sample files are in `samples/`.

**Limits to know about:** moves are sent one short segment at a time, at constant speed with no acceleration, so there is a very short pause at each segment (a few milliseconds). Cut speed is the speed of the tower that moves most. The foam geometry is a straight-line wire model, so it ignores wire sag and bow at high power.

## Endstops and homing

One normally-closed (NC) microswitch per motor, mounted at the **bottom** end for the vertical motors and the **back** end for the horizontal motors.

| Motor | RAMPS endstop header | Mega pin |
|---|---|---|
| Left vertical | X-min | 3 |
| Left horizontal | Y-min | 14 |
| Right vertical | Z-min | 18 |
| Right horizontal | Y-max | 15 |

- Wire each switch (COM and NC terminals) between the **S** (signal) pin and the **-** (ground) pin of its header, and never use the **+** (5 V) pin. The header order is S, -, + (so the middle pin is ground). Check the labels on your board, and see `WIRING.md`.
- NC wiring is fail-safe: a broken or unplugged wire reads as "pressed". An input with nothing connected is therefore treated as pressed, so only tick **Switch** in Settings for motors that really have a switch. Until then the machine behaves as before.
- Normally-open switches work too: change `ENDSTOP_TRIGGERED` to `LOW` in the sketch.
- In **Settings** tick **Switch** per motor and set **Travel (mm)**: the defaults are 100 mm vertical and 200 mm horizontal. For longer rods, change only these numbers. The travel is measured from the home position, which is 3 mm away from the switch.
- **Home all** (wire is switched off first) drives every motor with a switch toward its switch, backs off 3 mm, approaches again slowly, and sets zero 3 mm off the switch. After that the Position panel shows "homed" under each motor.
- After homing, the app and the firmware both keep each motor inside 0 to Travel. A jog near the end is shortened (both sides by the same amount, so the wire stays level).
- With a switch configured, moving toward a pressed switch is refused, and a move that reaches a switch stops and turns the wire off.
- Press a switch by hand to test it: the Position panel shows **SWITCH PRESSED** for that motor, and it should show it for the right motor.
- If you change steps/mm or direction after homing, home again. `ZERO` also clears the homed state. Homing is lost whenever the Mega resets (every new connection).

## Hot wire

The wire is switched by the RAMPS **D8 (heated bed)** output, Mega pin 8, with PWM power from 0 to 100 %. Connect the wire and its power supply to the heated bed terminals (the output switches the negative side). Check that the wire's current and the supply voltage suit that output. The board fuse and MOSFET are rated for roughly 11 A, so use a wire and supply that stay well below it.

- The **Hot wire** panel has an ON/OFF button and a power slider. You can change the power while the wire is on.
- **Safety:**
  - The wire is off at power-up.
  - STOP, Space, the `!` command and Disconnect turn it off.
  - The page sends a heartbeat every second. If the controller hears nothing for 3 seconds (closed tab, unplugged cable, frozen browser) it turns the wire off, even in the middle of a move.
- A power change sent during a move waits until the move ends. To cut the wire at once during a move, press STOP. The OFF button does the same during a move, so it also stops the move.
- Test first with the wire disconnected, and watch the log for `ok wire <n>`. Never leave a hot wire unattended.

## Fan

The fan is switched by the RAMPS **D9 (fan)** output, Mega pin 9, PWM from 0 to 100 %. Use the 2-pin fan terminal. The output carries the same voltage as the main power input, so use a fan rated for that voltage (a 12 V fan on 12 V). The **Fan** panel has an ON/OFF button and a speed slider that works live.

The fan is off at power-up. Unlike the hot wire, STOP, Disconnect and the watchdog do not touch it, so extraction keeps running after you stop a cut. If the page closes, the fan keeps running until you power the board off. Some 2-pin fans hum at low PWM speed; use a higher setting then.

## Serial protocol (115200 baud, one command per line)

| Command | Reply | Meaning |
|---|---|---|
| `PING` | `ok foamcutter v4` | Check the controller |
| `FAN <0-100>` | `ok fan <n>` | Fan speed in percent, 0 = off. `FAN` alone reports the value. |
| `LIMIT l0 l1 l2 l3` | `ok` | Travel in steps per motor, signed (sign says which side the switch is on). 0 = no switch. |
| `HOME b0 b1 b2 b3 F<fast> S<slow>` | `ok homed` | Home motors with b > 0 (b = back-off in steps). Needs `LIMIT` first. |
| `WIRE <0-100>` | `ok wire <n>` | Hot wire power in percent, 0 = off. `WIRE` alone reports the value. |
| `.` (no newline) | none | Heartbeat. Keeps the wire on. |
| `EN 0` / `EN 1` | `ok` | Motors off or on |
| `MOVE lv lh rv rh F<sps>` | `ok` or `err stopped` | Relative move in steps. All four motors start and finish together. F is the speed of the longest motor in steps per second. |
| `POS` | `ok pos lv lh rv rh homedMask switchMask` | Step counters, which motors are homed, which switches are pressed (bit 0 = LV ... bit 3 = RH) |
| `ZERO` | `ok` | Reset counters and clear homed state |
| `!` (no newline) | `ok stopped` | Immediate stop |

Wait for a reply before sending the next command. The app does this for you.

## Power and noise

- A steady hum or whine while the motors are enabled and standing still is normal for DRV8825/A4988 drivers.
- The DRV8825 needs at least 8.2 V on the motor supply. A 2S LiPo (7.4 V, 8.4 V full) is below that, so expect weak torque and skipped steps. Use a 12 V supply, or a 3S/4S LiPo at the least. RAMPS 1.4 is specified for 12 to 35 V.
- Never run a LiPo below about 3.0 V per cell (6.0 V for 2S). There is no low-voltage cutoff here, so use a battery alarm.
- Set Vref on each driver with a multimeter, motors off. DRV8825 current is about 2 × Vref. Aim for 70 to 80 % of the motor's rated current. Lower Vref means less hum and heat.
- The firmware switches the motors off after 30 s without a move (`IDLE_TIMEOUT_MS` at the top of the sketch, 0 turns this off). They turn back on with the next move. With the motors off there is no holding torque, so a vertical axis that back-drives could sag, and the position is only valid if nothing is moved by hand.

## CNC Machine shopping list

Shopping Cart

- 4x NEMA11
- 1x RAMPS 1.4
- 1x Arduino 2560
- 4x DRV8825 
- 4x Linear Bearing LM6UU
- 4x T8 Lead Screw 2mm including nut
- 4x Stepper Motor Coupler D19x25mm
- 4x Ball Bearing MR85RS(8x5mm) / MR84ZZ(8x3mm)¨
- 4x 4pol Dupont Cable
- 2x Linear Guide Size: MGN12H 500mm or the size you like (X-Size)
- 16x M2.5X10 or M2.5X6 to mount NEMA11
- 16x M3x12
- Washers for M3 and M2.5 
- 1x NiCr Wire to cut Styro
- 1x Retractable Pull Key Ring –> to span NiCr Wire
- 4x Steel Round 6mm size depends on your Y-size
- 1x Wooden Plate to mount the hole stuff
- 10 x M3 Screws to mount Linear Guide to Wood plate –> Size is your choice
- 10 x M3 Stainless Steel Flat Head Threaded Rivet Insert Nutsert Cap Rivet Nut

## Notes

- Max speed is capped at 6000 steps/s in the firmware (`MAX_FEED_SPS`).
- The position shown is counted steps, not measured. If a motor skips steps, the display will not know.
- Not yet included: hot wire power control, G-code, shape cutting, tapers.
