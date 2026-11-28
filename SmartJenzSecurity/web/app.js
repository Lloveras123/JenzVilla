const rooms = [
  { id: "room-1", arduinoChannel: 1, name: "Room 1", code: "RM-001", lock: "Locked", light: "Off", lightOn: false, arduino: true },
  { id: "room-5", arduinoChannel: 5, name: "Room 5", code: "RM-005", lock: "Locked", light: "Off", lightOn: false, arduino: true },
  { id: "room-karaoke", arduinoChannel: 3, name: "Karaoke Room", code: "RM-003", lock: "Locked", light: "Off", lightOn: false, arduino: true },
];

const alerts = [];
const audit = [];

const demoSettings = {
  eveningSchedule: true,
  nightSchedule: true,
  motionDetection: true,
  forcedEntry: true,
};

const scheduleRunKey = "smartjenz-last-lighting-schedule";
const cameraAlertCooldownMs = 20_000;

const navItems = [
  ["Dashboard", "Centralized Monitoring Dashboard", "A live overview of rooms, devices, and security events."],
  ["Rooms and Devices", "Rooms and Devices", "Monitor room access and operate connected devices."],
  ["Users and Roles", "Users and Roles", "Review who can access the SmartJenzSecurity system."],
  ["Guest Stays", "Guest Stays", "Manage guest access windows and assigned rooms."],
  ["Lighting Schedules", "Lighting Schedules", "Set an example schedule for room lighting."],
  ["Audit Logs", "Audit Logs", "Review recent access events and administrator actions."],
  ["Reports", "Reports", "Sample security and energy reports for your property."],
];

let activePage = "Dashboard";
let currentUser;
let csrfToken = "";
let users = [];
let userPollTimer;
let alertStream;
let alertStreamErrorShown = false;
let activityStream;
let activityStreamErrorShown = false;
let presenceStream;
let presenceStreamErrorShown = false;
let deviceStream;
let deviceStreamErrorShown = false;
let devicePollTimer;
let devicePollErrorShown = false;
let deviceBridgeStream;
let deviceBridgeStreamErrorShown = false;
let deviceBridgeId = "";
let sharedDeviceConnected = false;
let sharedDeviceReady = false;
let arduinoReady = false;
const presenceByUserId = new Map();
const ownActivityIds = new Set();
const deviceStateWaiters = new Set();
let sessionPollTimer;
let scheduleTimer;
let toastTimer;
let serialPort;
let serialWriter;
let serialReader;
let serialConnected = false;
let serialDisconnecting = false;
let statusRetryTimer;
let statusRetryCount = 0;
const statusRetryLimit = 6;
const activeDeviceAlerts = new Set();
let cameraStream;
let cameraFrameId;
let cameraPreviousFrame;
let cameraLastAlertAt = 0;
let cameraMotionFrames = 0;
let cameraStatus = "Camera is stopped.";
let cameraError = "";
let cameraLastSampleAt = 0;
let cameraStartRequest = 0;
let cameraAlertAudio;
let voiceAlertsEnabled = true;
const lastScheduleRuns = new Map();

const cameraCanvas = document.createElement("canvas");
cameraCanvas.width = 160;
cameraCanvas.height = 120;
const cameraContext = cameraCanvas.getContext("2d", { willReadFrequently: true });

const main = document.querySelector("#mainContent");
const toast = document.querySelector("#toast");
const serialConnectButton = document.querySelector("#serialConnectButton");
const authScreen = document.querySelector("#authScreen");
const authForm = document.querySelector("#authForm");

async function apiRequest(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body) headers.set("Content-Type", "application/json");
  if (csrfToken && options.method && options.method !== "GET") headers.set("X-CSRF-Token", csrfToken);
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    const responseText = await response.text();
    const detail = responseText.trim().slice(0, 120);
    throw new Error(`Dashboard API returned a non-JSON response (${response.status}). Make sure this page is served by web-server.js.${detail ? ` Response: ${detail}` : ""}`);
  }
  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw new Error(`Dashboard API returned invalid JSON (${response.status}): ${error.message}`);
  }
  if (response.status === 401 && currentUser) {
    currentUser = undefined;
    csrfToken = "";
    clearInterval(userPollTimer);
    clearInterval(sessionPollTimer);
    clearInterval(scheduleTimer);
    clearInterval(devicePollTimer);
    alertStream?.close();
    alertStream = undefined;
    activityStream?.close();
    activityStream = undefined;
    presenceStream?.close();
    presenceStream = undefined;
    deviceStream?.close();
    deviceStream = undefined;
    deviceBridgeStream?.close();
    deviceBridgeStream = undefined;
    showAuth("login", "Your session expired. Please sign in again.");
  }
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

function isAdmin() {
  return currentUser?.role === "admin";
}

function isGuest() {
  return currentUser?.role === "guest";
}

function canManageSystem() {
  return currentUser?.role === "admin" || currentUser?.role === "staff";
}

function allowedPages() {
  if (isAdmin()) return ["Dashboard", "Rooms and Devices", "Users and Roles", "Guest Stays", "Lighting Schedules", "Audit Logs", "Reports"];
  if (canManageSystem()) return ["Dashboard", "Rooms and Devices", "Guest Stays", "Lighting Schedules", "Audit Logs", "Reports"];
  return ["Dashboard", "Rooms and Devices", "Guest Stays", "Guest History", "Guest Alerts", "Guest Profile"];
}

function visibleRooms() {
  if (currentUser?.role !== "guest") return rooms;
  return rooms.filter((room) => room.id === currentUser.roomId);
}

function roomName(roomId) {
  return rooms.find((room) => room.id === roomId)?.name || "No room assigned";
}

function guestForRoom(roomId) {
  return users.find((user) => user.role === "guest" && user.roomId === roomId);
}

function showAuth(mode, message = "") {
  document.body.classList.remove("is-guest");
  document.body.classList.remove("is-admin");
  document.querySelector("#appShell").hidden = true;
  authScreen.hidden = false;
  const setup = mode === "setup";
  document.querySelector("#authTitle").textContent = setup ? "Create administrator" : "Sign in";
  document.querySelector("#authDescription").textContent = setup
    ? "Create the first administrator account to secure this dashboard."
    : "Sign in to your SmartJenzSecurity account.";
  document.querySelector("#authSubmit").textContent = setup ? "Create administrator" : "Sign in";
  document.querySelector("#authError").textContent = message;
  document.querySelector("#authError").hidden = !message;
  document.querySelector("#authFields").innerHTML = `${setup ? `<label class="auth-field">Full name<input name="name" autocomplete="name" maxlength="60" required></label>` : ""}
    ${setup ? "" : `<label class="auth-field">Role<select name="role" autocomplete="off" required><option value="">Select your role</option><option value="admin">Admin</option><option value="staff">Staff</option><option value="guest">Guest</option></select></label>`}
    <label class="auth-field">Username<input name="username" autocomplete="username" minlength="3" maxlength="30" required></label>
    <label class="auth-field">Password<input name="password" type="password" autocomplete="${setup ? "new-password" : "current-password"}" minlength="${setup ? "12" : "1"}" maxlength="128" required></label>
    ${setup ? `<p class="auth-hint">Use at least 12 characters. Store this password safely; accounts can only be created by an administrator.</p>` : ""}`;
  authForm.dataset.mode = mode;
}

async function activateSession(user, csrf) {
  alertStream?.close();
  alertStream = undefined;
  activityStream?.close();
  activityStream = undefined;
  presenceStream?.close();
  presenceStream = undefined;
  deviceStream?.close();
  deviceBridgeStream?.close();
  sharedDeviceConnected = false;
  sharedDeviceReady = false;
  arduinoReady = false;
  presenceByUserId.clear();
  currentUser = user;
  document.body.classList.toggle("is-guest", isGuest());
  document.body.classList.toggle("is-admin", isAdmin());
  csrfToken = csrf;
  authScreen.hidden = true;
  document.querySelector("#appShell").hidden = false;
  document.querySelector("#profileName").textContent = currentUser.name;
  document.querySelector("#profileRole").textContent = currentUser.role[0].toUpperCase() + currentUser.role.slice(1);
  document.querySelector("#profileAvatar").textContent = currentUser.name.slice(0, 1).toUpperCase();
  document.querySelector("#topAvatar").textContent = currentUser.name.slice(0, 1).toUpperCase();
  document.querySelector("#topAvatar").title = currentUser.name;
  document.querySelectorAll(".nav-link").forEach((link) => {
    link.hidden = !allowedPages().includes(link.dataset.page);
  });
  document.querySelector("#serialConnectButton").hidden = !canManageSystem();
  if (canManageSystem()) {
    await loadSettings().catch((error) => showToast(`Could not load settings: ${error.message}`));
    await loadActivity().catch((error) => showToast(`Could not load activity: ${error.message}`));
  }
  activePage = "Dashboard";
  setPage(activePage);
  clearInterval(sessionPollTimer);
  clearInterval(scheduleTimer);
  clearInterval(userPollTimer);
  clearInterval(devicePollTimer);
  sessionPollTimer = setInterval(() => {
    void refreshSession().catch((error) => {
      if (currentUser) showToast(`Could not refresh session: ${error.message}`);
    });
  }, 5000);
  if (canManageSystem()) {
    scheduleTimer = setInterval(() => {
      void runLightingSchedules().catch((error) => showToast(`Could not run lighting schedule: ${error.message}`));
    }, 15000);
    void runLightingSchedules().catch((error) => showToast(`Could not run lighting schedule: ${error.message}`));
  }
  if (canManageSystem()) {
    void loadUsers().catch((error) => showToast(`Could not load accounts: ${error.message}`));
    startUserPolling();
    startAlertStream();
    startActivityStream();
    if (isAdmin()) startPresenceStream();
  }
  startDeviceStream();
  if (canManageSystem()) startDeviceBridgeStream();
  await addAudit(`Signed in · ${currentUser.role}`, "Success");
}

async function signIn(payload, endpoint) {
  const result = await apiRequest(endpoint, { method: "POST", body: JSON.stringify(payload) });
  await activateSession(result.user, result.csrf);
}

async function initializeAuthentication() {
  try {
    const session = await apiRequest("/api/session");
    if (!session.user) {
      showAuth(session.initialized ? "login" : "setup");
      return;
    }
    await activateSession(session.user, session.csrf);
  } catch (error) {
    showAuth("login", `Dashboard service is unavailable: ${error.message}`);
  }
}

function updateConnectionStatus(connected, detail = "") {
  serialConnected = connected;
  const deviceAvailable = serialConnected || sharedDeviceConnected;
  document.querySelector("#connectionTitle").textContent = deviceAvailable ? "Arduino connected" : "Demo mode";
  document.querySelector("#connectionDetail").textContent = serialConnected
    ? arduinoReady ? "USB serial · ready" : "USB serial · starting"
    : sharedDeviceConnected
      ? sharedDeviceReady ? "Connected through dashboard" : "Arduino is starting"
      : detail || "Not connected to Arduino";
  serialConnectButton.textContent = connected ? "Disconnect USB" : "Connect USB";
  document.querySelector("#connectionDot").classList.toggle("connected", deviceAvailable);
  document.querySelector("#systemStatusText").textContent = deviceAvailable
    ? isDeviceReady() ? "Arduino connected" : "Arduino starting"
    : "Demo data";
  document.querySelector("#systemStatusDot").classList.toggle("connected", deviceAvailable);
}

