require("dotenv").config({ path: process.env.DOTENV_CONFIG_PATH || ".env" });
const express = require("express");
const session = require("express-session");
const FileStore = require("session-file-store")(session);
const PgSessionStore = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const { createDatabase } = require("./database");
const { createPostgresAgentRunStore } = require("./agent-run-store");
const { createEmailSender } = require("./email-service");
const { PostgresRateLimitStore } = require("./postgres-rate-limit-store");
const {
  AGENTS, approveRun, canRetryRun, cancelRun, createRun, getAnyRun, listAllRuns,
  listRuns, rejectRun, retryRun, runAgentTeam
} = require("./agent-team");
const { startAgentWorker } = require("./agent-worker");
const { getConnectionStatus, listRepositoryFiles } = require("./github-integration");
const { buildOverpassQuery, normalizeOverpassElements, parseMapBounds, parseViewportBounds } = require("./map-location-service");
const { parseRouteCoordinate, parseRouteProfiles, normalizeOsrmResponse } = require("./map-routing-service");
const { defaults: defaultAppSettings, choices: appSettingChoices } = require("./settings-schema");
const { createGalleryStorage, MAX_UPLOAD_BYTES } = require("./gallery-storage");
const { createAIOrchestrator } = require("./ai-orchestrator");

const app = express();
const galleryStorage = createGalleryStorage();
const galleryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 12, fieldSize: 2000 }
});
const appVersion = require("./package.json").version;
const isProduction = process.env.NODE_ENV === "production";
const mapTileUrl = process.env.MAP_TILE_URL || "https://tile.openstreetmap.de/{z}/{x}/{y}.png";
const mapTileOrigin = (() => {
  try {
    const template = mapTileUrl.replace(/\{[^}]+\}/g, "0");
    const url = new URL(template);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw new Error("MAP_TILE_URL must be an HTTPS URL template without credentials, query parameters or fragments.");
  }
})();
const mapTileAttribution = process.env.MAP_TILE_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>';
const routingApiUrl = process.env.ROUTING_API_URL || (isProduction ? "" : "https://router.project-osrm.org");
const routeProfiles = parseRouteProfiles(process.env.ROUTING_PROFILES || "driving=driving");
const geocoderSearchUrl = process.env.GEOCODER_SEARCH_URL || "";
const sessionSecret = process.env.SESSION_SECRET;

if (!sessionSecret || sessionSecret.length < 32) {
  throw new Error("Set SESSION_SECRET to a random secret of at least 32 characters.");
}
if (isProduction) app.set("trust proxy", 1);

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
fs.mkdirSync(dataDir, { recursive: true });
const agentRunFilePath = path.join(dataDir, "agent-runs.json");
const configuredAdminUserIds = new Set((process.env.ADMIN_USER_IDS || "")
  .split(",").map(value => Number(value.trim())).filter(id => Number.isSafeInteger(id) && id > 0));
const dbStore = createDatabase({ dataDir, adminUserIds: [...configuredAdminUserIds], production: isProduction });
const { pool: dbPool, ready: dbReady, get: dbGet, all: dbAll, run: dbRun } = dbStore;
const aiOrchestrator = createAIOrchestrator({ db: dbStore });
const agentRunStore = dbPool ? createPostgresAgentRunStore(dbPool) : null;
const emailSender = createEmailSender();
const sessionStore = dbPool
  ? new PgSessionStore({ pool: dbPool, tableName: "wise_sessions", ttl: 60 * 60 * 24, createTableIfMissing: false })
  : new FileStore({ path: dataDir, ttl: 60 * 60 * 24, logFn: () => { } });
const sessionStoreQueues = new Map();
if (!dbPool) {
  for (const method of ["get", "set", "touch", "destroy"]) {
    const original = sessionStore[method].bind(sessionStore);
    sessionStore[method] = (sessionId, ...args) => {
      const callback = args.pop();
      const previous = sessionStoreQueues.get(sessionId) || Promise.resolve();
      const next = previous.catch(() => {}).then(() => new Promise(resolve => {
        try {
          original(sessionId, ...args, (...result) => {
            try { callback?.(...result); }
            finally { resolve(); }
          });
        } catch (error) {
          try { callback?.(error); }
          finally { resolve(); }
        }
      }));
      sessionStoreQueues.set(sessionId, next);
      const release = () => { if (sessionStoreQueues.get(sessionId) === next) sessionStoreQueues.delete(sessionId); };
      next.then(release, release);
    };
  }
}

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      "img-src": ["'self'", "data:", mapTileOrigin, "https://server.arcgisonline.com", "https://upload.wikimedia.org", "https://thumb.wikimedia.org", ...(galleryStorage.publicOrigin ? [galleryStorage.publicOrigin] : [])],
      "connect-src": ["'self'", mapTileOrigin, "https://server.arcgisonline.com"],
      "worker-src": ["'self'", "blob:"]
    }
  }
}));
app.use(express.json({ limit: "512kb" }));

app.use(session({
  name: "wise.sid",
  secret: sessionSecret,
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    maxAge: 1000 * 60 * 60 * 24,
    path: "/"
  }
}));

function regenerateSession(req) {
  return new Promise((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
}
function saveSession(req) {
  return new Promise((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
}
function isValidEmail(value) {
  return typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
function hashAccountToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}
async function issueAccountToken(userId, purpose, targetEmail, lifetimeMs, cooldownMs = 60000) {
  const now = Date.now();
  const recent = await dbGet("SELECT token_hash FROM account_tokens WHERE user_id = ? AND purpose = ? AND target_email = ? AND created_at_ms > ?", [userId, purpose, targetEmail, now - cooldownMs]);
  if (recent) return null;
  await dbRun("DELETE FROM account_tokens WHERE user_id = ? AND purpose = ?", [userId, purpose]);
  const token = crypto.randomBytes(32).toString("base64url");
  await dbRun("INSERT INTO account_tokens (token_hash, user_id, purpose, target_email, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)", [
    hashAccountToken(token), userId, purpose, targetEmail, now + lifetimeMs, now
  ]);
  return token;
}
async function sendVerificationEmail(user, purpose = "email_verification") {
  const address = purpose === "email_change" ? user.pendingEmail : user.email;
  if (!emailSender.isConfigured()) throw new Error("Email delivery is not configured on this server.");
  const token = await issueAccountToken(user.id, purpose, address, 24 * 60 * 60 * 1000);
  if (!token) return false;
  try {
    await emailSender.sendVerification(address, token);
    return true;
  } catch (error) {
    await dbRun("DELETE FROM account_tokens WHERE token_hash = ?", [hashAccountToken(token)]).catch(() => {});
    throw error;
  }
}
async function sendPasswordResetEmail(user) {
  if (!emailSender.isConfigured()) throw new Error("Email delivery is not configured on this server.");
  const token = await issueAccountToken(user.id, "password_reset", user.email, 30 * 60 * 1000);
  if (!token) return false;
  try {
    await emailSender.sendPasswordReset(user.email, token);
    return true;
  } catch (error) {
    await dbRun("DELETE FROM account_tokens WHERE token_hash = ?", [hashAccountToken(token)]).catch(() => {});
    throw error;
  }
}
async function consumeAccountToken(rawToken, purpose) {
  if (typeof rawToken !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) return null;
  const result = await dbRun(`DELETE FROM account_tokens
    WHERE token_hash = ? AND purpose = ? AND expires_at_ms > ? RETURNING user_id, target_email`, [
    hashAccountToken(rawToken), purpose, Date.now()
  ]);
  const row = result.rows?.[0];
  return row ? { userId: Number(row.user_id), targetEmail: row.target_email } : null;
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function requireCsrf(req, res, next) {
  if (!safeEqual(req.get("X-CSRF-Token"), req.session.csrfToken)) {
    return res.status(403).json({ error: "Security token expired. Refresh and try again." });
  }
  next();
}
function requireLogin(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: "Please sign in first." });
  dbGet("SELECT id, name, email, role, status, email_verified_at AS emailVerifiedAt, pending_email AS pendingEmail, created_at AS createdAt FROM users WHERE id = ?", [req.session.userId])
    .then(async user => {
      if (!user || user.status !== "active") {
        sessionActivityCache.delete(req.sessionID);
        req.session.destroy(error => {
          if (error) console.error("Inactive session cleanup error:", error.message);
        });
        return res.status(user ? 403 : 401).json({ error: user ? "This account is inactive." : "Account not found. Please sign in again." });
      }
      if (!user.emailVerifiedAt) {
        try { await sendVerificationEmail(user); }
        catch (error) { console.error("Email verification delivery error:", error.message); }
        sessionActivityCache.delete(req.sessionID);
        req.session.destroy(error => {
          if (error) console.error("Unverified session cleanup error:", error.message);
        });
        return res.status(403).json({
          code: "email_verification_required",
          error: "Verify your email address before continuing. We sent a confirmation link if delivery is available."
        });
      }
      req.authUser = user;
      await recordActiveSession(req, user.id);
      next();
    })
    .catch(error => {
      console.error("Active session tracking error:", error.message);
      res.status(500).json({ error: "Could not verify your signed-in session." });
    });
}
function requireAdmin(req, res, next) {
  if (req.authUser?.role !== "admin") return res.status(403).json({ error: "Administrator access is required." });
  next();
}
function requireAdminPage(req, res, next) {
  if (req.authUser?.role !== "admin") {
    return res.status(403).send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Access denied | WSE Adventures</title><link rel="stylesheet" href="/platform.css"></head><body><main class="platform-shell"><section class="platform-card"><p class="platform-eyebrow">ACCOUNT ACCESS</p><h1 class="platform-title">Administrator access required</h1><p class="platform-lead">This area is only available to authorized WSE Adventures administrators.</p><p><a class="platform-button" href="/dashboard">Return to your dashboard</a></p></section></main></body></html>`);
  }
  next();
}
function requirePageLogin(req, res, next) {
  if (!req.session.userId) return res.redirect(`/login.html?next=${encodeURIComponent(req.path)}`);
  requireLogin(req, res, next);
}
function createCsrfToken(req) {
  req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  return req.session.csrfToken;
}
function cleanUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    ...(user.profileImage ? { profileImage: user.profileImage } : {}),
    ...(user.role ? { role: user.role } : {}),
    ...(user.status ? { status: user.status } : {}),
    ...(Object.hasOwn(user, "emailVerifiedAt") ? { emailVerified: Boolean(user.emailVerifiedAt) } : {}),
    ...(user.pendingEmail ? { pendingEmail: user.pendingEmail } : {}),
    ...(user.createdAt ? { createdAt: user.createdAt } : {})
  };
}

const notificationCategories = new Set(["security", "account", "agents", "admin", "system", "general"]);

async function createNotification({ userId, category, title, message, href = null }) {
  if (!Number.isInteger(Number(userId)) || !notificationCategories.has(category)
    || typeof title !== "string" || !title.trim() || title.length > 120
    || typeof message !== "string" || !message.trim() || message.length > 500) {
    throw new Error("Notification data is invalid.");
  }
  const safeHref = typeof href === "string" && href.startsWith("/") && !href.startsWith("//")
    && !href.includes("\\") && !/[\u0000-\u001f\u007f]/.test(href) ? href.slice(0, 300) : null;
  await dbRun(
    "INSERT INTO notifications (user_id, category, title, message, href) VALUES (?, ?, ?, ?, ?)",
    [Number(userId), category, title.trim(), message.trim(), safeHref]
  );
}

async function recordActivity({ userId = null, actorUserId = null, eventType, status = "success", description }) {
  await dbRun(
    "INSERT INTO activity_events (user_id, actor_user_id, event_type, status, description) VALUES (?, ?, ?, ?, ?)",
    [userId, actorUserId, eventType, status, description]
  );
}

async function readAgentRuns() {
  if (agentRunStore) return agentRunStore.listAllRuns();
  if (!fs.existsSync(agentRunFilePath)) return [];
  const runs = JSON.parse(fs.readFileSync(agentRunFilePath, "utf8"));
  if (!Array.isArray(runs)) throw new Error("Agent activity storage is invalid.");
  return runs;
}

async function agentNotificationsEnabled(userId) {
  try {
    const settings = await getAppSettings(userId);
    return settings.notifications.agentNotifications !== false;
  } catch (error) {
    console.error("Agent notification preference lookup failed:", error.message);
    return false;
  }
}

async function createAgentNotification(userId, notification) {
  if (await agentNotificationsEnabled(userId)) {
    await createNotification({ userId, category: "agents", ...notification });
  }
}

async function notifyAgentAdmins(notification) {
  const admins = await dbAll("SELECT id FROM users WHERE role = 'admin' AND status = 'active'");
  await Promise.all(admins.map(admin => createAgentNotification(admin.id, notification)));
}

async function notifyAgentRunStarted(run) {
  if (!run?.userId) return;
  await recordActivity({
    userId: run.userId, actorUserId: run.approvedBy || run.userId,
    eventType: "agent.run.started", description: "An AI agent task started processing."
  });
  await createAgentNotification(run.userId, {
    title: "Agent task started",
    message: "Your approved agent task is now being processed.",
    href: "/agents"
  });
}

async function notifyAgentRun(run, completed = false) {
  if (!run?.userId) return;
  if (!completed) {
    await recordActivity({
      userId: run.userId, actorUserId: run.userId, eventType: "agent.run.created",
      description: "An AI agent task was created."
    });
    await createAgentNotification(run.userId, {
      title: run.status === "awaiting_approval" ? "Approval requested" : "Agent task queued",
      message: run.status === "awaiting_approval" ? "Review and approve your agent task to begin." : "Your agent task has been queued.",
      href: "/agents"
    });
    if (run.status === "awaiting_approval") {
      await notifyAgentAdmins({
        title: "Agent approval requested",
        message: "A user submitted an agent task for approval.",
        href: "/admin/agents"
      });
    }
    return;
  }
  const failed = run.status === "failed" || run.status === "completed_with_errors";
  await recordActivity({
    userId: run.userId, actorUserId: run.approvedBy || run.userId,
    eventType: failed ? "agent.run.failed" : "agent.run.completed",
    status: run.status === "failed" ? "error" : failed ? "warning" : "success",
    description: failed ? "An AI agent run finished with provider errors." : "An AI agent run completed."
  });
  await createAgentNotification(run.userId, {
    title: failed ? "Agent run needs attention" : "Agent run completed",
    message: failed ? `${run.results.filter(result => result.failed).length} agent(s) could not complete. Review the task for details.` : "Your agent task has finished.",
    href: "/agents"
  });
  if (failed) {
    await notifyAgentAdmins({
      title: "Agent run failed",
      message: "An agent task encountered provider or execution errors. Review the control center.",
      href: "/admin/agents"
    });
  }
}

function redactAgentText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{12,})\b/g, "[redacted]")
    .replace(/\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret)\s*[:=]\s*(['"]?)[^\s,;'"`]+/gi, "$1=[redacted]");
}

const DEFAULT_ENABLED_AGENTS = AGENTS.map(agent => agent.id);
const sessionActivityCache = new Map();
const allowedTimeZones = new Set([
  "UTC", "Atlantic/Reykjavik", "Europe/London", "Europe/Paris",
  "America/New_York", "America/Los_Angeles", "Asia/Tokyo", "Australia/Sydney"
]);
const allowedThemes = new Set(["light", "dark", "system"]);
const allowedAccents = new Set(["sage", "terracotta", "ocean", "plum"]);
const allowedFontSizes = new Set(["compact", "standard", "large"]);
const allowedDateFormats = new Set(["iso", "dmy", "mdy"]);
const allowedTimeFormats = new Set(["12h", "24h"]);
const allowedAgentProviders = new Set(["hybrid", "openai", "huggingface"]);

async function getPreferences(userId) {
  let preferences = await dbGet("SELECT * FROM user_preferences WHERE user_id = ?", [userId]);
  if (!preferences) {
    await dbRun("INSERT INTO user_preferences (user_id, enabled_agents) VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING", [userId, JSON.stringify(DEFAULT_ENABLED_AGENTS)]);
    preferences = await dbGet("SELECT * FROM user_preferences WHERE user_id = ?", [userId]);
  }
  let enabledAgents = DEFAULT_ENABLED_AGENTS;
  try {
    const parsed = JSON.parse(preferences.enabled_agents);
    if (Array.isArray(parsed)) {
      const selected = DEFAULT_ENABLED_AGENTS.filter(id => parsed.includes(id));
      if (selected.length) enabledAgents = selected;
    }
  } catch { /* Migrate malformed legacy preference values to defaults in memory. */ }
  return {
    theme: preferences.theme,
    accent: preferences.accent,
    fontSize: preferences.font_size,
    timeZone: preferences.time_zone,
    dateFormat: preferences.date_format,
    timeFormat: preferences.time_format,
    provider: preferences.provider || "hybrid",
    enabledAgents,
    approvalRequired: Boolean(preferences.approval_required)
  };
}

function mergeAppSettings(current, patch) {
  const next = structuredClone(current);
  for (const [section, values] of Object.entries(patch)) {
    for (const [key, value] of Object.entries(values)) next[section][key] = value;
  }
  return next;
}

function validateAppSettingsPatch(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || !Object.keys(input).length) {
    return "Settings must be a non-empty object.";
  }
  for (const [section, values] of Object.entries(input)) {
    if (!Object.hasOwn(defaultAppSettings, section) || !values || typeof values !== "object" || Array.isArray(values)) {
      return "Choose a supported settings category.";
    }
    for (const [key, value] of Object.entries(values)) {
      if (!Object.hasOwn(defaultAppSettings[section], key)) return "Choose a supported setting.";
      const pathKey = `${section}.${key}`;
      const allowed = appSettingChoices[pathKey];
      if (allowed && (typeof value !== "string" || !allowed.includes(value))) return `Choose a supported value for ${key}.`;
      if (typeof defaultAppSettings[section][key] === "boolean" && typeof value !== "boolean") return `${key} must be on or off.`;
      if (typeof defaultAppSettings[section][key] === "number"
        && (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100)) {
        return `${key} must be between 0 and 100.`;
      }
      if (typeof defaultAppSettings[section][key] === "string" && !allowed
        && (typeof value !== "string" || value.length > (key === "favorites" ? 4000 : key.endsWith("Location") || key === "customPlaces" ? 2000 : 200))) {
        return `${key} must be valid text within the allowed length.`;
      }
    }
  }
  return null;
}

async function getAppSettings(userId) {
  const row = await dbGet("SELECT settings_json AS settingsJson FROM user_app_settings WHERE user_id = ?", [userId]);
  if (!row) {
    const settings = structuredClone(defaultAppSettings);
    const legacy = await getPreferences(userId);
    settings.appearance.theme = legacy.theme;
    settings.appearance.accent = legacy.accent;
    settings.appearance.fontSize = legacy.fontSize;
    settings.appearance.timeZone = legacy.timeZone;
    settings.appearance.dateFormat = legacy.dateFormat;
    settings.appearance.timeFormat = legacy.timeFormat;
    return settings;
  }
  let stored;
  try {
    stored = JSON.parse(row.settingsJson);
  } catch {
    throw new Error("Saved settings could not be read.");
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error("Saved settings have an invalid format.");
  const merged = structuredClone(defaultAppSettings);
  for (const [section, values] of Object.entries(stored)) {
    if (!Object.hasOwn(merged, section) || !values || typeof values !== "object" || Array.isArray(values)) continue;
    for (const [key, value] of Object.entries(values)) {
      if (Object.hasOwn(merged[section], key) && !validateAppSettingsPatch({ [section]: { [key]: value } })) merged[section][key] = value;
    }
  }
  return merged;
}

async function recordActiveSession(req, userId, force = false) {
  const lastRecorded = sessionActivityCache.get(req.sessionID) || 0;
  if (!force && Date.now() - lastRecorded < 5 * 60 * 1000) return;
  await dbRun(`INSERT INTO active_sessions (session_id, user_id, user_agent)
    VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET user_id = excluded.user_id, last_active = CURRENT_TIMESTAMP,
    user_agent = CASE WHEN active_sessions.user_agent = '' THEN excluded.user_agent ELSE active_sessions.user_agent END`,
  [req.sessionID, userId, String(req.get("User-Agent") || "").slice(0, 200)]);
  sessionActivityCache.set(req.sessionID, Date.now());
}

function listStoredSessionFiles() {
  return new Promise((resolve, reject) => sessionStore.list((error, files) => error ? reject(error) : resolve(files)));
}

function readStoredSession(sessionId) {
  return new Promise(resolve => sessionStore.get(sessionId, (error, value) => resolve(error ? null : value)));
}

async function discoverUserSessions(userId) {
  if (dbPool) return;
  const files = await listStoredSessionFiles();
  const extension = sessionStore.options.fileExtension;
  for (const file of files) {
    const sessionId = file.endsWith(extension) ? file.slice(0, -extension.length) : file;
    const stored = await readStoredSession(sessionId);
    if (!stored || stored.userId !== userId) continue;
    const activeAt = Number.isFinite(stored.__lastAccess) ? new Date(stored.__lastAccess).toISOString().replace("T", " ").slice(0, 19) : new Date().toISOString().replace("T", " ").slice(0, 19);
    await dbRun(`INSERT INTO active_sessions
      (session_id, user_id, created_at, last_active, user_agent)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING`, [sessionId, userId, activeAt, activeAt, "Existing signed-in session"]);
  }
}

function destroyStoredSession(sessionId) {
  return new Promise((resolve, reject) => sessionStore.destroy(sessionId, error => {
    if (error) return reject(error);
    sessionActivityCache.delete(sessionId);
    resolve();
  }));
}

async function removeUserAgentRuns(userId) {
  if (agentRunStore) return agentRunStore.removeUserRuns(userId);
  if (!fs.existsSync(agentRunFilePath)) return;
  const runs = JSON.parse(fs.readFileSync(agentRunFilePath, "utf8"));
  if (!Array.isArray(runs)) throw new Error("Agent activity storage is invalid.");
  const remaining = runs.filter(run => run.userId !== userId);
  if (remaining.length === runs.length) return;
  const temporaryPath = agentRunFilePath + ".settings-tmp";
  fs.writeFileSync(temporaryPath, JSON.stringify(remaining, null, 2), { mode: 0o600 });
  fs.renameSync(temporaryPath, agentRunFilePath);
}

function validateProfileImage(value) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 360000) return undefined;
  const match = value.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) return undefined;
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > 256 * 1024) return undefined;
  const isPng = match[1] === "png" && bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isJpeg = match[1] === "jpeg" && bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const isWebp = match[1] === "webp" && bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  return isPng || isJpeg || isWebp ? value : undefined;
}

function createRateLimiter(prefix, options) {
  return rateLimit({
    ...options,
    ...(dbPool ? { store: new PostgresRateLimitStore(dbPool, prefix) } : {})
  });
}

const agentLimiter = createRateLimiter("agent", {
  windowMs: 10 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many agent requests. Please wait before trying again." }
});

const agentControlLimiter = createRateLimiter("agent-control", {
  windowMs: 10 * 60 * 1000,
  limit: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many agent control requests. Please wait before trying again." }
});

function createAuthLimiter(prefix) {
  return createRateLimiter(`auth-${prefix}`, {
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many attempts. Please wait 15 minutes and try again." }
  });
}
const authRegistrationLimiter = createAuthLimiter("registration");
const authVerificationLimiter = createAuthLimiter("verification");
const authPasswordLimiter = createAuthLimiter("password");
const authLoginLimiter = createAuthLimiter("login");
const authDeletionLimiter = createAuthLimiter("deletion");

