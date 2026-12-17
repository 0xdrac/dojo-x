# Dojo X door firmware

`dojo-door/dojo-door.ino` runs on the ESP32 at the door. **Phase 1** (this version) is for enrolling members' fingerprints and test-scanning them. The lock, relay, keypad and exit button come later, with the door frame.

## What you need on the table

- ESP32 DevKit (30-pin, USB-C), plugged into your laptop
- AS608 fingerprint sensor
- The buzzer
- 6 jumper wires

## Wiring (phase 1)

| From | To |
|---|---|
| AS608 **V+** | ESP32 **3V3** (never 5V / VIN, it burns the AS608) |
| AS608 **GND** | ESP32 **GND** |
| AS608 **TX** | ESP32 **RX2 (GPIO16)** |
| AS608 **RX** | ESP32 **TX2 (GPIO17)** |
| Buzzer **+** (red) | ESP32 **D22** |
| Buzzer **−** (black) | ESP32 **GND** |

The AS608 has 8 wires. Use the **labels printed on the sensor's board** (V+, TX, RX, GND), not the wire colours. Tape off the other 4 (touch and USB) so they can't touch anything.

## One-time setup on the website

1. **Database:** Supabase → SQL Editor → run `web/supabase/schema.sql` again. It only adds what's missing (the `fingerprints`, `door_jobs` and `door_devices` tables).
2. **Device key:** make a random key (`openssl rand -hex 24`, or any 40+ random letters and numbers).
   - Vercel → Project Settings → Environment Variables → add `DOOR_DEVICE_KEY` = that key → redeploy.
   - For laptop testing, also put it in `web/.env.local`.
3. Deploy this code. Admin now has a **Door** tab.

## Flash the ESP32 (Arduino IDE 2)

1. **Board support:** Tools → Board → Boards Manager → search **esp32** → install **esp32 by Espressif Systems**.
   If it isn't listed: File → Preferences → *Additional boards manager URLs* → add `https://espressif.github.io/arduino-esp32/package_esp32_index.json`, then try again.
2. **Libraries:** Tools → Manage Libraries → install **Adafruit Fingerprint Sensor Library** and **ArduinoJson** (version 7).
3. Open `firmware/dojo-door/dojo-door.ino` and fill in the settings block at the top:
   - `WIFI_SSID`, `WIFI_PASS`: the dojo Wi-Fi (the ESP32 only sees **2.4 GHz** networks)
   - `SERVER`: the website address, exactly as the browser shows it after it loads, no `/` at the end
   - `DEVICE_KEY`: the same key as `DOOR_DEVICE_KEY`
4. Tools → Board → **ESP32 Dev Module**. Tools → Port → the ESP32's port.
   No port showing? Install the USB driver for the chip on your board (CH340 or CP210x) and use a data USB cable, not a charge-only one.
5. Click **Upload**. If it hangs at "Connecting…", hold the **BOOT** button until it starts writing.
6. Tools → **Serial Monitor**, set to **115200 baud**. You should see:
   ```
   [sensor] found: capacity 300, 0 fingerprints stored ...
   [wifi] connected, IP 192.168.x.x
   ```
   and Admin → Door shows the sensor as **online**.

## Enrolling members

1. Admin → **Door** → search the member → pick the finger → **Start enrollment**.
2. Within a few seconds the sensor beeps twice. The member presses the finger flat on the glass.
3. One beep → lift. Two beeps → the **same finger** again.
4. Two long-ish beeps = saved. Admin shows ✓ SAVED and the member appears in the list.

Tips: enroll one finger per member (the AS608 holds about 300). Add a second finger only for people whose first one reads badly. Dry or very sweaty fingers read badly; wipe them and the glass.

## Test scanning

When nothing is being enrolled, put any finger on the sensor:

- **1 beep:** recognised. Serial Monitor prints the member's name, member code and plan status.
- **3 beeps:** not recognised, or the finger isn't linked to a member.

Nothing is recorded as attendance yet and no door opens. That comes in phase 2.

## Testing against your laptop instead of the live site

1. In `web/`, put `DOOR_DEVICE_KEY=...` in `.env.local`, then `npm run dev`.
2. Next prints a **Network** address like `http://192.168.1.50:3000`. Put that in `SERVER` (laptop and ESP32 on the same Wi-Fi).
3. Without Supabase keys, the local site stores everything in `web/.data/`, so members you test with must exist there.

## Troubleshooting

| Serial Monitor says | Fix |
|---|---|
| `[sensor] NOT FOUND` | Check V+ is on **3V3**, GND, and TX→16 / RX→17. Still failing: power off and swap TX and RX. |
| `[wifi] not connected yet` | Wrong name/password, or a 5 GHz-only network. |
| `401: DEVICE_KEY doesn't match` | The key in the sketch and `DOOR_DEVICE_KEY` on the server differ. Redeploy after changing it on Vercel. |
| `503: the server has no DOOR_DEVICE_KEY set` | Add it on Vercel (or `.env.local`) and redeploy / restart. |
| `404: ... deploy it first` | The website running at `SERVER` doesn't have this code yet. |
| `reply wasn't JSON` | `SERVER` is wrong or redirects. Open it in a browser and copy the final address. |
| Buzzer only clicks | Set `BUZZER_PASSIVE = true`. |

## Before this goes on the real door

`api()` skips checking the website's HTTPS certificate (`setInsecure()`). That's fine on the bench; before the lock is connected we'll pin the certificate so nobody on the Wi-Fi can pretend to be the website.