function stopArduinoStatusChecks() {
  clearTimeout(statusRetryTimer);
  statusRetryTimer = undefined;
  statusRetryCount = 0;
}

function requestArduinoStatus() {
  if (!serialConnected || serialDisconnecting || arduinoReady) return;
  if (statusRetryCount >= statusRetryLimit) {
    showToast("Arduino is connected but not responding. Check the sketch and 115200 baud, then reconnect.");
    return;
  }

  statusRetryCount += 1;
  void sendSerialCommand("STATUS").then(() => {
    if (serialConnected && !arduinoReady) {
      statusRetryTimer = setTimeout(requestArduinoStatus, 1500);
    }
  });
}

function startArduinoStatusChecks() {
  stopArduinoStatusChecks();
  requestArduinoStatus();
}

function isDeviceAvailable() {
  return serialConnected || sharedDeviceConnected;
}

function isDeviceReady() {
  return (serialConnected && arduinoReady) || sharedDeviceReady;
}

function applySharedDeviceState(device) {
  const wasConnected = sharedDeviceConnected;
  const wasReady = sharedDeviceReady;
  sharedDeviceConnected = Boolean(device.connected);
  sharedDeviceReady = Boolean(device.ready);
  if (serialConnected) arduinoReady = sharedDeviceReady;
  let roomChanged = false;
  for (const [roomId, state] of Object.entries(device.rooms || {})) {
    const room = rooms.find((item) => item.id === roomId);
    if (!room) continue;
    const lock = state.lock === "locked" ? "Locked" : "Unlocked";
    const lightOn = state.light === "on";
    if (room.lock !== lock || room.lightOn !== lightOn) {
      room.lock = lock;
      room.lightOn = lightOn;
      room.light = lightOn ? "On" : "Off";
      roomChanged = true;
    }
  }
  for (const waiter of deviceStateWaiters) {
    const state = device.rooms?.[waiter.roomId];
    if (state && Object.entries(waiter.expected).every(([key, value]) => state[key] === value)) {
      clearTimeout(waiter.timer);
      deviceStateWaiters.delete(waiter);
      waiter.resolve();
    }
  }
  updateConnectionStatus(serialConnected);
  if (wasConnected !== sharedDeviceConnected || wasReady !== sharedDeviceReady || roomChanged) renderPage();
}