const accountRecoveryLimiter = createRateLimiter("account-recovery", {
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many account email requests. Please wait before trying again." }
});

// Serve only public site files. Database, source and environment files are never static assets.
const publicFiles = {
  "/": "index.html",
  "/index.html": "index.html",
  "/favicon.ico": "favicon.svg",
  "/favicon.svg": "favicon.svg",
  "/site.webmanifest": "site.webmanifest",
  "/brand.css": "brand.css",
  "/assets/brand/wse-adventures-primary.svg": "assets/brand/wse-adventures-primary.svg",
  "/assets/brand/wse-adventures-light.svg": "assets/brand/wse-adventures-light.svg",
  "/assets/brand/wse-adventures-dark.svg": "assets/brand/wse-adventures-dark.svg",
  "/assets/brand/wse-adventures-secondary.svg": "assets/brand/wse-adventures-secondary.svg",
  "/assets/brand/app-icon.svg": "assets/brand/app-icon.svg",
  "/assets/brand/app-icon-maskable.svg": "assets/brand/app-icon-maskable.svg",
  "/assets/brand/favicon.svg": "assets/brand/favicon.svg",
  "/assets/brand/app-icon-192.png": "assets/brand/app-icon-192.png",
  "/assets/brand/app-icon-512.png": "assets/brand/app-icon-512.png",
  "/assets/brand/app-icon-maskable-512.png": "assets/brand/app-icon-maskable-512.png",
  "/assets/brand/apple-touch-icon.png": "assets/brand/apple-touch-icon.png",
  "/styles.css": "styles.css",
  "/script.js": "script.js",
  "/preferences.js": "preferences.js",
  "/destinations.js": "destinations.js",
  "/discovery.js": "discovery.js",
  "/discovery.css": "discovery.css",
  "/gallery.js": "gallery.js",
  "/gallery-preview.js": "gallery-preview.js",
  "/destination-gallery.js": "destination-gallery.js",
  "/gallery-admin.js": "gallery-admin.js",
  "/gallery.css": "gallery.css",
  "/saved.js": "saved.js",
  "/settings.css": "settings.css",
  "/settings.js": "settings.js",
  "/settings-schema.js": "settings-schema.js",
  "/platform.css": "platform.css",
  "/dashboard.js": "dashboard.js",
  "/admin-dashboard.js": "admin-dashboard.js",
  "/agent-control.js": "agent-control.js",
  "/notifications-center.js": "notifications-center.js",
  "/notifications-widget.js": "notifications-widget.js",
  "/map-ui.js": "map-ui.js",
  "/map-app.js": "map-app.js",
  "/map-admin.js": "map-admin.js",
  "/map.css": "map.css",
  "/places.css": "places.css",
  "/places.js": "places.js",
  "/location.css": "location.css",
  "/location.js": "location.js",
  "/maplibre-loader.mjs": "maplibre-loader.mjs",
  "/locations.json": "locations.json",
  "/seasonal-campaigns.json": "seasonal-campaigns.json",
  "/login.html": "login.html",
  "/email-confirmation.html": "email-confirmation.html",
  "/password-reset.html": "password-reset.html",
  "/auth.css": "auth.css",
  "/auth.js": "auth.js",
  "/email-confirmation.js": "email-confirmation.js",
  "/password-recovery.js": "password-recovery.js",
  "/safe-redirect.js": "safe-redirect.js",
  "/agents.css": "agents.css",
  "/agents.js": "agents.js"
};
const vendorFiles = {
  "/vendor/leaflet.css": ["leaflet", "dist/leaflet.css"],
  "/vendor/leaflet.js": ["leaflet", "dist/leaflet.js"],
  "/vendor/markercluster.css": ["leaflet.markercluster", "dist/MarkerCluster.css"],
  "/vendor/markercluster-default.css": ["leaflet.markercluster", "dist/MarkerCluster.Default.css"],
  "/vendor/markercluster.js": ["leaflet.markercluster", "dist/leaflet.markercluster.js"],
  "/vendor/maplibre-gl.css": ["maplibre-gl", "dist/maplibre-gl.css"],
  "/vendor/maplibre-gl.mjs": ["maplibre-gl", "dist/maplibre-gl.mjs"],
  "/vendor/maplibre-gl-worker.mjs": ["maplibre-gl", "dist/maplibre-gl-worker.mjs"]
};
for (const [route, [packageName, file]] of Object.entries(vendorFiles)) {
  app.get(route, (req, res) => res.sendFile(file, {
    root: path.join(__dirname, "node_modules", packageName)
  }));
}
app.get("/agents", requireLogin, (req, res) => res.sendFile("agents.html", { root: __dirname }));
app.get("/map", (req, res) => res.sendFile("map.html", { root: __dirname }));
app.get("/dashboard", requirePageLogin, (req, res) => res.sendFile("dashboard.html", { root: __dirname }));
app.get("/notifications", requirePageLogin, (req, res) => res.sendFile("notifications.html", { root: __dirname }));
app.get("/admin", requirePageLogin, requireAdminPage, (req, res) => res.sendFile("admin.html", { root: __dirname }));
app.get("/admin/agents", requirePageLogin, requireAdminPage, (req, res) => res.sendFile("agent-control.html", { root: __dirname }));
app.get("/admin/map-locations", requirePageLogin, requireAdminPage, (req, res) => res.sendFile("map-admin.html", { root: __dirname }));
app.get("/admin/galleries", requirePageLogin, requireAdminPage, (req, res) => res.sendFile("gallery-admin.html", { root: __dirname }));
app.get("/settings", (req, res) => {
  if (!req.session.userId) return res.redirect("/login.html?next=%2Fsettings");
  res.sendFile("settings.html", { root: __dirname });
});
app.get("/gallery", (req, res) => res.sendFile("gallery.html", { root: __dirname }));
app.get("/saved", (req, res) => res.sendFile("saved.html", { root: __dirname }));
app.get("/places", (req, res) => res.sendFile("places.html", { root: __dirname }));
app.get("/places/:locationId", (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) return res.status(404).send("Place not found.");
  res.sendFile("location.html", { root: __dirname });
});

for (const [route, file] of Object.entries(publicFiles)) {
  app.get(route, (req, res) => {
    if (["/email-confirmation.html", "/password-reset.html"].includes(route)) {
      res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    }
    res.sendFile(file, { root: __dirname });
  });
}

const mapDataLimiter = createRateLimiter("map-data", {
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Map data is being requested too often. Please wait and try again." }
});

const reviewLimiter = createRateLimiter("review", {
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many review updates. Please wait before trying again." }
});

const nearbyLocationsCache = new Map();
const osmPlaceCache = new Map();
const mapSearchCache = new Map();
const geocoderCache = new Map();
const weatherCache = new Map();
const photoSearchCache = new Map();
const gallerySuggestionCache = new Map();
let commonsApiQueue = Promise.resolve();
let lastCommonsApiRequestAt = 0;
const locationIdPattern = /^(?:geonames-\d+|osm-(?:node|way|relation)-\d+|wse-[0-9a-f-]{36})$/;
const overpassUrl = process.env.OVERPASS_API_URL || "https://overpass-api.de/api/interpreter";
const mapCatalog = JSON.parse(fs.readFileSync(path.join(__dirname, "locations.json"), "utf8"));
const mapCategories = new Set(["attractions", "beaches", "hotels", "restaurants", "historical", "nature", "museums", "shopping", "entertainment", "transport", "events"]);
let lastGeocoderRequestAt = 0;
let geocoderQueue = Promise.resolve();

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === "string") : [];
  } catch { return []; }
}

function mapLocationFromRow(row, includeImage = false) {
  return {
    id: row.id,
    name: row.name,
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    category: row.category,
    address: row.address || "",
    description: row.description || "",
    image: includeImage ? row.imageData || null : null,
    hasImage: Boolean(row.hasImage || row.imageData),
    website: row.website || "",
    openingHours: row.openingHours || "",
    price: row.price || "",
    region: row.region || "",
    country: row.country || "",
    countryCode: row.countryCode || "",
    city: row.city || "",
    continent: row.continent || "",
    sourceUrl: row.sourceUrl || "",
    sourceReference: row.sourceReference || "",
    createdAt: row.createdAt || "",
    tags: parseJsonArray(row.tagsJson),
    amenities: parseJsonArray(row.amenitiesJson),
    accessibility: parseJsonArray(row.accessibilityJson),
    featured: Boolean(row.featured),
    seasonal: Boolean(row.seasonal),
    active: row.isActive === undefined ? true : Boolean(row.isActive),
    source: row.sourceReference ? "Wikidata" : "WSE Adventures"
  };
}

function galleryPhotoFromRow(row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    photographer: row.photographer || "",
    sourceName: row.sourceName,
    sourceUrl: row.sourceUrl,
    license: row.license,
    licenseUrl: row.licenseUrl || "",
    category: row.category || "",
    imageUrl: row.imageUrl,
    thumbnailUrl: row.thumbnailUrl,
    width: Number(row.imageWidth),
    height: Number(row.imageHeight),
    featured: Boolean(row.isFeatured),
    order: Number(row.displayOrder),
    status: row.reviewStatus,
    uploadedAt: row.uploadedAt
  };
}

function displayPhotoFromRow(row) {
  return {
    imageUrl: row.imageUrl,
    thumbnailUrl: row.thumbnailUrl,
    title: row.title,
    description: row.description || "",
    photographer: row.photographer || "",
    sourceName: row.sourceName || "Wikimedia Commons",
    sourceUrl: row.sourceUrl,
    license: row.license,
    licenseUrl: row.licenseUrl,
    distanceMeters: Number(row.distanceMeters || 0),
    matchType: row.matchType || "name-match"
  };
}

async function getGalleryDestination(locationId) {
  const catalogPlace = mapCatalog.find(place => place.id === locationId);
  if (catalogPlace) return catalogPlace;
  if (locationId.startsWith("wse-")) {
    const row = await dbGet(`SELECT id, name, latitude, longitude, category, address, description,
      region, country, country_code AS countryCode, city, continent, source_url AS sourceUrl,
      source_ref AS sourceReference, created_at AS createdAt, is_active AS isActive
      FROM map_locations WHERE id = ?`, [locationId]);
    return row && row.isActive ? mapLocationFromRow(row) : null;
  }
  const cached = osmPlaceCache.get(locationId);
  return cached && cached.expiresAt > Date.now() ? cached.place : null;
}

function stripCommonsMarkup(value, maximum = 500) {
  return String(value || "").replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim().slice(0, maximum);
}

function safeHttpsUrl(value, allowedHosts) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      && (!allowedHosts || allowedHosts.includes(url.hostname)) ? url.href : "";
  } catch {
    return "";
  }
}

function distanceMeters(latitudeA, longitudeA, latitudeB, longitudeB) {
  const radians = value => value * Math.PI / 180;
  const latitudeDelta = radians(latitudeB - latitudeA);
  const longitudeDelta = radians(longitudeB - longitudeA);
  const term = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(radians(latitudeA)) * Math.cos(radians(latitudeB)) * Math.sin(longitudeDelta / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(term), Math.sqrt(1 - term));
}

async function fetchCommonsApi(params) {
  const request = commonsApiQueue.catch(() => {}).then(async () => {
    const wait = Math.max(0, 1000 - (Date.now() - lastCommonsApiRequestAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    lastCommonsApiRequestAt = Date.now();
    return requestCommonsApi(params);
  });
  commonsApiQueue = request.then(() => undefined, () => undefined);
  return request;
}

async function requestCommonsApi(params) {
  const requestParams = new URLSearchParams(params);
  requestParams.set("maxlag", "5");
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(`https://commons.wikimedia.org/w/api.php?${requestParams}`, {
        headers: { "User-Agent": "WSE-Adventures/1.0 (licensed destination photography)" },
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) {
        if (attempt < 2 && [429, 500, 502, 503, 504].includes(response.status)) {
          const retryAfterHeader = response.headers.get("retry-after");
          const retryAfterSeconds = Number(retryAfterHeader);
          const retryAfterDate = Date.parse(retryAfterHeader || "");
          const retryAfter = Number.isFinite(retryAfterSeconds) && retryAfterHeader
            ? retryAfterSeconds * 1000
            : Number.isFinite(retryAfterDate) ? Math.max(0, retryAfterDate - Date.now()) : 0;
          const delay = response.status === 429 && retryAfter > 0
            ? retryAfter : response.status === 429 ? 5000 * (attempt + 1) : 1000 * (attempt + 1);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        throw new Error(`Wikimedia Commons returned HTTP ${response.status}.`);
      }
      const payload = await response.json();
      const apiError = payload.error;
      if (apiError) {
        const code = String(apiError.code || "");
        if (attempt < 2 && ["maxlag", "readonly", "ratelimited", "cirrussearch-too-busy-error"].includes(code)) {
          await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1)));
          continue;
        }
        throw new Error(`Wikimedia Commons API error: ${apiError.info || code}.`);
      }
      return payload;
    } catch (error) {
      lastError = error;
      if (attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  throw lastError || new Error("Wikimedia Commons photo lookup failed.");
}

async function commonsPhotosFromPages(place, sourcePages, geodataByPageId = new Map()) {
  const pageIds = sourcePages.map(page => Number(page.pageid)).filter(Number.isSafeInteger);
  if (!pageIds.length) return [];
  const imageParams = new URLSearchParams({
    action: "query",
    format: "json",
    pageids: pageIds.join("|"),
    prop: "imageinfo",
    iiprop: "url|extmetadata|size|sha1",
    iiurlwidth: "1600"
  });
  const imagePayload = await fetchCommonsApi(imageParams);
  return Object.values(imagePayload.query?.pages || {}).flatMap(page => {
    const info = page.imageinfo?.[0];
    if (!info) return [];
    const metadata = info.extmetadata || {};
    const geodata = geodataByPageId.get(Number(page.pageid));
    const latitude = geodata ? Number(geodata.lat) : place.latitude;
    const longitude = geodata ? Number(geodata.lon) : place.longitude;
    const imageUrl = safeHttpsUrl(info.url, ["upload.wikimedia.org"]);
    const thumbnailUrl = safeHttpsUrl(info.thumburl, ["thumb.wikimedia.org", "upload.wikimedia.org"]);
    const sourceUrl = safeHttpsUrl(info.descriptionurl, ["commons.wikimedia.org"]);
    const licenseUrl = safeHttpsUrl(metadata.LicenseUrl?.value);
    const license = stripCommonsMarkup(metadata.LicenseShortName?.value, 100);
    const width = Number(info.width);
    const height = Number(info.height);
    const distance = geodata ? distanceMeters(place.latitude, place.longitude, latitude, longitude) : 0;
    if (!Number.isSafeInteger(Number(page.pageid)) || !imageUrl || !thumbnailUrl || !sourceUrl
      || !Number.isFinite(latitude) || !Number.isFinite(longitude) || distance > 10000
      || !license || !licenseUrl || width < 640 || height < 360 || !info.sha1) return [];
    return [{
      pageId: Number(page.pageid),
      title: stripCommonsMarkup(String(page.title || "").replace(/^File:/, ""), 240),
      description: stripCommonsMarkup(metadata.ImageDescription?.value, 500),
      photographer: stripCommonsMarkup(metadata.Artist?.value, 240),
      sourceName: "Wikimedia Commons",
      sourceUrl,
      license,
      licenseUrl,
      imageUrl,
      thumbnailUrl,
      width,
      height,
      latitude,
      longitude,
      distanceMeters: Math.round(distance),
      imageHash: info.sha1
    }];
  });
}

async function fetchCommonsNameCandidates(place) {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    list: "search",
    srsearch: `filetype:bitmap "${place.name}"`,
    srnamespace: "6",
    srlimit: "50"
  });
  const search = await fetchCommonsApi(params);
  const namedPhotos = await commonsPhotosFromPages(place, search.query?.search || []);
  return namedPhotos.filter(photo => photoMatchesPlace(photo, place));
}

async function fetchCommonsCandidates(place, requiredPhotos = 5) {
  const cached = gallerySuggestionCache.get(place.id);
  const result = cached && cached.expiresAt > Date.now()
    ? { ...cached, photos: [...cached.photos] }
    : { photos: [], nameSearchComplete: false, geosearchComplete: false };
  let lookupError;
  if (!result.geosearchComplete) {
    try {
      const params = new URLSearchParams({
        action: "query",
        format: "json",
        list: "geosearch",
        gscoord: `${place.latitude}|${place.longitude}`,
        gsradius: "10000",
        gsnamespace: "6",
        gslimit: "50"
      });
      const search = await fetchCommonsApi(params);
      const geosearch = search.query?.geosearch || [];
      const geodataByPageId = new Map(geosearch.map(page => [Number(page.pageid), page]));
      const nearbyPhotos = await commonsPhotosFromPages(place, geosearch, geodataByPageId);
      result.photos.push(...nearbyPhotos);
      result.geosearchComplete = true;
      lookupError = null;
    } catch (error) {
      lookupError = error;
      result.geosearchComplete = false;
      console.warn("Commons geosearch error:", error.message);
    }
  }
  if (requiredPhotos >= 20 && !result.nameSearchComplete) {
    try {
      const namedPhotos = await fetchCommonsNameCandidates(place);
      result.photos = [...namedPhotos, ...result.photos];
      result.nameSearchComplete = true;
      lookupError = null;
    } catch (error) {
      lookupError = error;
      result.nameSearchComplete = false;
      console.warn("Commons name-based gallery search error:", error.message);
    }
  }
  const unique = [...new Map(result.photos.map(photo => [photo.imageHash, photo])).values()];
  if (!unique.length && lookupError) throw lookupError;
  gallerySuggestionCache.set(place.id, {
    photos: unique,
    nameSearchComplete: result.nameSearchComplete,
    geosearchComplete: result.geosearchComplete,
    expiresAt: Date.now() + 30 * 60 * 1000
  });
  if (gallerySuggestionCache.size > 200) gallerySuggestionCache.delete(gallerySuggestionCache.keys().next().value);
  return unique;
}

function normalizedPhotoText(value) {
  return stripCommonsMarkup(value, 1000).normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function photoMatchesPlace(photo, place) {
  const placeName = normalizedPhotoText(place.name);
  const photoText = normalizedPhotoText(`${photo.title} ${photo.description}`);
  if (!placeName || !photoText) return false;
  if (photoText.includes(placeName)) return true;
  const tokens = placeName.split(/\s+/).filter(token => token.length > 2);
  return tokens.length > 1 && tokens.every(token => photoText.includes(token));
}

async function verifyCommonsImage(url) {
  const imageUrl = safeHttpsUrl(url, ["thumb.wikimedia.org", "upload.wikimedia.org"]);
  if (!imageUrl) return false;
  const response = await fetch(imageUrl, {
    method: "HEAD",
    headers: { "User-Agent": "WSE-Adventures/1.0 (licensed destination photography)" },
    signal: AbortSignal.timeout(10000)
  });
  return response.ok
    && Boolean(safeHttpsUrl(response.url, ["thumb.wikimedia.org", "upload.wikimedia.org"]))
    && response.headers.get("content-type")?.toLocaleLowerCase().startsWith("image/");
}

async function checkedDisplayPhotos(locationId, limit = 3) {
  const rows = await dbAll(`SELECT image_hash AS imageHash, image_url AS imageUrl,
    thumbnail_url AS thumbnailUrl, title, description, photographer, source_url AS sourceUrl,
    license, license_url AS licenseUrl, distance_meters AS distanceMeters,
    match_type AS matchType, checked_at AS checkedAt FROM location_display_photos
    WHERE location_id = ? AND review_status = 'verified'
    ORDER BY display_order ASC LIMIT ?`, [locationId, limit]);
  const staleRows = rows.filter(row => {
    const checkedAt = Date.parse(row.checkedAt);
    return !Number.isFinite(checkedAt) || Date.now() - checkedAt > 24 * 60 * 60 * 1000;
  });
  const brokenHashes = new Set();
  for (const row of staleRows) {
    const valid = await verifyCommonsImage(row.thumbnailUrl);
    await dbRun(`UPDATE location_display_photos SET review_status = ?, checked_at = CURRENT_TIMESTAMP
      WHERE image_hash = ?`, [valid ? "verified" : "broken", row.imageHash]);
    if (!valid) brokenHashes.add(row.imageHash);
  }
  return rows.filter(row => !brokenHashes.has(row.imageHash));
}

function cleanPlaceText(value, maximum = 1000) {
  return typeof value === "string" ? value.trim().replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, maximum) : "";
}

function mapSearchScore(place, query) {
  const name = String(place.name || "").toLocaleLowerCase();
  const haystack = `${name} ${place.countryCode || ""} ${place.country || ""} ${place.city || ""} ${place.continent || ""} ${place.category || ""} ${place.address || ""}`.toLocaleLowerCase();
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (haystack.includes(query)) return 2;
  return Number.POSITIVE_INFINITY;
}

function mapBoundsInclude(place, boxes) {
  return boxes.some(([south, west, north, east]) => place.latitude >= south && place.latitude <= north
    && place.longitude >= west && place.longitude <= east);
}

function validExternalUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}

function mapPlacePayload(input, { imageOptional = true } = {}) {
  const body = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const name = cleanPlaceText(body.name, 160);
  const category = cleanPlaceText(body.category, 40).toLocaleLowerCase();
  const countryCode = cleanPlaceText(body.countryCode, 3).toLocaleUpperCase();
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  if (name.length < 2 || !mapCategories.has(category)
    || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
    || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
    || (countryCode && !/^[A-Z]{2}$/.test(countryCode))) {
    const error = new Error("Enter a name, supported category, valid latitude and longitude, and a two-letter country code.");
    error.statusCode = 400;
    throw error;
  }
  const arrays = {};
  for (const key of ["tags", "amenities", "accessibility"]) {
    const values = Array.isArray(body[key]) ? body[key] : [];
    if (values.length > 20 || values.some(value => typeof value !== "string" || value.length > 80)) {
      const error = new Error(`${key} must contain up to 20 short text values.`);
      error.statusCode = 400;
      throw error;
    }
    arrays[key] = [...new Set(values.map(value => cleanPlaceText(value, 80)).filter(Boolean))];
  }
  let imageData = null;
  if (typeof body.imageData === "string" && body.imageData) {
    imageData = validateProfileImage(body.imageData);
    if (!imageData) {
      const error = new Error("Choose a valid PNG, JPEG or WebP image under 256 KB.");
      error.statusCode = 400;
      throw error;
    }
  } else if (!imageOptional) {
    const error = new Error("Choose a place image.");
    error.statusCode = 400;
    throw error;
  }
  return {
    name,
    latitude,
    longitude,
    category,
    address: cleanPlaceText(body.address, 240),
    description: cleanPlaceText(body.description, 1500),
    imageData,
    website: validExternalUrl(cleanPlaceText(body.website, 300)),
    openingHours: cleanPlaceText(body.openingHours, 200),
    price: cleanPlaceText(body.price, 120),
    region: cleanPlaceText(body.region, 120),
    country: cleanPlaceText(body.country, 120),
    countryCode,
    city: cleanPlaceText(body.city, 120),
    continent: cleanPlaceText(body.continent, 80),
    tagsJson: JSON.stringify(arrays.tags),
    amenitiesJson: JSON.stringify(arrays.amenities),
    accessibilityJson: JSON.stringify(arrays.accessibility),
    featured: body.featured === true ? 1 : 0,
    seasonal: body.seasonal === true ? 1 : 0,
    active: body.active === true ? 1 : body.active === false ? 0 : null,
    clearImage: body.clearImage === true
  };
}

