# SmartJenzSecurity Arduino UNO firmware

This sketch is for a classic Arduino UNO-compatible board without Wi-Fi. It
controls three room door-lock relays and three room light relays. No room has
door or motion sensors configured. The board accepts commands through the USB
Serial Monitor.
It does not use Wi-Fi, MQTT, the web dashboard, or external libraries.

## Hardware and pins

| Component                          | Arduino UNO pin             | Notes                                                                  |
| ---------------------------------- | --------------------------- | ---------------------------------------------------------------------- |
| Room 1 door-lock relay input       | D4                          | Relay must default to the locked/de-energized state                    |
| Room 1 light relay input           | D5                          | ON/OFF only                                                            |
| Room 5 door-lock relay input       | D8                          | Arduino channel 5; relay must default to the locked/de-energized state |
| Room 5 light relay input           | D9                          | Arduino channel 5; ON/OFF only                                         |
| Karaoke Room door-lock relay input | D10                         | Arduino channel 3; relay must default to the locked/de-energized state |
| Karaoke Room light relay input     | D11                         | Arduino channel 3; ON/OFF only                                         |
| Relay supply                       | As specified by each module | Share ground where required                                            |

No room has door or motion sensors in this wiring. Change `RELAY_ACTIVE_LOW`
in `config.h` to match the relay modules. The sketch starts with all six
relays de-energized, representing all locks locked and all lights off. After
startup, each lock stays in its user-selected state until a user sends the
opposite `LOCK` or `UNLOCK` command from the dashboard or Serial Monitor. There
is no auto-relock timer. A reset or power-up starts all locks in the
de-energized/locked state.

Confirm the lock's fail-safe/fail-secure behavior and test with a low-voltage
load before connecting a real lock. Use a properly rated, isolated relay
module; do not wire mains voltage on a breadboard.

## Upload and use

1. Install Arduino IDE and select **Arduino Uno** (or the matching Uno-compatible
   board) and its USB serial port.
2. If `config.h` is missing, copy `config.example.h` to `config.h`.
3. Open `SmartJenzSecurity.ino` and upload it. No extra Arduino libraries are
   needed.
4. Open Serial Monitor at **115200 baud**. Send commands with a newline:

   | Command                                                      | Result                                  |
   | ------------------------------------------------------------ | --------------------------------------- |
   | `ROOM 1 LOCK` / `ROOM 5 LOCK` / `ROOM 3 LOCK`                | Locks the selected room                 |
   | `ROOM 1 UNLOCK` / `ROOM 5 UNLOCK` / `ROOM 3 UNLOCK`          | Unlocks until a user locks the selected room |
   | `ROOM 1 LIGHT ON` / `ROOM 5 LIGHT ON` / `ROOM 3 LIGHT ON`    | Turns on the selected room light        |
   | `ROOM 1 LIGHT OFF` / `ROOM 5 LIGHT OFF` / `ROOM 3 LIGHT OFF` | Turns off the selected room light       |
   | `STATUS`                                                     | Prints each room's lock and light state |

The legacy `LOCK`, `UNLOCK`, `LIGHT ON`, and `LIGHT OFF` commands still control
Room 1.
The dashboard sends these legacy command forms for Room 1 so it also works with
older firmware that does not recognize the `ROOM 1 ...` prefix. Room 5 and
Karaoke Room require the current sketch, which supports the room-numbered
commands.
At 115200 baud, `ROOM 5 LIGHT ON` should print a
`STATUS room=5 ... light=on` line. Do not send the legacy `LIGHT ON` command to
control Room 5; that command operates Room 1.

## Dashboard login and roles

On the first run, open the dashboard and create the administrator account.
Use a unique password of at least 12 characters. Administrators can create
admin, staff, and guest accounts from **Users and Roles**.

| Role  | Access                                                                                                            |
| ----- | ----------------------------------------------------------------------------------------------------------------- |
| Admin | Full dashboard access; create and delete accounts; manage guest room assignments                                  |
| Staff | Manage room controls, schedules, monitoring, alerts, computer vision, and guest room assignments; cannot create or delete accounts |
| Guest | View and control only the room assigned to their account; cannot assign rooms or access staff pages               |

Staff and administrators can respond to shared camera and Arduino alerts. Guest
accounts without an assigned room cannot control room devices.
All rooms use the same lock and light controls. A guest can control only
the room assigned to their account; administrators and staff can control all
rooms. Gate computer vision and camera controls are available to staff and admins.
When creating a guest account, select Room 1, Room 5, or Karaoke Room, or leave it unassigned.
One guest can be assigned to each room. Guests assigned to different rooms do
not prevent one another from being assigned.
Room 5 uses Arduino channel 5 on D8/D9. Existing Room 2 guest assignments are
migrated to Room 5 when `database\schema.sql` is run again; the migration keeps
the room's guest and alert records.
Karaoke Room uses Arduino channel 3 on D10/D11.

Accounts (with scrypt-hashed passwords), alert metadata, lighting settings, and
the latest 1,000 activity records are stored in the XAMPP MariaDB database
`JenzVilla`. The schema also records all rooms and their configured Arduino
devices/pins. Browser sessions expire after eight hours and are cleared when
the server restarts.

## Dashboard and same-Wi-Fi access

### XAMPP database setup

1. Start **MySQL** in the XAMPP Control Panel. This project uses port `3307`
   for the current XAMPP installation; update `SMARTJENZ_DB_PORT` if your
   MariaDB server uses a different port.
2. Import `database\schema.sql` with phpMyAdmin or the XAMPP MySQL client. The
   script creates `JenzVilla` and its `rooms`, `devices`, `users`, `alerts`,
   `activity`, and `settings` tables. Re-run the script after upgrading from
   the Room 2 configuration to migrate existing assignments and alert records
   to Room 5.