async function publishDeviceConnection(connected) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const { device } = await apiRequest("/api/device-connection", {
        method: "POST",
        body: JSON.stringify({ connected, bridgeId: deviceBridgeId }),
      });
      applySharedDeviceState(device);
      return;
    } catch (error) {
      if (!connected || error.message !== "The device bridge is not ready." || attempt >= 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function publishDeviceRoomStatus(room) {
  const status = {
    bridgeId: deviceBridgeId,
    roomId: room.id,
    lock: room.lock === "Locked" ? "locked" : "unlocked",
    light: room.lightOn ? "on" : "off",
  };
  await apiRequest("/api/device-status", {
    method: "POST",
    body: JSON.stringify(status),
  });
}

function waitForDeviceState(roomId, expected, timeoutMs = 8000) {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const waiter = { roomId, expected, resolve, reject, timer: undefined };
  deviceStateWaiters.add(waiter);
  return {
    promise,
    startTimeout() {
      if (!deviceStateWaiters.has(waiter)) return;
      waiter.timer = setTimeout(() => {
        deviceStateWaiters.delete(waiter);
        reject(new Error("Arduino did not confirm the requested light or lock state."));
      }, timeoutMs);
    },
    fail(error) {
      clearTimeout(waiter.timer);
      if (!deviceStateWaiters.delete(waiter)) return;
      reject(error);
    },
    cancel() {
      clearTimeout(waiter.timer);
      deviceStateWaiters.delete(waiter);
    },
  };
}

async function sendRoomCommand(command) {
  if (!isDeviceReady()) throw new Error("Arduino is connected but has not reported its ready status yet.");
  const match = command.match(/^ROOM (\d+) (LOCK|UNLOCK|LIGHT ON|LIGHT OFF)$/);
  if (!match) throw new Error("Invalid room command.");
  const room = rooms.find((item) => item.arduinoChannel === Number(match[1]));
  if (!room) throw new Error(`No dashboard room is configured for Arduino channel ${match[1]}.`);
  const roomId = room.id;
  const expected = match[2] === "LOCK" ? { lock: "locked" }
    : match[2] === "UNLOCK" ? { lock: "unlocked" }
      : { light: match[2] === "LIGHT ON" ? "on" : "off" };
  const confirmation = waitForDeviceState(roomId, expected);
  const confirmationResult = confirmation.promise.then(
    () => ({ confirmed: true }),
    (error) => ({ confirmed: false, error }),
  );

  try {
    if (serialConnected && serialWriter) {
      const sent = await sendSerialCommand(toArduinoCommand(command));
      if (!sent) throw new Error("Could not write the command to the Arduino.");
    } else {
      await apiRequest("/api/device-commands", {
        method: "POST",
        body: JSON.stringify({ command }),
      });
    }
    confirmation.startTimeout();
    const result = await confirmationResult;
    if (!result.confirmed) throw result.error;
    return true;
  } catch (error) {
    confirmation.cancel();
    throw error;
  }
}

function toArduinoCommand(command) {
  const roomOneCommand = command.match(/^ROOM 1 (LOCK|UNLOCK|LIGHT ON|LIGHT OFF)$/);
  if (!roomOneCommand) return command;
  return roomOneCommand[1];
}

async function controlRoom(room, device, targetCommand) {
  if (!room || !["lock", "light"].includes(device)) return;
  if (device === "lock") {
    targetCommand = room.lock === "Locked" ? "UNLOCK" : "LOCK";
  }
  const validCommands = device === "lock" ? ["LOCK", "UNLOCK"] : ["LIGHT ON", "LIGHT OFF"];
  if (!validCommands.includes(targetCommand)) {
    showToast(`Select a valid ${device === "lock" ? "lock" : "light"} action.`);
    return;
  }
  if (!canManageSystem() && currentUser.roomId !== room.id) {
    showToast("You do not have permission to control this room.");
    return;
  }

  const roomNumber = room.arduinoChannel;
  const command = `ROOM ${roomNumber} ${targetCommand}`;

  if (room.arduino && isDeviceAvailable() && !isDeviceReady()) {
    showToast("Arduino is connected but still starting up. Wait for its status update.");
    return;
  }

  if (room.arduino && isDeviceReady()) {
    try {
      await sendRoomCommand(command);
      void addAudit(`Sent ${command} command · ${room.name}`, "Confirmed", "success");
      showToast(`${command} confirmed by Arduino.`);
    } catch (error) {
      void addAudit(`Failed to send ${command} command · ${room.name}`, "Failed", "pending");
      showToast(`Could not send command to Arduino: ${error.message}`);
    }
    return;
  }

  const demoOnly = !isDeviceAvailable() || !room.arduino;
  if (device === "lock") {
    room.lock = targetCommand === "LOCK" ? "Locked" : "Unlocked";
    addAudit(`${room.lock === "Locked" ? "Locked" : "Unlocked"} ${room.name} door${demoOnly ? " (demo)" : ""}`);
    showToast(`${room.name} door ${room.lock.toLowerCase()}${demoOnly ? " (demo only)" : ""}`);
  } else {
    room.lightOn = targetCommand === "LIGHT ON";
    room.light = room.lightOn ? "On" : "Off";
    addAudit(`Turned lights ${room.light.toLowerCase()} · ${room.name}${demoOnly ? " (demo)" : ""}`);
    showToast(`${room.name} lights ${room.light.toLowerCase()}${demoOnly ? " (demo only)" : ""}`);
  }
  renderPage();
}

function monitorRoomState(room, roomNumber) {
  const conditions = [
    {
      key: `${room.id}:light-on`,
      active: room.lightOn,
      type: "warning",
      title: `${room.name} light is on`,
      action: `${room.name} light is on`,
    },
    {
      key: `${room.id}:unlocked`,
      active: room.lock === "Unlocked",
      type: "critical",
      title: `${room.name} door is unlocked`,
      action: `${room.name} door is unlocked`,
    },
  ];

  for (const condition of conditions) {
    if (!condition.active) {
      activeDeviceAlerts.delete(condition.key);
      continue;
    }
    if (activeDeviceAlerts.has(condition.key)) continue;

    activeDeviceAlerts.add(condition.key);
    if (alerts.some((alert) => alert.title === condition.title && !alert.acknowledged)) continue;
    showToast(`Monitor alert: ${condition.title}`);
    void publishAlert(condition.type, condition.title, "Arduino monitor", room.id)
      .then(() => addAudit(condition.action, "Detected", condition.type === "critical" ? "alert" : "pending"))
      .catch((error) => {
        activeDeviceAlerts.delete(condition.key);
        showToast(`Could not record monitor alert for Room ${roomNumber}: ${error.message}`);
      });
  }
}

function handleSerialLine(line) {
  const roomStatus = line.match(/^STATUS room=(\d+) lock=(locked|unlocked) light=(on|off)(?: door=(?:open|closed) motion=(?:active|clear))?$/);
  if (roomStatus) {
    arduinoReady = true;
    stopArduinoStatusChecks();
    updateConnectionStatus(true);
    const roomNumber = Number(roomStatus[1]);
    const room = rooms.find((item) => item.arduinoChannel === roomNumber);
    if (!room) return;
    room.lock = roomStatus[2] === "locked" ? "Locked" : "Unlocked";
    room.lightOn = roomStatus[3] === "on";
    room.light = room.lightOn ? "On" : "Off";
    void publishDeviceRoomStatus(room).catch((error) => showToast(`Could not share ${room.name} status: ${error.message}`));
    monitorRoomState(room, roomNumber);
    renderPage();
    return;
  }

  const status = line.match(/^STATUS lock=(locked|unlocked) light=(on|off)(?: door=(?:open|closed) motion=(?:active|clear))?$/);
  if (status) {
    arduinoReady = true;
    stopArduinoStatusChecks();
    updateConnectionStatus(true);
    const room = rooms[0];
    room.lock = status[1] === "locked" ? "Locked" : "Unlocked";
    room.lightOn = status[2] === "on";
    room.light = room.lightOn ? "On" : "Off";
    void publishDeviceRoomStatus(room).catch((error) => showToast(`Could not share ${room.name} status: ${error.message}`));
    monitorRoomState(room, 1);
    renderPage();
    return;
  }

  if (line.startsWith("ERROR ")) {
    const unknownCommand = line.toLowerCase().includes("unknown command");
    const error = new Error(unknownCommand
      ? "Arduino firmware does not support room-numbered commands. Upload the current SmartJenzSecurity.ino before controlling rooms other than Room 1."
      : `Arduino rejected the command: ${line.slice(6)}`);
    for (const waiter of deviceStateWaiters) waiter.fail(error);
    showToast(error.message);
  }
}

async function readSerial(port) {
  const decoder = new TextDecoder();
  let pendingText = "";

  while (port.readable && serialConnected) {
    const reader = port.readable.getReader();
    serialReader = reader;
    let streamEnded = false;
    let streamInterrupted = false;
    try {
      while (serialConnected) {
        const { value, done } = await reader.read();
        if (done) {
          streamEnded = true;
          break;
        }

        pendingText += decoder.decode(value, { stream: true });
        const lines = pendingText.split(/\r?\n/);
        pendingText = lines.pop();
        lines.forEach((line) => {
          if (line) handleSerialLine(line);
        });
      }
    } catch (error) {
      if (!port.readable) throw error;
      streamInterrupted = true;
      showToast(`Arduino serial read interrupted; retrying: ${error.message}`);
    } finally {
      reader.releaseLock();
      if (serialReader === reader) serialReader = null;
    }
    if (serialConnected && port.readable && (streamEnded || streamInterrupted)) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  if (serialConnected && !serialDisconnecting) {
    serialConnected = false;
    arduinoReady = false;
    stopArduinoStatusChecks();
    updateConnectionStatus(false, "USB serial disconnected");
    void publishDeviceConnection(false).catch((error) => showToast(`Could not share Arduino disconnect: ${error.message}`));
    serialWriter = null;
    serialPort = null;
    void addAudit("Arduino USB connection lost", "Disconnected", "pending");
    showToast("Arduino USB connection was lost.");
  }
}

async function connectSerial() {
  if (!("serial" in navigator)) {
    showToast("USB serial needs Chrome or Edge on this local dashboard.");
    return;
  }

  serialConnectButton.disabled = true;
  try {
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: 115200 });
    serialWriter = serialPort.writable.getWriter();
    serialDisconnecting = false;
    arduinoReady = false;
    updateConnectionStatus(true);
    void publishDeviceConnection(true).catch((error) => showToast(`Could not share Arduino connection: ${error.message}`));
    renderPage();
    void addAudit("Connected Arduino over USB");
    showToast("Connected to Arduino over USB.");
    void readSerial(serialPort).catch(async (error) => {
      arduinoReady = false;
      stopArduinoStatusChecks();
      const wasConnected = serialConnected;
      updateConnectionStatus(false, "USB serial error");
      if (wasConnected) {
        void publishDeviceConnection(false).catch((disconnectError) => {
          showToast(`Could not share Arduino disconnect: ${disconnectError.message}`);
        });
      }
      const writer = serialWriter;
      serialWriter = null;
      if (writer) {
        try {
          await writer.close();
          writer.releaseLock();
        } catch (closeError) {
          showToast(`Could not close the Arduino writer: ${closeError.message}`);
        }
      }
      const port = serialPort;
      serialPort = null;
      if (port) {
        try {
          await port.close();
        } catch (closeError) {
          showToast(`Could not close the Arduino port: ${closeError.message}`);
        }
      }
      void addAudit("Arduino USB serial error", "Failed", "pending");
      showToast(`Arduino serial error: ${error.message}`);
    });
    startArduinoStatusChecks();
  } catch (error) {
    serialConnectButton.disabled = false;
    stopArduinoStatusChecks();
    if (serialWriter) {
      try {
        await serialWriter.close();
        serialWriter.releaseLock();
      } catch (closeError) {
        showToast(`Could not close the Arduino writer: ${closeError.message}`);
      }
      serialWriter = null;
    }
    if (serialPort) {
      try {
        await serialPort.close();
      } catch (closeError) {
        showToast(`Could not close the Arduino port: ${closeError.message}`);
      }
      serialPort = null;
    }
    updateConnectionStatus(false, "USB connection failed");
    if (error.name !== "NotFoundError") {
      void addAudit("Arduino USB connection failed", "Failed", "pending");
      showToast(`Could not connect to Arduino: ${error.message}`);
    }
  }
}

async function disconnectSerial() {
  const wasConnected = serialConnected;
  serialDisconnecting = true;
  stopArduinoStatusChecks();
  serialConnected = false;
  arduinoReady = false;
  if (wasConnected) {
    try {
      await publishDeviceConnection(false);
    } catch (error) {
      showToast(`Could not share Arduino disconnect: ${error.message}`);
    }
  }
  try {
    if (serialReader) {
      await serialReader.cancel();
    }
    if (serialWriter) {
      await serialWriter.close();
      serialWriter.releaseLock();
      serialWriter = null;
    }
    if (serialPort) {
      await serialPort.close();
      serialPort = null;
    }
    updateConnectionStatus(false);
    if (wasConnected) void addAudit("Disconnected Arduino USB");
    showToast("Arduino USB disconnected.");
  } catch (error) {
    updateConnectionStatus(false, "USB disconnect error");
    showToast(`Could not close Arduino connection: ${error.message}`);
  } finally {
    serialDisconnecting = false;
  }
}

async function sendSerialCommand(command) {
  if (!serialConnected || !serialWriter) {
    showToast("Connect the Arduino over USB first.");
    return false;
  }

  try {
    await serialWriter.write(new TextEncoder().encode(`${command}\n`));
    return true;
  } catch (error) {
    if (serialConnected && !serialDisconnecting) {
      arduinoReady = false;
      updateConnectionStatus(true, "USB serial write failed");
      stopArduinoStatusChecks();
      if (command !== "STATUS") {
        statusRetryTimer = setTimeout(startArduinoStatusChecks, 500);
      }
    }
    showToast(`Could not send command to Arduino: ${error.message}`);
    return false;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("visible"), 2500);
}

function setPage(page) {
  if (!allowedPages().includes(page)) {
    showToast("Your account does not have permission to open that page.");
    return;
  }
  activePage = page;
  document.querySelectorAll(".nav-link").forEach((link) => {
    link.classList.toggle("active", link.dataset.page === page);
  });
  document.querySelector("#breadcrumbCurrent").textContent = page;
  document.querySelector("#sidebar").classList.remove("mobile-open");
  renderPage();
  if ((page === "Users and Roles" || page === "Guest Stays") && currentUser.role !== "guest") {
    void loadUsers().catch((error) => showToast(`Could not load accounts: ${error.message}`));
  }
  if (["Dashboard", "Audit Logs", "Reports"].includes(page) && canManageSystem()) {
    void loadActivity().catch((error) => showToast(`Could not refresh activity: ${error.message}`));
  }
}

function pageHeading(title, description, actions = "") {
  return `<div class="page-heading">
    <div><div class="eyebrow">Jenz Villa Private Resort</div><h1>${escapeHtml(title)}</h1><p class="page-description">${escapeHtml(description)}</p></div>
    <div class="heading-actions">${actions}</div>
  </div>`;
}

function metricCard(label, value, detail, icon, variant) {
  return `<article class="metric-card ${variant}">
    <div class="metric-top"><span class="metric-label">${escapeHtml(label)}</span><span class="metric-icon" aria-hidden="true">${icon}</span></div>
    <div class="metric-value">${escapeHtml(value)}</div><div class="metric-detail">${escapeHtml(detail)}</div>
  </article>`;
}

function statusMarkup(value) {
  const classes = {
    "Locked": "status",
    "Open": "status status-danger",
    "No sensor": "status status-muted",
    "Door open": "status status-danger",
    "Unlocked": "status status-warning",
    "On": "status status-warning",
    "Off": "status status-muted",
    "Online": "status",
    "Offline": "status status-muted",
  };
  return `<span class="${classes[value] || "status status-info"}">${escapeHtml(value)}</span>`;
}

function roomRows(items = rooms) {
  if (!items.length) return `<tr><td colspan="5"><div class="empty-state">No room is assigned to this account.</div></td></tr>`;
  return items.map((room) => {
    const index = rooms.indexOf(room);
    const displayedLockStatus = room.lock;
    const displayedLockAction = room.lock === "Locked" ? "Unlock" : "Lock";
    const occupant = currentUser?.role === "guest"
      ? currentUser.name
      : guestForRoom(room.id)?.name || "No guest assigned";
    return `<tr>  
      <td><span class="room-name">${escapeHtml(room.name)}</span><span class="room-sub">${escapeHtml(room.code)} · ${room.arduino ? "Arduino controls" : "Demo controls"}</span></td>
      <td>${statusMarkup(displayedLockStatus)}</td>
      <td>${statusMarkup(room.light)}</td>
      <td class="occupant">${escapeHtml(occupant)}</td>
      <td><div class="table-actions">
        <button class="button button-small button-lock" data-action="lock" data-room="${index}" aria-label="${displayedLockAction} ${escapeHtml(room.name)}">${displayedLockAction}</button>
        <button class="button button-small button-light" data-action="light" data-light-command="${room.lightOn ? "LIGHT OFF" : "LIGHT ON"}" data-room="${index}" aria-label="${room.lightOn ? "Light Off" : "Light On"} for ${escapeHtml(room.name)}">${room.lightOn ? "Light Off" : "Light On"}</button>
      </div></td>
    </tr>`;
  }).join("");
}

function roomTable(items = rooms, includeTitle = true) {
  return `<section class="panel table-panel">
    ${includeTitle ? `<div class="panel-header"><div><h2 class="panel-title">Room Status Overview</h2><p class="panel-subtitle">Door status reflects the latest lock state.</p></div><div class="panel-header-actions"><label class="select-control"><span class="sr-only">Filter rooms</span><select id="roomFilter" aria-label="Filter rooms"><option value="all">All rooms</option><option value="locked">Locked</option><option value="attention">Needs attention</option></select></label><button class="text-link" data-page="Rooms and Devices">View all rooms →</button></div></div>` : ""}
    <div class="table-wrap"><table class="data-table"><thead><tr><th>ROOM</th><th>DOOR LOCK</th><th>LIGHTS</th><th>OCCUPANT / STAY</th><th>ACTIONS</th></tr></thead><tbody>${roomRows(items)}</tbody></table></div>
  </section>`;
}

function alertMarkup(item, index) {
  const icon = item.type === "critical" ? "!" : item.type === "warning" ? "◈" : "✓";
  const extraClass = item.type === "warning" ? "warning" : item.type === "success" ? "success" : "";
  const resolved = item.acknowledged === true;
  return `<article class="alert-item ${resolved ? "acknowledged" : ""}">
    <span class="alert-indicator ${resolved ? "success" : extraClass}" aria-hidden="true">${resolved ? "✓" : icon}</span>
    <div class="alert-copy"><h3 class="alert-title">${escapeHtml(item.title)}</h3><p class="alert-meta">${escapeHtml(item.detail)}</p><span class="alert-time">${escapeHtml(item.time)}</span></div>
    ${!resolved && item.type !== "success" ? `<button class="button button-small" data-action="ack" data-alert="${index}" aria-label="Acknowledge ${escapeHtml(item.title)}">Ack</button>` : ""}
  </article>`;
}

function alertPanel() {
  const count = alerts.filter((alert) => alert.type !== "success" && !alert.acknowledged).length;
  return `<section class="panel">
    <div class="panel-header"><div><h2 class="panel-title">Security Alerts</h2><p class="panel-subtitle">Live light-on and unlocked-door monitoring</p></div><span class="alert-count">${count} open</span></div>
    <div class="alerts-list">${alerts.length ? alerts.map(alertMarkup).join("") : `<div class="empty-state">No alerts recorded.</div>`}</div>
    <div class="alerts-footer"><button class="button" data-page="Audit Logs">View all alerts <span aria-hidden="true">→</span></button></div>
  </section>`;
}

function userConnectionsPanel() {
  const connectedUsers = users.filter((user) => ["staff", "guest"].includes(user.role));
  const activeUsers = connectedUsers.filter((user) => user.active);
  const rows = [...connectedUsers]
    .sort((left, right) => Number(right.active) - Number(left.active) || left.name.localeCompare(right.name))
    .map((user) => `<div class="user-row">
      <div><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.role)}${user.role === "guest" ? ` · ${escapeHtml(roomName(user.roomId))}` : ""}</small></div>
      <span class="status status-presence ${user.active ? "status-online" : "status-offline"}">${user.active ? "Active now" : "Offline"}</span>
    </div>`).join("");
  return `<section class="panel user-connections-panel">
    <div class="panel-header"><div><h2 class="panel-title">Staff and Guest Connections</h2><p class="panel-subtitle">Live sign-in status · ${activeUsers.length} active of ${connectedUsers.length}</p></div><button class="text-link" data-page="Users and Roles">Manage accounts →</button></div>
    <div class="user-list">${rows || `<div class="empty-state">No staff or guest accounts found.</div>`}</div>
  </section>`;
}

function auditRows(items = audit) {
  return items.map((entry) => {
    const initials = entry.actor.split(/[\s(]/).filter(Boolean).map((part) => part[0]).slice(0, 2).join("").toUpperCase();
    const resultClass = entry.kind === "alert" ? "result-alert" : entry.kind === "pending" ? "result-pending" : "result-success";
    return `<tr><td>${escapeHtml(entry.time)}</td><td><span class="actor-cell"><span class="tiny-avatar">${escapeHtml(initials)}</span>${escapeHtml(entry.actor)}</span></td><td>${escapeHtml(entry.action)}</td><td class="${resultClass}">${escapeHtml(entry.result)}</td></tr>`;
  }).join("");
}

function auditPanel(title = "Recent Audit Log", items = audit, showLink = true) {
  return `<section class="panel audit-panel">
    <div class="panel-header"><div><h2 class="panel-title">${escapeHtml(title)}</h2><p class="panel-subtitle">${canManageSystem() ? "Live actions from this and other signed-in devices" : "Activity saved on this dashboard"}</p></div>${showLink ? `<button class="text-link" data-page="Audit Logs">View full audit log →</button>` : ""}</div>
    <div class="table-wrap"><table class="data-table audit-table"><thead><tr><th>TIMESTAMP</th><th>USER</th><th>ACTION</th><th>RESULT</th></tr></thead><tbody>${auditRows(items) || `<tr><td colspan="4"><div class="empty-state">No activity recorded yet.</div></td></tr>`}</tbody></table></div>
  </section>`;
}

function dashboardPage() {
  if (isGuest()) return guestDashboardPage();
  const openAlerts = alerts.filter((alert) => alert.type !== "success" && !alert.acknowledged).length;
  const roomList = visibleRooms();
  const unlockedRooms = roomList.filter((room) => room.lock === "Unlocked").length;
  const litRooms = roomList.filter((room) => room.lightOn).length;
  const today = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return `${pageHeading("Centralized Monitoring Dashboard", `Welcome, ${currentUser.name}. Here's your property's security overview.`, `<span class="date-pill">◷ &nbsp;${escapeHtml(today)}</span><button class="button button-primary" data-action="refresh">↻ &nbsp;Refresh</button>`)}
    <section class="metric-grid" aria-label="Property status">
      ${metricCard("Doors Unlock", roomList.length ? `${unlockedRooms} / ${roomList.length}` : "Unassigned", isDeviceAvailable() ? "Arduino connected" : "Demo state", "⌑", "metric-green")}
      ${metricCard("Lights On", roomList.length ? `${litRooms} / ${roomList.length}` : "Unassigned", isDeviceAvailable() ? "Arduino connected" : "Demo state", "☼", "metric-amber")}
      ${canManageSystem() ? metricCard("Active Alerts", String(openAlerts), openAlerts ? "Requires your attention" : "All clear", "⚑", openAlerts ? "metric-red" : "metric-green") : ""}
      ${metricCard("Room Devices", roomList.length ? `${roomList.length} ${roomList.length === 1 ? "room" : "rooms"}` : "No room", `${roomList.length} lock${roomList.length === 1 ? "" : "s"} · ${roomList.length} light${roomList.length === 1 ? "" : "s"}`, "⌁", "metric-slate")}
    </section>
    ${canManageSystem() ? gateCameraPanel() : ""}
    <div class="dashboard-grid"><div>${roomTable(roomList)}</div>${canManageSystem() ? alertPanel() : ""}</div>
    ${isAdmin() ? userConnectionsPanel() : ""}
    `;
}

function guestDashboardPage() {
  const room = visibleRooms()[0];
  if (!room) {
    return `${pageHeading("Welcome", `Welcome, ${currentUser.name}.`)}
      <section class="guest-empty panel"><span class="guest-empty-icon" aria-hidden="true">⌂</span><h2>No room assigned yet</h2><p>Please contact property staff to have a room assigned to your account.</p></section>`;
  }

  const roomIndex = rooms.indexOf(room);
  const liveLabel = serialConnected
    ? arduinoReady ? "Arduino connected by USB" : "Arduino starting"
    : sharedDeviceConnected
      ? sharedDeviceReady ? "Connected to admin Arduino" : "Admin Arduino starting"
      : "Demo mode · not connected";
  return `<section class="guest-home">
      <div class="guest-welcome"><div class="eyebrow">Jenz Villa Private Resort</div><h1>Welcome, ${escapeHtml(currentUser.name)}</h1><p>Your stay, at a glance.</p></div>
      <section class="guest-room-card" aria-label="Your assigned room">
        <div class="guest-room-heading"><div><span class="guest-room-label">YOUR ROOM</span><h2>${escapeHtml(room.name)}</h2><p>${escapeHtml(room.code)} · Guest access</p></div><span class="guest-connection ${isDeviceAvailable() ? "is-live" : ""}"><i aria-hidden="true"></i>${escapeHtml(liveLabel)}</span></div>
        <div class="guest-device-card guest-lock-card"><div class="guest-device-icon ${room.lock === "Locked" ? "is-secure" : "is-attention"}" aria-hidden="true">${room.lock === "Locked" ? "⌑" : "↗"}</div><div class="guest-device-copy"><span>DOOR LOCK</span><strong class="${room.lock === "Locked" ? "text-secure" : "text-attention"}">${room.lock === "Locked" ? "LOCKED" : "UNLOCKED"}</strong><small>${room.lock === "Locked" ? "Your door is locked" : "Your door is unlocked"}</small></div><button class="button button-small button-lock guest-control" data-action="lock" data-room="${roomIndex}" aria-label="${room.lock === "Locked" ? "Unlock" : "Lock"} ${escapeHtml(room.name)}">${room.lock === "Locked" ? "Unlock" : "Lock"}</button></div>
        <div class="guest-device-card"><div class="guest-device-icon is-light" aria-hidden="true">☼</div><div class="guest-device-copy"><span>ROOM LIGHTS</span><strong>${room.lightOn ? "ON" : "OFF"}</strong><small>${room.lightOn ? "Room light is on" : "Room light is off"}</small></div><button class="switch guest-light-switch ${room.lightOn ? "on" : ""}" role="switch" aria-checked="${room.lightOn}" aria-label="Room light" data-action="light" data-light-command="${room.lightOn ? "LIGHT OFF" : "LIGHT ON"}" data-room="${roomIndex}"></button></div>
      </section>
      <p class="guest-demo-note">${isDeviceAvailable() ? "Status updates and room controls use the connected admin/staff Arduino." : "Controls are for demonstration only until an administrator or staff member connects the Arduino."}</p>
    </section>`;
}

function guestHistoryPage() {
  const ownActivity = audit.filter((entry) => entry.actor === currentUser.name);
  const entries = ownActivity.map((entry) => `<article class="guest-history-item"><span class="guest-history-icon ${entry.kind === "pending" ? "is-attention" : ""}" aria-hidden="true">${entry.kind === "pending" ? "!" : "✓"}</span><div><strong>${escapeHtml(entry.action)}</strong><small>${escapeHtml(entry.time)} · ${escapeHtml(entry.result)}</small></div></article>`).join("");
  return `${pageHeading("Your history", "Recent actions from this signed-in dashboard.")}
    <section class="panel guest-history-panel"><div class="guest-history-list">${entries || `<div class="empty-state">Your room activity will appear here.</div>`}</div></section>`;
}

function guestAlertsPage() {
  const room = visibleRooms()[0];
  const checks = room ? [
    { title: room.lock === "Locked" ? "Door is locked" : "Door is unlocked", detail: room.lock === "Locked" ? "Your room is secured." : "Remember to lock your door when you leave.", attention: room.lock !== "Locked", icon: "⌑" },
    { title: room.lightOn ? "Room light is on" : "Room light is off", detail: room.lightOn ? "The room light is currently on." : "The room light is currently off.", attention: room.lightOn, icon: "☼" },
  ] : [];
  const items = checks.map((check) => `<article class="guest-alert-item ${check.attention ? "needs-attention" : ""}"><span class="guest-alert-icon" aria-hidden="true">${check.icon}</span><div><strong>${escapeHtml(check.title)}</strong><small>${escapeHtml(check.detail)}</small></div><span class="guest-alert-state">${check.attention ? "Check" : "OK"}</span></article>`).join("");
  return `${pageHeading("Room alerts", room ? `Current checks for ${room.name}.` : "Room updates.")}
    <section class="panel guest-alert-panel"><div class="panel-header"><div><h2 class="panel-title">Room status</h2><p class="panel-subtitle">${isDeviceAvailable() ? "Latest connected device status" : "Demo status · not connected to Arduino"}</p></div></div><div class="guest-alert-list">${items || `<div class="empty-state">Room updates will appear when a room is assigned.</div>`}</div></section>`;
}

function guestProfilePage() {
  const room = visibleRooms()[0];
  return `${pageHeading("Your profile", "Your guest account and assigned room.")}
    <section class="panel guest-profile-panel"><div class="guest-profile-summary"><span class="guest-profile-avatar" aria-hidden="true">${escapeHtml(currentUser.name.slice(0, 1).toUpperCase())}</span><div><h2>${escapeHtml(currentUser.name)}</h2><p>Guest account</p></div></div><div class="guest-profile-row"><span>Assigned room</span><strong>${escapeHtml(room ? `${room.name} · ${room.code}` : "No room assigned")}</strong></div><div class="guest-profile-row"><span>Device connection</span><strong>${isDeviceAvailable() ? "Connected" : "Demo mode"}</strong></div><button class="button button-danger guest-signout" data-action="guest-logout" type="button">Sign out</button></section>`;
}

function gateCameraPanel() {
  return `<section class="info-card camera-card dashboard-camera">
    <div class="panel-header"><div><h2 class="panel-title">Gate Entrance Monitoring</h2><p class="panel-subtitle">Live local motion detection · ${Math.round(cameraAlertCooldownMs / 1000)}-second alert cooldown</p></div><span class="camera-state ${cameraStream ? "camera-state-live" : ""}">${cameraStream ? "LIVE" : "OFFLINE"}</span></div>
    <p class="camera-description">Keep this dashboard open to monitor the gate entrance. Video is analyzed in this browser and is not recorded or sent to the server.</p>
    <div class="camera-preview"><video id="gateCameraPreview" autoplay muted playsinline aria-label="Gate entrance camera preview"></video></div>
    <p class="camera-status" id="cameraStatus" role="status" aria-live="polite">${escapeHtml(cameraError || cameraStatus)}</p>
    <div class="camera-actions">
      <button class="button button-primary" data-action="camera-start" ${cameraStream ? "disabled" : ""}>${cameraStream ? "Monitoring" : "Start monitoring"}</button>
      <button class="button" data-action="camera-stop" ${cameraStream ? "" : "disabled"}>Stop monitoring</button>
      <button class="button" data-action="camera-audio" aria-pressed="${voiceAlertsEnabled}">Voice alerts ${voiceAlertsEnabled ? "on" : "off"}</button>
    </div>
    <div class="setting-row"><span class="setting-label">Motion detection<span class="setting-detail">Requires the camera to be monitoring</span></span><button class="switch ${demoSettings.motionDetection ? "on" : ""}" role="switch" aria-checked="${demoSettings.motionDetection}" aria-label="Browser motion detection" data-action="switch" data-setting="motionDetection"></button></div>
    <p class="camera-privacy">Browser camera permission is required. Motion alerts play a short tone and speak “Motion detected at the gate entrance.”</p>
  </section>`;
}

function infoPage(title, description, cards) {
  return `${pageHeading(title, description)}<div class="page-grid">${cards.map((card) => `<section class="info-card">
    <h2>${escapeHtml(card.title)}</h2><p>${escapeHtml(card.description)}</p>
    ${card.rows.map((row) => `<div class="setting-row"><span class="setting-label">${escapeHtml(row.label)}${row.detail ? `<span class="setting-detail">${escapeHtml(row.detail)}</span>` : ""}</span>${row.action === "switch" ? `<button class="switch ${row.on ? "on" : ""}" role="switch" aria-checked="${row.on}" aria-label="${escapeHtml(row.label)}" data-action="switch" data-setting="${escapeHtml(row.key)}"></button>` : row.action === "button" ? `<button class="button button-small" data-action="demo">${escapeHtml(row.value)}</button>` : `<span class="status ${row.statusClass || ""}">${escapeHtml(row.value)}</span>`}</div>`).join("")}
  </section>`).join("")}</div>`;
}

async function loadSettings() {
  const result = await apiRequest("/api/settings");
  Object.assign(demoSettings, result.settings);
}

async function loadActivity() {
  const result = await apiRequest("/api/activity");
  audit.splice(0, audit.length, ...result.activity);
  if (activePage === "Dashboard" || activePage === "Audit Logs" || activePage === "Reports") renderPage();
}

async function loadUsers() {
  const result = await apiRequest("/api/users");
  users = result.users.map((user) => presenceByUserId.has(user.id)
    ? { ...user, active: presenceByUserId.get(user.id) }
    : user);
  renderPage();
}

async function refreshUsers() {
  if (!isAdmin()) return;
  const result = await apiRequest("/api/users");
  const updatedUsers = result.users.map((user) => presenceByUserId.has(user.id)
    ? { ...user, active: presenceByUserId.get(user.id) }
    : user);
  if (JSON.stringify(users) === JSON.stringify(updatedUsers)) return;
  users = updatedUsers;
  if (["Dashboard", "Rooms and Devices", "Users and Roles", "Guest Stays"].includes(activePage)) renderPage();
}

function updateUserPresence(userId, active) {
  presenceByUserId.set(userId, active);
  const user = users.find((item) => item.id === userId);
  if (!user || user.active === active) return;
  user.active = active;
  if (["Dashboard", "Users and Roles"].includes(activePage)) renderPage();
}

function startPresenceStream() {
  presenceStream?.close();
  presenceStreamErrorShown = false;
  presenceStream = new EventSource("/api/presence-events");
  presenceStream.addEventListener("snapshot", (message) => {
    try {
      const snapshot = JSON.parse(message.data);
      snapshot.users.forEach(({ userId, active }) => updateUserPresence(userId, active));
      if (activePage === "Users and Roles") renderPage();
    } catch (error) {
      showToast(`Could not read live user status: ${error.message}`);
    }
  });
  presenceStream.addEventListener("presence", (message) => {
    try {
      const update = JSON.parse(message.data);
      if (update.removed) {
        presenceByUserId.delete(update.userId);
        users = users.filter((user) => user.id !== update.userId);
        if (["Dashboard", "Users and Roles"].includes(activePage)) renderPage();
      } else {
        updateUserPresence(update.userId, update.active);
      }
    } catch (error) {
      showToast(`Could not read live user status: ${error.message}`);
    }
  });
  presenceStream.onopen = () => {
    presenceStreamErrorShown = false;
  };
  presenceStream.onerror = () => {
    if (presenceStreamErrorShown) return;
    presenceStreamErrorShown = true;
    showToast("Live user status disconnected; reconnecting.");
  };
}

function startUserPolling() {
  clearInterval(userPollTimer);
  if (!isAdmin()) return;
  userPollTimer = setInterval(() => {
    void refreshUsers().catch((error) => showToast(`Could not refresh accounts: ${error.message}`));
  }, 2000);
}

function usersPage() {
  const activeUsers = users.filter((user) => user.active).length;
  const rows = users.map((user) => `<div class="user-row">
    <div><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.username)} · ${escapeHtml(user.role)}${user.role === "guest" ? ` · ${escapeHtml(roomName(user.roomId))}` : ""}</small></div>
    <div class="user-row-actions"><span class="status status-presence ${user.active ? "status-online" : "status-offline"}">${user.active ? "Active now" : "Offline"}</span>${user.id !== currentUser.id ? `<button class="button button-small button-danger" data-action="delete-user" data-user="${escapeHtml(user.id)}">Delete</button>` : `<span class="status status-info">You</span>`}</div>
  </div>`).join("");
  return `${pageHeading("Users and Roles", "Create and manage administrator, staff, and guest accounts.")}
    <section class="info-card">
      <h2>Create a user</h2><p>Only administrators can create accounts. New passwords must be at least 12 characters.</p>
      <form class="user-form" id="createUserForm">
        <input name="name" aria-label="Full name" placeholder="Full name" maxlength="60" required>
        <input name="username" aria-label="Username" placeholder="Username" minlength="3" maxlength="30" required>
        <input name="password" type="password" aria-label="Temporary password" placeholder="Temporary password (12+ characters)" minlength="12" maxlength="128" required>
        <select name="role" aria-label="Role" required><option value="staff">Staff</option><option value="guest">Guest</option><option value="admin">Admin</option></select>
        <select name="roomId" aria-label="Guest room assignment"><option value="">No room assigned</option>${rooms.map((room) => `<option value="${escapeHtml(room.id)}">${escapeHtml(room.name)}</option>`).join("")}</select>
        <button class="button button-primary" type="submit">Create account</button>
      </form>
      <h2>Accounts <span class="user-presence-summary">${activeUsers} active now · live</span></h2><div class="user-list">${rows || `<div class="empty-state">No accounts found.</div>`}</div>
    </section>`;
}

function guestStaysPage() {
  if (currentUser.role === "guest") {
    const assignedRoom = rooms.find((room) => room.id === currentUser.roomId);
    return infoPage("Guest Stays", "Your room assignment and access status.", [
      { title: "Assigned room", description: "You can control only the room assigned to your account.", rows: [{ label: assignedRoom ? `${assignedRoom.name} · ${assignedRoom.code}` : "No room assigned", detail: "Contact property staff if your assignment needs to change.", value: assignedRoom ? "Active" : "Unassigned" }] },
    ]);
  }
  const guestUsers = users.filter((user) => user.role === "guest");
  const options = guestUsers.map((user) => `<option value="${escapeHtml(user.id)}">${escapeHtml(user.name)} (${escapeHtml(user.username)})</option>`).join("");
  const assignments = guestUsers.map((user) => `<div class="user-row"><div><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(user.username)} · ${escapeHtml(roomName(user.roomId))}</small></div><span class="status ${user.roomId ? "" : "status-muted"}">${user.roomId ? "Assigned" : "Unassigned"}</span></div>`).join("");
  return `${pageHeading("Guest Stays", "View guest room assignments. Admin and staff can assign the room.")}
    <div class="page-grid"><section class="info-card"><h2>Assign a room</h2><p>Guests can manage their assigned room only. Staff and administrators control assignments.</p>
      ${guestUsers.length ? `<form class="assignment-form" id="assignRoomForm"><select name="userId" aria-label="Guest account" required>${options}</select><select name="roomId" aria-label="Room assignment"><option value="">Unassign room</option>${rooms.map((room) => `<option value="${escapeHtml(room.id)}">${escapeHtml(room.name)}</option>`).join("")}</select><button class="button button-primary" type="submit">Save assignment</button></form>` : `<div class="empty-state">Create a guest account before assigning a room.</div>`}
    </section><section class="info-card"><h2>Guest assignments</h2><p>Current access assignments for the property.</p><div class="user-list">${assignments || `<div class="empty-state">No guest accounts yet.</div>`}</div></section></div>`;
}

function reportsPage() {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recentActivity = audit.filter((entry) => Date.parse(entry.createdAt) >= cutoff);
  const recentAlerts = alerts.filter((alert) => Date.parse(alert.createdAt) >= cutoff);
  const accessEvents = recentActivity.filter((entry) => /door|lock/i.test(entry.action)).length;
  const lightEvents = recentActivity.filter((entry) => /light/i.test(entry.action)).length;
  const acknowledgedAlerts = recentAlerts.filter((alert) => alert.acknowledged).length;
  return `${pageHeading("Reports", "Live summary of recorded activity and current room states for the last seven days.")}
    <div class="page-grid">
      <section class="info-card"><h2>Security activity</h2><p>Based on saved audit entries and alerts from the last seven days.</p>
        <div class="setting-row"><span class="setting-label">Door lock actions</span><span class="status status-info">${accessEvents}</span></div>
        <div class="setting-row"><span class="setting-label">Security alerts</span><span class="status ${recentAlerts.length ? "status-warning" : ""}">${recentAlerts.length}</span></div>
        <div class="setting-row"><span class="setting-label">Alerts acknowledged</span><span class="status">${acknowledgedAlerts}</span></div>
      </section>
      <section class="info-card"><h2>Room and lighting activity</h2><p>Current room states and changes recorded in the last seven days.</p>
        <div class="setting-row"><span class="setting-label">Lighting actions</span><span class="status status-info">${lightEvents}</span></div>
        ${rooms.map((room) => `<div class="setting-row"><span class="setting-label">${escapeHtml(room.name)}<span class="setting-detail">Lock · ${escapeHtml(room.lock)} · Light · ${escapeHtml(room.light)}</span></span><span class="status ${room.lightOn ? "status-warning" : "status-muted"}">${room.lightOn ? "On" : "Off"}</span></div>`).join("")}
        <div class="setting-row"><span class="setting-label">Recent audit records</span><span class="status status-info">${recentActivity.length}</span></div>
      </section>
    </div>`;
}

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

async function runLightingSchedules() {
  if (!canManageSystem()) return;
  if (isDeviceAvailable() && !isDeviceReady()) return;
  const now = new Date();
  const date = localDateKey(now);
  const minutes = now.getHours() * 60 + now.getMinutes();
  const schedules = [
    { key: "eveningSchedule", time: 18 * 60, on: true, label: "evening" },
    { key: "nightSchedule", time: 23 * 60, on: false, label: "night" },
  ];

  for (const schedule of schedules) {
    if (!demoSettings[schedule.key] || minutes < schedule.time) continue;
    const storageKey = `${scheduleRunKey}:${schedule.key}`;
    let alreadyRan = lastScheduleRuns.get(schedule.key) === date;
    try {
      alreadyRan = alreadyRan || localStorage.getItem(storageKey) === date;
    } catch (error) {
      showToast(`Could not read schedule history: ${error.message}`);
    }
    if (alreadyRan) continue;

    for (const room of rooms) {
      if (isDeviceAvailable()) {
        const command = `ROOM ${room.arduinoChannel} LIGHT ${schedule.on ? "ON" : "OFF"}`;
        if (!await sendRoomCommand(command)) throw new Error(`Could not send ${command}.`);
      } else {
        room.lightOn = schedule.on;
        room.light = schedule.on ? "On" : "Off";
      }
      void addAudit(`Daily ${schedule.label} schedule turned ${schedule.on ? "on" : "off"} ${room.name} lights${isDeviceAvailable() ? "" : " (demo)"}`);
    }

    lastScheduleRuns.set(schedule.key, date);
    try {
      localStorage.setItem(storageKey, date);
    } catch (error) {
      showToast(`Could not save schedule history: ${error.message}`);
    }
    renderPage();
    showToast(`${schedule.label[0].toUpperCase()}${schedule.label.slice(1)} lighting schedule ran${isDeviceAvailable() ? "" : " in demo mode"}.`);
  }
}

function renderPage() {
  document.querySelector("#currentYear").textContent = String(new Date().getFullYear());
  const openAlerts = alerts.filter((alert) => alert.type !== "success" && !alert.acknowledged).length;
  document.querySelector("#notificationCount").textContent = String(openAlerts);
  document.querySelectorAll(".guest-nav-link").forEach((link) => {
    link.classList.toggle("active", link.dataset.page === activePage);
  });
  const guestAlertCount = document.querySelector("#guestAlertCount");
  if (guestAlertCount) {
    const room = visibleRooms()[0];
    const count = room ? Number(room.lock !== "Locked") + Number(room.lightOn) : 0;
    guestAlertCount.textContent = String(count);
    guestAlertCount.hidden = count === 0;
  }

  if (activePage === "Dashboard") {
    main.innerHTML = dashboardPage();
    attachCameraPreview();
  } else if (activePage === "Rooms and Devices") {
    const roomList = visibleRooms();
    const roomActions = canManageSystem()
      ? `<button class="button" data-page="Guest Stays">Assign guest room</button><button class="button" data-action="export">⇩ &nbsp;Export</button>`
      : "";
    const roomDescription = canManageSystem()
      ? "Admins and staff can control all rooms and assign guests to Room 1, Room 5, or Karaoke Room."
      : "Control the lock and light for your assigned room.";
    main.innerHTML = `${pageHeading("Rooms and Devices", roomDescription, roomActions)}<section class="metric-grid">${metricCard("Total Rooms", String(roomList.length), "Guest rooms", "⌂", "metric-slate")}${metricCard("Doors Locked", String(roomList.filter((room) => room.lock === "Locked").length), "Secure right now", "⌑", "metric-green")}${metricCard("Lights On", String(roomList.filter((room) => room.lightOn).length), "Across assigned rooms", "☼", "metric-amber")}${metricCard("Needs Attention", String(roomList.filter((room) => room.lock === "Unlocked").length), "Unlocked doors", "⚑", "metric-red")}</section>${roomTable(roomList, false)}`;
  } else if (activePage === "Audit Logs") {
    main.innerHTML = `${pageHeading("Audit Logs", "Review recorded alerts and saved activity.", `<button class="button" data-action="export">⇩ &nbsp;Export log</button>`)}${alertPanel()}${auditPanel("Recent Activity", audit, false)}`;
  } else if (activePage === "Users and Roles") {
    main.innerHTML = usersPage();
  } else if (activePage === "Guest Stays") {
    main.innerHTML = guestStaysPage();
  } else if (activePage === "Guest History") {
    main.innerHTML = guestHistoryPage();
  } else if (activePage === "Guest Alerts") {
    main.innerHTML = guestAlertsPage();
  } else if (activePage === "Guest Profile") {
    main.innerHTML = guestProfilePage();
  } else if (activePage === "Lighting Schedules") {
    main.innerHTML = infoPage(activePage, "Set daily automatic lighting rules. Keep this dashboard open; rules use this device's local time and send Arduino commands when connected.", [
      { title: "Evening room lights", description: "Turn on all room lights daily at 6:00 PM.", rows: [{ label: "Every day at 6:00 PM", detail: `${rooms.map((room) => room.name).join(", ")} · On`, value: demoSettings.eveningSchedule ? "Active" : "Paused" }, { label: "Schedule enabled", detail: "Runs while this dashboard is open", action: "switch", key: "eveningSchedule", on: demoSettings.eveningSchedule }] },
      { title: "Night room lights", description: "Turn off all room lights daily at 11:00 PM.", rows: [{ label: "Every day at 11:00 PM", detail: `${rooms.map((room) => room.name).join(", ")} · Off`, value: demoSettings.nightSchedule ? "Active" : "Paused" }, { label: "Schedule enabled", detail: "Runs while this dashboard is open", action: "switch", key: "nightSchedule", on: demoSettings.nightSchedule }] },
    ]);
  } else if (activePage === "Reports") {
    main.innerHTML = reportsPage();
  }
}

function updateCameraStatus(message, error = false) {
  cameraStatus = message;
  cameraError = error ? message : "";
  const status = document.querySelector("#cameraStatus");
  if (status) status.textContent = message;
}

function attachCameraPreview() {
  if (!cameraStream) return;
  const source = document.querySelector("#cameraSource");
  if (source && source.srcObject !== cameraStream) {
    source.srcObject = cameraStream;
    void source.play().catch((error) => {
      updateCameraStatus(`Camera analysis could not start: ${error.message}`, true);
    });
  }
  const preview = document.querySelector("#gateCameraPreview");
  if (preview && preview.srcObject !== cameraStream) {
    preview.srcObject = cameraStream;
    void preview.play().catch((error) => {
      updateCameraStatus(`Camera preview could not start: ${error.message}`, true);
    });
  }
}

function stopCamera() {
  cameraStartRequest += 1;
  if (cameraFrameId !== undefined) {
    cancelAnimationFrame(cameraFrameId);
    cameraFrameId = undefined;
  }
  if (cameraStream) {
    cameraStream.getTracks().forEach((track) => track.stop());
    cameraStream = undefined;
  }
  cameraPreviousFrame = undefined;
  cameraMotionFrames = 0;
  cameraLastSampleAt = 0;
  updateCameraStatus("Camera is stopped.");
  const source = document.querySelector("#cameraSource");
  if (source) source.srcObject = null;
  const preview = document.querySelector("#gateCameraPreview");
  if (preview) preview.srcObject = null;
}

function recordCameraMotion() {
  cameraLastAlertAt = Date.now();
  updateCameraStatus("Motion detected · alert recorded.");
  playCameraMotionAlert();
  void publishAlert("warning", "Gate entrance motion detected", "Gate entrance camera")
    .then(() => {
      addAudit("Gate entrance motion detected", "Detected", "pending");
      renderPage();
    })
    .catch((error) => {
      updateCameraStatus(`Could not record alert: ${error.message}`, true);
      showToast(`Could not record camera alert: ${error.message}`);
    });
}

function prepareCameraAlertAudio() {
  if (!window.AudioContext) {
    throw new Error("This browser does not support audio alerts.");
  }
  if (!cameraAlertAudio || cameraAlertAudio.state === "closed") {
    cameraAlertAudio = new AudioContext();
  }
  return cameraAlertAudio.resume();
}

function playCameraMotionAlert() {
  if (!voiceAlertsEnabled) return;

  if (cameraAlertAudio?.state === "running") {
    const oscillator = cameraAlertAudio.createOscillator();
    const volume = cameraAlertAudio.createGain();
    const startTime = cameraAlertAudio.currentTime;
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(880, startTime);
    oscillator.frequency.setValueAtTime(660, startTime + 0.22);
    volume.gain.setValueAtTime(0.0001, startTime);
    volume.gain.linearRampToValueAtTime(0.18, startTime + 0.03);
    volume.gain.linearRampToValueAtTime(0.0001, startTime + 0.2);
    volume.gain.setValueAtTime(0.0001, startTime + 0.22);
    volume.gain.linearRampToValueAtTime(0.18, startTime + 0.25);
    volume.gain.linearRampToValueAtTime(0.0001, startTime + 0.48);
    oscillator.connect(volume);
    volume.connect(cameraAlertAudio.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + 0.5);
  } else {
    showToast("Motion alert sound is unavailable. Restart the camera to enable browser audio.");
  }

  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
    showToast("Voice alerts are not supported by this browser.");
    return;
  }
  const utterance = new SpeechSynthesisUtterance("Motion detected at the gate entrance.");
  utterance.lang = "en-US";
  setTimeout(() => {
    if (voiceAlertsEnabled) window.speechSynthesis.speak(utterance);
  }, 500);
}

function analyzeCameraFrame(timestamp) {
  if (!cameraStream) return;
  cameraFrameId = requestAnimationFrame(analyzeCameraFrame);
  if (timestamp - cameraLastSampleAt < 200) return;
  cameraLastSampleAt = timestamp;

  const source = document.querySelector("#cameraSource");
  if (!source || source.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !cameraContext) return;

  try {
    cameraContext.drawImage(source, 0, 0, cameraCanvas.width, cameraCanvas.height);
    const frame = cameraContext.getImageData(0, 0, cameraCanvas.width, cameraCanvas.height).data;
    if (!cameraPreviousFrame || !demoSettings.motionDetection) {
      cameraPreviousFrame = new Uint8ClampedArray(frame);
      cameraMotionFrames = 0;
      if (!demoSettings.motionDetection) updateCameraStatus("Camera live · motion detection paused.");
      return;
    }

    let changedPixels = 0;
    const pixelCount = frame.length / 4;
    for (let index = 0; index < frame.length; index += 4) {
      const currentGray = (frame[index] * 30 + frame[index + 1] * 59 + frame[index + 2] * 11) / 100;
      const previousGray = (cameraPreviousFrame[index] * 30 + cameraPreviousFrame[index + 1] * 59 + cameraPreviousFrame[index + 2] * 11) / 100;
      if (Math.abs(currentGray - previousGray) >= 25) changedPixels += 1;
    }
    cameraPreviousFrame = new Uint8ClampedArray(frame);

    if (changedPixels / pixelCount >= 0.015) {
      cameraMotionFrames += 1;
      if (cameraMotionFrames >= 2 && Date.now() - cameraLastAlertAt >= cameraAlertCooldownMs) {
        recordCameraMotion();
      }
    } else {
      cameraMotionFrames = 0;
      if (cameraStatus !== "Camera live · monitoring for motion.") {
        updateCameraStatus("Camera live · monitoring for motion.");
      }
    }
  } catch (error) {
    stopCamera();
    updateCameraStatus(`Camera frame analysis failed: ${error.message}`, true);
    showToast(`Camera error: ${error.message}`);
  }
}

async function startCamera() {
  if (!canManageSystem()) {
    showToast("Only staff and administrators can manage gate entrance computer vision.");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    updateCameraStatus("Camera access requires HTTPS or localhost in a supported browser.", true);
    showToast("This browser cannot access a camera on this page.");
    return;
  }

  if (voiceAlertsEnabled) {
    try {
      void prepareCameraAlertAudio().catch((error) => {
        showToast(`Could not enable motion alert sound: ${error.message}`);
      });
    } catch (error) {
      showToast(`Could not enable motion alert sound: ${error.message}`);
    }
  }

  const startButton = main.querySelector('[data-action="camera-start"]');
  if (startButton) startButton.disabled = true;
  cameraStatus = "Waiting for camera permission…";
  cameraError = "";
  const status = main.querySelector("#cameraStatus");
  if (status) status.textContent = cameraStatus;
  const requestId = ++cameraStartRequest;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 480 } },
    });
    if (requestId !== cameraStartRequest || !canManageSystem()) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    cameraStream = stream;
    stream.getTracks().forEach((track) => {
      track.addEventListener("ended", () => {
        if (cameraStream !== stream) return;
        stopCamera();
        updateCameraStatus("Camera disconnected.", true);
        void addAudit("Gate entrance camera disconnected", "Disconnected", "pending");
        if (activePage === "Dashboard") renderPage();
      });
    });
    cameraError = "";
    cameraPreviousFrame = undefined;
    cameraMotionFrames = 0;
    cameraLastSampleAt = 0;
    cameraLastAlertAt = 0;
    updateCameraStatus("Camera live · monitoring for motion.");
    renderPage();
    attachCameraPreview();
    cameraFrameId = requestAnimationFrame(analyzeCameraFrame);
    void addAudit("Started gate entrance camera monitoring");
  } catch (error) {
    if (requestId !== cameraStartRequest || !canManageSystem()) return;
    cameraStream = undefined;
    const message = error.name === "NotAllowedError"
      ? "Camera permission was denied. Allow camera access in the browser to continue."
      : `Unable to start camera: ${error.message}`;
    updateCameraStatus(message, true);
    void addAudit("Failed to start gate entrance camera monitoring", "Failed", "pending");
    showToast(message);
    renderPage();
  }
}