async function geocodeMapQuery(query) {
  if (!geocoderSearchUrl) return [];
  const key = query.toLocaleLowerCase();
  const cached = geocoderCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.results;
  const run = geocoderQueue.catch(() => {}).then(async () => {
    const waitMs = Math.max(0, 1000 - (Date.now() - lastGeocoderRequestAt));
    if (waitMs) await new Promise(resolve => setTimeout(resolve, waitMs));
    lastGeocoderRequestAt = Date.now();
    const url = new URL(geocoderSearchUrl);
    url.searchParams.set("q", query);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("limit", "8");
    const response = await fetch(url, {
      headers: { "User-Agent": "WSE-Adventures/1.0 (+https://wiseadventures.example/maps)" },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("Global place search is temporarily unavailable.");
    const payload = await response.json();
    if (!Array.isArray(payload)) throw new Error("Global place search returned invalid results.");
    const results = payload.slice(0, 8).flatMap(place => {
      const osmType = { node: "node", way: "way", relation: "relation" }[String(place.osm_type || "").toLowerCase()];
      const osmId = Number(place.osm_id);
      const latitude = Number(place.lat);
      const longitude = Number(place.lon);
      if (!osmType || !Number.isSafeInteger(osmId) || !Number.isFinite(latitude) || !Number.isFinite(longitude)
        || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return [];
      return [{
        id: `osm-${osmType}-${osmId}`,
        name: cleanPlaceText(place.name || place.display_name, 160),
        category: cleanPlaceText(place.type || place.class || "place", 80).replaceAll("_", " "),
        address: cleanPlaceText(place.display_name, 300),
        latitude,
        longitude,
        source: "OpenStreetMap"
      }];
    });
    geocoderCache.set(key, { results, expiresAt: Date.now() + 10 * 60 * 1000 });
    if (geocoderCache.size > 200) geocoderCache.delete(geocoderCache.keys().next().value);
    return results;
  });
  geocoderQueue = run.then(() => undefined, () => undefined);
  return run;
}

const photoUploadLimiter = createRateLimiter("photo-upload", {
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many place photo updates. Please wait before trying again." }
});
const mapSearchLimiter = createRateLimiter("map-search", {
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Map search is being requested too often. Please wait and try again." }
});
const mapRouteLimiter = createRateLimiter("map-route", {
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Directions are being requested too often. Please wait and try again." }
});
const adminMapLimiter = createRateLimiter("admin-map", {
  windowMs: 15 * 60 * 1000,
  limit: 80,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Map location administration is being requested too often." }
});
const photoSearchLimiter = createRateLimiter("photo-search", {
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many photo searches. Please wait before trying again." }
});
const displayPhotoLimiter = createRateLimiter("display-photo", {
  windowMs: 15 * 60 * 1000,
  limit: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many destination photo lookups. Please wait before trying again." }
});
const galleryAdminLimiter = createRateLimiter("gallery-admin", {
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Gallery administration is being requested too often." }
});

app.get("/api/locations/nearby", mapDataLimiter, async (req, res) => {
  let boxes;
  try {
    boxes = parseMapBounds(req.query.bbox);
  } catch (error) {
    return res.status(error.statusCode || 400).json({ error: error.message });
  }

  const cacheKey = JSON.stringify(boxes.map(box => box.map(value => Math.round(value * 100) / 100)));
  const cached = nearbyLocationsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return res.json({ locations: cached.locations, source: "OpenStreetMap" });
  }
  nearbyLocationsCache.delete(cacheKey);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const response = await fetch(overpassUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "User-Agent": "WSE-Adventures/1.0 (OpenStreetMap tourism map)"
      },
      body: new URLSearchParams({ data: buildOverpassQuery(boxes) }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`OpenStreetMap query returned HTTP ${response.status}.`);
    const result = await response.json();
    if (!Array.isArray(result.elements)) throw new Error("OpenStreetMap returned an invalid place list.");
    const locations = normalizeOverpassElements(result.elements);
    nearbyLocationsCache.set(cacheKey, { locations, expiresAt: Date.now() + 10 * 60 * 1000 });
    if (nearbyLocationsCache.size > 100) {
      const oldestKey = nearbyLocationsCache.keys().next().value;
      nearbyLocationsCache.delete(oldestKey);
    }
    res.set("Cache-Control", "public, max-age=300");
    res.json({ locations, source: "OpenStreetMap" });
  } catch (error) {
    console.error("Nearby map data error:", error.message);
    const timedOut = error.name === "AbortError";
    res.status(timedOut ? 504 : 503).json({
      error: timedOut
        ? "Nearby attraction search timed out. Try again in a moment."
        : "Nearby attraction data is temporarily unavailable. Try again later."
    });
  } finally {
    clearTimeout(timeout);
  }
});

app.get("/api/map/config", (req, res) => {
  const routeModes = routingApiUrl ? [...routeProfiles.keys()] : [];
  const defaultLatitude = Number(process.env.MAP_DEFAULT_LATITUDE);
  const defaultLongitude = Number(process.env.MAP_DEFAULT_LONGITUDE);
  const defaultZoom = Number(process.env.MAP_DEFAULT_ZOOM);
  res.set("Cache-Control", "public, max-age=300");
  res.json({
    defaultView: {
      latitude: Number.isFinite(defaultLatitude) && Math.abs(defaultLatitude) <= 85 ? defaultLatitude : 20,
      longitude: Number.isFinite(defaultLongitude) && Math.abs(defaultLongitude) <= 180 ? defaultLongitude : 0,
      zoom: Number.isFinite(defaultZoom) ? Math.min(8, Math.max(2, defaultZoom)) : 2
    },
    tileUrl: mapTileUrl,
    tileAttribution: mapTileAttribution,
    routeModes,
    geocoderAvailable: Boolean(geocoderSearchUrl),
    trafficAvailable: false,
    transitAvailable: false,
    streetLevelAvailable: false,
    eventsAvailable: false
  });
});

app.get("/api/map/locations", mapDataLimiter, async (req, res) => {
  let boxes;
  try { boxes = parseViewportBounds(req.query.bbox); }
  catch (error) { return res.status(error.statusCode || 400).json({ error: error.message }); }
  try {
    const cities = mapCatalog.filter(place => Number.isFinite(place.latitude) && Number.isFinite(place.longitude)
      && mapBoundsInclude(place, boxes)).map(place => ({ ...place, category: "city", source: "GeoNames" }));
    const clauses = boxes.map(() => "(latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?)");
    const boundsValues = boxes.flatMap(([south, west, north, east]) => [south, north, west, east]);
    const managedRows = await dbAll(`SELECT id, name, latitude, longitude, category, address, description,
      image_data IS NOT NULL AS hasImage, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE is_active = 1 AND (${clauses.join(" OR ")}) ORDER BY featured DESC, name LIMIT 500`, boundsValues);
    const managed = managedRows.map(row => mapLocationFromRow(row))
      .filter(place => mapBoundsInclude(place, boxes));
    const locations = [...managed, ...cities]
      .sort((left, right) => Number(Boolean(right.featured)) - Number(Boolean(left.featured))
        || Number(right.population || 0) - Number(left.population || 0))
      .slice(0, 500);
    res.set("Cache-Control", "public, max-age=120");
    res.json({ locations, source: "GeoNames and WSE Adventures", total: locations.length });
  } catch (error) {
    console.error("Map viewport locations error:", error.message);
    res.status(500).json({ error: "Could not load destination markers for this area." });
  }
});

app.get("/api/map/locations/:locationId", mapDataLimiter, async (req, res) => {
  if (!/^wse-[0-9a-f-]{36}$/.test(req.params.locationId)) return res.status(404).json({ error: "Destination not found." });
  try {
    const row = await dbGet(`SELECT id, name, latitude, longitude, category, address, description,
      image_data AS imageData, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE id = ? AND is_active = 1`, [req.params.locationId]);
    if (!row) return res.status(404).json({ error: "Destination not found." });
    res.set("Cache-Control", "public, max-age=120");
    res.json({ place: mapLocationFromRow(row, true) });
  } catch (error) {
    console.error("Managed map location lookup error:", error.message);
    res.status(500).json({ error: "Could not load this destination." });
  }
});

app.get("/api/map/managed", mapDataLimiter, async (req, res) => {
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const requestedOffset = Number.parseInt(req.query.offset, 10);
  const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, requestedLimit)) : 100;
  const offset = Number.isFinite(requestedOffset) ? Math.max(0, requestedOffset) : 0;
  try {
    const totalRow = await dbGet("SELECT COUNT(*) AS total FROM map_locations WHERE is_active = 1");
    const rows = await dbAll(`SELECT id, name, latitude, longitude, category, address, description,
      image_data IS NOT NULL AS hasImage, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE is_active = 1 ORDER BY featured DESC, name LIMIT ? OFFSET ?`, [limit, offset]);
    res.set("Cache-Control", "public, max-age=60");
    res.json({ locations: rows.map(row => mapLocationFromRow(row)), total: Number(totalRow?.total || 0), limit, offset });
  } catch (error) {
    console.error("Managed destination directory error:", error.message);
    res.status(500).json({ error: "Could not load WSE Adventures destinations." });
  }
});

app.get("/api/map/suggestions", mapSearchLimiter, async (req, res) => {
  const query = cleanPlaceText(req.query.q, 120).toLocaleLowerCase();
  if (query.length < 2) return res.json({ results: [] });
  try {
    const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await dbAll(`SELECT id, name, latitude, longitude, category, address, description,
      image_data IS NOT NULL AS hasImage, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE is_active = 1 AND (LOWER(name) LIKE LOWER(?) OR LOWER(category) LIKE LOWER(?)
        OR LOWER(address) LIKE LOWER(?) OR LOWER(region) LIKE LOWER(?) OR LOWER(country) LIKE LOWER(?)
        OR LOWER(country_code) LIKE LOWER(?)
        OR LOWER(city) LIKE LOWER(?) OR LOWER(continent) LIKE LOWER(?)) ORDER BY featured DESC, name LIMIT 100`,
    [pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern]);
    const local = [
      ...mapCatalog.map(place => ({ ...place, category: "city", source: "GeoNames" })),
      ...rows.map(row => mapLocationFromRow(row))
    ].map(place => ({ place, score: mapSearchScore(place, query) }))
      .filter(item => Number.isFinite(item.score))
      .sort((left, right) => left.score - right.score || Number(right.place.population || right.place.featured || 0) - Number(left.place.population || left.place.featured || 0))
      .slice(0, 8).map(item => item.place);
    res.set("Cache-Control", "private, max-age=30");
    res.json({ results: local, source: "WSE Adventures catalog" });
  } catch (error) {
    console.error("Map search suggestion error:", error.message);
    res.status(500).json({ error: "Map search suggestions are temporarily unavailable." });
  }
});

app.get("/api/map/search", mapSearchLimiter, async (req, res) => {
  const query = cleanPlaceText(req.query.q, 120);
  if (query.length < 2) return res.status(400).json({ error: "Enter at least two characters to search." });
  const cacheKey = query.toLocaleLowerCase();
  const cached = mapSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return res.json(cached.payload);
  try {
    const pattern = `%${cacheKey.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await dbAll(`SELECT id, name, latitude, longitude, category, address, description,
      image_data IS NOT NULL AS hasImage, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE is_active = 1 AND (LOWER(name) LIKE LOWER(?) OR LOWER(category) LIKE LOWER(?)
        OR LOWER(address) LIKE LOWER(?) OR LOWER(region) LIKE LOWER(?) OR LOWER(country) LIKE LOWER(?)
        OR LOWER(country_code) LIKE LOWER(?)
        OR LOWER(city) LIKE LOWER(?) OR LOWER(continent) LIKE LOWER(?)) ORDER BY featured DESC, name LIMIT 100`,
    [pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern]);
    const local = [
      ...mapCatalog.map(place => ({ ...place, category: "city", source: "GeoNames" })),
      ...rows.map(row => mapLocationFromRow(row))
    ].map(place => ({ place, score: mapSearchScore(place, cacheKey) }))
      .filter(item => Number.isFinite(item.score))
      .sort((left, right) => left.score - right.score || Number(right.place.population || right.place.featured || 0) - Number(left.place.population || left.place.featured || 0))
      .slice(0, 8).map(item => item.place);
    let results = local;
    let source = "WSE Adventures catalog";
    if (geocoderSearchUrl && local.length < 8) {
      const external = await geocodeMapQuery(query);
      const seen = new Set(local.map(place => place.id));
      results = [...local, ...external.filter(place => !seen.has(place.id))].slice(0, 12);
      source = "WSE Adventures and OpenStreetMap";
    }
    const payload = {
      results,
      source,
      message: results.length ? "" : geocoderSearchUrl
        ? "No places match this search. Try another name or location."
        : "No catalog match. Global place search requires a configured geocoding service."
    };
    mapSearchCache.set(cacheKey, { payload, expiresAt: Date.now() + 60 * 1000 });
    if (mapSearchCache.size > 300) mapSearchCache.delete(mapSearchCache.keys().next().value);
    res.set("Cache-Control", "private, max-age=30");
    res.json(payload);
  } catch (error) {
    console.error("Map destination search error:", error.message);
    res.status(503).json({ error: error.message || "Map search is temporarily unavailable." });
  }
});

app.post("/api/map/routes", mapRouteLimiter, async (req, res) => {
  const mode = cleanPlaceText(req.body?.mode, 20).toLocaleLowerCase();
  const profile = routeProfiles.get(mode);
  if (!profile) return res.status(400).json({ error: "This travel mode is not supported by the configured routing service." });
  if (!routingApiUrl) return res.status(503).json({ error: "Directions are unavailable until an OSRM-compatible routing service is configured." });
  let start;
  let destination;
  try {
    start = parseRouteCoordinate(req.body?.start, "Starting point");
    destination = parseRouteCoordinate(req.body?.destination, "Destination");
  } catch (error) { return res.status(error.statusCode || 400).json({ error: error.message }); }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const base = new URL(routingApiUrl);
    if (!["https:", "http:"].includes(base.protocol) || base.username || base.password) {
      return res.status(503).json({ error: "The routing service configuration is invalid." });
    }
    const routePath = `${base.pathname.replace(/\/$/, "")}/route/v1/${encodeURIComponent(profile)}/${start.longitude},${start.latitude};${destination.longitude},${destination.latitude}`;
    const url = new URL(routePath, base.origin);
    url.searchParams.set("alternatives", "3");
    url.searchParams.set("steps", "true");
    url.searchParams.set("overview", "full");
    url.searchParams.set("geometries", "geojson");
    const response = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error("The routing service is temporarily unavailable.");
    const routes = normalizeOsrmResponse(await response.json());
    res.set("Cache-Control", "no-store");
    res.json({ routes, mode });
  } catch (error) {
    const timedOut = error.name === "AbortError";
    const status = timedOut ? 504 : error.statusCode || 502;
    res.status(status).json({ error: timedOut ? "Route calculation timed out. Try again." : error.message || "Could not calculate this route." });
  } finally {
    clearTimeout(timeout);
  }
});

app.get("/api/admin/map-locations", requireLogin, requireAdmin, adminMapLimiter, async (req, res) => {
  try {
    const totalRow = await dbGet("SELECT COUNT(*) AS total FROM map_locations");
    const rows = await dbAll(`SELECT id, name, latitude, longitude, category, address, description,
      image_data IS NOT NULL AS hasImage, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations ORDER BY is_active DESC, featured DESC, name LIMIT 5000`);
    res.set("Cache-Control", "no-store");
    res.json({ locations: rows.map(row => mapLocationFromRow(row)), categories: [...mapCategories], total: Number(totalRow?.total || 0) });
  } catch (error) {
    console.error("Admin map locations load error:", error.message);
    res.status(500).json({ error: "Could not load managed map locations." });
  }
});

app.post("/api/admin/map-locations", requireLogin, requireAdmin, requireCsrf, adminMapLimiter, async (req, res) => {
  try {
    const place = mapPlacePayload(req.body, { imageOptional: false });
    const id = `wse-${crypto.randomUUID()}`;
    await dbRun(`INSERT INTO map_locations (id, name, latitude, longitude, category, address, description,
      image_data, website, opening_hours, price, region, tags_json, amenities_json, accessibility_json,
      country, country_code, city, continent, featured, seasonal, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      id, place.name, place.latitude, place.longitude, place.category, place.address, place.description,
      place.imageData, place.website, place.openingHours, place.price, place.region, place.tagsJson,
      place.amenitiesJson, place.accessibilityJson, place.country, place.countryCode, place.city,
      place.continent, place.featured, place.seasonal, 1
    ]);
    const row = await dbGet(`SELECT id, name, latitude, longitude, category, address, description,
      image_data AS imageData, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE id = ?`, [id]);
    res.status(201).json({ place: mapLocationFromRow(row, true) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message || "Could not create this destination." });
  }
});

