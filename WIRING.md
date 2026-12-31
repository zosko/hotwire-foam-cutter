# Wiring guide: foam cutter on RAMPS 1.4 + Arduino Mega

Everything is wired with **all power OFF** (supply unplugged, USB unplugged). Wrong polarity or a driver plugged in backwards can destroy the board.

## 1. Overview

```
 12 V supply (10 A+) --[15 A fuse]--[switch]--+--> RAMPS 5A  terminal (+ and -)
                                              +--> RAMPS 11A terminal (+ and -)
                       (two short jumper wires: + to +, - to -)

 PC (Chrome) --USB--> Arduino Mega  (the RAMPS board plugs on top of it)

 RAMPS connection        goes to
 ---------------------   --------------------------------------------
 X  driver + header      Left  VERTICAL   motor (LV)
 Y  driver + header      Left  HORIZONTAL motor (LH)
 Z  driver + header      Right VERTICAL   motor (RV)
 E0 driver + header      Right HORIZONTAL motor (RH)
 X-MIN endstop header    LV switch (bottom end)
 Y-MIN endstop header    LH switch (back end)
 Z-MIN endstop header    RV switch (bottom end)
 Y-MAX endstop header    RH switch (back end)
 D8 "HEATED BED"         hot wire (thick cable)
 D9 "FAN"                fan
```

Four drivers are used, DRV8825 in the X, Y, Z and E0 sockets. The E1 socket stays empty.

## 2. What you need

- 12 V DC supply, 10 A or more (about 120 W). It feeds the motors, the hot wire and the fan.
- An inline fuse (about 15 A) in the supply plus lead, and a switch you can reach quickly. The board's own fuses are resettable ones that only trip at about twice their rating (5 A rail holds 5 A, trips at 10 A), so they are not enough on their own.
- 4 heatsinks for the drivers, 4 stepper motors, 4 microswitches, a 12 V fan, hot wire (nichrome) and thick cable for it.
- A small flat plastic screwdriver for the driver potentiometers, and a multimeter.
- Cable for the supply and the hot wire: 1.5 mm² (16 AWG) or thicker. Motor and switch cables can be thin.

## 3. Assembly order

1. **Mega + RAMPS.** Plug the RAMPS board onto the Mega. All pins must go into the sockets, none bent.
2. **Microstepping jumpers.** Under each driver there are 3 jumper positions (MS1, MS2, MS3).
   - DRV8825: only the **MS3** jumper = 1/16 (3200 steps per revolution). All three = 1/32 (6400). No jumpers = full steps.
   - The app default of 80 steps/mm matches 1/16 with 40 mm of travel per motor revolution. Whatever you choose, enter the real steps/mm in the app Settings.
3. **Drivers.** Put the heatsink on each DRV8825, then plug it into the X, Y, Z and E0 sockets.
   - With the board's power terminals on the left, the potentiometer is on the **right side, farthest from the power terminals**.
   - Check the printed pin names too. The driver's ENABLE pin must land in the socket marked EN, and its GND pins in the sockets marked GND. A reversed driver is destroyed when power comes on.
4. **Motors.** See section 4.
5. **Endstops.** See section 5.
6. **Hot wire and fan.** See sections 6 and 7.
7. **Power.** See section 8. Connect it last.

## 4. Motors

| Motor | Driver socket | What it moves |
|---|---|---|
| LV | X | left side, up and down |
| LH | Y | left side, forward and back |
| RV | Z | right side, up and down |
| RH | E0 | right side, forward and back |

Each motor header has 4 pins, and the 4 motor wires are two coils.

1. Find the coil pairs with a multimeter in continuity or resistance mode. Two wires of the same coil show a low resistance (a few ohms). Do not rely on wire colors.
2. Connect one coil to the first two pins of the header and the other coil to the last two pins.
3. If a motor only vibrates and does not turn, the coils are mixed up. Swap the two middle wires.
4. If a motor turns the wrong way, tick **Invert** for it in the app (or flip its connector).
5. On the Z socket there are two motor headers wired in parallel. Use either one, not both.