async function addAudit(action, result = "Success", kind = "success") {
  const createdAt = new Date().toISOString();
  const entry = {
    id: crypto.randomUUID(),
    createdAt,
    time: new Date(createdAt).toLocaleString("en-US", {
      month: "short",
      day: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }),
    actor: currentUser?.name || "System",
    action,
    result,
    kind,
  };
  audit.unshift(entry);
  audit.splice(1000);
  if (!currentUser) return;
  if (isAdmin()) {
    ownActivityIds.add(entry.id);
    if (ownActivityIds.size > 1000) ownActivityIds.delete(ownActivityIds.values().next().value);
  }
  try {
    const response = await apiRequest("/api/activity", {
      method: "POST",
      body: JSON.stringify({ id: entry.id, action, result, kind }),
    });
    const optimisticIndex = audit.findIndex((item) => item.id === entry.id);
    if (optimisticIndex >= 0) audit.splice(optimisticIndex, 1);
    mergeActivityEntry(response.entry);
  } catch (error) {
    ownActivityIds.delete(entry.id);
    showToast(`Could not save activity: ${error.message}`);
  }
}

function mergeActivityEntry(entry) {
  const index = audit.findIndex((item) => item.id === entry.id);
  if (index < 0) audit.unshift(entry);
  else audit[index] = entry;
  audit.splice(1000);
  if (["Dashboard", "Audit Logs", "Reports", "Guest History"].includes(activePage)) renderPage();
}