app.put("/api/admin/map-locations/:locationId", requireLogin, requireAdmin, requireCsrf, adminMapLimiter, async (req, res) => {
  const id = req.params.locationId;
  if (!/^wse-[0-9a-f-]{36}$/.test(id)) return res.status(404).json({ error: "Destination not found." });
  try {
    const place = mapPlacePayload(req.body, { imageOptional: true });
    const imageProvided = typeof req.body?.imageData === "string" && req.body.imageData.length > 0;
    const existing = await dbGet("SELECT id FROM map_locations WHERE id = ?", [id]);
    if (!existing) return res.status(404).json({ error: "Destination not found." });
    await dbRun(`UPDATE map_locations SET name = ?, latitude = ?, longitude = ?, category = ?, address = ?, description = ?,
      image_data = CASE WHEN ? = 1 THEN NULL WHEN ? = 1 THEN ? ELSE image_data END,
      website = ?, opening_hours = ?, price = ?, region = ?, tags_json = ?, amenities_json = ?, accessibility_json = ?,
      country = ?, country_code = ?, city = ?, continent = ?,
      featured = ?, seasonal = ?, is_active = COALESCE(?, is_active), updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [
      place.name, place.latitude, place.longitude, place.category, place.address, place.description,
      Number(place.clearImage), Number(imageProvided), place.imageData, place.website, place.openingHours, place.price,
      place.region, place.tagsJson, place.amenitiesJson, place.accessibilityJson,
      place.country, place.countryCode, place.city, place.continent, place.featured, place.seasonal, place.active, id
    ]);
    const row = await dbGet(`SELECT id, name, latitude, longitude, category, address, description,
      image_data AS imageData, website, opening_hours AS openingHours, price, region, tags_json AS tagsJson,
      amenities_json AS amenitiesJson, accessibility_json AS accessibilityJson, country, country_code AS countryCode,
      city, continent, source_url AS sourceUrl, source_ref AS sourceReference, created_at AS createdAt,
      featured, seasonal, is_active AS isActive
      FROM map_locations WHERE id = ?`, [id]);
    res.json({ place: mapLocationFromRow(row, true) });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message || "Could not update this destination." });
  }
});

app.delete("/api/admin/map-locations/:locationId", requireLogin, requireAdmin, requireCsrf, adminMapLimiter, async (req, res) => {
  const id = req.params.locationId;
  if (!/^wse-[0-9a-f-]{36}$/.test(id)) return res.status(404).json({ error: "Destination not found." });
  try {
    const result = await dbRun("UPDATE map_locations SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?", [id]);
    if (!result.changes) return res.status(404).json({ error: "Destination not found." });
    res.json({ deleted: true });
  } catch (error) {
    console.error("Admin map location removal error:", error.message);
    res.status(500).json({ error: "Could not remove this destination." });
  }
});

app.get("/api/locations/:locationId/gallery", mapDataLimiter, async (req, res) => {
  const { locationId } = req.params;
  if (!locationIdPattern.test(locationId)) return res.status(400).json({ error: "Invalid location identifier." });
  try {
    const rows = await dbAll(`SELECT id, title, description, photographer, source_name AS sourceName,
      source_url AS sourceUrl, license, license_url AS licenseUrl, category, image_url AS imageUrl,
      thumbnail_url AS thumbnailUrl, image_width AS imageWidth, image_height AS imageHeight,
      is_featured AS isFeatured, display_order AS displayOrder, review_status AS reviewStatus,
      uploaded_at AS uploadedAt FROM gallery_photos
      WHERE location_id = ? AND review_status = 'verified'
      ORDER BY is_featured DESC, display_order ASC, uploaded_at ASC`, [locationId]);
    const [counts] = await dbAll(`SELECT
      SUM(CASE WHEN review_status = 'verified' THEN 1 ELSE 0 END) AS verified,
      SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN review_status = 'broken' THEN 1 ELSE 0 END) AS broken,
      COUNT(*) - COUNT(DISTINCT image_hash) AS duplicates
      FROM gallery_photos WHERE location_id = ?`, [locationId]);
    const verified = Number(counts?.verified || 0);
    const status = verified === 20 && !Number(counts?.pending) && !Number(counts?.broken)
      ? "complete" : verified > 20 ? "over target" : "incomplete";
    res.set("Cache-Control", "public, max-age=60");
    res.json({
      photos: rows.map(galleryPhotoFromRow),
      summary: {
        target: 20,
        verified,
        missing: Math.max(0, 20 - verified),
        pending: Number(counts?.pending || 0),
        broken: Number(counts?.broken || 0),
        duplicates: Number(counts?.duplicates || 0),
        status
      }
    });
  } catch (error) {
    console.error("Destination gallery load error:", error.message);
    res.status(500).json({ error: "Could not load destination photos." });
  }
});

app.get("/api/locations/:locationId/display-photos", displayPhotoLimiter, async (req, res) => {
  const { locationId } = req.params;
  if (!locationIdPattern.test(locationId)) return res.status(400).json({ error: "Invalid location identifier." });
  const requestedLimit = Number(req.query.limit);
  const photoLimit = requestedLimit === 20 ? 20 : 5;
  try {
    const place = await getGalleryDestination(locationId);
    if (!place) return res.status(404).json({ error: "Destination is not available." });

    const localPhotos = [];
    if (locationId.startsWith("wse-")) {
      const managed = await dbGet("SELECT image_data AS imageData FROM map_locations WHERE id = ? AND is_active = 1", [locationId]);
      if (managed?.imageData) {
        localPhotos.push({
          imageUrl: managed.imageData, thumbnailUrl: managed.imageData,
          title: place.name, sourceName: "WSE Adventures"
        });
      }
    }

    const community = await dbGet("SELECT image_data AS imageData FROM place_photos WHERE location_id = ?", [locationId]);
    if (community?.imageData) {
      localPhotos.push({
        imageUrl: community.imageData, thumbnailUrl: community.imageData,
        title: place.name, sourceName: "WSE Adventures visitors"
      });
    }

    const galleryRows = await dbAll(`SELECT image_url AS imageUrl, thumbnail_url AS thumbnailUrl,
      title, description, photographer, source_name AS sourceName, source_url AS sourceUrl,
      license, license_url AS licenseUrl FROM gallery_photos
      WHERE location_id = ? AND review_status = 'verified'
      ORDER BY is_featured DESC, display_order ASC, uploaded_at ASC LIMIT 3`, [locationId]);

    let displayRows = await checkedDisplayPhotos(locationId, photoLimit);
    if (displayRows.length >= photoLimit) {
      res.set("Cache-Control", "public, max-age=3600");
      return res.json({
        source: "Wikimedia Commons",
        photos: [...galleryRows, ...localPhotos, ...displayRows.map(displayPhotoFromRow)]
      });
    }

    const candidates = await fetchCommonsCandidates(place, photoLimit);
    if (!candidates.length) {
      res.set("Cache-Control", "public, max-age=300");
      return res.json({
        source: galleryRows[0]?.sourceName || localPhotos[0]?.sourceName || (displayRows.length ? "Wikimedia Commons" : null),
        photos: [...galleryRows, ...localPhotos, ...displayRows.map(displayPhotoFromRow)],
        status: galleryRows.length || localPhotos.length || displayRows.length ? "existing-photo-only" : "no-geotagged-photos-found"
      });
    }
    const hashes = [...new Set(candidates.map(photo => photo.imageHash))];
    const placeholders = hashes.map(() => "?").join(",");
    const usedRows = await dbAll(`SELECT image_hash AS imageHash FROM gallery_photos
      WHERE image_hash IN (${placeholders})
      UNION SELECT image_hash AS imageHash FROM location_display_photos
      WHERE image_hash IN (${placeholders})`, [...hashes, ...hashes]);
    const usedHashes = new Set(usedRows.map(row => row.imageHash));
    const ranked = candidates
      .filter(photo => !usedHashes.has(photo.imageHash))
      .sort((left, right) => Number(photoMatchesPlace(right, place)) - Number(photoMatchesPlace(left, place))
        || left.distanceMeters - right.distanceMeters);
    const needed = Math.max(0, photoLimit - displayRows.length);
    const checkLimit = photoLimit === 20 ? 40 : 12;
    const checks = await Promise.allSettled(ranked.slice(0, checkLimit).map(async photo => ({
      photo,
      valid: await verifyCommonsImage(photo.thumbnailUrl)
    })));
    const verified = checks
      .filter(result => result.status === "fulfilled" && result.value.valid)
      .map(result => result.value.photo)
      .slice(0, needed);
    if (!verified.length) {
      const failure = checks.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
      res.set("Cache-Control", "public, max-age=300");
      return res.json({
        source: galleryRows[0]?.sourceName || localPhotos[0]?.sourceName || (displayRows.length ? "Wikimedia Commons" : null),
        photos: [...galleryRows, ...localPhotos, ...displayRows.map(displayPhotoFromRow)],
        status: galleryRows.length || localPhotos.length || displayRows.length ? "existing-photo-only" : "no-valid-image-sources"
      });
    }

    const orderRow = await dbGet(`SELECT COALESCE(MAX(display_order), -1) + 1 AS nextOrder
      FROM location_display_photos WHERE location_id = ?`, [locationId]);
    const nextOrder = Number(orderRow?.nextOrder || 0);
    for (const [offset, photo] of verified.entries()) {
      await dbRun(`INSERT INTO location_display_photos (
        image_hash, location_id, image_url, thumbnail_url, title, description, photographer,
        source_url, license, license_url, latitude, longitude, distance_meters,
        match_type, review_status, display_order
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?)
      ON CONFLICT (image_hash) DO NOTHING`, [
        photo.imageHash, locationId, photo.imageUrl, photo.thumbnailUrl, photo.title, photo.description,
        photo.photographer, photo.sourceUrl, photo.license, photo.licenseUrl, photo.latitude,
        photo.longitude, photo.distanceMeters, photoMatchesPlace(photo, place) ? "name-match" : "nearby", nextOrder + offset
      ]);
    }
    displayRows = await dbAll(`SELECT image_url AS imageUrl, thumbnail_url AS thumbnailUrl,
      title, description, photographer, source_url AS sourceUrl, license, license_url AS licenseUrl,
      distance_meters AS distanceMeters, match_type AS matchType
      FROM location_display_photos WHERE location_id = ? AND review_status = 'verified'
      ORDER BY display_order ASC LIMIT ?`, [locationId, photoLimit]);
    res.set("Cache-Control", "public, max-age=3600");
    res.json({
      source: "Wikimedia Commons",
      photos: [...galleryRows, ...localPhotos, ...displayRows.map(displayPhotoFromRow)]
    });
  } catch (error) {
    console.error("Destination display photo lookup error:", error.message);
    res.status(503).json({ error: "A destination photo could not be resolved right now. Please try again." });
  }
});

app.get("/api/admin/location-photo-audit", requireLogin, requireAdmin, galleryAdminLimiter, async (req, res) => {
  const requestedLimit = Number(req.query.limit);
  const requestedOffset = Number(req.query.offset);
  const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(200, requestedLimit) : 100;
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 ? requestedOffset : 0;
  try {
    const galleryRows = await dbAll(`SELECT location_id AS locationId,
      SUM(CASE WHEN review_status = 'verified' THEN 1 ELSE 0 END) AS verified,
      SUM(CASE WHEN review_status = 'broken' THEN 1 ELSE 0 END) AS broken,
      SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
      COUNT(*) - COUNT(DISTINCT image_hash) AS duplicates
      FROM gallery_photos GROUP BY location_id`);
    const displayRows = await dbAll(`SELECT location_id AS locationId,
      SUM(CASE WHEN review_status = 'verified' THEN 1 ELSE 0 END) AS verified,
      SUM(CASE WHEN review_status = 'broken' THEN 1 ELSE 0 END) AS broken,
      SUM(CASE WHEN match_type = 'nearby' AND review_status = 'verified' THEN 1 ELSE 0 END) AS nearby
      FROM location_display_photos GROUP BY location_id`);
    const communityRows = await dbAll("SELECT location_id AS locationId FROM place_photos");
    const managedRows = await dbAll(`SELECT id AS locationId, name,
      CASE WHEN image_data IS NOT NULL AND image_data <> '' THEN 1 ELSE 0 END AS hasPhoto
      FROM map_locations WHERE is_active = 1`);
    const locations = new Map(mapCatalog.map(place => [place.id, {
      id: place.id,
      name: place.name,
      source: place.source || "GeoNames",
      verifiedGalleryPhotos: 0,
      brokenGalleryPhotos: 0,
      pendingGalleryPhotos: 0,
      duplicateGalleryPhotos: 0,
      cachedCommonsPhotos: 0,
      brokenCommonsPhotos: 0,
      nearbyCommonsPhotos: 0,
      hasLocalPhoto: false
    }]));
    for (const row of managedRows) {
      if (!locations.has(row.locationId)) locations.set(row.locationId, {
        id: row.locationId, name: row.name, source: "WSE Adventures",
        verifiedGalleryPhotos: 0, brokenGalleryPhotos: 0, pendingGalleryPhotos: 0,
        duplicateGalleryPhotos: 0, cachedCommonsPhotos: 0, brokenCommonsPhotos: 0,
        nearbyCommonsPhotos: 0, hasLocalPhoto: false
      });
      locations.get(row.locationId).hasLocalPhoto = Number(row.hasPhoto) === 1;
    }
    for (const row of communityRows) {
      if (!locations.has(row.locationId)) locations.set(row.locationId, {
        id: row.locationId, name: row.locationId, source: "Community photo",
        verifiedGalleryPhotos: 0, brokenGalleryPhotos: 0, pendingGalleryPhotos: 0,
        duplicateGalleryPhotos: 0, cachedCommonsPhotos: 0, brokenCommonsPhotos: 0,
        nearbyCommonsPhotos: 0, hasLocalPhoto: true
      });
      else locations.get(row.locationId).hasLocalPhoto = true;
    }
    for (const row of galleryRows) {
      if (!locations.has(row.locationId)) locations.set(row.locationId, {
        id: row.locationId, name: row.locationId, source: "Gallery",
        verifiedGalleryPhotos: 0, brokenGalleryPhotos: 0, pendingGalleryPhotos: 0,
        duplicateGalleryPhotos: 0, cachedCommonsPhotos: 0, brokenCommonsPhotos: 0,
        nearbyCommonsPhotos: 0, hasLocalPhoto: false
      });
      const location = locations.get(row.locationId);
      location.verifiedGalleryPhotos = Number(row.verified || 0);
      location.brokenGalleryPhotos = Number(row.broken || 0);
      location.pendingGalleryPhotos = Number(row.pending || 0);
      location.duplicateGalleryPhotos = Number(row.duplicates || 0);
    }
    for (const row of displayRows) {
      if (!locations.has(row.locationId)) locations.set(row.locationId, {
        id: row.locationId, name: row.locationId, source: "Wikimedia Commons",
        verifiedGalleryPhotos: 0, brokenGalleryPhotos: 0, pendingGalleryPhotos: 0,
        duplicateGalleryPhotos: 0, cachedCommonsPhotos: 0, brokenCommonsPhotos: 0,
        nearbyCommonsPhotos: 0, hasLocalPhoto: false
      });
      const location = locations.get(row.locationId);
      location.cachedCommonsPhotos = Number(row.verified || 0);
      location.brokenCommonsPhotos = Number(row.broken || 0);
      location.nearbyCommonsPhotos = Number(row.nearby || 0);
    }
    const items = [...locations.values()].map(location => {
      const imageCount = location.verifiedGalleryPhotos + location.cachedCommonsPhotos + Number(location.hasLocalPhoto);
      return {
        ...location,
        displayedPhotoSources: imageCount,
        missingPhotos: Math.max(0, 20 - location.verifiedGalleryPhotos),
        status: imageCount ? "has-photo" : "missing-photo"
      };
    }).sort((left, right) => left.name.localeCompare(right.name));
    const summary = {
      locations: items.length,
      withPhoto: items.filter(item => item.displayedPhotoSources > 0).length,
      missingPhoto: items.filter(item => item.displayedPhotoSources === 0).length,
      incompleteGalleries: items.filter(item => item.missingPhotos > 0).length,
      brokenPhotoRecords: items.reduce((total, item) => total + item.brokenGalleryPhotos + item.brokenCommonsPhotos, 0),
      duplicateGalleryPhotos: items.reduce((total, item) => total + item.duplicateGalleryPhotos, 0),
      nearbyCommonsPhotos: items.reduce((total, item) => total + item.nearbyCommonsPhotos, 0)
    };
    res.set("Cache-Control", "no-store");
    res.json({
      scope: "catalog, active managed destinations, and locations with stored photo records",
      validation: "Stored record status snapshot; Commons URLs are rechecked when their destination photos are resolved.",
      summary,
      limit,
      offset,
      items: items.slice(offset, offset + limit)
    });
  } catch (error) {
    console.error("Location photo audit error:", error.message);
    res.status(500).json({ error: "Could not audit destination photos." });
  }
});

app.get("/api/locations/review-summaries", mapDataLimiter, async (req, res) => {
  try {
    const rows = await dbAll(`SELECT location_id AS locationId, COUNT(*) AS reviewCount,
      ROUND(AVG(rating), 1) AS averageRating
      FROM place_reviews GROUP BY location_id`);
    const summaries = Object.fromEntries(rows.map(row => [row.locationId, {
      reviewCount: Number(row.reviewCount),
      averageRating: row.averageRating === null ? null : Number(row.averageRating)
    }]));
    res.set("Cache-Control", "public, max-age=60");
    res.json({ summaries });
  } catch (error) {
    console.error("Location review summary error:", error.message);
    res.status(500).json({ error: "Could not load location ratings." });
  }
});

app.get("/api/admin/galleries", requireLogin, requireAdmin, galleryAdminLimiter, async (req, res) => {
  try {
    const search = cleanPlaceText(req.query.q, 120).toLocaleLowerCase();
    const requestedLimit = Number(req.query.limit);
    const requestedOffset = Number(req.query.offset);
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(100, requestedLimit) : 30;
    const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 ? requestedOffset : 0;
    const managedRows = await dbAll(`SELECT id, name, latitude, longitude, category, address, region
      FROM map_locations WHERE is_active = 1 ORDER BY name`);
    const destinations = [
      ...mapCatalog.map(place => ({
        id: place.id, name: place.name, country: place.countryCode || "",
        latitude: Number(place.latitude), longitude: Number(place.longitude), source: "GeoNames"
      })),
      ...managedRows.map(place => ({
        id: place.id, name: place.name, country: place.address || place.region || "",
        latitude: Number(place.latitude), longitude: Number(place.longitude), source: "WSE Adventures"
      }))
    ].filter(place => !search
      || `${place.name} ${place.country} ${place.countryCode}`.toLocaleLowerCase().includes(search))
      .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
    const page = destinations.slice(offset, offset + limit);
    const ids = page.map(place => place.id);
    const stats = ids.length ? await dbAll(`SELECT location_id AS locationId, COUNT(*) AS total,
      SUM(CASE WHEN review_status = 'verified' THEN 1 ELSE 0 END) AS verified,
      SUM(CASE WHEN review_status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN review_status = 'broken' THEN 1 ELSE 0 END) AS broken,
      COUNT(*) - COUNT(DISTINCT image_hash) AS duplicates
      FROM gallery_photos WHERE location_id IN (${ids.map(() => "?").join(",")})
      GROUP BY location_id`, ids) : [];
    const statsById = new Map(stats.map(item => [item.locationId, item]));
    res.set("Cache-Control", "no-store");
    res.json({
      destinations: page.map(place => {
        const stats = statsById.get(place.id) || {};
        const verified = Number(stats.verified || 0);
        return {
          ...place,
          verified,
          missing: Math.max(0, 20 - verified),
          broken: Number(stats.broken || 0),
          pending: Number(stats.pending || 0),
          duplicates: Number(stats.duplicates || 0),
          status: verified === 20 && !Number(stats.pending) && !Number(stats.broken)
            ? "complete" : verified > 20 ? "over target" : "incomplete"
        };
      }),
      total: destinations.length,
      offset,
      limit,
      storageAvailable: galleryStorage.available,
      sourceCoverage: "3,000 bundled GeoNames cities and active WSE-managed locations. OpenStreetMap attractions are session-discovered and are not an enumerable destination inventory."
    });
  } catch (error) {
    console.error("Admin gallery inventory error:", error.message);
    res.status(500).json({ error: "Could not load destination gallery status." });
  }
});

app.get("/api/admin/galleries/:locationId", requireLogin, requireAdmin, galleryAdminLimiter, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) return res.status(400).json({ error: "Invalid location identifier." });
  try {
    const destination = await getGalleryDestination(req.params.locationId);
    if (!destination) return res.status(404).json({ error: "Destination is not available for gallery management." });
    const rows = await dbAll(`SELECT id, title, description, photographer, source_name AS sourceName,
      source_url AS sourceUrl, license, license_url AS licenseUrl, category, image_url AS imageUrl,
      thumbnail_url AS thumbnailUrl, image_width AS imageWidth, image_height AS imageHeight,
      is_featured AS isFeatured, display_order AS displayOrder, review_status AS reviewStatus,
      uploaded_at AS uploadedAt, storage_key AS storageKey FROM gallery_photos
      WHERE location_id = ? ORDER BY is_featured DESC, display_order ASC, uploaded_at ASC`, [req.params.locationId]);
    res.set("Cache-Control", "no-store");
    res.json({
      destination: {
        id: destination.id, name: destination.name, latitude: Number(destination.latitude),
        longitude: Number(destination.longitude), country: destination.country || destination.region || ""
      },
      photos: rows.map(galleryPhotoFromRow),
      storageAvailable: galleryStorage.available
    });
  } catch (error) {
    console.error("Admin gallery load error:", error.message);
    res.status(500).json({ error: "Could not load this destination gallery." });
  }
});

app.get("/api/admin/galleries/:locationId/suggestions", requireLogin, requireAdmin, galleryAdminLimiter, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) return res.status(400).json({ error: "Invalid location identifier." });
  try {
    const destination = await getGalleryDestination(req.params.locationId);
    if (!destination) return res.status(404).json({ error: "Destination is not available for gallery management." });
    const candidates = await fetchCommonsCandidates(destination);
    const saved = await dbAll("SELECT image_hash AS imageHash FROM gallery_photos WHERE location_id = ?", [destination.id]);
    const hashes = new Set(saved.map(photo => photo.imageHash));
    res.set("Cache-Control", "private, max-age=300");
    res.json({ candidates: candidates.map(photo => ({ ...photo, alreadyAdded: hashes.has(photo.imageHash) })) });
  } catch (error) {
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    console.error("Commons gallery suggestions error:", error.message);
    res.status(timedOut ? 504 : 503).json({
      error: timedOut ? "Wikimedia Commons search timed out. Try again shortly." : "Wikimedia Commons suggestions are temporarily unavailable."
    });
  }
});

function receiveGalleryUpload(req, res, next) {
  galleryUpload.single("image")(req, res, error => {
    if (!error) return next();
    const message = error.code === "LIMIT_FILE_SIZE"
      ? "Choose an image under 8 MB."
      : error.code === "LIMIT_UNEXPECTED_FILE"
        ? "Upload one image at a time."
        : "Could not read the uploaded image.";
    res.status(400).json({ error: message });
  });
}

app.post("/api/admin/galleries/:locationId/photos", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, receiveGalleryUpload, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) return res.status(400).json({ error: "Invalid location identifier." });
  if (!galleryStorage.available) return res.status(503).json({ error: "Gallery storage is not configured. Set the server-side S3-compatible storage settings." });
  const destination = await getGalleryDestination(req.params.locationId).catch(error => {
    console.error("Gallery destination lookup error:", error.message);
    return null;
  });
  if (!destination) return res.status(404).json({ error: "Destination is not available for gallery management." });
  if (!req.file) return res.status(400).json({ error: "Choose an image to upload." });

  const title = cleanPlaceText(req.body.title, 240);
  const description = cleanPlaceText(req.body.description, 1000);
  const photographer = cleanPlaceText(req.body.photographer, 240);
  const sourceName = cleanPlaceText(req.body.sourceName, 160);
  const sourceUrl = safeHttpsUrl(req.body.sourceUrl);
  const license = cleanPlaceText(req.body.license, 100);
  const licenseUrl = safeHttpsUrl(req.body.licenseUrl);
  const category = cleanPlaceText(req.body.category, 60);
  if (!title || !sourceName || !sourceUrl || !license || !licenseUrl) {
    return res.status(400).json({ error: "Provide a title, photographer/source, HTTPS source URL, license, and HTTPS license URL." });
  }
  if (category && !["attractions", "landscapes", "architecture", "activities", "accommodation", "food-culture", "surroundings", "visitor-experiences"].includes(category)) {
    return res.status(400).json({ error: "Choose a supported photo category." });
  }

  const photoId = crypto.randomUUID();
  const keyPrefix = `gallery/${destination.id}/${photoId}`;
  let masterKey;
  let thumbnailKey;
  try {
    const prepared = await galleryStorage.prepare(req.file.buffer, req.file.mimetype);
    masterKey = `${keyPrefix}.webp`;
    thumbnailKey = `${keyPrefix}-thumb.webp`;
    const uploads = await Promise.allSettled([
      galleryStorage.upload(masterKey, prepared.master),
      galleryStorage.upload(thumbnailKey, prepared.thumbnail)
    ]);
    const uploadFailure = uploads.find(result => result.status === "rejected");
    if (uploadFailure) throw uploadFailure.reason;
    const imageUrl = uploads[0].value;
    const thumbnailUrl = uploads[1].value;
    const order = await dbGet("SELECT COALESCE(MAX(display_order), -1) + 1 AS nextOrder FROM gallery_photos WHERE location_id = ?", [destination.id]);
    await dbRun(`INSERT INTO gallery_photos (id, location_id, image_url, thumbnail_url, storage_key,
      title, description, photographer, source_name, source_url, license, license_url, category,
      image_hash, review_status, display_order, image_width, image_height)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`, [
      photoId, destination.id, imageUrl, thumbnailUrl, masterKey, title, description, photographer, sourceName,
      sourceUrl, license, licenseUrl, category, prepared.hash, Number(order?.nextOrder || 0), prepared.width, prepared.height
    ]);
    res.status(201).json({ saved: true, photo: { id: photoId, status: "pending" } });
  } catch (error) {
    for (const key of [masterKey, thumbnailKey].filter(Boolean)) {
      await galleryStorage.delete(key).catch(deleteError => console.error("Gallery object cleanup error:", deleteError.message));
    }
    console.error("Admin gallery upload error:", error.message);
    if (error.code === "23505" || /UNIQUE constraint failed/i.test(error.message)) {
      return res.status(409).json({ error: "This image is already assigned to a destination gallery." });
    }
    const status = /image|photo|40 megapixels|8 MB|supported/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: status === 400 ? error.message : "Could not store this gallery photo." });
  }
});

app.put("/api/admin/galleries/:locationId/photos/:photoId/image", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, receiveGalleryUpload, async (req, res) => {
  const { locationId, photoId } = req.params;
  if (!locationIdPattern.test(locationId)) return res.status(400).json({ error: "Invalid destination identifier." });
  if (!galleryStorage.available) return res.status(503).json({ error: "Gallery storage is not configured. Set the server-side S3-compatible storage settings." });
  if (!req.file) return res.status(400).json({ error: "Choose an image to replace the current photo." });
  let newKeys = [];
  try {
    const existing = await dbGet(`SELECT storage_key AS storageKey FROM gallery_photos
      WHERE id = ? AND location_id = ?`, [photoId, locationId]);
    if (!existing) return res.status(404).json({ error: "Gallery photo not found." });
    const prepared = await galleryStorage.prepare(req.file.buffer, req.file.mimetype);
    const duplicate = await dbGet("SELECT id FROM gallery_photos WHERE image_hash = ? AND id <> ?", [prepared.hash, photoId]);
    if (duplicate) return res.status(409).json({ error: "This image is already assigned to another destination gallery." });
    const prefix = `gallery/${locationId}/${photoId}-${crypto.randomUUID()}`;
    newKeys = [`${prefix}.webp`, `${prefix}-thumb.webp`];
    const uploads = await Promise.allSettled([
      galleryStorage.upload(newKeys[0], prepared.master),
      galleryStorage.upload(newKeys[1], prepared.thumbnail)
    ]);
    const failed = uploads.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    await dbRun(`UPDATE gallery_photos SET image_url = ?, thumbnail_url = ?, storage_key = ?,
      image_hash = ?, image_width = ?, image_height = ?, review_status = 'pending', is_featured = 0
      WHERE id = ? AND location_id = ?`, [
      uploads[0].value, uploads[1].value, newKeys[0], prepared.hash, prepared.width, prepared.height, photoId, locationId
    ]);
    if (existing.storageKey) await Promise.all([
      galleryStorage.delete(existing.storageKey),
      galleryStorage.delete(existing.storageKey.replace(/\.webp$/, "-thumb.webp"))
    ]).catch(error => console.error("Replaced gallery object cleanup error:", error.message));
    res.json({ replaced: true, status: "pending" });
  } catch (error) {
    await Promise.all(newKeys.map(key => galleryStorage.delete(key)
      .catch(deleteError => console.error("Gallery replacement cleanup error:", deleteError.message))));
    if (error.code === "23505" || /UNIQUE constraint failed/i.test(error.message)) {
      return res.status(409).json({ error: "This image is already assigned to another destination gallery." });
    }
    console.error("Gallery photo replacement error:", error.message);
    const status = /image|photo|40 megapixels|8 MB|supported/i.test(error.message) ? 400 : 500;
    res.status(status).json({ error: status === 400 ? error.message : "Could not replace this gallery image." });
  }
});

app.post("/api/admin/galleries/:locationId/suggestions/:pageId", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, async (req, res) => {
  const { locationId, pageId } = req.params;
  if (!locationIdPattern.test(locationId) || !/^\d{1,12}$/.test(pageId)) return res.status(400).json({ error: "Invalid destination or Commons photo identifier." });
  try {
    const destination = await getGalleryDestination(locationId);
    if (!destination) return res.status(404).json({ error: "Destination is not available for gallery management." });
    const candidates = await fetchCommonsCandidates(destination);
    const photo = candidates.find(candidate => candidate.pageId === Number(pageId));
    if (!photo) return res.status(404).json({ error: "That geotagged Commons photo is no longer available for this destination." });
    const order = await dbGet("SELECT COALESCE(MAX(display_order), -1) + 1 AS nextOrder FROM gallery_photos WHERE location_id = ?", [locationId]);
    const id = crypto.randomUUID();
    await dbRun(`INSERT INTO gallery_photos (id, location_id, image_url, thumbnail_url, title, description,
      photographer, source_name, source_url, license, license_url, image_hash, review_status,
      display_order, image_width, image_height)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`, [
      id, locationId, photo.imageUrl, photo.thumbnailUrl, photo.title, photo.description,
      photo.photographer, photo.sourceName, photo.sourceUrl, photo.license, photo.licenseUrl,
      photo.imageHash, Number(order?.nextOrder || 0), photo.width, photo.height
    ]);
    res.status(201).json({ saved: true, photo: { id, status: "pending" } });
  } catch (error) {
    if (error.code === "23505" || /UNIQUE constraint failed/i.test(error.message)) {
      return res.status(409).json({ error: "This image is already assigned to a destination gallery." });
    }
    console.error("Commons photo add error:", error.message);
    res.status(error.name === "TimeoutError" ? 504 : 503).json({ error: "Could not add that Commons photo." });
  }
});

app.put("/api/admin/galleries/:locationId/photos/:photoId", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, async (req, res) => {
  const { locationId, photoId } = req.params;
  if (!locationIdPattern.test(locationId)) return res.status(400).json({ error: "Invalid destination identifier." });
  const title = cleanPlaceText(req.body?.title, 240);
  const description = cleanPlaceText(req.body?.description, 1000);
  const photographer = cleanPlaceText(req.body?.photographer, 240);
  const sourceName = cleanPlaceText(req.body?.sourceName, 160);
  const sourceUrl = safeHttpsUrl(req.body?.sourceUrl);
  const license = cleanPlaceText(req.body?.license, 100);
  const licenseUrl = safeHttpsUrl(req.body?.licenseUrl);
  const category = cleanPlaceText(req.body?.category, 60);
  const featured = typeof req.body?.featured === "boolean" ? req.body.featured : null;
  if (!title || !sourceName || !sourceUrl || !license || !licenseUrl) {
    return res.status(400).json({ error: "Provide a title, source, HTTPS source URL, license, and HTTPS license URL." });
  }
  if (category && !["attractions", "landscapes", "architecture", "activities", "accommodation", "food-culture", "surroundings", "visitor-experiences"].includes(category)) {
    return res.status(400).json({ error: "Choose a supported photo category." });
  }
  try {
    const photo = await dbGet("SELECT id, review_status AS reviewStatus FROM gallery_photos WHERE id = ? AND location_id = ?", [photoId, locationId]);
    if (!photo) return res.status(404).json({ error: "Gallery photo not found." });
    if (featured === true && photo.reviewStatus !== "verified") return res.status(400).json({ error: "Only a verified photo can be featured." });
    if (featured === true) await dbRun("UPDATE gallery_photos SET is_featured = 0 WHERE location_id = ?", [locationId]);
    await dbRun(`UPDATE gallery_photos SET title = ?, description = ?, photographer = ?, source_name = ?,
      source_url = ?, license = ?, license_url = ?, category = ?, is_featured = COALESCE(?, is_featured)
      WHERE id = ? AND location_id = ?`, [
      title, description, photographer, sourceName, sourceUrl, license, licenseUrl, category,
      featured === null ? null : Number(featured), photoId, locationId
    ]);
    res.json({ saved: true });
  } catch (error) {
    console.error("Gallery metadata update error:", error.message);
    res.status(500).json({ error: "Could not update gallery photo details." });
  }
});

app.post("/api/admin/galleries/:locationId/photos/:photoId/verify", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, async (req, res) => {
  const { locationId, photoId } = req.params;
  if (!locationIdPattern.test(locationId)) return res.status(400).json({ error: "Invalid destination identifier." });
  try {
    const photo = await dbGet(`SELECT id, image_url AS imageUrl, review_status AS reviewStatus
      FROM gallery_photos WHERE id = ? AND location_id = ?`, [photoId, locationId]);
    if (!photo) return res.status(404).json({ error: "Gallery photo not found." });
    const imageUrl = safeHttpsUrl(photo.imageUrl, ["upload.wikimedia.org", "thumb.wikimedia.org", ...(galleryStorage.publicOrigin ? [new URL(galleryStorage.publicOrigin).hostname] : [])]);
    if (!imageUrl) return res.status(400).json({ error: "This photo has an unsupported image host." });
    const response = await fetch(imageUrl, { method: "HEAD", signal: AbortSignal.timeout(10000) });
    const finalUrl = safeHttpsUrl(response.url, ["upload.wikimedia.org", "thumb.wikimedia.org", ...(galleryStorage.publicOrigin ? [new URL(galleryStorage.publicOrigin).hostname] : [])]);
    if (response.status === 404 || response.status === 410) {
      await dbRun("UPDATE gallery_photos SET review_status = 'broken' WHERE id = ? AND location_id = ?", [photoId, locationId]);
      return res.status(422).json({ error: "The image source no longer exists; it is marked broken." });
    }
    if (!response.ok || !finalUrl) return res.status(502).json({ error: "The image source could not be verified right now." });
    if (!response.headers.get("content-type")?.toLocaleLowerCase().startsWith("image/")) {
      await dbRun("UPDATE gallery_photos SET review_status = 'broken' WHERE id = ? AND location_id = ?", [photoId, locationId]);
      return res.status(422).json({ error: "The source did not return an image; it is marked broken." });
    }
    await dbRun(`UPDATE gallery_photos SET review_status = 'verified',
      is_featured = CASE WHEN EXISTS (
        SELECT 1 FROM gallery_photos AS featured_photo
        WHERE featured_photo.location_id = ? AND featured_photo.is_featured = 1 AND featured_photo.id <> ?
      ) THEN is_featured ELSE 1 END WHERE id = ? AND location_id = ?`,
    [locationId, photoId, photoId, locationId]);
    res.json({ verified: true });
  } catch (error) {
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    console.error("Gallery photo verification error:", error.message);
    res.status(timedOut ? 504 : 502).json({ error: timedOut ? "Image verification timed out." : "Could not verify the image source." });
  }
});

app.put("/api/admin/galleries/:locationId/reorder", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, async (req, res) => {
  const { locationId } = req.params;
  const photoIds = req.body?.photoIds;
  if (!locationIdPattern.test(locationId) || !Array.isArray(photoIds) || photoIds.length > 200
    || photoIds.some(id => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))
    || new Set(photoIds).size !== photoIds.length) {
    return res.status(400).json({ error: "Provide a unique ordered list of gallery photo IDs." });
  }
  try {
    const existing = await dbAll("SELECT id FROM gallery_photos WHERE location_id = ?", [locationId]);
    if (existing.length !== photoIds.length || existing.some(photo => !photoIds.includes(photo.id))) {
      return res.status(400).json({ error: "The order must include every current photo exactly once." });
    }
    if (photoIds.length) {
      const cases = photoIds.map(() => "WHEN ? THEN ?").join(" ");
      const placeholders = photoIds.map(() => "?").join(",");
      const values = photoIds.flatMap((id, index) => [id, index]);
      await dbRun(`UPDATE gallery_photos SET display_order = CASE id ${cases} ELSE display_order END
        WHERE location_id = ? AND id IN (${placeholders})`, [...values, locationId, ...photoIds]);
    }
    res.json({ saved: true });
  } catch (error) {
    console.error("Gallery ordering error:", error.message);
    res.status(500).json({ error: "Could not save gallery photo order." });
  }
});

app.delete("/api/admin/galleries/:locationId/photos/:photoId", requireLogin, requireAdmin, requireCsrf, galleryAdminLimiter, async (req, res) => {
  const { locationId, photoId } = req.params;
  if (!locationIdPattern.test(locationId)) return res.status(400).json({ error: "Invalid destination identifier." });
  try {
    const photo = await dbGet("SELECT storage_key AS storageKey FROM gallery_photos WHERE id = ? AND location_id = ?", [photoId, locationId]);
    if (!photo) return res.status(404).json({ error: "Gallery photo not found." });
    await dbRun("DELETE FROM gallery_photos WHERE id = ? AND location_id = ?", [photoId, locationId]);
    if (photo.storageKey) await Promise.all([
      galleryStorage.delete(photo.storageKey),
      galleryStorage.delete(photo.storageKey.replace(/\.webp$/, "-thumb.webp"))
    ]).catch(error => console.error("Gallery object cleanup failed after photo deletion:", error.message));
    res.json({ deleted: true });
  } catch (error) {
    console.error("Gallery photo deletion error:", error.message);
    res.status(500).json({ error: "Could not delete gallery photo." });
  }
});

app.get("/api/locations/:locationId/photo", async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) {
    return res.status(400).json({ error: "Invalid location identifier." });
  }
  try {
    const photo = await dbGet(
      "SELECT image_data AS imageData, updated_at AS updatedAt, owner_user_id AS ownerUserId FROM place_photos WHERE location_id = ?",
      [req.params.locationId]
    );
    res.set("Cache-Control", "no-store");
    res.json({
      photo: photo && {
        imageData: photo.imageData,
        updatedAt: photo.updatedAt,
        canManage: Boolean(req.session.userId)
          && (photo.ownerUserId === null || photo.ownerUserId === req.session.userId)
      }
    });
  } catch (error) {
    console.error("Place photo lookup error:", error.message);
    res.status(500).json({ error: "Could not load the place photo." });
  }
});

app.get("/api/locations/:locationId", mapDataLimiter, async (req, res) => {
  const match = req.params.locationId.match(/^osm-(node|way|relation)-(\d+)$/);
  if (!match) return res.status(400).json({ error: "This lookup is only for mapped OpenStreetMap places." });

  const locationId = req.params.locationId;
  const cached = osmPlaceCache.get(locationId);
  if (cached && cached.expiresAt > Date.now()) {
    res.set("Cache-Control", "public, max-age=300");
    return res.json({ place: cached.place });
  }
  osmPlaceCache.delete(locationId);

  const query = `[out:json][timeout:15];${match[1]}(${match[2]});out center tags;`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(overpassUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "User-Agent": "WSE-Adventures/1.0 (OpenStreetMap place details)"
      },
      body: new URLSearchParams({ data: query }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`OpenStreetMap returned HTTP ${response.status}.`);
    const result = await response.json();
    if (!Array.isArray(result.elements)) throw new Error("OpenStreetMap returned invalid place details.");
    const place = normalizeOverpassElements(result.elements).find(item => item.id === locationId);
    if (!place) return res.status(404).json({ error: "This attraction could not be found in OpenStreetMap." });

    osmPlaceCache.set(locationId, { place, expiresAt: Date.now() + 10 * 60 * 1000 });
    if (osmPlaceCache.size > 500) osmPlaceCache.delete(osmPlaceCache.keys().next().value);
    res.set("Cache-Control", "public, max-age=300");
    res.json({ place });
  } catch (error) {
    const timedOut = error.name === "AbortError";
    console.error("OpenStreetMap place lookup error:", error.message);
    res.status(timedOut ? 504 : 503).json({
      error: timedOut ? "Place lookup timed out. Try again shortly." : "Mapped place details are temporarily unavailable."
    });
  } finally {
    clearTimeout(timeout);
  }
});

app.put("/api/locations/:locationId/photo", requireLogin, requireCsrf, photoUploadLimiter, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) {
    return res.status(400).json({ error: "Invalid location identifier." });
  }
  const imageData = validateProfileImage(req.body?.imageData);
  if (!imageData) {
    return res.status(400).json({ error: "Choose a valid PNG, JPEG or WebP image under 256 KB." });
  }
  try {
    await dbRun(`INSERT INTO place_photos (location_id, image_data, owner_user_id, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(location_id) DO UPDATE SET image_data = excluded.image_data,
        owner_user_id = excluded.owner_user_id, updated_at = CURRENT_TIMESTAMP
      WHERE place_photos.owner_user_id = excluded.owner_user_id OR place_photos.owner_user_id IS NULL`,
    [req.params.locationId, imageData, req.session.userId]);
    const savedPhoto = await dbGet("SELECT owner_user_id AS ownerUserId FROM place_photos WHERE location_id = ?", [req.params.locationId]);
    if (savedPhoto?.ownerUserId !== req.session.userId) {
      return res.status(403).json({ error: "Only the visitor who added this photo can replace it." });
    }
    res.set("Cache-Control", "no-store");
    res.json({ saved: true });
  } catch (error) {
    console.error("Place photo save error:", error.message);
    res.status(500).json({ error: "Could not save the place photo." });
  }
});

app.delete("/api/locations/:locationId/photo", requireLogin, requireCsrf, photoUploadLimiter, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) {
    return res.status(400).json({ error: "Invalid location identifier." });
  }
  try {
    const photo = await dbGet("SELECT owner_user_id AS ownerUserId FROM place_photos WHERE location_id = ?", [req.params.locationId]);
    if (photo && photo.ownerUserId !== null && photo.ownerUserId !== req.session.userId) {
      return res.status(403).json({ error: "Only the visitor who added this photo can remove it." });
    }
    await dbRun("DELETE FROM place_photos WHERE location_id = ? AND (owner_user_id = ? OR owner_user_id IS NULL)",
      [req.params.locationId, req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ deleted: true });
  } catch (error) {
    console.error("Place photo removal error:", error.message);
    res.status(500).json({ error: "Could not remove the place photo." });
  }
});

app.get("/api/locations/:locationId/photo-search", photoSearchLimiter, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)
    || typeof req.query.name !== "string"
    || req.query.name.trim().length < 1
    || req.query.name.trim().length > 120) {
    return res.status(400).json({ error: "A valid location and place name are required." });
  }
  const name = req.query.name.trim();
  const countryCode = typeof req.query.countryCode === "string" && /^[A-Z]{2}$/.test(req.query.countryCode)
    ? req.query.countryCode : "";
  const cacheKey = `${name.toLocaleLowerCase()}|${countryCode}`;
  const cached = photoSearchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return res.json({ photo: cached.photo });

  const search = new URLSearchParams({
    action: "query",
    format: "json",
    generator: "search",
    gsrsearch: `filetype:bitmap ${name} ${countryCode}`,
    gsrnamespace: "6",
    gsrlimit: "1",
    prop: "imageinfo",
    iiprop: "url|extmetadata",
    iiurlwidth: "1400"
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://commons.wikimedia.org/w/api.php?${search}`, {
      headers: { "User-Agent": "WSE-Adventures/1.0 (place photo lookup)" },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Wikimedia Commons returned HTTP ${response.status}.`);
    const result = await response.json();
    const page = Object.values(result.query?.pages || {})[0];
    const image = page?.imageinfo?.[0];
    const imageUrl = image?.thumburl || image?.url;
    let licenseUrl = null;
    try {
      const parsedLicenseUrl = new URL(image?.extmetadata?.LicenseUrl?.value || "");
      if (parsedLicenseUrl.protocol === "https:") licenseUrl = parsedLicenseUrl.href;
    } catch { }
    const photo = imageUrl && /^https:\/\/(?:upload|thumb)\.wikimedia\.org\//.test(imageUrl)
      ? {
        url: imageUrl,
        title: String(page.title || "").replace(/^File:/, ""),
        license: String(image.extmetadata?.LicenseShortName?.value || "Wikimedia Commons"),
        licenseUrl,
        artist: String(image.extmetadata?.Artist?.value || "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").slice(0, 240),
        sourceUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(String(page.title || "").replace(/ /g, "_"))}`
      }
      : null;
    photoSearchCache.set(cacheKey, { photo, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
    if (photoSearchCache.size > 300) photoSearchCache.delete(photoSearchCache.keys().next().value);
    res.set("Cache-Control", "public, max-age=21600");
    res.json({ photo });
  } catch (error) {
    const timedOut = error.name === "AbortError";
    console.error("Place photo search error:", error.message);
    res.status(timedOut ? 504 : 503).json({
      error: timedOut ? "Place photo search timed out. Try again shortly." : "Place photo search is temporarily unavailable."
    });
  } finally {
    clearTimeout(timeout);
  }
});

app.get("/api/weather", mapDataLimiter, async (req, res) => {
  const latitude = typeof req.query.latitude === "string" && req.query.latitude.trim() ? Number(req.query.latitude) : NaN;
  const longitude = typeof req.query.longitude === "string" && req.query.longitude.trim() ? Number(req.query.longitude) : NaN;
  const temperatureUnit = req.query.temperatureUnit === undefined ? "celsius" : req.query.temperatureUnit;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
    || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180
    || !["celsius", "fahrenheit"].includes(temperatureUnit)) {
    return res.status(400).json({ error: "Enter valid coordinates and a supported temperature unit." });
  }
  const roundedLatitude = Math.round(latitude * 1000) / 1000;
  const roundedLongitude = Math.round(longitude * 1000) / 1000;
  const cacheKey = `${roundedLatitude},${roundedLongitude},${temperatureUnit}`;
  const cached = weatherCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    res.set("Cache-Control", "public, max-age=600");
    return res.json(cached.data);
  }

  const query = new URLSearchParams({
    latitude: String(roundedLatitude),
    longitude: String(roundedLongitude),
    current: "temperature_2m,relative_humidity_2m,apparent_temperature,is_day,precipitation,weather_code,wind_speed_10m",
    temperature_unit: temperatureUnit,
    wind_speed_unit: temperatureUnit === "fahrenheit" ? "mph" : "kmh",
    timezone: "auto"
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`https://api.open-meteo.com/v1/forecast?${query}`, { signal: controller.signal });
    if (!response.ok) throw new Error(`Open-Meteo returned HTTP ${response.status}.`);
    const result = await response.json();
    if (!result.current || !Number.isFinite(result.current.temperature_2m)) {
      throw new Error("Open-Meteo returned incomplete current conditions.");
    }
    const data = { current: result.current, units: result.current_units, timezone: result.timezone };
    weatherCache.set(cacheKey, { data, expiresAt: Date.now() + 10 * 60 * 1000 });
    if (weatherCache.size > 500) weatherCache.delete(weatherCache.keys().next().value);
    res.set("Cache-Control", "public, max-age=600");
    res.json(data);
  } catch (error) {
    const timedOut = error.name === "AbortError";
    console.error("Current weather lookup error:", error.message);
    res.status(timedOut ? 504 : 503).json({
      error: timedOut ? "Current weather lookup timed out. Try again shortly." : "Current weather is temporarily unavailable."
    });
  } finally {
    clearTimeout(timeout);
  }
});

async function getLocationReviews(locationId, userId) {
  const summary = await dbGet(
    "SELECT COUNT(*) AS reviewCount, ROUND(AVG(rating), 1) AS averageRating FROM place_reviews WHERE location_id = ?",
    [locationId]
  );
  const reviews = await dbAll(
    `SELECT place_reviews.rating, place_reviews.comment, place_reviews.created_at AS createdAt, users.name AS author
      FROM place_reviews JOIN users ON users.id = place_reviews.user_id
      WHERE place_reviews.location_id = ? ORDER BY place_reviews.created_at DESC, place_reviews.id DESC LIMIT 20`,
    [locationId]
  );
  const myReview = userId
    ? await dbGet("SELECT rating, comment FROM place_reviews WHERE location_id = ? AND user_id = ?", [locationId, userId])
    : null;
  return {
    reviewCount: Number(summary.reviewCount),
    averageRating: summary.averageRating === null ? null : Number(summary.averageRating),
    reviews,
    myReview
  };
}

app.get("/api/locations/:locationId/reviews", async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) {
    return res.status(400).json({ error: "Invalid location identifier." });
  }
  try {
    res.set("Cache-Control", "no-store");
    res.json(await getLocationReviews(req.params.locationId, req.session.userId));
  } catch (error) {
    console.error("Location review lookup error:", error.message);
    res.status(500).json({ error: "Could not load location feedback." });
  }
});

