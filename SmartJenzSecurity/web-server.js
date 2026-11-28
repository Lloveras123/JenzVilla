const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const mysql = require("mysql2/promise");

const scrypt = promisify(crypto.scrypt);
const root = path.join(__dirname, "web");
const dataDirectory = path.resolve(process.env.SMARTJENZ_DATA_DIR || path.join(__dirname, "data"));
const dataPath = path.join(dataDirectory, "store.json");
const envPath = process.env.SMARTJENZ_ENV_FILE
  || path.join(process.env.LOCALAPPDATA || __dirname, "SmartJenzSecurity", ".env");
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
const databaseName = process.env.SMARTJENZ_DB_NAME || "JenzVilla";
const database = mysql.createPool({
  host: process.env.SMARTJENZ_DB_HOST || "localhost",
  port: Number(process.env.SMARTJENZ_DB_PORT || 3306),
  database: databaseName,
  user: process.env.SMARTJENZ_DB_USER || "smartjenz_app",
  password: process.env.SMARTJENZ_DB_PASSWORD || "",
  ssl: process.env.SMARTJENZ_DB_SSL === "false"
    ? undefined
    : { minVersion: "TLSv1.2", rejectUnauthorized: true },
  waitForConnections: true,
  connectionLimit: 5,
  charset: "utf8mb4",
});
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
]);
const port = Number(process.env.PORT || 4174);
const sessionLifetimeMs = 8 * 60 * 60 * 1000;
const presenceTimeoutMs = 20000;
const sessionCookie = "smartjenz_session";
const sessions = new Map();
const loginAttempts = new Map();
const alertSubscribers = new Set();
const activitySubscribers = new Set();
const presenceSubscribers = new Set();
const deviceSubscribers = new Set();
const deviceBridges = new Map();
const deviceState = { connected: false, ready: false, rooms: {}, ownerBridgeId: "" };
const publishedPresence = new Map();
const roomNames = new Map([["room-1", "Room 1"], ["room-5", "Room 5"], ["room-karaoke", "Karaoke Room"]]);
const roomChannels = new Map([["1", "room-1"], ["5", "room-5"], ["3", "room-karaoke"]]);
const defaultSettings = {
  eveningSchedule: true,
  nightSchedule: true,
  motionDetection: true,
  forcedEntry: true,
};
let setupInProgress = false;
let store;

function readLegacyStore() {
  if (!fs.existsSync(dataPath)) return { users: [], alerts: [], activity: [], settings: defaultSettings };
  const legacyStore = JSON.parse(fs.readFileSync(dataPath, "utf8"));
  if (!legacyStore || !Array.isArray(legacyStore.users) || !Array.isArray(legacyStore.alerts)) {
    throw new Error(`Invalid account data in ${dataPath}`);
  }
  return {
    users: legacyStore.users.map((user) => ({
      ...user,
      roomId: user.roomId === "room-2" ? "room-5" : user.roomId,
    })),
    alerts: legacyStore.alerts.map((alert) => ({
      ...alert,
      roomId: alert.roomId === "room-2" ? "room-5" : roomNames.has(alert.roomId) ? alert.roomId : "room-1",
    })),
    activity: Array.isArray(legacyStore.activity) ? legacyStore.activity : [],
    settings: { ...defaultSettings, ...(legacyStore.settings || {}) },
  };
}