**Never plug or unplug a motor while the board is powered.** It can destroy the driver.

### Set the current (Vref)

1. Power the board (USB and supply). The firmware starts with the motors off, so nothing moves.
2. Put the multimeter's black probe on a GND pin and the red probe on the potentiometer's metal top.
3. Turn the potentiometer slowly until Vref gives the current you want. For DRV8825 with the usual 0.1 Ω sense resistors: **current = 2 × Vref**. For example 0.55 V gives 1.1 A.
4. Aim for 70 to 80 % of the motor's rated current. Lower current means less hum and less heat.
5. Repeat for all four drivers. Check that the driver and motors do not get too hot to touch after a few minutes.

## 5. Endstop switches

Six 3-pin headers sit in a row on the board: X-MIN, X-MAX, Y-MIN, Y-MAX, Z-MIN, Z-MAX. Each header has the pins **S** (signal), **−** (ground) and **+** (5 V). According to the RepRap wiki the order from one end is S, −, +, so **the middle pin is ground**. Check the printed labels on your board, and with a multimeter confirm that the − pin is connected to the supply's negative terminal.

A mechanical switch uses only **S** and **−**. Never connect anything to +, and never touch + and S together.

| Motor | Header | Mounted at |
|---|---|---|
| LV | X-MIN | bottom end of the left vertical rod |
| LH | Y-MIN | back end of the left horizontal rod |
| RV | Z-MIN | bottom end of the right vertical rod |
| RH | Y-MAX | back end of the right horizontal rod |

- Use the **NC** (normally closed) and **COM** terminals of each microswitch. Connect COM to **−** and NC to **S**, one wire each.
- NC wiring is fail-safe: a broken wire reads as "pressed", and then the firmware refuses to move toward that switch.
- The switch must be pressed by the carriage a little before the mechanical end, so there is room to stop.
- In the app tick **Switch** for a motor only after its switch is wired. An empty header counts as pressed.

## 6. Hot wire (D8 "HEATED BED")

- Connect the wire to the two screw terminals marked D8 / HEATED BED, with thick cable (16 AWG or more). The terminal block's wire holes face the board edge.
- A hot wire is a plain resistor, so it does not matter which lead goes to + or −. The + terminal is always at supply voltage, and the − terminal is switched to ground by the MOSFET.
- The 11A input and its fuse feed only this output. Do not run more than about 8 A through it: the output is a small MOSFET and the board has no heatsink for it.
- **Sizing check, with example numbers only:** nichrome 80 wire of 0.3 mm diameter has about 15 Ω per metre. A 40 cm piece is about 6 Ω, so at 12 V it draws 2 A (24 W). Check the data of your own wire: current = supply voltage ÷ wire resistance. Start the app slider low (30 %) and increase until the foam cuts cleanly.
- Fit a spring at one end so the wire stays tight when it expands, and keep both ends insulated from the frame.
- Never leave the wire on unattended. The firmware turns it off on STOP, on a stopped heartbeat and at power-up, but a hardware switch in the supply line is the last line of defense.

## 7. Fan (D9 "FAN")

- Connect to the two screw terminals marked D9 / FAN. Red wire to +, black wire to −. Polarity matters for the fan.
- The fan gets the supply voltage, so it must be a 12 V fan on a 12 V supply.
- The fan output shares the 5A rail with the motors. A small fan (under 0.5 A) is fine.

## 8. Power

Two input terminals sit at the board edge: **5A** and **11A**, each with + and −.

| Input | Feeds |
|---|---|
| 5A | drivers and motors, D9 fan, and the Arduino (through diode D1) |
| 11A | only the D8 output (hot wire) |