app.post("/api/locations/:locationId/reviews", requireLogin, requireCsrf, reviewLimiter, async (req, res) => {
  if (!locationIdPattern.test(req.params.locationId)) {
    return res.status(400).json({ error: "Invalid location identifier." });
  }
  const { rating, comment } = req.body || {};
  const cleanComment = typeof comment === "string" ? comment.trim() : "";
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "Choose a rating from 1 to 5." });
  }
  if (cleanComment.length < 10 || cleanComment.length > 1000) {
    return res.status(400).json({ error: "Feedback must be between 10 and 1,000 characters." });
  }
  try {
    await dbRun(
      `INSERT INTO place_reviews (location_id, user_id, rating, comment) VALUES (?, ?, ?, ?)
       ON CONFLICT(location_id, user_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment, created_at = CURRENT_TIMESTAMP`,
      [req.params.locationId, req.session.userId, rating, cleanComment]
    );
    res.set("Cache-Control", "no-store");
    res.json(await getLocationReviews(req.params.locationId, req.session.userId));
  } catch (error) {
    console.error("Location review save error:", error.message);
    res.status(500).json({ error: "Could not save your feedback." });
  }
});

app.get("/api/csrf", (req, res) => {
  res.set("Cache-Control", "no-store");
  const csrfToken = req.session.csrfToken || createCsrfToken(req);
  res.json({ csrfToken });
});

app.post("/api/register", authRegistrationLimiter, requireCsrf, async (req, res) => {
  try {
    const { name, email, password } = req.body || {};
    if (typeof name !== "string" || typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "Enter your name, email and password." });
    }
    if (!emailSender.isConfigured()) {
      return res.status(503).json({ error: "Email verification is not available right now. Please try again later." });
    }
    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();
    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: "Name must be between 2 and 80 characters." });
    }
    if (!isValidEmail(cleanEmail)) {
      return res.status(400).json({ error: "Enter a valid email address." });
    }
    if (password.length < 12 || password.length > 128) {
      return res.status(400).json({ error: "Password must be between 12 and 128 characters." });
    }
    const existing = await dbGet("SELECT id FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(pending_email) = LOWER(?)", [cleanEmail, cleanEmail]);
    if (existing) return res.status(409).json({ error: "An account with that email already exists." });

    const passwordHash = await bcrypt.hash(password, 12);
    const created = await dbRun(
      "INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?) RETURNING id",
      [cleanName, cleanEmail, passwordHash]
    );
    const role = configuredAdminUserIds.has(created.lastID) ? "admin" : "user";
    if (role === "admin") await dbRun("UPDATE users SET role = 'admin' WHERE id = ?", [created.lastID]);
    await recordActivity({
      userId: created.lastID, actorUserId: created.lastID, eventType: "account.registered",
      description: "An account was created."
    });
    const verificationUser = { id: created.lastID, name: cleanName, email: cleanEmail };
    try {
      await sendVerificationEmail(verificationUser);
    } catch (error) {
      console.error("Registration verification delivery error:", error.message);
      return res.status(503).json({
        code: "email_verification_delivery_failed",
        error: "Your account was created, but the verification email could not be sent. Request another link to continue."
      });
    }
    res.status(201).json({
      requiresEmailVerification: true,
      message: "Check your inbox for a confirmation link. You can sign in after verifying your email.",
      user: { id: created.lastID, name: cleanName, email: cleanEmail, role, status: "active", emailVerified: false },
      csrfToken: req.session.csrfToken
    });
  } catch (err) {
    if (err && ["SQLITE_CONSTRAINT", "23505"].includes(err.code)) {
      return res.status(409).json({ error: "An account with that email already exists." });
    }
    console.error("Registration error:", err.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

app.post("/api/email/verification-request", accountRecoveryLimiter, requireCsrf, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (!emailSender.isConfigured()) return res.status(503).json({ error: "Email delivery is not available right now." });
  try {
    const user = await dbGet("SELECT id, email, pending_email AS pendingEmail, email_verified_at AS emailVerifiedAt FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(pending_email) = LOWER(?)", [email, email]);
    if (user) {
      const purpose = user.pendingEmail?.toLowerCase() === email ? "email_change" : "email_verification";
      if (purpose === "email_change" || !user.emailVerifiedAt) await sendVerificationEmail(user, purpose);
    }
    res.set("Cache-Control", "no-store");
    res.status(202).json({ message: "If that address is registered and needs verification, a link was sent." });
  } catch (error) {
    console.error("Verification request error:", error.message);
    res.set("Cache-Control", "no-store");
    res.status(202).json({ message: "If that address is registered and needs verification, a link was sent." });
  }
});

app.post("/api/password/forgot", accountRecoveryLimiter, requireCsrf, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
  if (!emailSender.isConfigured()) return res.status(503).json({ error: "Password recovery email is not available right now." });
  try {
    const user = await dbGet("SELECT id, email, email_verified_at AS emailVerifiedAt, status FROM users WHERE email = ?", [email]);
    if (user?.emailVerifiedAt && user.status === "active") await sendPasswordResetEmail(user);
    res.set("Cache-Control", "no-store");
    res.status(202).json({ message: "If an active, verified account uses that address, a password reset link was sent." });
  } catch (error) {
    console.error("Password recovery request error:", error.message);
    res.set("Cache-Control", "no-store");
    res.status(202).json({ message: "If an active, verified account uses that address, a password reset link was sent." });
  }
});