3. Create a MariaDB account restricted to the `JenzVilla` database and grant
   it `SELECT`, `INSERT`, and `DELETE` privileges. Do not run the web server
   using the MariaDB root account.
4. Copy `.env.example` to `%LOCALAPPDATA%\SmartJenzSecurity\.env` and set
   `SMARTJENZ_DB_USER` and `SMARTJENZ_DB_PASSWORD` to that account's
   credentials. Create the `SmartJenzSecurity` folder if needed. The server
   reads this local config at startup; keep it outside OneDrive and source
   control.
5. On first startup, if the SQL tables have no users, the server imports the
   existing `data\store.json` accounts and records into `JenzVilla`. The JSON
   file is retained as a backup and is not used for subsequent writes.

The `.env` file contains a database password; keep it private. MariaDB should
remain bound to localhost unless remote database access is explicitly needed.

### Start the dashboard

All rooms' lock and light controls connect to this firmware directly over USB
serial using the Web Serial API. No room has door or motion sensors.
To control the rooms, open the dashboard in Chrome or Edge, connect the Arduino
over USB, click **Connect USB**, and select its serial port (for example,
`USB-SERIAL CH340 (COM8)`).
The sketch and dashboard both use 115200 baud. Close Arduino Serial Monitor
and any other program using the Arduino COM port before connecting; only one
program can use the port at a time. Accept the browser's serial-port permission
prompt.

When USB is disconnected, the dashboard shows **Demo mode** and room controls
change local sample state only. The evening (6:00 PM) and night (11:00 PM)
lighting schedules apply to all rooms while a staff or admin dashboard is
open. When USB is connected, schedules send commands to the Arduino; otherwise
they update demo state. The browser uses its local time, and schedules do not
run while every dashboard session is closed. Reports summarize saved activity
and alert records from the last seven days.

Run the demo server from this directory with Node.js:

```powershell
npm start
```

Open `http://127.0.0.1:4174/` on this computer. The server also listens on
the local network: devices on the same trusted Wi-Fi can open
`http://<this-computer-ip>:4174/` (for example,
`http://192.168.1.11:4174/`). Find this computer's Wi-Fi IPv4 address with
`ipconfig`. If Windows Firewall prompts, allow access on private networks only.

Same-Wi-Fi clients can sign in and share account and alert metadata. An admin
or staff dashboard connected to the Arduino over USB acts as a live bridge:
guest and staff dashboards receive shared device status and send permitted room
commands through that connected dashboard; guests can control only their
assigned room. Keep the USB-connected computer, dashboard, and server running
for remote controls to work. The admin should open the dashboard on the
USB-connected computer at `http://127.0.0.1:4174/`; guest and staff devices can
use the server computer's local-network address. Their connection status
refreshes from the server every two seconds. When an Arduino status reports
a room light on or a door lock unlocked, the connected dashboard immediately
creates a monitor alert. Each condition alerts once until it clears, then
alerts again if it becomes active again. Alert creation and acknowledgement are
pushed to signed-in staff and administrator dashboards in real time. Guest and
staff room-control actions are recorded in the shared activity feed; admin and
staff dashboards receive activity from other devices in real time. Admin user
and guest-room assignment lists refresh every two seconds, and the administrator's
user list shows a live active/offline presence indicator. The dashboard also
lists connected staff and guests. Presence reflects a signed-in browser that is
communicating with the server; users appear offline after their session stops
checking in. Sign-ins, sign-outs, account creation, deletion and room
assignments, room/device and schedule controls, security-setting changes,
alert acknowledgements, camera monitoring, and USB connection actions are
recorded in the shared activity feed and pushed to admin and staff dashboards
in real time. Administrators also receive a live notification when activity
arrives from another signed-in session. Users are considered active while
their signed-in dashboard communicates with the server; a disconnected or idle
session is marked offline after 20 seconds. With all Arduino bridges
disconnected, room controls are demo-only and do not operate physical hardware.
This HTTP server is a local demo, not a production service: use it only on a
trusted private network, do not reuse important passwords, and do not expose it
to the internet. HTTP does not encrypt passwords or session traffic. Stop it
with Ctrl+C.

On phones, guest accounts use a dedicated home screen with controls for their
assigned room and bottom navigation for Home, History, Alerts, and Profile.
History lists actions from the signed-in dashboard; Alerts summarizes only the
assigned room's lock and light status. If all Arduino bridges
are disconnected, these readings and controls remain demo-only.

## Gate entrance computer vision

Staff and administrators can manage the gate camera monitor on the **Dashboard**,
start or stop the webcam, change motion-detection settings, or enable and mute
voice alerts. Point the monitoring user's webcam at the gate entrance and select
**Start monitoring** on the Dashboard; allow camera permission when prompted.
The browser analyzes frames locally; video is not recorded or sent to the
server. Monitoring continues while navigating within the dashboard and stops
when the camera is stopped, disconnected, or the monitoring user signs out. Keep
the dashboard tab open on the monitoring device. The detector creates an alert
after sustained frame changes and applies a 20-second cooldown. Motion alerts
are shared with administrators and staff, who can acknowledge them from the
Audit Logs page.

Camera motion alerts play a short tone and speak "Motion detected at the gate
entrance." Use **Voice alerts on/off** in the Dashboard monitor to mute or
enable both. Start monitoring from the Dashboard to grant browser camera and
audio permission; device volume must be on. These audio alerts run only in the
browser monitoring the camera.

Camera access works on `localhost` or an HTTPS origin in a supported browser.
Opening the dashboard over plain HTTP from another device on the local network
does not provide a secure camera context. This webcam feature runs independently
of the Arduino UNO.