1. Connect the supply to **both** inputs: the supply + to the + of the 5A and 11A terminals, and the supply − to the − of both. Use two short jumper wires from the first terminal to the second.
2. **Check polarity twice.** There is no reverse polarity protection. Red is +, black is −, and the terminals are marked.
3. Put the inline fuse and the switch in the + lead, close to the supply.
4. **Supply voltage:** 12 V is the target. The DRV8825 needs at least 8.2 V, so a 2S battery is too low (see the README, "Power and noise"). A 3S pack (11.1 V, 12.6 V full) is the least you can use on battery.
5. **Diode D1:** it feeds the supply voltage into the Arduino. Per the RepRap wiki it must be removed if the 5A rail is above 12 V. With 12 V, keep it. If you ever use a higher voltage supply, remove D1 and let the Arduino run from the USB cable, which you need for control anyway.
6. Keep the supply leads short. If the motors jerk or the board resets with long leads, add a 100 µF or larger electrolytic capacitor (rated at least 25 V) across the 5A terminal, with the right polarity.

## 9. First power-on checklist

Do these in order. Stop and unplug at the first thing that looks wrong (smell, smoke, heat, a motor that buzzes loudly).

1. Visual check: no loose strand of cable touching a neighbor, all four drivers the right way round, polarity right.
2. Hot wire **disconnected** from D8 for this first test, and the fan unplugged if it is not needed.
3. USB only: the Mega's power LED lights. Flash the sketch from the Arduino IDE.
4. Switch on the 12 V supply. The RAMPS power LED lights. Nothing should move or heat up.
5. Measure Vref on each driver (section 4).
6. Open the app, **Connect**. Click **Enable**. A light hum is normal. Jog each motor 1 mm. Fix directions with **Invert**.
7. Switches: press each one by hand. The Position panel must show **SWITCH PRESSED** under the right motor. Then tick **Switch** for each and press **Home all**.
8. Fan: use the Fan panel, check it runs and the slider changes the speed.
9. Hot wire: connect it, set the slider to a low value, and click ON for a few seconds with the wire clear of anything flammable. Check that it warms up evenly, then check STOP turns it off.

## 10. Troubleshooting

| Problem | Likely cause |
|---|---|
| No reply when connecting | Firmware not flashed, wrong port, or the Mega is still resetting. Try again after 3 s. |
| Motor only vibrates or buzzes | Coils mixed up (swap the two middle wires), or Vref too low. |
| Motor does nothing | Driver in backwards or dead, motor not plugged in, or the motors are disabled (click Enable). |
| Motor misses steps, or weak | Supply too low (2S), Vref too low, speed too high. |
| Driver gets very hot | Vref too high, no heatsink. |
| Board resets when the wire starts | Supply sags. Use a stronger supply or a thicker cable, or a lower wire power. |
| Home all says "no switch found" | Direction wrong (fix Invert), switch not wired or on the wrong header. |
| A motor refuses to move toward a switch | The switch reads "pressed": check wiring and that NC is used. |
| Wire does not heat | Check D8 terminals, the 11A input is connected, and the wire resistance. |

## 11. What I could not confirm

- The RepRap wiki does not state which of the D8 to D10 terminals is + and which is −. This does not matter for the hot wire, but it does for the fan, so check the printed + and − on your board.
- The wiki does not say which of the two board fuses is which. By their ratings, F1 (5 A hold) is the 5A rail and F2 (11 A hold) is the 11A rail.
- Where the ENABLE pin sits on your particular driver modules can differ between clone makers. Always match the printed pin names.

Sources: [RepRap RAMPS 1.4 wiki](https://reprap.org/wiki/RAMPS_1.4), [RAMPS 1.4 assembly guide](https://reprap.org/mediawiki/images/0/06/RAMPS_dossier.pdf), [RepRap forum: two power inputs](https://reprap.org/forum/read.php?219,239880), [Zyltech RAMPS 1.4 instructions](https://www.zyltech.com/ramps-1-4-instructions/).