async function saveStore(nextStore) {
  const connection = await database.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query("DELETE FROM alerts");
    await connection.query("DELETE FROM activity");
    await connection.query("DELETE FROM users");
    await connection.query("DELETE FROM settings");

    for (const user of nextStore.users) {
      await connection.execute(
        `INSERT INTO users (id, username, name, role, room_id, password_salt, password_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [user.id, user.username, user.name, user.role, user.roomId, user.salt, user.passwordHash],
      );
    }
    for (const alert of nextStore.alerts) {
      await connection.execute(
        `INSERT INTO alerts
         (id, type, title, room_id, detail, display_time, acknowledged, acknowledged_by, acknowledged_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          alert.id, alert.type, alert.title, alert.roomId, alert.detail, alert.time,
          alert.acknowledged, alert.acknowledgedBy || null, alert.acknowledgedAt || null, alert.createdAt,
        ],
      );
    }
    for (const entry of nextStore.activity) {
      await connection.execute(
        `INSERT INTO activity (id, created_at, display_time, actor, action, result, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [entry.id, entry.createdAt, entry.time, entry.actor, entry.action, entry.result, entry.kind],
      );
    }
    for (const [key, value] of Object.entries(nextStore.settings)) {
      await connection.execute(
        "INSERT INTO settings (setting_key, setting_value) VALUES (?, ?)",
        [key, value],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function initializeStore() {
  await database.query("SELECT 1");
  const [[userCount]] = await database.query("SELECT COUNT(*) AS count FROM users");
  const [[alertCount]] = await database.query("SELECT COUNT(*) AS count FROM alerts");
  const [[activityCount]] = await database.query("SELECT COUNT(*) AS count FROM activity");
  if (Number(userCount.count) === 0 && Number(alertCount.count) === 0 && Number(activityCount.count) === 0) {
    const legacyStore = readLegacyStore();
    await saveStore(legacyStore);
    console.log(`Imported legacy JSON data from ${dataPath} into ${databaseName}.`);
  }

  const [userRows] = await database.query(
    "SELECT id, username, name, role, room_id AS roomId, password_salt AS salt, password_hash AS passwordHash FROM users",
  );
  const [alertRows] = await database.query(
    `SELECT id, type, title, room_id AS roomId, detail, display_time AS time, acknowledged,
            acknowledged_by AS acknowledgedBy, acknowledged_at AS acknowledgedAt, created_at AS createdAt
     FROM alerts ORDER BY created_at DESC`,
  );
  const [activityRows] = await database.query(
    `SELECT id, created_at AS createdAt, display_time AS time, actor, action, result, kind
     FROM activity ORDER BY created_at DESC`,
  );
  const [settingRows] = await database.query("SELECT setting_key, setting_value FROM settings");
  store = {
    users: userRows.map((user) => ({ ...user, roomId: user.roomId || null })),
    alerts: alertRows.map((alert) => ({
      ...alert,
      acknowledged: Boolean(alert.acknowledged),
      acknowledgedBy: alert.acknowledgedBy || undefined,
      acknowledgedAt: alert.acknowledgedAt || undefined,
    })),
    activity: activityRows,
    settings: {
      ...defaultSettings,
      ...Object.fromEntries(settingRows.map(({ setting_key: key, setting_value: value }) => [key, Boolean(value)])),
    },
  };
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(JSON.stringify(value));
}

function publishAlertEvent(event) {
  const message = `event: alert\ndata: ${JSON.stringify(event)}\n\n`;
  for (const subscriber of alertSubscribers) {
    try {
      subscriber.response.write(message);
    } catch (error) {
      console.error(`Unable to send live alert update: ${error.message}`);
      subscriber.response.end();
      alertSubscribers.delete(subscriber);
    }
  }
}

function publishActivityEvent(entry) {
  const message = `event: activity\ndata: ${JSON.stringify(entry)}\n\n`;
  for (const subscriber of activitySubscribers) {
    try {
      subscriber.response.write(message);
    } catch (error) {
      console.error(`Unable to send live activity update: ${error.message}`);
      subscriber.response.end();
      activitySubscribers.delete(subscriber);
    }
  }
}

function getUserPresence(userId, now = Date.now()) {
  let lastActiveAt = 0;
  for (const session of sessions.values()) {
    if (session.userId === userId && session.expiresAt > now) {
      lastActiveAt = Math.max(lastActiveAt, session.lastSeenAt);
    }
  }
  return { active: lastActiveAt > 0 && now - lastActiveAt < presenceTimeoutMs };
}

function publishPresenceChanges() {
  const now = Date.now();
  const currentPresence = new Map(store.users.map((user) => [user.id, getUserPresence(user.id, now).active]));
  const changes = [];

  for (const [userId, active] of currentPresence) {
    if (publishedPresence.get(userId) !== active) changes.push({ userId, active });
  }
  for (const userId of publishedPresence.keys()) {
    if (!currentPresence.has(userId)) changes.push({ userId, active: false, removed: true });
  }

  publishedPresence.clear();
  for (const [userId, active] of currentPresence) publishedPresence.set(userId, active);

  for (const change of changes) {
    const message = `event: presence\ndata: ${JSON.stringify(change)}\n\n`;
    for (const subscriber of presenceSubscribers) {
      try {
        subscriber.response.write(message);
      } catch (error) {
        console.error(`Unable to send live presence update: ${error.message}`);
        subscriber.response.end();
        presenceSubscribers.delete(subscriber);
      }
    }
  }
}

function publicDeviceState() {
  return { connected: deviceState.connected, ready: deviceState.ready, rooms: deviceState.rooms };
}

function publishDeviceState() {
  const message = `event: device-state\ndata: ${JSON.stringify(publicDeviceState())}\n\n`;
  for (const subscriber of deviceSubscribers) {
    try {
      subscriber.response.write(message);
    } catch (error) {
      console.error(`Unable to send live Arduino state: ${error.message}`);
      subscriber.response.end();
      deviceSubscribers.delete(subscriber);
    }
  }
}

function subscribeToDeviceEvents(request, response, session) {
  const subscriber = { response, session };
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  response.write(`event: snapshot\ndata: ${JSON.stringify(publicDeviceState())}\n\n`);
  deviceSubscribers.add(subscriber);

  const keepAlive = setInterval(() => {
    if (session.expiresAt <= Date.now() || !sessions.has(readCookie(request, sessionCookie))) {
      clearInterval(keepAlive);
      deviceSubscribers.delete(subscriber);
      response.end();
      return;
    }
    response.write(": keep-alive\n\n");
  }, 25000);

  response.on("close", () => {
    clearInterval(keepAlive);
    deviceSubscribers.delete(subscriber);
  });
}

function subscribeToDeviceBridge(request, response, session) {
  const token = readCookie(request, sessionCookie);
  const bridgeId = crypto.randomUUID();
  const subscriber = { response, session, token, bridgeId };
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  deviceBridges.set(bridgeId, subscriber);
  response.write(`event: snapshot\ndata: ${JSON.stringify({ ...publicDeviceState(), bridgeId })}\n\n`);

  const keepAlive = setInterval(() => {
    if (session.expiresAt <= Date.now() || !sessions.has(token)) {
      clearInterval(keepAlive);
      if (deviceBridges.get(bridgeId) === subscriber) deviceBridges.delete(bridgeId);
      if (deviceState.ownerBridgeId === bridgeId) {
        deviceState.connected = false;
        deviceState.ready = false;
        deviceState.rooms = {};
        deviceState.ownerBridgeId = "";
        publishDeviceState();
      }
      response.end();
      return;
    }
    response.write(": keep-alive\n\n");
  }, 25000);

  response.on("close", () => {
    clearInterval(keepAlive);
    if (deviceBridges.get(bridgeId) === subscriber) deviceBridges.delete(bridgeId);
    if (deviceState.ownerBridgeId === bridgeId) {
      deviceState.connected = false;
      deviceState.ready = false;
      deviceState.rooms = {};
      deviceState.ownerBridgeId = "";
      publishDeviceState();
    }
  });
}

function subscribeToAlertEvents(request, response, session) {
  const subscriber = { response, session };
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  response.write(`event: snapshot\ndata: ${JSON.stringify({ alerts: store.alerts })}\n\n`);
  alertSubscribers.add(subscriber);

  const keepAlive = setInterval(() => {
    if (session.expiresAt <= Date.now() || !sessions.has(readCookie(request, sessionCookie))) {
      clearInterval(keepAlive);
      alertSubscribers.delete(subscriber);
      response.end();
      return;
    }
    response.write(": keep-alive\n\n");
  }, 25000);

  response.on("close", () => {
    clearInterval(keepAlive);
    alertSubscribers.delete(subscriber);
  });
}

function subscribeToActivityEvents(request, response, session) {
  const subscriber = { response, session };
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  response.write(`event: snapshot\ndata: ${JSON.stringify({ activity: store.activity })}\n\n`);
  activitySubscribers.add(subscriber);

  const keepAlive = setInterval(() => {
    if (session.expiresAt <= Date.now() || !sessions.has(readCookie(request, sessionCookie))) {
      clearInterval(keepAlive);
      activitySubscribers.delete(subscriber);
      response.end();
      return;
    }
    response.write(": keep-alive\n\n");
  }, 25000);

  response.on("close", () => {
    clearInterval(keepAlive);
    activitySubscribers.delete(subscriber);
  });
}

function subscribeToPresenceEvents(request, response, session) {
  const subscriber = { response, session };
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  response.write(`event: snapshot\ndata: ${JSON.stringify({
    users: store.users.map((user) => ({ userId: user.id, ...getUserPresence(user.id) })),
  })}\n\n`);
  presenceSubscribers.add(subscriber);

  const keepAlive = setInterval(() => {
    if (session.expiresAt <= Date.now() || !sessions.has(readCookie(request, sessionCookie))) {
      clearInterval(keepAlive);
      presenceSubscribers.delete(subscriber);
      response.end();
      return;
    }
    response.write(": keep-alive\n\n");
  }, 25000);

  response.on("close", () => {
    clearInterval(keepAlive);
    presenceSubscribers.delete(subscriber);
  });
}

function isHttpsRequest(request) {
  if (!request) return false;
  const forwardedProto = String(request.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return forwardedProto === "https" || Boolean(request.socket && request.socket.encrypted);
}

function setSessionCookie(response, token, maxAge = Math.floor(sessionLifetimeMs / 1000), secure = false) {
  const secureAttr = secure ? "; Secure" : "";
  response.setHeader("Set-Cookie", `${sessionCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureAttr}`);
}

function clearSessionCookie(response, secure = false) {
  setSessionCookie(response, "", 0, secure);
}

function readCookie(request, name) {
  const cookie = request.headers.cookie || "";
  const match = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return match ? match.slice(name.length + 1) : "";
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    roomId: user.roomId,
  };
}

function createSession(user, response, secure = false) {
  for (const [token, session] of sessions) {
    if (session.expiresAt <= Date.now()) sessions.delete(token);
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const csrf = crypto.randomBytes(24).toString("base64url");
  sessions.set(token, { userId: user.id, csrf, expiresAt: Date.now() + sessionLifetimeMs, lastSeenAt: Date.now() });
  setSessionCookie(response, token, Math.floor(sessionLifetimeMs / 1000), secure);
  publishPresenceChanges();
  return csrf;
}

function authenticatedUser(request) {
  const token = readCookie(request, sessionCookie);
  const session = sessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    throw new ApiError(401, "Please sign in to continue.");
  }
  const user = store.users.find((item) => item.id === session.userId);
  if (!user) {
    sessions.delete(token);
    throw new ApiError(401, "Please sign in to continue.");
  }
  session.lastSeenAt = Date.now();
  publishPresenceChanges();
  return { user, session };
}

function requireRole(user, roles) {
  if (!roles.includes(user.role)) throw new ApiError(403, "You do not have permission to do that.");
}

function requireCsrf(request, session) {
  const supplied = request.headers["x-csrf-token"];
  if (!supplied || supplied !== session.csrf) throw new ApiError(403, "Your session expired. Please sign in again.");
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    if (!String(request.headers["content-type"] || "").toLowerCase().startsWith("application/json")) {
      reject(new ApiError(415, "Send request data as JSON."));
      return;
    }

    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 16 * 1024) {
        reject(new ApiError(413, "Request is too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        const value = JSON.parse(body);
        if (!value || Array.isArray(value) || typeof value !== "object") {
          reject(new ApiError(400, "Invalid request data."));
          return;
        }
        resolve(value);
      } catch {
        reject(new ApiError(400, "Invalid JSON request data."));
      }
    });
    request.on("error", reject);
  });
}

function validateCredentials(body) {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (name.length < 1 || name.length > 60) throw new ApiError(400, "Name must be between 1 and 60 characters.");
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) throw new ApiError(400, "Username must be 3–30 letters, numbers, dots, underscores, or hyphens.");
  if (password.length < 12 || password.length > 128) throw new ApiError(400, "Password must be between 12 and 128 characters.");
  return { name, username, password };
}

async function createUser(body, role) {
  const credentials = validateCredentials(body);
  const roomId = body.roomId === undefined || body.roomId === null || body.roomId === "" ? null : body.roomId;
  if (role === "guest" && roomId && !roomNames.has(roomId)) {
    throw new ApiError(400, "Select a valid room.");
  }
  if (store.users.some((user) => user.username === credentials.username)) {
    throw new ApiError(409, "That username is already in use.");
  }
  if (role === "guest" && roomId && store.users.some((user) => user.role === "guest" && user.roomId === roomId)) {
    throw new ApiError(409, `${roomNames.get(roomId)} is already assigned to another guest.`);
  }
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(credentials.password, salt, 64);
  const user = {
    id: crypto.randomUUID(),
    username: credentials.username,
    name: credentials.name,
    role,
    roomId: role === "guest" ? roomId : null,
    salt: salt.toString("hex"),
    passwordHash: hash.toString("hex"),
  };
  const nextStore = { ...store, users: [...store.users, user] };
  await saveStore(nextStore);
  store = nextStore;
  publishPresenceChanges();
  return user;
}

function getLoginAttempt(ip) {
  const now = Date.now();
  const attempt = loginAttempts.get(ip);
  if (!attempt || now - attempt.startedAt > 5 * 60 * 1000) {
    const freshAttempt = { startedAt: now, count: 0 };
    loginAttempts.set(ip, freshAttempt);
    return freshAttempt;
  }
  return attempt;
}

async function addAlert(body, user) {
  const allowedTypes = ["critical", "warning", "success"];
  if (!allowedTypes.includes(body.type)) throw new ApiError(400, "Select a valid alert type.");
  const type = body.type;
  const title = typeof body.title === "string" ? body.title.trim().slice(0, 100) : "";
  if (body.source !== undefined && typeof body.source !== "string") throw new ApiError(400, "Alert source must be text.");
  const source = typeof body.source === "string" ? body.source.trim().slice(0, 40) : "system";
  if (source === "Gate entrance camera" && !["admin", "staff"].includes(user.role)) {
    throw new ApiError(403, "Only staff and administrators can manage gate entrance computer vision.");
  }
  const roomId = body.roomId === undefined ? "room-1" : body.roomId;
  if (!roomNames.has(roomId)) throw new ApiError(400, "Select a valid room.");
  if (!title) throw new ApiError(400, "Alert title is required.");
  if (!source) throw new ApiError(400, "Alert source is required.");
  const alert = {
    id: crypto.randomUUID(),
    type,
    title,
    roomId,
    detail: `${roomNames.get(roomId)} · ${source} · ${user.name}`,
    time: new Date().toLocaleTimeString(),
    acknowledged: false,
    createdAt: new Date().toISOString(),
  };
  const nextStore = { ...store, alerts: [alert, ...store.alerts].slice(0, 100) };
  await saveStore(nextStore);
  store = nextStore;
  publishAlertEvent({ type: "created", alert });
  return alert;
}

async function addActivity(body, user) {
  const id = body.id === undefined ? crypto.randomUUID() : body.id;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new ApiError(400, "Activity ID must be a valid UUID.");
  }
  const action = typeof body.action === "string" ? body.action.trim().slice(0, 160) : "";
  const result = typeof body.result === "string" ? body.result.trim().slice(0, 40) : "Success";
  const kind = body.kind === undefined ? "success" : body.kind;
  if (!action) throw new ApiError(400, "Activity description is required.");
  if (!["success", "alert", "pending"].includes(kind)) throw new ApiError(400, "Select a valid activity type.");
  if (!result) throw new ApiError(400, "Activity result is required.");
  const createdAt = new Date().toISOString();
  const entry = {
    id,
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
    actor: user.name,
    action,
    result,
    kind,
  };
  const nextStore = { ...store, activity: [entry, ...store.activity].slice(0, 1000) };
  await saveStore(nextStore);
  store = nextStore;
  publishActivityEvent(entry);
  return entry;
}

async function handleApi(request, response, pathname) {
  if (pathname === "/api/session" && request.method === "GET") {
    const token = readCookie(request, sessionCookie);
    const session = sessions.get(token);
    const user = session && session.expiresAt > Date.now()
      ? store.users.find((item) => item.id === session.userId)
      : undefined;
    if (!user && token) sessions.delete(token);
    sendJson(response, 200, {
      initialized: store.users.some((item) => item.role === "admin"),
      user: user ? publicUser(user) : null,
      csrf: user ? session.csrf : "",
    });
    return;
  }

  if (pathname === "/api/status" && request.method === "GET") {
    sendJson(response, 200, { initialized: store.users.some((user) => user.role === "admin") });
    return;
  }

  if (pathname === "/api/setup" && request.method === "POST") {
    if (setupInProgress || store.users.some((user) => user.role === "admin")) {
      throw new ApiError(409, "Initial setup has already been completed.");
    }
    setupInProgress = true;
    try {
      const body = await readJson(request);
      const user = await createUser(body, "admin");
      const csrf = createSession(user, response, isHttpsRequest(request));
      sendJson(response, 201, { user: publicUser(user), csrf });
    } finally {
      setupInProgress = false;
    }
    return;
  }

  if (pathname === "/api/login" && request.method === "POST") {
    const ip = request.socket.remoteAddress || "unknown";
    const attempt = getLoginAttempt(ip);
    if (attempt.count >= 5) throw new ApiError(429, "Too many sign-in attempts. Wait five minutes and try again.");
    const body = await readJson(request);
    const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const role = typeof body.role === "string" ? body.role : "";
    if (!["admin", "staff", "guest"].includes(role)) throw new ApiError(400, "Select a valid role.");
    const user = store.users.find((item) => item.username === username);
    const salt = user ? Buffer.from(user.salt, "hex") : Buffer.alloc(16);
    const expectedHash = user ? Buffer.from(user.passwordHash, "hex") : Buffer.alloc(64);
    const suppliedHash = await scrypt(password, salt, 64);
    attempt.count += 1;
    if (!user || !crypto.timingSafeEqual(suppliedHash, expectedHash) || user.role !== role) {
      throw new ApiError(401, "Username or password is incorrect.");
    }
    loginAttempts.delete(ip);
    const csrf = createSession(user, response, isHttpsRequest(request));
    sendJson(response, 200, { user: publicUser(user), csrf });
    return;
  }

  const { user, session } = authenticatedUser(request);
  if (pathname !== "/api/status" && request.method !== "GET") requireCsrf(request, session);

  if (pathname === "/api/me" && request.method === "GET") {
    sendJson(response, 200, { user: publicUser(user), csrf: session.csrf });
    return;
  }

  if (pathname === "/api/alert-events" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    subscribeToAlertEvents(request, response, session);
    return;
  }

  if (pathname === "/api/activity-events" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    subscribeToActivityEvents(request, response, session);
    return;
  }

  if (pathname === "/api/presence-events" && request.method === "GET") {
    requireRole(user, ["admin"]);
    subscribeToPresenceEvents(request, response, session);
    return;
  }

  if (pathname === "/api/device-events" && request.method === "GET") {
    subscribeToDeviceEvents(request, response, session);
    return;
  }

  if (pathname === "/api/device-state" && request.method === "GET") {
    sendJson(response, 200, { device: publicDeviceState() });
    return;
  }

  if (pathname === "/api/device-bridge" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    subscribeToDeviceBridge(request, response, session);
    return;
  }

  if (pathname === "/api/device-connection" && request.method === "POST") {
    requireRole(user, ["admin", "staff"]);
    const body = await readJson(request);
    if (typeof body.connected !== "boolean") throw new ApiError(400, "Provide a valid Arduino connection state.");
    const token = readCookie(request, sessionCookie);
    if (body.connected) {
      const bridge = deviceBridges.get(body.bridgeId);
      if (!bridge || bridge.token !== token) throw new ApiError(409, "The device bridge is not ready.");
      deviceState.connected = true;
      deviceState.ready = false;
      deviceState.rooms = {};
      deviceState.ownerBridgeId = body.bridgeId;
    } else if (deviceState.ownerBridgeId === body.bridgeId) {
      deviceState.connected = false;
      deviceState.ready = false;
      deviceState.rooms = {};
      deviceState.ownerBridgeId = "";
    }
    publishDeviceState();
    sendJson(response, 200, { device: publicDeviceState() });
    return;
  }

  if (pathname === "/api/device-status" && request.method === "POST") {
    requireRole(user, ["admin", "staff"]);
    const body = await readJson(request);
    const token = readCookie(request, sessionCookie);
    const bridge = deviceBridges.get(body.bridgeId);
    if (!deviceState.connected || deviceState.ownerBridgeId !== body.bridgeId
      || !bridge || bridge.token !== token) {
      throw new ApiError(409, "This dashboard does not own the active Arduino connection.");
    }
    if (!roomNames.has(body.roomId)
      || !["locked", "unlocked"].includes(body.lock)
      || !["on", "off"].includes(body.light)) {
      throw new ApiError(400, "Provide valid Arduino room status.");
    }
    deviceState.rooms[body.roomId] = {
      lock: body.lock,
      light: body.light,
    };
    deviceState.ready = true;
    publishDeviceState();
    sendJson(response, 200, { device: publicDeviceState() });
    return;
  }

  if (pathname === "/api/device-commands" && request.method === "POST") {
    const body = await readJson(request);
    const command = typeof body.command === "string" ? body.command : "";
    const match = command.match(/^ROOM (\d+) (LOCK|UNLOCK|LIGHT ON|LIGHT OFF)$/);
    if (!match) throw new ApiError(400, "Select a valid room command.");
    const roomId = roomChannels.get(match[1]);
    if (!roomId) throw new ApiError(400, "Select a valid room command.");
    if (user.role === "guest" && user.roomId !== roomId) {
      throw new ApiError(403, "You can only control your assigned room.");
    }
    if (!deviceState.connected || !deviceState.ownerBridgeId) {
      throw new ApiError(503, "No admin or staff dashboard is connected to the Arduino.");
    }
    if (!deviceState.ready) throw new ApiError(503, "Arduino is connected but has not reported its ready status yet.");
    const bridge = deviceBridges.get(deviceState.ownerBridgeId);
    if (!bridge) {
      deviceState.connected = false;
      deviceState.ready = false;
      deviceState.rooms = {};
      deviceState.ownerBridgeId = "";
      publishDeviceState();
      throw new ApiError(503, "The active Arduino bridge is unavailable.");
    }
    try {
      const serialCommand = match[1] === "1" ? match[2] : command;
      bridge.response.write(`event: command\ndata: ${JSON.stringify({
        id: crypto.randomUUID(),
        command: serialCommand,
        requestedCommand: command,
        serialCommand,
        actor: user.name,
      })}\n\n`);
    } catch (error) {
      console.error(`Unable to route Arduino command: ${error.message}`);
      deviceState.connected = false;
      deviceState.ready = false;
      deviceState.rooms = {};
      deviceState.ownerBridgeId = "";
      publishDeviceState();
      throw new ApiError(503, "The active Arduino bridge is unavailable.");
    }
    sendJson(response, 202, { queued: true });
    return;
  }

  if (pathname === "/api/logout" && request.method === "POST") {
    sessions.delete(readCookie(request, sessionCookie));
    publishPresenceChanges();
    clearSessionCookie(response, isHttpsRequest(request));
    sendJson(response, 200, { ok: true });
    return;
  }

  if (pathname === "/api/settings" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    sendJson(response, 200, { settings: store.settings });
    return;
  }

  if (pathname === "/api/settings" && request.method === "PUT") {
    requireRole(user, ["admin", "staff"]);
    const body = await readJson(request);
    const allowedKeys = Object.keys(defaultSettings);
    const entries = Object.entries(body);
    if (!entries.length || entries.some(([key, value]) => !allowedKeys.includes(key) || typeof value !== "boolean")) {
      throw new ApiError(400, "Provide valid boolean settings.");
    }
    if (!["admin", "staff"].includes(user.role) && Object.hasOwn(body, "motionDetection")) {
      throw new ApiError(403, "Only staff and administrators can manage gate entrance computer vision.");
    }
    const nextStore = { ...store, settings: { ...store.settings, ...body } };
    await saveStore(nextStore);
    store = nextStore;
    sendJson(response, 200, { settings: store.settings });
    return;
  }

  if (pathname === "/api/activity" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    sendJson(response, 200, { activity: store.activity });
    return;
  }

  if (pathname === "/api/activity" && request.method === "POST") {
    const entry = await addActivity(await readJson(request), user);
    sendJson(response, 201, { entry });
    return;
  }

  if (pathname === "/api/users" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    sendJson(response, 200, {
      users: store.users.map((item) => ({
        ...publicUser(item),
        ...(user.role === "admin" ? getUserPresence(item.id) : {}),
      })),
    });
    return;
  }

  if (pathname === "/api/users" && request.method === "POST") {
    requireRole(user, ["admin"]);
    const body = await readJson(request);
    if (!["admin", "staff", "guest"].includes(body.role)) throw new ApiError(400, "Select a valid role.");
    const created = await createUser(body, body.role);
    sendJson(response, 201, { user: publicUser(created) });
    return;
  }

  const roomAssignment = pathname.match(/^\/api\/users\/([0-9a-f-]+)\/room$/);
  if (roomAssignment && request.method === "PUT") {
    requireRole(user, ["admin", "staff"]);
    const target = store.users.find((item) => item.id === roomAssignment[1]);
    if (!target || target.role !== "guest") throw new ApiError(404, "Guest account not found.");
    const body = await readJson(request);
    if (body.roomId !== null && !roomNames.has(body.roomId)) throw new ApiError(400, "Select a valid room.");
    if (body.roomId && store.users.some((item) => item.id !== target.id && item.role === "guest" && item.roomId === body.roomId)) {
      throw new ApiError(409, `${roomNames.get(body.roomId)} is already assigned to another guest.`);
    }
    const updatedUser = { ...target, roomId: body.roomId };
    const nextStore = { ...store, users: store.users.map((item) => item.id === target.id ? updatedUser : item) };
    await saveStore(nextStore);
    store = nextStore;
    sendJson(response, 200, { user: publicUser(updatedUser) });
    return;
  }

  const userRemoval = pathname.match(/^\/api\/users\/([0-9a-f-]+)$/);
  if (userRemoval && request.method === "DELETE") {
    requireRole(user, ["admin"]);
    const index = store.users.findIndex((item) => item.id === userRemoval[1]);
    if (index < 0) throw new ApiError(404, "User not found.");
    if (store.users[index].id === user.id) throw new ApiError(400, "You cannot delete your own account.");
    if (store.users[index].role === "admin" && store.users.filter((item) => item.role === "admin").length <= 1) {
      throw new ApiError(400, "The last administrator account cannot be deleted.");
    }
    const nextStore = { ...store, users: store.users.filter((item) => item.id !== userRemoval[1]) };
    await saveStore(nextStore);
    store = nextStore;
    publishPresenceChanges();
    sendJson(response, 200, { ok: true });
    return;
  }

  if (pathname === "/api/alerts" && request.method === "GET") {
    requireRole(user, ["admin", "staff"]);
    sendJson(response, 200, { alerts: store.alerts });
    return;
  }

  if (pathname === "/api/alerts" && request.method === "POST") {
    requireRole(user, ["admin", "staff"]);
    const alert = await addAlert(await readJson(request), user);
    sendJson(response, 201, { alert });
    return;
  }

  const alertAcknowledgement = pathname.match(/^\/api\/alerts\/([0-9a-f-]+)\/ack$/);
  if (alertAcknowledgement && request.method === "POST") {
    requireRole(user, ["admin", "staff"]);
    const alert = store.alerts.find((item) => item.id === alertAcknowledgement[1]);
    if (!alert) throw new ApiError(404, "Alert not found.");
    const acknowledgedAlert = {
      ...alert,
      acknowledged: true,
      acknowledgedBy: user.name,
      acknowledgedAt: new Date().toISOString(),
    };
    const nextStore = { ...store, alerts: store.alerts.map((item) => item.id === alert.id ? acknowledgedAlert : item) };
    await saveStore(nextStore);
    store = nextStore;
    publishAlertEvent({ type: "updated", alert: acknowledgedAlert });
    sendJson(response, 200, { alert: acknowledgedAlert });
    return;
  }

  throw new ApiError(404, "API route not found.");
}

const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, "http://127.0.0.1").pathname;
  if (pathname.startsWith("/api/")) {
    try {
      await handleApi(request, response, pathname);
    } catch (error) {
      if (error instanceof ApiError) {
        sendJson(response, error.status, { error: error.message });
      } else {
        console.error(`API request failed: ${error.message}`);
        sendJson(response, 500, { error: "The request could not be completed." });
      }
    }
    return;
  }

  const file = files.get(pathname);
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    response.end("Method not allowed");
    return;
  }
  if (!file) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  fs.readFile(path.join(root, file[0]), (error, contents) => {
    if (error) {
      console.error(`Unable to read ${file[0]}: ${error.message}`);
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Unable to load dashboard");
      return;
    }

    response.writeHead(200, {
      "Content-Type": file[1],
      "Content-Length": contents.length,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      "Permissions-Policy": "camera=(self)",
    });
    response.end(request.method === "HEAD" ? undefined : contents);
  });
});

initializeStore().then(() => {
  const presenceTimer = setInterval(() => {
    const now = Date.now();
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(token);
    }
    publishPresenceChanges();
  }, 1000);
  presenceTimer.unref();
  server.listen(port, "0.0.0.0", () => {
    console.log(`SmartJenzSecurity: http://127.0.0.1:${port}`);
    console.log(`Same-network devices can open http://<this-computer-ip>:${port}`);
    console.log(`Accounts, alerts, activity, and settings are stored in the ${databaseName} database.`);
    console.log("Webcam video stays in the browser.");
  });
}).catch((error) => {
  console.error(`Unable to initialize the JenzVilla database. Check the schema, connection settings, and database account: ${error.message}`);
  database.end().finally(() => {
    process.exitCode = 1;
  });
});