function startActivityStream() {
  activityStream?.close();
  activityStreamErrorShown = false;
  activityStream = new EventSource("/api/activity-events");
  activityStream.addEventListener("snapshot", (message) => {
    try {
      const snapshot = JSON.parse(message.data);
      audit.splice(0, audit.length, ...snapshot.activity);
      if (["Dashboard", "Audit Logs", "Reports"].includes(activePage)) renderPage();
    } catch (error) {
      showToast(`Could not read live activity snapshot: ${error.message}`);
    }
  });
  activityStream.addEventListener("activity", (message) => {
    try {
      const entry = JSON.parse(message.data);
      const isOwnActivity = ownActivityIds.delete(entry.id);
      mergeActivityEntry(entry);
      if (isAdmin() && !isOwnActivity) {
        showToast(`Live activity · ${entry.actor}: ${entry.action} · ${entry.result}`);
      }
    } catch (error) {
      showToast(`Could not read live activity update: ${error.message}`);
    }
  });
  activityStream.onopen = () => {
    activityStreamErrorShown = false;
  };
  activityStream.onerror = () => {
    if (activityStreamErrorShown) return;
    activityStreamErrorShown = true;
    showToast("Live activity feed disconnected; reconnecting.");
  };
}

async function publishAlert(type, title, source, roomId = "room-1") {
  const result = await apiRequest("/api/alerts", {
    method: "POST",
    body: JSON.stringify({ type, title, source, roomId }),
  });
  const existingIndex = alerts.findIndex((alert) => alert.id === result.alert.id);
  if (existingIndex < 0) alerts.unshift(result.alert);
  else alerts[existingIndex] = result.alert;
  alerts.splice(100);
  updateAlertCount();
  return result.alert;
}