app.post("/api/email/verify", authVerificationLimiter, requireCsrf, async (req, res) => {
  try {
    const rawToken = req.body?.token;
    let purpose = "email_verification";
    let tokenRecord = await consumeAccountToken(rawToken, purpose);
    if (!tokenRecord) {
      purpose = "email_change";
      tokenRecord = await consumeAccountToken(rawToken, purpose);
    }
    if (!tokenRecord) return res.status(400).json({ error: "This confirmation link is invalid or expired. Request a new one." });
    const userId = tokenRecord.userId;
    const user = await dbGet("SELECT id, name, email, role, status, pending_email AS pendingEmail FROM users WHERE id = ?", [userId]);
    if (!user || user.status !== "active") return res.status(400).json({ error: "This account cannot be activated. Contact support." });
    if (purpose === "email_change") {
      const pendingEmail = user.pendingEmail?.trim().toLowerCase();
      if (!pendingEmail || pendingEmail !== tokenRecord.targetEmail) {
        return res.status(400).json({ error: "This email change is no longer pending. Request a new confirmation link." });
      }
      const conflict = await dbGet("SELECT id FROM users WHERE id <> ? AND (email = ? OR pending_email = ?)", [userId, pendingEmail, pendingEmail]);
      if (conflict) return res.status(409).json({ error: "That email address is already associated with another account." });
      await dbRun("UPDATE users SET email = ?, pending_email = NULL, email_verified_at = CURRENT_TIMESTAMP WHERE id = ?", [pendingEmail, userId]);
      await dbRun("DELETE FROM account_tokens WHERE user_id = ?", [userId]);
      await emailSender.sendEmailChangeNotice(user.email, pendingEmail).catch(error => console.error("Email change security notice error:", error.message));
      await recordActivity({ userId, actorUserId: userId, eventType: "account.email.changed", description: "The account email address was changed after confirmation." });
      await createNotification({ userId, category: "security", title: "Email address changed", message: "Your account email address was changed after confirmation.", href: "/settings" });
    } else {
      if (user.email.toLowerCase() !== tokenRecord.targetEmail.toLowerCase()) {
        return res.status(400).json({ error: "This confirmation link is no longer valid. Request a new one." });
      }
      await dbRun("UPDATE users SET email_verified_at = COALESCE(email_verified_at, CURRENT_TIMESTAMP) WHERE id = ?", [userId]);
      await dbRun("DELETE FROM account_tokens WHERE user_id = ? AND purpose = 'email_verification'", [userId]);
      await recordActivity({ userId, actorUserId: userId, eventType: "account.email.verified", description: "The account email address was verified." });
      await createNotification({ userId, category: "account", title: "Email verified", message: "Your account is ready. Set your preferences and start exploring.", href: "/dashboard" });
    }
    let isAuthenticated = false;
    let csrfToken = null;
    if (purpose === "email_verification" && (!req.session.userId || req.session.userId === userId)) {
      await regenerateSession(req);
      req.session.userId = userId;
      csrfToken = createCsrfToken(req);
      await saveSession(req);
      await recordActiveSession(req, userId, true);
      isAuthenticated = true;
    } else if (purpose === "email_change" && req.session.userId === userId) {
      csrfToken = req.session.csrfToken || createCsrfToken(req);
      await saveSession(req);
      await recordActiveSession(req, userId, true);
      isAuthenticated = true;
    }
    const verifiedUser = await dbGet("SELECT id, name, email, role, status, email_verified_at AS emailVerifiedAt, pending_email AS pendingEmail FROM users WHERE id = ?", [userId]);
    res.set("Cache-Control", "no-store");
    res.json({
      message: purpose === "email_change" ? "Email address changed." : "Email verified.",
      isAuthenticated,
      ...(isAuthenticated ? { user: cleanUser(verifiedUser), csrfToken } : {})
    });
  } catch (error) {
    console.error("Email verification error:", error.message);
    res.status(500).json({ error: "Could not verify this email address." });
  }
});

app.post("/api/password/reset", authPasswordLimiter, requireCsrf, async (req, res) => {
  try {
    const { token, newPassword } = req.body || {};
    if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128) {
      return res.status(400).json({ error: "Password must be between 12 and 128 characters." });
    }
    const tokenRecord = await consumeAccountToken(token, "password_reset");
    if (!tokenRecord) return res.status(400).json({ error: "This reset link is invalid or expired. Request a new one." });
    const userId = tokenRecord.userId;
    const resetTarget = await dbGet("SELECT email, status FROM users WHERE id = ?", [userId]);
    if (!resetTarget || resetTarget.status !== "active" || resetTarget.email.toLowerCase() !== tokenRecord.targetEmail.toLowerCase()) {
      return res.status(400).json({ error: "This reset link is no longer valid. Request a new one." });
    }
    await dbRun("UPDATE users SET password_hash = ? WHERE id = ?", [await bcrypt.hash(newPassword, 12), userId]);
    await dbRun("DELETE FROM account_tokens WHERE user_id = ?", [userId]);
    await discoverUserSessions(userId);
    const sessions = await dbAll("SELECT session_id AS sessionId FROM active_sessions WHERE user_id = ?", [userId]);
    for (const item of sessions) await destroyStoredSession(item.sessionId);
    await dbRun("DELETE FROM active_sessions WHERE user_id = ?", [userId]);
    if (dbPool) await dbPool.query("DELETE FROM wise_sessions WHERE sess->>'userId' = $1", [String(userId)]);
    await recordActivity({ userId, actorUserId: userId, eventType: "security.password.recovered", description: "Account password was reset using email recovery." });
    res.set("Cache-Control", "no-store");
    res.json({ message: "Your password was reset. Sign in with your new password." });
  } catch (error) {
    console.error("Password reset error:", error.message);
    res.status(500).json({ error: "Could not reset your password." });
  }
});

app.post("/api/login", authLoginLimiter, requireCsrf, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (typeof email !== "string" || typeof password !== "string" || email.length > 254 || password.length > 128) {
      return res.status(400).json({ error: "Enter a valid email and password." });
    }
    const user = await dbGet(
      "SELECT id, name, email, password_hash, role, status, email_verified_at AS emailVerifiedAt, pending_email AS pendingEmail, created_at AS createdAt FROM users WHERE email = ?",
      [email.trim().toLowerCase()]
    );
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      await recordActivity({
        eventType: "auth.login.failed", status: "warning",
        description: "A sign-in attempt failed."
      });
      return res.status(401).json({ error: "Invalid email or password." });
    }
    if (user.status !== "active") {
      await recordActivity({
        userId: user.id, eventType: "auth.login.blocked", status: "warning",
        description: "A sign-in attempt was blocked for an inactive account."
      });
      return res.status(403).json({ error: "This account is inactive. Contact an administrator." });
    }
    if (!user.emailVerifiedAt) {
      try { await sendVerificationEmail(user); }
      catch (error) { console.error("Login verification delivery error:", error.message); }
      return res.status(403).json({
        code: "email_verification_required",
        error: "Verify your email address before signing in. We sent a confirmation link if delivery is available."
      });
    }
    await regenerateSession(req);
    req.session.userId = user.id;
    const csrfToken = createCsrfToken(req);
    await saveSession(req);
    await recordActiveSession(req, user.id);
    await recordActivity({
      userId: user.id, actorUserId: user.id, eventType: "auth.login",
      description: "Signed in successfully."
    });
    await createNotification({
      userId: user.id, category: "security", title: "New sign-in",
      message: "Your WSE Adventures account was just signed in to.",
      href: "/settings"
    });
    res.json({ user: cleanUser(user), csrfToken });
  } catch (err) {
    console.error("Login error:", err.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

app.get("/api/me", requireLogin, async (req, res) => {
  try {
    const user = await dbGet("SELECT id, name, email, profile_image AS profileImage, role, status, email_verified_at AS emailVerifiedAt, pending_email AS pendingEmail, created_at AS createdAt FROM users WHERE id = ?", [req.session.userId]);
    if (!user) {
      req.session.destroy(() => { });
      return res.status(401).json({ error: "Account not found. Please sign in again." });
    }
    res.set("Cache-Control", "no-store");
    res.json({ user });
  } catch (err) {
    console.error("Account lookup error:", err.message);
    res.status(500).json({ error: "Could not load account details." });
  }
});

app.get("/api/session", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!req.session.userId) return res.json({ user: null });
  try {
    const user = await dbGet("SELECT id, name, email, role, status, email_verified_at AS emailVerifiedAt, pending_email AS pendingEmail FROM users WHERE id = ?", [req.session.userId]);
    if (!user || user.status !== "active" || !user.emailVerifiedAt) {
      if (user && user.status === "active" && !user.emailVerifiedAt) {
        try { await sendVerificationEmail(user); }
        catch (error) { console.error("Session verification delivery error:", error.message); }
      }
      req.session.destroy(error => {
        if (error) console.error("Expired session cleanup error:", error.message);
      });
      return res.json({ user: null });
    }
    await recordActiveSession(req, user.id);
    res.json({ user: cleanUser(user) });
  } catch (error) {
    console.error("Session status error:", error.message);
    res.status(500).json({ error: "Could not load session status." });
  }
});

app.patch("/api/me", requireLogin, requireCsrf, async (req, res) => {
  try {
    const input = req.body || {};
    const current = await dbGet("SELECT id, name, email, pending_email AS pendingEmail, password_hash AS passwordHash, profile_image AS profileImage FROM users WHERE id = ?", [req.session.userId]);
    if (!current) return res.status(401).json({ error: "Account not found. Please sign in again." });
    const cleanName = input.name === undefined ? current.name : (typeof input.name === "string" ? input.name.trim() : "");
    const cleanEmail = input.email === undefined ? current.email : (typeof input.email === "string" ? input.email.trim().toLowerCase() : "");
    if (cleanName.length < 2 || cleanName.length > 80) {
      return res.status(400).json({ error: "Display name must be between 2 and 80 characters." });
    }
    if (!isValidEmail(cleanEmail)) {
      return res.status(400).json({ error: "Enter a valid email address." });
    }
    if (cleanEmail !== current.email
      && (typeof input.currentPassword !== "string" || !(await bcrypt.compare(input.currentPassword, current.passwordHash)))) {
      return res.status(403).json({ error: "Enter your current password to change your email address." });
    }
    if (cleanEmail !== current.email && await dbGet("SELECT id FROM users WHERE id <> ? AND (email = ? OR pending_email = ?)", [req.session.userId, cleanEmail, cleanEmail])) {
      return res.status(409).json({ error: "An account with that email already exists." });
    }
    let profileImage = current.profileImage;
    if (Object.hasOwn(input, "profileImage")) {
      profileImage = validateProfileImage(input.profileImage);
      if (profileImage === undefined) return res.status(400).json({ error: "Choose a valid PNG, JPEG or WebP image under 256 KB." });
    }
    const emailChanged = cleanEmail !== current.email;
    const pendingEmail = emailChanged ? cleanEmail : current.pendingEmail;
    await dbRun("UPDATE users SET name = ?, pending_email = ?, profile_image = ? WHERE id = ?", [cleanName, pendingEmail, profileImage, req.session.userId]);
    const user = await dbGet("SELECT id, name, email, pending_email AS pendingEmail, email_verified_at AS emailVerifiedAt, profile_image AS profileImage, role, status, created_at AS createdAt FROM users WHERE id = ?", [req.session.userId]);
    if (!user) return res.status(401).json({ error: "Account not found. Please sign in again." });
    if (emailChanged) {
      await sendVerificationEmail(user, "email_change");
    }
    if (cleanName !== current.name || emailChanged || profileImage !== current.profileImage) {
      await recordActivity({
        userId: user.id, actorUserId: user.id, eventType: "account.profile.updated",
        description: "Account profile information was updated."
      });
      await createNotification({
        userId: user.id, category: emailChanged ? "security" : "account", title: emailChanged ? "Email change awaiting confirmation" : "Profile updated",
        message: emailChanged ? "Confirm the new address to complete your email change. Your current email remains active until then." : "Your account profile information was updated.",
        href: "/settings"
      });
    }
    res.set("Cache-Control", "no-store");
    res.json({ user });
  } catch (err) {
    console.error("Profile update error:", err.message);
    if (["SQLITE_CONSTRAINT", "23505"].includes(err.code)) {
      return res.status(409).json({ error: "That email address is already associated with another account." });
    }
    res.status(500).json({ error: "Could not update your profile." });
  }
});

app.get("/api/me/settings", requireLogin, async (req, res) => {
  try {
    const [user, preferences, settings] = await Promise.all([
      dbGet("SELECT id, name, email, pending_email AS pendingEmail, email_verified_at AS emailVerifiedAt, created_at AS createdAt FROM users WHERE id = ?", [req.session.userId]),
      getPreferences(req.session.userId),
      getAppSettings(req.session.userId)
    ]);
    if (!user) return res.status(401).json({ error: "Account not found. Please sign in again." });
    res.set("Cache-Control", "no-store");
    res.json({ user, preferences, settings, version: appVersion, availability: { emailNotifications: false, webNotifications: false, twoFactor: false, accountEmailVerification: true, passwordRecovery: true } });
  } catch (error) {
    console.error("Settings load error:", error.message);
    res.status(500).json({ error: "Could not load your settings." });
  }
});

app.patch("/api/me/settings", requireLogin, requireCsrf, async (req, res) => {
  const input = req.body || {};
  try {
    if (Object.hasOwn(input, "settings")) {
      const validationError = validateAppSettingsPatch(input.settings);
      if (validationError) return res.status(400).json({ error: validationError });
      const currentSettings = await getAppSettings(req.session.userId);
      const nextSettings = mergeAppSettings(currentSettings, input.settings);
      await dbRun(`INSERT INTO user_app_settings (user_id, settings_json, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = CURRENT_TIMESTAMP`,
      [req.session.userId, JSON.stringify(nextSettings)]);
      if (Object.hasOwn(input.settings, "appearance")) {
        await dbRun(`UPDATE user_preferences SET theme = ?, accent = ?, font_size = ?, time_zone = ?,
          date_format = ?, time_format = ? WHERE user_id = ?`,
        [nextSettings.appearance.theme, nextSettings.appearance.accent, nextSettings.appearance.fontSize,
          nextSettings.appearance.timeZone, nextSettings.appearance.dateFormat, nextSettings.appearance.timeFormat,
          req.session.userId]);
      }
      await recordActivity({
        userId: req.session.userId, actorUserId: req.session.userId,
        eventType: "account.settings.updated", description: "Account settings were updated."
      });
      res.set("Cache-Control", "no-store");
      return res.json({ settings: nextSettings, preferences: await getPreferences(req.session.userId) });
    }
    const current = await getPreferences(req.session.userId);
    const next = { ...current };
    const choices = [
      ["theme", allowedThemes], ["accent", allowedAccents], ["fontSize", allowedFontSizes],
      ["timeZone", allowedTimeZones], ["dateFormat", allowedDateFormats], ["timeFormat", allowedTimeFormats],
      ["provider", allowedAgentProviders]
    ];
    for (const [key, allowed] of choices) {
      if (input[key] === undefined) continue;
      if (typeof input[key] !== "string" || !allowed.has(input[key])) {
        return res.status(400).json({ error: `Choose a supported ${key === "timeZone" ? "time zone" : key.replace(/[A-Z]/g, letter => " " + letter.toLowerCase())}.` });
      }
      next[key] = input[key];
    }
    if (input.provider === "openai" && !process.env.OPENAI_API_KEY) {
      return res.status(400).json({ error: "OpenAI credentials are not configured on the server." });
    }
    if (input.provider === "huggingface" && !process.env.HF_TOKEN) {
      return res.status(400).json({ error: "Hugging Face credentials are not configured on the server." });
    }
    if (input.enabledAgents !== undefined) {
      if (!Array.isArray(input.enabledAgents)
        || input.enabledAgents.length < 1
        || input.enabledAgents.length > AGENTS.length
        || input.enabledAgents.some(id => typeof id !== "string" || !DEFAULT_ENABLED_AGENTS.includes(id))
        || new Set(input.enabledAgents).size !== input.enabledAgents.length) {
        return res.status(400).json({ error: "Keep at least one supported AI agent enabled." });
      }
      next.enabledAgents = DEFAULT_ENABLED_AGENTS.filter(id => input.enabledAgents.includes(id));
    }
    if (input.approvalRequired !== undefined) {
      if (typeof input.approvalRequired !== "boolean") return res.status(400).json({ error: "Approval preference must be on or off." });
      next.approvalRequired = input.approvalRequired;
    }
    await dbRun(`INSERT INTO user_preferences
      (user_id, theme, accent, font_size, time_zone, date_format, time_format, provider, enabled_agents, approval_required)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET theme = excluded.theme, accent = excluded.accent,
      font_size = excluded.font_size, time_zone = excluded.time_zone, date_format = excluded.date_format,
      time_format = excluded.time_format, provider = excluded.provider, enabled_agents = excluded.enabled_agents,
      approval_required = excluded.approval_required`,
    [req.session.userId, next.theme, next.accent, next.fontSize, next.timeZone, next.dateFormat,
      next.timeFormat, next.provider, JSON.stringify(next.enabledAgents), next.approvalRequired ? 1 : 0]);
    await recordActivity({
      userId: req.session.userId, actorUserId: req.session.userId,
      eventType: "account.settings.updated", description: "Account settings were updated."
    });
    res.set("Cache-Control", "no-store");
    res.json({ preferences: next });
  } catch (error) {
    console.error("Settings save error:", error.message);
    res.status(500).json({ error: "Could not save your settings." });
  }
});

app.get("/api/me/dashboard", requireLogin, async (req, res) => {
  try {
    const user = await dbGet(`SELECT id, name, email, profile_image AS profileImage, role, status,
      created_at AS createdAt FROM users WHERE id = ?`, [req.session.userId]);
    const [activity, unreadCount, sessionCount] = await Promise.all([
      dbAll(`SELECT event_type AS eventType, status, description, created_at AS createdAt
        FROM activity_events WHERE user_id = ? ORDER BY id DESC LIMIT 8`, [req.session.userId]),
      dbGet("SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL", [req.session.userId]),
      dbGet("SELECT COUNT(*) AS count FROM active_sessions WHERE user_id = ?", [req.session.userId])
    ]);
    const runs = (await listRuns(agentRunFilePath, req.session.userId, agentRunStore)).slice(0, 5)
      .map(run => ({ id: run.id, task: run.task, status: run.status, createdAt: run.createdAt, updatedAt: run.updatedAt }));
    const notifications = await dbAll(`SELECT id, category, title, message, href, created_at AS createdAt, read_at AS readAt
      FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT 5`, [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({
      user: cleanUser(user),
      activity,
      notifications: notifications.map(item => ({ ...item, isRead: Boolean(item.readAt) })),
      unreadCount: Number(unreadCount?.count || 0),
      activeSessionCount: Number(sessionCount?.count || 0),
      agentRuns: runs,
      integrations: { githubConfigured: Boolean(process.env.GITHUB_TOKEN) }
    });
  } catch (error) {
    console.error("User dashboard load error:", error.message);
    res.status(500).json({ error: "Could not load your dashboard." });
  }
});

app.get("/api/me/notifications", requireLogin, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 30, 1), 50);
  const beforeId = req.query.before;
  if (beforeId !== undefined && (!/^\d+$/.test(String(beforeId)) || Number(beforeId) < 1)) {
    return res.status(400).json({ error: "Notification cursor is invalid." });
  }
  try {
    const conditions = beforeId ? "AND id < ?" : "";
    const params = beforeId ? [req.session.userId, Number(beforeId), limit] : [req.session.userId, limit];
    const notifications = await dbAll(`SELECT id, category, title, message, href, created_at AS createdAt, read_at AS readAt
      FROM notifications WHERE user_id = ? ${conditions} ORDER BY id DESC LIMIT ?`, params);
    res.set("Cache-Control", "no-store");
    res.json({
      notifications: notifications.map(item => ({ ...item, isRead: Boolean(item.readAt) })),
      nextBeforeId: notifications.length === limit ? notifications[notifications.length - 1].id : null
    });
  } catch (error) {
    console.error("Notification list error:", error.message);
    res.status(500).json({ error: "Could not load notifications." });
  }
});

app.get("/api/me/notifications/unread-count", requireLogin, async (req, res) => {
  try {
    const row = await dbGet("SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL", [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ unreadCount: Number(row?.count || 0) });
  } catch (error) {
    console.error("Notification count error:", error.message);
    res.status(500).json({ error: "Could not load unread notifications." });
  }
});

app.patch("/api/me/notifications/:notificationId/read", requireLogin, requireCsrf, async (req, res) => {
  if (!/^\d+$/.test(req.params.notificationId) || Number(req.params.notificationId) < 1) {
    return res.status(400).json({ error: "Notification identifier is invalid." });
  }
  try {
    const result = await dbGet("SELECT id, read_at AS readAt FROM notifications WHERE id = ? AND user_id = ?", [Number(req.params.notificationId), req.session.userId]);
    if (!result) return res.status(404).json({ error: "Notification not found." });
    if (!result.readAt) await dbRun("UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?", [result.id, req.session.userId]);
    const count = await dbGet("SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL", [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ notification: { id: result.id, isRead: true }, unreadCount: Number(count?.count || 0) });
  } catch (error) {
    console.error("Notification update error:", error.message);
    res.status(500).json({ error: "Could not update notification." });
  }
});