function updateAlertCount() {
  document.querySelector("#notificationCount").textContent = String(
    alerts.filter((alert) => alert.type !== "success" && !alert.acknowledged).length,
  );
}

function receiveAlertUpdate(event) {
  const index = alerts.findIndex((item) => item.id === event.alert.id);
  if (index < 0) alerts.unshift(event.alert);
  else alerts[index] = event.alert;
  alerts.splice(100);
  updateAlertCount();
  if (["Dashboard", "Audit Logs", "Reports"].includes(activePage)) renderPage();
}

function startAlertStream() {
  alertStream?.close();
  alertStreamErrorShown = false;
  alertStream = new EventSource("/api/alert-events");
  alertStream.addEventListener("snapshot", (message) => {
    try {
      const snapshot = JSON.parse(message.data);
      alerts.splice(0, alerts.length, ...snapshot.alerts);
      updateAlertCount();
      if (["Dashboard", "Audit Logs", "Reports"].includes(activePage)) renderPage();
    } catch (error) {
      showToast(`Could not read live alert snapshot: ${error.message}`);
    }
  });
  alertStream.addEventListener("alert", (message) => {
    try {
      receiveAlertUpdate(JSON.parse(message.data));
    } catch (error) {
      showToast(`Could not read live alert update: ${error.message}`);
    }
  });
  alertStream.onopen = () => {
    alertStreamErrorShown = false;
  };
  alertStream.onerror = () => {
    if (alertStreamErrorShown) return;
    alertStreamErrorShown = true;
    showToast("Live alerts disconnected; reconnecting.");
  };
}

function startDeviceStream() {
  deviceStream?.close();
  deviceStreamErrorShown = false;
  devicePollErrorShown = false;
  deviceStream = new EventSource("/api/device-events");
  deviceStream.addEventListener("snapshot", (message) => {
    try {
      applySharedDeviceState(JSON.parse(message.data));
    } catch (error) {
      showToast(`Could not read Arduino connection status: ${error.message}`);
    }
  });
  deviceStream.addEventListener("device-state", (message) => {
    try {
      applySharedDeviceState(JSON.parse(message.data));
    } catch (error) {
      showToast(`Could not read Arduino status update: ${error.message}`);
    }
  });
  deviceStream.onopen = () => {
    deviceStreamErrorShown = false;
  };
  deviceStream.onerror = () => {
    if (deviceStreamErrorShown) return;
    deviceStreamErrorShown = true;
    showToast("Live Arduino status disconnected; reconnecting.");
  };
  clearInterval(devicePollTimer);
  void refreshDeviceState();
  devicePollTimer = setInterval(() => {
    void refreshDeviceState();
  }, 2000);
}

async function refreshDeviceState() {
  try {
    const { device } = await apiRequest("/api/device-state");
    devicePollErrorShown = false;
    applySharedDeviceState(device);
  } catch (error) {
    if (devicePollErrorShown) return;
    devicePollErrorShown = true;
    showToast(`Could not check Arduino connection: ${error.message}`);
  }
}

function startDeviceBridgeStream() {
  deviceBridgeStream?.close();
  deviceBridgeStreamErrorShown = false;
  deviceBridgeId = "";
  deviceBridgeStream = new EventSource("/api/device-bridge");
  deviceBridgeStream.addEventListener("snapshot", (message) => {
    try {
      const state = JSON.parse(message.data);
      deviceBridgeId = state.bridgeId;
      applySharedDeviceState(state);
      if (serialConnected) {
        void publishDeviceConnection(true)
          .then(() => sendSerialCommand("STATUS"))
          .catch((error) => showToast(`Could not restore shared Arduino connection: ${error.message}`));
      }
    } catch (error) {
      showToast(`Could not initialize Arduino command relay: ${error.message}`);
    }
  });
  deviceBridgeStream.addEventListener("command", (message) => {
    try {
      const request = JSON.parse(message.data);
      const serialCommand = request.serialCommand || toArduinoCommand(request.command);
      void sendSerialCommand(serialCommand).then((sent) => {
        if (!sent) {
          showToast(`Could not relay ${serialCommand} for ${request.actor}.`);
          return;
        }
      }).catch((error) => {
        showToast(`Could not relay Arduino command: ${error.message}`);
      });
    } catch (error) {
      showToast(`Could not read shared Arduino command: ${error.message}`);
    }
  });
  deviceBridgeStream.onopen = () => {
    deviceBridgeStreamErrorShown = false;
  };
  deviceBridgeStream.onerror = () => {
    if (deviceBridgeStreamErrorShown) return;
    deviceBridgeStreamErrorShown = true;
    showToast("Arduino command relay disconnected; reconnecting.");
  };
}