app.post("/api/me/notifications/read-all", requireLogin, requireCsrf, async (req, res) => {
  try {
    const result = await dbGet("SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL", [req.session.userId]);
    await dbRun("UPDATE notifications SET read_at = CURRENT_TIMESTAMP WHERE user_id = ? AND read_at IS NULL", [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ updated: Number(result?.count || 0), unreadCount: 0 });
  } catch (error) {
    console.error("Mark all notifications read error:", error.message);
    res.status(500).json({ error: "Could not mark notifications as read." });
  }
});

app.delete("/api/me/notifications/:notificationId", requireLogin, requireCsrf, async (req, res) => {
  if (!/^\d+$/.test(req.params.notificationId) || Number(req.params.notificationId) < 1) {
    return res.status(400).json({ error: "Notification identifier is invalid." });
  }
  try {
    const found = await dbGet("SELECT id FROM notifications WHERE id = ? AND user_id = ?", [Number(req.params.notificationId), req.session.userId]);
    if (!found) return res.status(404).json({ error: "Notification not found." });
    await dbRun("DELETE FROM notifications WHERE id = ? AND user_id = ?", [found.id, req.session.userId]);
    const count = await dbGet("SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND read_at IS NULL", [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ deleted: true, unreadCount: Number(count?.count || 0) });
  } catch (error) {
    console.error("Notification delete error:", error.message);
    res.status(500).json({ error: "Could not delete notification." });
  }
});

app.get("/api/me/search-history", requireLogin, async (req, res) => {
  try {
    const history = await dbAll("SELECT query, created_at AS createdAt FROM user_search_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 50", [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ history });
  } catch (error) {
    console.error("Search history load error:", error.message);
    res.status(500).json({ error: "Could not load search history." });
  }
});

app.post("/api/me/search-history", requireLogin, requireCsrf, async (req, res) => {
  try {
    const query = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    if (!query || query.length > 160) return res.status(400).json({ error: "Search text must be between 1 and 160 characters." });
    const settings = await getAppSettings(req.session.userId);
    if (!settings.discovery.searchHistory || !settings.privacy.searchHistory) {
      return res.status(200).json({ saved: false });
    }
    await dbRun("INSERT INTO user_search_history (user_id, query) VALUES (?, ?)", [req.session.userId, query]);
    await dbRun(`DELETE FROM user_search_history WHERE user_id = ? AND id NOT IN
      (SELECT id FROM user_search_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 50)`,
    [req.session.userId, req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.status(201).json({ saved: true });
  } catch (error) {
    console.error("Search history save error:", error.message);
    res.status(500).json({ error: "Could not save search history." });
  }
});

app.delete("/api/me/search-history", requireLogin, requireCsrf, async (req, res) => {
  try {
    await dbRun("DELETE FROM user_search_history WHERE user_id = ?", [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ message: "Search history cleared." });
  } catch (error) {
    console.error("Search history clear error:", error.message);
    res.status(500).json({ error: "Could not clear search history." });
  }
});

app.post("/api/me/password", requireLogin, requireCsrf, authPasswordLimiter, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== "string" || typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128) {
      return res.status(400).json({ error: "Enter your current password and a new password between 12 and 128 characters." });
    }
    const user = await dbGet("SELECT password_hash AS passwordHash FROM users WHERE id = ?", [req.session.userId]);
    if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return res.status(403).json({ error: "Your current password is incorrect." });
    }
    if (await bcrypt.compare(newPassword, user.passwordHash)) {
      return res.status(400).json({ error: "Choose a new password that differs from your current one." });
    }
    await dbRun("UPDATE users SET password_hash = ? WHERE id = ?", [await bcrypt.hash(newPassword, 12), req.session.userId]);
    await discoverUserSessions(req.session.userId);
    const others = await dbAll("SELECT session_id AS sessionId FROM active_sessions WHERE user_id = ? AND session_id <> ?", [req.session.userId, req.sessionID]);
    for (const other of others) await destroyStoredSession(other.sessionId);
    await dbRun("DELETE FROM active_sessions WHERE user_id = ? AND session_id <> ?", [req.session.userId, req.sessionID]);
    await recordActiveSession(req, req.session.userId, true);
    await recordActivity({
      userId: req.session.userId, actorUserId: req.session.userId,
      eventType: "security.password.changed", description: "Account password was changed."
    });
    await createNotification({
      userId: req.session.userId, category: "security", title: "Password changed",
      message: "Your account password was updated. Other sessions were signed out.",
      href: "/settings"
    });
    res.set("Cache-Control", "no-store");
    res.json({ message: "Password changed. Other signed-in sessions have been logged out." });
  } catch (error) {
    console.error("Password update error:", error.message);
    res.status(500).json({ error: "Could not change your password." });
  }
});

app.get("/api/me/sessions", requireLogin, async (req, res) => {
  try {
    await recordActiveSession(req, req.session.userId, true);
    await discoverUserSessions(req.session.userId);
    const oneDayAgo = dbStore.isPostgres ? "CURRENT_TIMESTAMP - INTERVAL '1 day'" : "datetime('now', '-1 day')";
    await dbRun(`DELETE FROM active_sessions WHERE last_active < ${oneDayAgo}`);
    const sessions = await dbAll(`SELECT session_id AS sessionId, created_at AS createdAt,
      last_active AS lastActive, user_agent AS userAgent FROM active_sessions
      WHERE user_id = ? ORDER BY last_active DESC`, [req.session.userId]);
    res.set("Cache-Control", "no-store");
    res.json({ sessions: sessions.map(item => ({
      current: item.sessionId === req.sessionID,
      label: item.sessionId === req.sessionID ? "This browser" : "Other signed-in browser",
      createdAt: item.createdAt,
      lastActive: item.lastActive,
      browser: item.userAgent
    })) });
  } catch (error) {
    console.error("Session list error:", error.message);
    res.status(500).json({ error: "Could not load active sessions." });
  }
});

app.post("/api/me/sessions/logout-others", requireLogin, requireCsrf, async (req, res) => {
  try {
    await discoverUserSessions(req.session.userId);
    const others = await dbAll("SELECT session_id AS sessionId FROM active_sessions WHERE user_id = ? AND session_id <> ?", [req.session.userId, req.sessionID]);
    for (const other of others) await destroyStoredSession(other.sessionId);
    await dbRun("DELETE FROM active_sessions WHERE user_id = ? AND session_id <> ?", [req.session.userId, req.sessionID]);
    res.set("Cache-Control", "no-store");
    res.json({ message: `Signed out ${others.length} other session${others.length === 1 ? "" : "s"}.`, revoked: others.length });
  } catch (error) {
    console.error("Other-session logout error:", error.message);
    res.status(500).json({ error: "Could not log out other sessions." });
  }
});

app.post("/api/me/delete", requireLogin, requireCsrf, authDeletionLimiter, async (req, res) => {
  try {
    const { password, confirmation } = req.body || {};
    if (confirmation !== "DELETE" || typeof password !== "string") {
      return res.status(400).json({ error: "Enter DELETE and your password to confirm account deletion." });
    }
    const user = await dbGet("SELECT password_hash AS passwordHash FROM users WHERE id = ?", [req.session.userId]);
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(403).json({ error: "Your password is incorrect." });
    }
    const userId = req.session.userId;
    await discoverUserSessions(userId);
    const sessions = await dbAll("SELECT session_id AS sessionId FROM active_sessions WHERE user_id = ?", [userId]);
    for (const item of sessions) if (item.sessionId !== req.sessionID) await destroyStoredSession(item.sessionId);
    await removeUserAgentRuns(userId);
    await dbRun("UPDATE place_photos SET owner_user_id = NULL WHERE owner_user_id = ?", [userId]);
    await dbRun("DELETE FROM place_reviews WHERE user_id = ?", [userId]);
    await dbRun("DELETE FROM notifications WHERE user_id = ?", [userId]);
    await dbRun("DELETE FROM user_preferences WHERE user_id = ?", [userId]);
    await dbRun("DELETE FROM user_app_settings WHERE user_id = ?", [userId]);
    await dbRun("DELETE FROM user_search_history WHERE user_id = ?", [userId]);
    await dbRun("DELETE FROM active_sessions WHERE user_id = ?", [userId]);
    await dbRun("DELETE FROM users WHERE id = ?", [userId]);
    req.session.destroy(error => {
      if (error) return res.status(500).json({ error: "Account data was removed, but the current session could not be closed. Please sign out." });
      res.clearCookie("wise.sid", { httpOnly: true, secure: isProduction, sameSite: "lax", path: "/" });
      res.set("Cache-Control", "no-store");
      res.json({ message: "Your account and associated profile data have been deleted." });
    });
  } catch (error) {
    console.error("Account deletion error:", error.message);
    res.status(500).json({ error: "Could not delete your account." });
  }
});

app.post("/api/logout", requireLogin, requireCsrf, async (req, res) => {
  try {
    await recordActivity({
      userId: req.session.userId, actorUserId: req.session.userId,
      eventType: "auth.logout", description: "Signed out successfully."
    });
  } catch (error) {
    console.error("Logout activity record error:", error.message);
    return res.status(500).json({ error: "Could not complete logout. Please try again." });
  }
  sessionActivityCache.delete(req.sessionID);
  dbRun("DELETE FROM active_sessions WHERE session_id = ?", [req.sessionID]).catch(error => console.error("Session cleanup error:", error.message));
  req.session.destroy(err => {
    if (err) return res.status(500).json({ error: "Could not log out. Please try again." });
    res.clearCookie("wise.sid", {
      httpOnly: true, secure: isProduction, sameSite: "lax", path: "/"
    });
    res.json({ message: "Logged out successfully." });
  });
});

app.get("/api/agents/roles", requireLogin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const preferences = await getPreferences(req.session.userId);
  res.json({
    mode: preferences.provider,
    approvalRequired: preferences.approvalRequired,
    enabledAgents: preferences.enabledAgents,
    providerPreference: preferences.provider,
    providers: {
      openai: { configured: Boolean(process.env.OPENAI_API_KEY) },
      huggingFace: { configured: Boolean(process.env.HF_TOKEN) }
    },
    agents: AGENTS.map(({ id, name, focus }) => ({ id, name, focus }))
  });
});

app.get("/api/agents/runs", requireLogin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ runs: await listRuns(agentRunFilePath, req.session.userId, agentRunStore) });
});

app.post("/api/agents/runs", requireLogin, requireCsrf, agentLimiter, async (req, res) => {
  try {
    const preferences = await getPreferences(req.session.userId);
    const run = await createRun({
      filePath: agentRunFilePath,
      store: agentRunStore,
      task: req.body?.task,
      userId: req.session.userId,
      autonomous: req.body?.autonomous === true,
      approvalRequired: preferences.approvalRequired,
      enabledAgents: preferences.enabledAgents,
      providerPreference: preferences.provider
    });
    await notifyAgentRun({ ...run, userId: req.session.userId });
    res.status(202).json({
      message: run.status === "queued" ? "Task queued. Independent agents will start in the background." : "Task saved. Review it and approve it before the agents start.",
      run
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message || "Could not create agent task." });
  }
});

app.post("/api/agents/runs/:runId/approve", requireLogin, requireCsrf, agentLimiter, async (req, res) => {
  try {
    const execution = runAgentTeam({
      filePath: agentRunFilePath,
      store: agentRunStore,
      runId: req.params.runId,
      userId: req.session.userId,
      orchestrator: aiOrchestrator
    });
    const started = await getAnyRun(agentRunFilePath, req.params.runId, agentRunStore);
    if (started?.status === "running") {
      notifyAgentRunStarted(started).catch(error => console.error("Agent task start event failed:", error.message));
    }
    const run = await execution;
    await notifyAgentRun({ ...run, userId: req.session.userId }, true);
    const failedCount = run.results.filter(item => item.failed).length;
    res.json({
      message: run.status === "failed"
        ? `All ${failedCount} agent(s) failed. Review the agent error details. No repository files were changed.`
        : run.status === "completed_with_errors"
          ? `${failedCount} agent(s) could not complete. Review the agent error details. No repository files were changed.`
          : `${run.results.length} agent(s) completed their review. No repository files were changed.`,
      run
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.message || "Agent execution failed.",
      run: error.agentRun || undefined
    });
  }
});

app.get("/api/agents/github/status", requireLogin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!process.env.GITHUB_TOKEN) {
    return res.json({
      configured: false,
      connected: false,
      detail: "GitHub integration is not configured on the server."
    });
  }
  try {
    const status = await getConnectionStatus();
    res.json({ configured: true, ...status });
  } catch (error) {
    res.status(error.statusCode || 503).json({
      connected: false,
      error: error.message || "GitHub connection failed."
    });
  }
});

app.get("/api/agents/github/files", requireLogin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const result = await listRepositoryFiles({
      ref: typeof req.query.ref === "string" ? req.query.ref : undefined,
      limit: req.query.limit
    });
    res.json(result);
  } catch (error) {
    res.status(error.statusCode || 503).json({ error: error.message || "Could not inspect the repository." });
  }
});

app.get("/api/agents/worker", requireLogin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await agentWorker.getStatus());
});

app.get("/api/admin/ai/providers", requireLogin, requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    providers: await aiOrchestrator.listProviders(),
    active: aiOrchestrator.getActive()
  });
});

app.post("/api/admin/ai/providers/test", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  const providerId = typeof req.body?.providerId === "string" ? req.body.providerId : "";
  try {
    const result = await aiOrchestrator.testProvider(providerId);
    await dbRun(`INSERT INTO ai_health (provider_id, status, latency_ms, last_check_at, last_error)
      VALUES (?, 'healthy', ?, CURRENT_TIMESTAMP, NULL)
      ON CONFLICT (provider_id) DO UPDATE SET status = 'healthy', latency_ms = excluded.latency_ms,
      last_check_at = excluded.last_check_at, last_error = NULL`,
    [providerId, result.responseTimeMs]);
    res.json(result);
  } catch (error) {
    await dbRun(`INSERT INTO ai_health (provider_id, status, latency_ms, last_check_at, last_error)
      VALUES (?, 'error', NULL, CURRENT_TIMESTAMP, ?)
      ON CONFLICT (provider_id) DO UPDATE SET status = 'error', latency_ms = NULL,
      last_check_at = excluded.last_check_at, last_error = excluded.last_error`,
    [providerId, error.category || "unavailable"]);
    res.status(error.statusCode || 503).json({ error: error.message || "Provider test failed." });
  }
});

app.post("/api/admin/ai/providers/:id/enable", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  const provider = await aiOrchestrator.listProviders();
  const target = provider.find(item => item.id === req.params.id);
  if (!target) return res.status(404).json({ error: "Provider is not supported." });
  if (!target.configured) return res.status(503).json({ error: "Configure the provider credential on the server before enabling it." });
  res.json({ providerId: target.id, enabled: true });
});

app.post("/api/admin/ai/providers/:id/disable", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  res.json({ providerId: req.params.id, enabled: false });
});

app.get("/api/admin/ai/models", requireLogin, requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ models: await aiOrchestrator.listModels() });
});

app.post("/api/admin/ai/models/refresh", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  res.json({ models: await aiOrchestrator.refreshModels() });
});