async function refreshSession() {
  const session = await apiRequest("/api/me");
  if (currentUser.roomId !== session.user.roomId || currentUser.role !== session.user.role || currentUser.name !== session.user.name) {
    currentUser = session.user;
    document.body.classList.toggle("is-guest", isGuest());
    csrfToken = session.csrf;
    startUserPolling();
    if (cameraStream && !canManageSystem()) stopCamera();
    if (!allowedPages().includes(activePage)) {
      if (cameraStream) stopCamera();
      setPage("Dashboard");
    } else {
      renderPage();
    }
    showToast("Your account access has been updated.");
  }
}

async function logout() {
  try {
    if (cameraStream) stopCamera();
    if (serialConnected) await disconnectSerial();
    await addAudit(`Signed out · ${currentUser.role}`, "Success");
    alertStream?.close();
    alertStream = undefined;
    activityStream?.close();
    activityStream = undefined;
    presenceStream?.close();
    presenceStream = undefined;
    deviceStream?.close();
    deviceStream = undefined;
    deviceBridgeStream?.close();
    deviceBridgeStream = undefined;
    await apiRequest("/api/logout", { method: "POST", body: "{}" });
    clearInterval(userPollTimer);
    clearInterval(sessionPollTimer);
    clearInterval(scheduleTimer);
    clearInterval(devicePollTimer);
    currentUser = undefined;
    csrfToken = "";
    users = [];
    alerts.length = 0;
    audit.length = 0;
    showAuth("login");
  } catch (error) {
    showToast(`Could not sign out: ${error.message}`);
  }
}

async function onFormSubmit(event) {
  event.preventDefault();
  if (event.target.id === "createUserForm") {
    const form = event.target;
    const payload = Object.fromEntries(new FormData(form));
    try {
      await apiRequest("/api/users", { method: "POST", body: JSON.stringify(payload) });
      addAudit(`Created ${payload.role} account · ${payload.username}`);
      await loadUsers();
      showToast(`Created ${payload.role} account.`);
    } catch (error) {
      showToast(`Could not create account: ${error.message}`);
    }
  } else if (event.target.id === "assignRoomForm") {
    const payload = Object.fromEntries(new FormData(event.target));
    try {
      await apiRequest(`/api/users/${encodeURIComponent(payload.userId)}/room`, {
        method: "PUT",
        body: JSON.stringify({ roomId: payload.roomId || null }),
      });
      addAudit(`Updated guest room assignment · ${roomName(payload.roomId)}`);
      await loadUsers();
      showToast("Guest room assignment updated.");
    } catch (error) {
      showToast(`Could not update room assignment: ${error.message}`);
    }
  }
}

async function onAuthSubmit(event) {
  event.preventDefault();
  const mode = authForm.dataset.mode;
  const payload = Object.fromEntries(new FormData(authForm));
  try {
    await signIn(payload, mode === "setup" ? "/api/setup" : "/api/login");
    if (mode === "setup") showToast("Administrator account created.");
  } catch (error) {
    const message = error.message || "Sign-in failed.";
    document.querySelector("#authError").textContent = message;
    document.querySelector("#authError").hidden = false;
  }
}

function onActionClick(event) {
  const pageLink = event.target.closest("[data-page]");
  if (pageLink) {
    event.preventDefault();
    setPage(pageLink.dataset.page);
    return;
  }

  const control = event.target.closest("[data-action]");
  if (!control) return;

  if (control.dataset.action === "lock" || control.dataset.action === "light") {
    const room = rooms[Number(control.dataset.room)];
    const command = control.dataset.lightCommand;
    void controlRoom(room, control.dataset.action, command);
  } else if (control.dataset.action === "ack") {
    if (!canManageSystem()) {
      showToast("Only staff and administrators can respond to alerts.");
      return;
    }
    const alert = alerts[Number(control.dataset.alert)];
    if (!alert) return;
    void apiRequest(`/api/alerts/${encodeURIComponent(alert.id)}/ack`, { method: "POST", body: "{}" })
      .then(({ alert: updatedAlert }) => {
        const index = alerts.findIndex((item) => item.id === updatedAlert.id);
        if (index >= 0) alerts[index] = updatedAlert;
        addAudit(`Acknowledged alert · ${updatedAlert.title}`, "Resolved", "success");
        renderPage();
        showToast("Alert acknowledged.");
      })
      .catch((error) => showToast(`Could not acknowledge alert: ${error.message}`));
  } else if (control.dataset.action === "refresh") {
    if (serialConnected && serialWriter) {
      void sendSerialCommand("STATUS").then((sent) => {
        if (sent) showToast("Requested current Arduino status.");
      });
    } else if (sharedDeviceConnected) {
      showToast("Live Arduino status updates automatically.");
    } else {
      renderPage();
      showToast("Demo data refreshed.");
    }
  } else if (control.dataset.action === "guest-logout") {
    if (isGuest()) void logout();
    else showToast("Only guest accounts can use this profile action.");
  } else if (control.dataset.action === "export") {
    if (!canManageSystem()) {
      showToast("You do not have permission to export system data.");
      return;
    }
    const rows = [["Timestamp", "User", "Action", "Result"], ...audit.map((entry) => [entry.time, entry.actor, entry.action, entry.result])];
    const csv = rows.map((row) => row.map((field) => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = "smartjenzsecurity-audit.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    void addAudit("Exported audit log");
    showToast("Audit log exported.");
  } else if (control.dataset.action === "camera-start") {
    if (canManageSystem()) void startCamera();
    else showToast("Only staff and administrators can manage gate entrance computer vision.");
  } else if (control.dataset.action === "camera-stop") {
    if (canManageSystem()) {
      stopCamera();
      renderPage();
      void addAudit("Stopped gate entrance camera monitoring");
    } else {
      showToast("Only staff and administrators can manage gate entrance computer vision.");
    }
  } else if (control.dataset.action === "camera-audio") {
    if (!canManageSystem()) {
      showToast("Only staff and administrators can manage gate entrance computer vision.");
      return;
    }
    voiceAlertsEnabled = !voiceAlertsEnabled;
    if (voiceAlertsEnabled) {
      try {
        void prepareCameraAlertAudio().catch((error) => {
          showToast(`Could not enable motion alert sound: ${error.message}`);
        });
      } catch (error) {
        showToast(`Could not enable motion alert sound: ${error.message}`);
      }
    } else {
      window.speechSynthesis?.cancel();
    }
    void addAudit(`Turned camera voice alerts ${voiceAlertsEnabled ? "on" : "off"}`);
    renderPage();
  } else if (control.dataset.action === "delete-user") {
    if (!isAdmin()) {
      showToast("Only administrators can delete accounts.");
      return;
    }
    const deletedUser = users.find((user) => user.id === control.dataset.user);
    void apiRequest(`/api/users/${encodeURIComponent(control.dataset.user)}`, { method: "DELETE" })
      .then(() => addAudit(`Deleted ${deletedUser?.role || "user"} account · ${deletedUser?.username || "unknown"}`))
      .then(loadUsers)
      .then(() => showToast("Account deleted."))
      .catch((error) => showToast(`Could not delete account: ${error.message}`));
  } else if (control.dataset.action === "demo") {
    showToast("This is a local demo; no backend is connected.");
  }
}

function onChange(event) {
  if (event.target.id === "roomFilter") {
    const accessibleRooms = visibleRooms();
    let filtered = accessibleRooms;
    if (event.target.value === "locked") filtered = accessibleRooms.filter((room) => room.lock === "Locked");
    if (event.target.value === "attention") filtered = accessibleRooms.filter((room) => room.lock !== "Locked");
    const tbody = main.querySelector("tbody");
    if (tbody) tbody.innerHTML = roomRows(filtered);
  }
}

function onSwitch(event) {
  const button = event.target.closest('[data-action="switch"]');
  if (!button) return;
  if (button.dataset.setting === "motionDetection" && !canManageSystem()) {
    showToast("Only staff and administrators can manage gate entrance computer vision.");
    return;
  }
  if (!canManageSystem()) {
    showToast("Only staff and administrators can change system settings.");
    return;
  }
  const setting = button.dataset.setting;
  if (!Object.hasOwn(demoSettings, setting)) return;

  const enabled = button.getAttribute("aria-checked") !== "true";
  button.disabled = true;
  void apiRequest("/api/settings", {
    method: "PUT",
    body: JSON.stringify({ [setting]: enabled }),
  }).then(({ settings }) => {
    Object.assign(demoSettings, settings);
    if (setting === "motionDetection") {
      cameraPreviousFrame = undefined;
      cameraMotionFrames = 0;
      updateCameraStatus(enabled ? "Camera live · monitoring for motion." : "Camera live · motion detection paused.");
    }
    void addAudit(`Changed ${button.dataset.setting} setting · ${enabled ? "on" : "off"}`);
    renderPage();
    showToast(`Setting ${enabled ? "enabled" : "disabled"}.`);
  }).catch((error) => {
    button.disabled = false;
    showToast(`Could not save setting: ${error.message}`);
  });
}

document.querySelectorAll("[data-page]").forEach((link) => {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    setPage(link.dataset.page);
  });
});
main.addEventListener("click", onActionClick);
main.addEventListener("change", onChange);
main.addEventListener("click", onSwitch);
main.addEventListener("submit", onFormSubmit);
authForm.addEventListener("submit", onAuthSubmit);
document.querySelector("#logoutButton").addEventListener("click", () => void logout());
document.querySelector(".profile-button").addEventListener("click", () => void logout());
document.querySelector("#menuButton").addEventListener("click", () => {
  document.querySelector("#sidebar").classList.toggle("mobile-open");
});
document.querySelector(".notification-button").addEventListener("click", () => {
  setPage("Audit Logs");
});
document.querySelector(".top-avatar").addEventListener("click", () => {
  setPage(isAdmin() ? "Users and Roles" : "Guest Stays");
});
serialConnectButton.addEventListener("click", () => {
  if (serialConnected) {
    void disconnectSerial();
  } else {
    void connectSerial();
  }
});
navigator.serial?.addEventListener("disconnect", (event) => {
  if (event.target === serialPort && serialConnected) {
    serialConnected = false;
    arduinoReady = false;
    updateConnectionStatus(false, "USB serial disconnected");
    void publishDeviceConnection(false).catch((error) => showToast(`Could not share Arduino disconnect: ${error.message}`));
    serialWriter = null;
    serialPort = null;
    void addAudit("Arduino USB connection lost", "Disconnected", "pending");
    showToast("Arduino USB connection was lost.");
  }
});

void initializeAuthentication();