app.post("/api/admin/ai/models/:id/verification", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  const { verified, confirmation } = req.body || {};
  if (typeof verified !== "boolean" || confirmation !== true) {
    return res.status(400).json({ error: "Confirm the model's current free-tier terms before changing its verification." });
  }
  await aiOrchestrator.setModelFreeVerified(req.params.id, verified);
  await dbRun(`INSERT INTO ai_audit_logs (id, actor_user_id, action, detail, created_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
  [crypto.randomUUID(), req.session.userId, verified ? "ai.model.free_verified" : "ai.model.free_unverified", req.params.id]);
  res.json({ modelId: req.params.id, freeStatus: verified ? "verified_free" : "unverified", enabled: false });
});

app.post("/api/admin/ai/models/:id/enable", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  await aiOrchestrator.setModelEnabled(req.params.id, true);
  res.json({ modelId: req.params.id, enabled: true });
});

app.post("/api/admin/ai/models/:id/disable", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  await aiOrchestrator.setModelEnabled(req.params.id, false);
  res.json({ modelId: req.params.id, enabled: false });
});

app.post("/api/admin/ai/models/assign", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  const agentId = typeof req.body?.agentId === "string" ? req.body.agentId : "";
  const modelId = typeof req.body?.modelId === "string" ? req.body.modelId : "";
  if (!agentId || !modelId) return res.status(400).json({ error: "agentId and modelId are required." });
  await aiOrchestrator.assignModel(agentId, modelId);
  res.json({ agentId, modelId });
});

app.get("/api/admin/ai/usage", requireLogin, requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ usage: await aiOrchestrator.usage(), active: aiOrchestrator.getActive() });
});

app.get("/api/admin/ai/health", requireLogin, requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ health: await dbAll("SELECT provider_id AS providerId, status, latency_ms AS latencyMs, last_check_at AS lastCheckAt, last_error AS lastError FROM ai_health"), active: aiOrchestrator.getActive() });
});

app.get("/api/admin/ai/failovers", requireLogin, requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ failovers: await aiOrchestrator.failovers(), active: aiOrchestrator.getActive() });
});

app.get("/api/admin/ai/settings", requireLogin, requireAdmin, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ settings: await aiOrchestrator.getSettings() });
});

app.put("/api/admin/ai/settings", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  await aiOrchestrator.saveSettings({
    freeOnly: req.body?.freeTierOnly,
    dailyRequestLimits: req.body?.dailyRequestLimits
  });
  res.json({ settings: await aiOrchestrator.getSettings() });
});

app.get("/api/admin/agents", requireLogin, requireAdmin, async (req, res) => {
  try {
    const runs = await listAllRuns(agentRunFilePath, agentRunStore);
    const userIds = [...new Set(runs.map(run => Number(run.userId)).filter(id => Number.isInteger(id) && id > 0))];
    const users = userIds.length
      ? await dbAll(`SELECT id, name FROM users WHERE id IN (${userIds.map(() => "?").join(",")})`, userIds)
      : [];
    const owners = new Map(users.map(user => [Number(user.id), user.name]));
    const worker = await agentWorker.getStatus();
    const attempts = runs.flatMap(run => (run.results || []).flatMap(result => {
      if (Array.isArray(result.providerAttempts) && result.providerAttempts.length) return result.providerAttempts;
      if (["openai", "huggingface"].includes(result.provider)) {
        return [{
          provider: result.provider,
          status: result.failed ? result.errorCategory || "unavailable" : "available",
          checkedAt: run.finishedAt || run.updatedAt,
          retryable: Boolean(result.retryable)
        }];
      }
      return [];
    }));
    const latestAttempt = provider => attempts
      .filter(attempt => attempt.provider === provider)
      .sort((left, right) => (Date.parse(right.checkedAt) || 0) - (Date.parse(left.checkedAt) || 0))[0] || null;
    const providerHealth = (id, name, configured) => {
      const recent = latestAttempt(id);
      const observed = recent?.status;
      const status = !configured ? "not_configured"
        : !observed ? "unknown"
          : observed === "available" ? "healthy"
            : observed === "configuration_missing" ? "configuration_invalid"
              : observed === "unavailable" ? "temporarily_unavailable"
                : observed;
      const details = {
        not_configured: "Server configuration is missing.",
        unknown: "Configured, but no recent real agent request is available to assess provider health.",
        healthy: "Most recent real agent request completed successfully.",
        configuration_invalid: "The most recent request indicates that provider configuration is invalid.",
        authentication_failure: "Provider rejected the configured credentials.",
        rate_limited: "Provider rate limit reached. Retry later.",
        credits_unavailable: "Provider credits or quota are unavailable.",
        temporarily_unavailable: "The most recent provider request failed temporarily. Review server-side diagnostics."
      };
      return { id, name, configured: Boolean(configured), status, checkedAt: recent?.checkedAt || null, retryable: Boolean(recent?.retryable), detail: details[status] || `${name} status is unknown.` };
    };
    const providers = [
      providerHealth("openai", "OpenAI", Boolean(process.env.OPENAI_API_KEY)),
      providerHealth("huggingface", "Hugging Face", Boolean(process.env.HF_TOKEN))
    ];
    const runForAgent = (run, agentId) => Array.isArray(run.results)
      ? run.results.find(result => result.agentId === agentId)
      : null;
    const agents = AGENTS.map(agent => {
      const relevant = runs.filter(run => Array.isArray(run.enabledAgents) && run.enabledAgents.includes(agent.id));
      const latestRun = relevant[0] || null;
      const currentRun = relevant.find(run => ["running", "queued", "awaiting_approval"].includes(run.status)) || null;
      const successful = relevant.find(run => {
        const result = runForAgent(run, agent.id);
        return result && !result.failed;
      }) || null;
      const failedRun = relevant.find(run => {
        const result = runForAgent(run, agent.id);
        return result?.failed;
      }) || null;
      const failure = failedRun ? runForAgent(failedRun, agent.id) : null;
      const successTime = Date.parse(successful?.finishedAt || successful?.updatedAt || "") || 0;
      const failureTime = Date.parse(failedRun?.finishedAt || failedRun?.updatedAt || "") || 0;
      let status = "idle";
      if (currentRun?.status === "running") status = "running";
      else if (currentRun?.status === "awaiting_approval") status = "waiting_for_approval";
      else if (currentRun?.status === "queued") status = worker.paused ? "paused" : worker.started ? "queued" : "offline";
      else if (!worker.started) status = "offline";
      const latestResult = latestRun ? runForAgent(latestRun, agent.id) : null;
      return {
        id: agent.id,
        name: agent.name,
        purpose: agent.focus,
        status,
        health: !successful && !failure ? "unknown" : failureTime > successTime ? "failed" : "healthy",
        currentTask: currentRun ? redactAgentText(currentRun.task).slice(0, 180) : null,
        provider: latestResult?.provider || (latestRun?.providerPreference ? `Preferred: ${latestRun.providerPreference}` : "Not used yet"),
        lastActivity: latestRun?.updatedAt || latestRun?.createdAt || null,
        lastRunAt: latestRun?.createdAt || null,
        lastSuccessfulOperation: successful?.finishedAt || successful?.updatedAt || null,
        lastError: failure && failureTime > successTime ? redactAgentText(failure.errorMessage || failure.output).slice(0, 500) : null
      };
    });
    const approvalQueue = runs.filter(run => run.status === "awaiting_approval").slice(0, 50).map(run => ({
      id: run.id,
      agentNames: AGENTS.filter(agent => run.enabledAgents?.includes(agent.id)).map(agent => agent.name),
      requestedAction: "Run the selected specialists",
      description: redactAgentText(run.task).slice(0, 1000),
      owner: owners.get(Number(run.userId)) || "Deleted account",
      createdAt: run.createdAt,
      risk: "Requires administrator review"
    }));
    const taskHistory = runs.slice(0, 50).map(run => {
      const results = Array.isArray(run.results) ? run.results : [];
      const durationStart = Date.parse(run.startedAt || "");
      const durationEnd = Date.parse(run.finishedAt || "");
      const approvalStatus = run.rejectedAt ? "rejected"
        : run.cancelledAt ? "cancelled"
          : run.approvalRequired && !run.approvedAt ? "pending"
            : run.approvedAt ? "approved"
              : "not_required";
      return {
        id: run.id,
        task: redactAgentText(run.task).slice(0, 500),
        owner: owners.get(Number(run.userId)) || "Deleted account",
        agentNames: AGENTS.filter(agent => run.enabledAgents?.includes(agent.id)).map(agent => agent.name),
        status: run.status,
        approvalStatus,
        createdAt: run.createdAt,
        startedAt: run.startedAt || null,
        finishedAt: run.finishedAt || null,
        durationMs: Number.isFinite(durationStart) && Number.isFinite(durationEnd) ? Math.max(0, durationEnd - durationStart) : null,
        provider: run.provider || "not used",
        results: results.map(result => ({
          agent: AGENTS.find(agent => agent.id === result.agentId)?.name || "Agent",
          status: result.failed ? "failed" : "completed",
          result: result.failed ? null : redactAgentText(result.output).slice(0, 500),
          error: result.failed ? redactAgentText(result.errorMessage || result.output).slice(0, 500) : null,
          errorCategory: result.errorCategory || null,
          retryable: Boolean(result.retryable)
        })),
        error: run.error ? redactAgentText(run.error).slice(0, 500) : null,
        retryOf: run.retryOf || null,
        retryCount: Number(run.retryCount || 0),
        canRetry: canRetryRun(run)
      };
    });
    const observability = {
      retainedTaskCount: runs.length,
      queueDepth: runs.filter(run => run.status === "queued").length,
      runningTaskCount: runs.filter(run => run.status === "running").length,
      completedTaskCount: runs.filter(run => run.status === "completed").length,
      failedTaskCount: runs.filter(run => run.status === "failed").length,
      completedWithErrorsCount: runs.filter(run => run.status === "completed_with_errors").length,
      approvalQueueSize: runs.filter(run => run.status === "awaiting_approval").length,
      lastSuccessfulTask: runs.find(run => run.status === "completed")?.finishedAt || null,
      lastFailedTask: runs.find(run => ["failed", "completed_with_errors"].includes(run.status))?.finishedAt || null,
      lastWorkerActivity: worker.lastActivityAt || runs[0]?.updatedAt || null
    };
    const runActivity = runs.flatMap(run => {
      const happenedAt = run.finishedAt || run.updatedAt || run.createdAt;
      const results = Array.isArray(run.results) ? run.results : [];
      if (!results.length) return [{
        id: `${run.id}:run`,
        agent: "Agent team",
        task: redactAgentText(run.task).slice(0, 180),
        status: run.status,
        timestamp: happenedAt,
        result: run.status === "awaiting_approval" ? "Waiting for approval." : run.status.replaceAll("_", " "),
        error: null,
        owner: owners.get(Number(run.userId)) || "Deleted account"
      }];
      return results.map((result, index) => ({
        id: `${run.id}:${index}`,
        agent: AGENTS.find(agent => agent.id === result.agentId)?.name || "Agent",
        task: redactAgentText(run.task).slice(0, 180),
        status: result.failed ? "failed" : "completed",
        timestamp: happenedAt,
        result: result.failed ? null : redactAgentText(result.output).slice(0, 500),
        error: result.failed ? redactAgentText(result.errorMessage || result.output).slice(0, 500) : null,
        errorCategory: result.errorCategory || null,
        httpStatus: result.providerAttempts?.find(attempt => attempt.status !== "available")?.httpStatus || null,
        retryable: Boolean(result.retryable),
        provider: result.provider || "unknown",
        owner: owners.get(Number(run.userId)) || "Deleted account"
      }));
    });
    const auditEvents = await dbAll(`SELECT e.id, e.event_type AS eventType, e.status, e.description,
      e.created_at AS timestamp, u.name AS owner, actor.name AS actor
      FROM activity_events e LEFT JOIN users u ON u.id = e.user_id
      LEFT JOIN users actor ON actor.id = e.actor_user_id
      WHERE e.event_type LIKE 'agent.%' ORDER BY e.id DESC LIMIT 50`);
    const activity = [
      ...runActivity,
      ...auditEvents.map(event => ({
        id: `event:${event.id}`,
        agent: "Agent operations",
        task: redactAgentText(event.description),
        status: event.status,
        timestamp: event.timestamp,
        result: event.eventType,
        error: null,
        owner: event.actor || event.owner || "System"
      }))
    ].sort((left, right) => (Date.parse(right.timestamp) || 0) - (Date.parse(left.timestamp) || 0)).slice(0, 50);
    const recentErrors = activity.filter(item => item.status === "failed").slice(0, 20).map(item => ({
      ...item,
      retryable: Boolean(runs.find(run => run.id === item.id.split(":")[0])?.results?.[Number(item.id.split(":")[1])]?.retryable)
    }));
    res.set("Cache-Control", "no-store");
    res.json({ agents, worker, providers, approvalQueue, activity, recentErrors, observability, taskHistory });
  } catch (error) {
    console.error("Admin agent center error:", error.message);
    res.status(500).json({ error: "Could not load agent control center data." });
  }
});

app.post("/api/admin/agents/worker", requireLogin, requireAdmin, requireCsrf, agentControlLimiter, async (req, res) => {
  const action = req.body?.action;
  const operations = {
    start: () => agentWorker.start(),
    stop: () => agentWorker.stop(),
    pause: () => agentWorker.pause(),
    resume: () => agentWorker.resume(),
    restart: () => agentWorker.restart()
  };
  if (typeof action !== "string" || !Object.hasOwn(operations, action)) {
    return res.status(400).json({ error: "Choose a supported worker action." });
  }
  try {
    const before = await agentWorker.getStatus();
    if ((action === "start" && before.started) || (action === "stop" && !before.started)
      || (action === "pause" && before.paused) || (action === "resume" && before.running)) {
      return res.status(409).json({ error: "The agent worker is already in that state.", worker: before });
    }
    const worker = await operations[action]();
    const actionPastTense = { start: "started", stop: "stopped", pause: "paused", resume: "resumed", restart: "restarted" }[action];
    await recordActivity({
      actorUserId: req.authUser.id, eventType: `agent.worker.${action}`,
      description: `An administrator ${actionPastTense} the agent queue worker.`
    });
    await notifyAgentAdmins({
      title: `Agent worker ${actionPastTense}`,
      message: `The shared agent queue is now ${worker.status}.`,
      href: "/admin/agents"
    });
    res.json({ message: `Agent queue ${actionPastTense}.`, worker });
  } catch (error) {
    console.error("Agent worker control error:", error.message);
    res.status(500).json({ error: "Could not update the agent worker." });
  }
});

app.post("/api/admin/agents/runs/:runId/approve", requireLogin, requireAdmin, requireCsrf, agentControlLimiter, async (req, res) => {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(req.params.runId)) {
    return res.status(400).json({ error: "Agent task identifier is invalid." });
  }
  try {
    const current = await getAnyRun(agentRunFilePath, req.params.runId, agentRunStore);
    if (!current) return res.status(404).json({ error: "Agent task not found." });
    const run = await approveRun(agentRunFilePath, current.id, req.authUser.id, agentRunStore);
    await recordActivity({
      userId: current.userId, actorUserId: req.authUser.id,
      eventType: "agent.approval.approved", description: "An administrator approved an agent task."
    });
    await createAgentNotification(current.userId, {
      title: "Agent task approved",
      message: "An administrator approved your task. It has been added to the agent queue.",
      href: "/agents"
    });
    await notifyAgentAdmins({
      title: "Agent approval completed",
      message: "An administrator approved a pending agent task.",
      href: "/admin/agents"
    });
    res.status(202).json({ message: "Task approved and queued. Results will be reported when processing finishes.", run });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Could not approve this agent task." });
  }
});

app.post("/api/admin/agents/runs/:runId/reject", requireLogin, requireAdmin, requireCsrf, agentControlLimiter, async (req, res) => {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(req.params.runId)) {
    return res.status(400).json({ error: "Agent task identifier is invalid." });
  }
  try {
    const current = await getAnyRun(agentRunFilePath, req.params.runId, agentRunStore);
    if (!current) return res.status(404).json({ error: "Agent task not found." });
    const run = await rejectRun(agentRunFilePath, current.id, req.authUser.id, agentRunStore);
    await recordActivity({
      userId: current.userId, actorUserId: req.authUser.id,
      eventType: "agent.approval.rejected", status: "warning",
      description: "An administrator rejected an agent task."
    });
    await createAgentNotification(current.userId, {
      title: "Agent task rejected",
      message: "An administrator reviewed and rejected your agent task. It was not run.",
      href: "/agents"
    });
    await notifyAgentAdmins({
      title: "Agent approval rejected",
      message: "An administrator rejected a pending agent task.",
      href: "/admin/agents"
    });
    res.json({ message: "Agent task rejected and not run.", run });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Could not reject this agent task." });
  }
});

app.post("/api/admin/agents/runs/:runId/retry", requireLogin, requireAdmin, requireCsrf, agentControlLimiter, async (req, res) => {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(req.params.runId)) {
    return res.status(400).json({ error: "Agent task identifier is invalid." });
  }
  try {
    const original = await getAnyRun(agentRunFilePath, req.params.runId, agentRunStore);
    if (!original) return res.status(404).json({ error: "Agent task not found." });
    const run = await retryRun(agentRunFilePath, original.id, req.authUser.id, agentRunStore);
    await recordActivity({
      userId: original.userId, actorUserId: req.authUser.id,
      eventType: "agent.task.retried",
      description: "An administrator queued a single retry for transient agent failures."
    });
    await createAgentNotification(original.userId, {
      title: "Agent task retry queued",
      message: "An administrator queued one retry for agents that encountered a temporary failure.",
      href: "/agents"
    });
    await notifyAgentAdmins({
      title: "Agent task retry queued",
      message: "A retry for transient agent failures was added to the shared queue.",
      href: "/admin/agents"
    });
    res.status(202).json({ message: "A single retry was queued for the failed agents.", run });
  } catch (error) {
    res.status(error.statusCode || 500).json({
      error: error.statusCode ? error.message : "Could not retry this agent task."
    });
  }
});

app.post("/api/admin/agents/runs/:runId/cancel", requireLogin, requireAdmin, requireCsrf, agentControlLimiter, async (req, res) => {
  if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(req.params.runId)) {
    return res.status(400).json({ error: "Agent task identifier is invalid." });
  }
  try {
    const current = await getAnyRun(agentRunFilePath, req.params.runId, agentRunStore);
    if (!current) return res.status(404).json({ error: "Agent task not found." });
    const run = await cancelRun(agentRunFilePath, current.id, req.authUser.id, agentRunStore);
    await recordActivity({
      userId: current.userId, actorUserId: req.authUser.id,
      eventType: "agent.task.cancelled", status: "warning",
      description: "An administrator cancelled a pending agent task."
    });
    await createAgentNotification(current.userId, {
      title: "Agent task cancelled",
      message: "An administrator cancelled this task before it started.",
      href: "/agents"
    });
    res.json({ message: "Pending task cancelled.", run });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.statusCode ? error.message : "Could not cancel this agent task." });
  }
});

app.get("/api/admin/overview", requireLogin, requireAdmin, async (req, res) => {
  try {
    const [userCounts, activeUsers, recentActivity, errorEvents, githubStatus] = await Promise.all([
      dbGet(`SELECT COUNT(*) AS total,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
        FROM users`),
      dbGet(`SELECT COUNT(DISTINCT s.user_id) AS count FROM active_sessions s
        JOIN users u ON u.id = s.user_id
        WHERE u.status = 'active' AND s.last_active >= ${dbStore.isPostgres ? "CURRENT_TIMESTAMP - INTERVAL '30 days'" : "datetime('now', '-30 days')"}`),
      dbAll(`SELECT e.id, e.event_type AS eventType, e.status, e.description, e.created_at AS createdAt,
        u.name AS userName, u.email AS userEmail, a.name AS actorName
        FROM activity_events e LEFT JOIN users u ON u.id = e.user_id
        LEFT JOIN users a ON a.id = e.actor_user_id ORDER BY e.id DESC LIMIT 10`),
      dbAll(`SELECT event_type AS eventType, description, created_at AS createdAt, status
        FROM activity_events WHERE status = 'error' ORDER BY id DESC LIMIT 5`),
      Promise.resolve({ configured: Boolean(process.env.GITHUB_TOKEN) })
    ]);
    const runs = await readAgentRuns();
    const ownerIds = [...new Set(runs.map(run => Number(run.userId)).filter(Number.isInteger))];
    const owners = ownerIds.length
      ? await dbAll(`SELECT id, name, email FROM users WHERE id IN (${ownerIds.map(() => "?").join(",")})`, ownerIds)
      : [];
    const ownersById = new Map(owners.map(user => [user.id, user]));
    const providers = {
      openai: process.env.OPENAI_API_KEY ? "configured" : "unconfigured",
      huggingFace: process.env.HF_TOKEN ? "configured" : "unconfigured"
    };
    const storage = await dbGet("SELECT COUNT(*) AS count FROM users");
    const workers = await agentWorker.getStatus();
    const agents = AGENTS.map(agent => {
      const recent = runs.find(run => Array.isArray(run.enabledAgents) && run.enabledAgents.includes(agent.id));
      const current = runs.find(run => ["running", "queued", "awaiting_approval"].includes(run.status)
        && Array.isArray(run.enabledAgents) && run.enabledAgents.includes(agent.id));
      const failed = runs.find(run => ["failed", "completed_with_errors"].includes(run.status)
        && Array.isArray(run.results) && run.results.some(result => result.agentId === agent.id && result.failed));
      return {
        id: agent.id, name: agent.name, purpose: agent.focus,
        status: current
          ? current.status === "awaiting_approval" ? "waiting_for_approval" : current.status
          : workers.paused ? "paused" : workers.started ? "idle" : "offline",
        currentTask: current ? redactAgentText(current.task).slice(0, 180) : null,
        lastActivity: recent?.updatedAt || recent?.createdAt || null,
        provider: recent?.results?.find(result => result.agentId === agent.id)?.provider || "server-configured",
        health: failed ? "warning" : "unknown",
        lastError: redactAgentText(failed?.results?.find(result => result.agentId === agent.id && result.failed)?.errorMessage
          || failed?.results?.find(result => result.agentId === agent.id && result.failed)?.output) || null
      };
    });
    const recentAgentErrors = runs.filter(run => ["failed", "completed_with_errors"].includes(run.status)).slice(0, 5).map(run => ({
      eventType: "agent.run.failed", description: `${run.results.filter(result => result.failed).length} agent(s) failed in a run.`,
      createdAt: run.updatedAt, status: run.status === "failed" ? "error" : "warning"
    }));
    const summarizeRun = run => ({
      id: run.id, task: redactAgentText(run.task).slice(0, 180), status: run.status, provider: run.provider || "pending",
      createdAt: run.createdAt, updatedAt: run.updatedAt,
      owner: ownersById.get(Number(run.userId))?.name || "Deleted account"
    });
    const recentAgentActivity = runs.slice(0, 10).map(summarizeRun);
    const approvalQueue = runs.filter(run => run.status === "awaiting_approval").slice(0, 20).map(summarizeRun);
    const health = [
      { service: "Server", status: "healthy", detail: "Application process is responding." },
      { service: "API", status: "healthy", detail: "Authenticated API routes are available." },
      { service: "Authentication", status: "healthy", detail: "Database-backed sessions and CSRF protection are active." },
      { service: "Storage", status: storage ? "healthy" : "error", detail: storage ? "Application database is responding." : "Application database did not respond." },
      { service: "OpenAI", status: providers.openai, detail: providers.openai === "configured" ? "Server credentials are configured; live provider health is not probed." : "No server credentials are configured." },
      { service: "Hugging Face", status: providers.huggingFace, detail: providers.huggingFace === "configured" ? "Server credentials are configured; live provider health is not probed." : "No server credentials are configured." },
      { service: "GitHub", status: githubStatus.configured ? "configured" : "unconfigured", detail: githubStatus.configured ? "Server integration credentials are configured; live API health is not probed." : "No server credentials are configured." }
    ];
    res.set("Cache-Control", "no-store");
    res.json({
      users: { total: Number(userCounts?.total || 0), active: Number(userCounts?.active || 0), activeLast30Days: Number(activeUsers?.count || 0) },
      newUsersLast7Days: Number((await dbGet(`SELECT COUNT(*) AS count FROM users WHERE created_at >= ${dbStore.isPostgres ? "CURRENT_TIMESTAMP - INTERVAL '7 days'" : "datetime('now', '-7 days')"}`))?.count || 0),
      providers, agents, worker: workers,
      approvalQueue,
      recentAgentActivity,
      health,
      recentErrors: [...errorEvents, ...recentAgentErrors].slice(0, 8),
      recentActivity
    });
  } catch (error) {
    console.error("Admin overview error:", error.message);
    res.status(500).json({ error: "Could not load administrator overview." });
  }
});

app.get("/api/admin/users", requireLogin, requireAdmin, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 100);
  const page = Math.min(Math.max(Number.parseInt(req.query.page, 10) || 1, 1), 10000);
  const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const role = typeof req.query.role === "string" ? req.query.role : "";
  if ((status && !["active", "inactive"].includes(status)) || (role && !["user", "admin"].includes(role))) {
    return res.status(400).json({ error: "Choose a supported account status or role filter." });
  }
  const clauses = [];
  const params = [];
  if (query) { clauses.push(`(name ${dbStore.isPostgres ? "ILIKE" : "LIKE"} ? OR email ${dbStore.isPostgres ? "ILIKE" : "LIKE"} ?)`); params.push(`%${query}%`, `%${query}%`); }
  if (status) { clauses.push("status = ?"); params.push(status); }
  if (role) { clauses.push("role = ?"); params.push(role); }
  const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
  try {
    const count = await dbGet(`SELECT COUNT(*) AS count FROM users ${where}`, params);
    const users = await dbAll(`SELECT id, name, email, role, status, created_at AS createdAt
      FROM users ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...params, limit, (page - 1) * limit]);
    res.set("Cache-Control", "no-store");
    res.json({ users, total: Number(count?.count || 0), page, limit });
  } catch (error) {
    console.error("Admin user list error:", error.message);
    res.status(500).json({ error: "Could not load user accounts." });
  }
});

app.get("/api/admin/users/:userId", requireLogin, requireAdmin, async (req, res) => {
  if (!/^\d+$/.test(req.params.userId) || Number(req.params.userId) < 1) {
    return res.status(400).json({ error: "User identifier is invalid." });
  }
  try {
    const user = await dbGet(`SELECT id, name, email, role, status, created_at AS createdAt
      FROM users WHERE id = ?`, [Number(req.params.userId)]);
    if (!user) return res.status(404).json({ error: "User not found." });
    const [sessions, activity] = await Promise.all([
      dbGet("SELECT COUNT(*) AS count FROM active_sessions WHERE user_id = ?", [user.id]),
      dbAll(`SELECT event_type AS eventType, status, description, created_at AS createdAt
        FROM activity_events WHERE user_id = ? ORDER BY id DESC LIMIT 10`, [user.id])
    ]);
    res.set("Cache-Control", "no-store");
    res.json({ user, activeSessions: Number(sessions?.count || 0), activity });
  } catch (error) {
    console.error("Admin user detail error:", error.message);
    res.status(500).json({ error: "Could not load user details." });
  }
});

app.patch("/api/admin/users/:userId/status", requireLogin, requireAdmin, requireCsrf, async (req, res) => {
  if (!/^\d+$/.test(req.params.userId) || Number(req.params.userId) < 1) {
    return res.status(400).json({ error: "User identifier is invalid." });
  }
  const status = req.body?.status;
  if (!["active", "inactive"].includes(status)) {
    return res.status(400).json({ error: "Choose active or inactive account status." });
  }
  const targetId = Number(req.params.userId);
  if (targetId === req.session.userId) return res.status(400).json({ error: "You cannot change your own account status." });
  try {
    const target = await dbGet("SELECT id, name, email, role, status FROM users WHERE id = ?", [targetId]);
    if (!target) return res.status(404).json({ error: "User not found." });
    if (target.role === "admin") return res.status(403).json({ error: "Administrator accounts cannot be deactivated here." });
    if (target.status === status) return res.json({ user: target, changed: false });
    await dbRun("UPDATE users SET status = ? WHERE id = ?", [status, targetId]);
    await recordActivity({
      userId: targetId, actorUserId: req.session.userId,
      eventType: "admin.account.status_changed", description: `Account status changed to ${status}.`
    });
    await createNotification({
      userId: targetId, category: "admin",
      title: status === "active" ? "Account reactivated" : "Account deactivated",
      message: status === "active" ? "An administrator reactivated your account." : "An administrator deactivated your account.",
      href: "/dashboard"
    });
    if (status === "inactive") {
      await discoverUserSessions(targetId);
      const sessions = await dbAll("SELECT session_id AS sessionId FROM active_sessions WHERE user_id = ?", [targetId]);
      for (const item of sessions) await destroyStoredSession(item.sessionId);
      await dbRun("DELETE FROM active_sessions WHERE user_id = ?", [targetId]);
    }
    res.set("Cache-Control", "no-store");
    res.json({ user: { ...target, status }, changed: true });
  } catch (error) {
    console.error("Admin account status update error:", error.message);
    res.status(500).json({ error: "Could not update account status." });
  }
});

app.get("/api/admin/activity", requireLogin, requireAdmin, async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
  try {
    const activity = await dbAll(`SELECT e.id, e.event_type AS eventType, e.status, e.description,
      e.created_at AS createdAt, e.user_id AS userId, u.name AS userName, u.email AS userEmail,
      e.actor_user_id AS actorUserId, a.name AS actorName
      FROM activity_events e LEFT JOIN users u ON u.id = e.user_id
      LEFT JOIN users a ON a.id = e.actor_user_id ORDER BY e.id DESC LIMIT ?`, [limit]);
    res.set("Cache-Control", "no-store");
    res.json({ activity });
  } catch (error) {
    console.error("Admin activity error:", error.message);
    res.status(500).json({ error: "Could not load system activity." });
  }
});

app.get("/api/system/status", requireLogin, async (req, res) => {
  try {
    await dbGet("SELECT 1 AS available");
    res.set("Cache-Control", "no-store");
    res.json({
      version: appVersion,
      server: "online",
      database: "available",
      backgroundAgents: await agentWorker.getStatus()
    });
  } catch (error) {
    console.error("System status check error:", error.message);
    res.status(503).json({ version: appVersion, server: "online", database: "unavailable" });
  }
});

app.get("/health", (req, res) => res.status(200).json({ status: "ok" }));

app.use("/api", (req, res) => res.status(404).json({ error: "API route not found." }));
app.use((req, res) => res.status(404).send("Page not found."));
app.use((err, req, res, next) => {
  console.error("Unhandled server error:", req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Unexpected server error." });
});

const port = Number(process.env.PORT) || 3000;
const agentWorker = agentRunStore && process.env.AGENT_WORKER_ENABLED === "false"
  ? {
      getStatus: () => agentRunStore.getWorkerStatus(),
      start: () => agentRunStore.setWorkerStatus("start"),
      stop: () => agentRunStore.setWorkerStatus("stop"),
      pause: () => agentRunStore.setWorkerStatus("pause"),
      resume: () => agentRunStore.setWorkerStatus("resume"),
      restart: () => agentRunStore.setWorkerStatus("restart")
    }
  : startAgentWorker({
      filePath: agentRunFilePath,
      store: agentRunStore,
      pollMs: Number(process.env.AGENT_POLL_MS) || 5000,
      concurrency: Number(process.env.AGENT_CONCURRENCY) || 2,
      orchestrator: aiOrchestrator,
      onRunStart: run => notifyAgentRunStarted(run),
      onRunComplete: run => notifyAgentRun(run, true)
    });

dbReady.then(() => {
  app.listen(port, () => console.log("WSE Adventures running on port " + port + (agentRunStore ? " with shared Postgres storage" : " with local SQLite storage")));
}).catch(error => {
  console.error("Application database initialization failed:", error);
  process.exitCode = 1;
});
