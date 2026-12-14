const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");

const scrypt = promisify(crypto.scrypt);
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 3000);
const dataDirectory = path.resolve(process.env.POCKET_ARENA_DATA_DIR || path.join(__dirname, "data"));
const databasePath = path.join(dataDirectory, "pocket-arena.sqlite");
const cookieName = "pocket_arena_session";
const sessionDuration = 30 * 24 * 60 * 60 * 1000;
const bodyLimit = 16 * 1024;
const controlToken = process.env.POCKET_ARENA_CONTROL_TOKEN || "";
const characterIds = new Set([
  "wayfarer", "quickshot", "breaker", "bulwark", "sprinter",
  "veteran", "warden", "phantom", "abyss"
]);
const enemyKinds = new Set(["chaser", "runner", "brute", "splitter", "sentry", "boss", "charger", "bomber", "wisp"]);
const authAttempts = new Map();
const passwordOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

fs.mkdirSync(dataDirectory, { recursive: true });

const database = new DatabaseSync(databasePath);
database.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    profile_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
`);

function defaultProfile() {
  return {
    ember: 0,
    scoreRemainder: 0,
    owned: ["wayfarer"],
    selected: "wayfarer",
    bestWave: 0,
    bestLevel: 0,
    bestFloor: 0,
    bestScore: 0,
    totalRuns: 0,
    totalKills: 0,
    totalPlayTime: 0,
    bestCombo: 0,
    bossesDefeated: 0,
    discoveredEnemies: [],
    characterRuns: {},
    runHistory: []
  };
}

function safeCounter(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function sanitizeRun(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cards = Array.isArray(value.cards)
    ? [...new Set(value.cards.filter(id => typeof id === "string" && /^[a-z0-9_-]{1,32}$/.test(id)))].slice(0, 30)
    : [];
  return {
    date: typeof value.date === "string" && !Number.isNaN(Date.parse(value.date))
      ? new Date(value.date).toISOString()
      : new Date(0).toISOString(),
    score: Math.min(safeCounter(value.score), 1_000_000_000),
    floor: Math.min(safeCounter(value.floor), 1_000_000),
    wave: Math.min(safeCounter(value.wave), 1_000_000),
    level: Math.min(safeCounter(value.level), 1_000_000),
    kills: Math.min(safeCounter(value.kills), 1_000_000_000),
    duration: Math.min(safeCounter(value.duration), 31_536_000),
    bosses: Math.min(safeCounter(value.bosses), 1_000_000),
    character: characterIds.has(value.character) ? value.character : "wayfarer",
    cards
  };
}

function sanitizeProfile(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaultProfile();
  const owned = Array.isArray(value.owned)
    ? [...new Set(value.owned.filter(id => characterIds.has(id)))]
    : [];
  if (!owned.includes("wayfarer")) owned.unshift("wayfarer");
  const characterRuns = {};
  if (value.characterRuns && typeof value.characterRuns === "object" && !Array.isArray(value.characterRuns)) {
    for (const [id, count] of Object.entries(value.characterRuns)) {
      if (characterIds.has(id)) characterRuns[id] = Math.min(safeCounter(count), 1_000_000);
    }
  }
  const runHistory = Array.isArray(value.runHistory)
    ? value.runHistory.map(sanitizeRun).filter(Boolean).slice(0, 20)
    : [];
  const discoveredEnemies = Array.isArray(value.discoveredEnemies)
    ? [...new Set(value.discoveredEnemies.filter(kind => enemyKinds.has(kind)))]
    : [];
  return {
    ember: Math.min(safeCounter(value.ember), 1_000_000_000),
    scoreRemainder: Number.isInteger(value.scoreRemainder) && value.scoreRemainder >= 0 && value.scoreRemainder < 100
      ? value.scoreRemainder
      : 0,
    owned,
    selected: owned.includes(value.selected) ? value.selected : "wayfarer",
    bestWave: Math.min(safeCounter(value.bestWave), 1_000_000),
    bestLevel: Math.min(safeCounter(value.bestLevel), 1_000_000),
    bestFloor: Math.min(safeCounter(value.bestFloor), 1_000_000),
    bestScore: Math.min(safeCounter(value.bestScore), 1_000_000_000),
    totalRuns: Math.min(safeCounter(value.totalRuns), 1_000_000),
    totalKills: Math.min(safeCounter(value.totalKills), 1_000_000_000),
    totalPlayTime: Math.min(safeCounter(value.totalPlayTime), 31_536_000_000),
    bestCombo: Math.min(safeCounter(value.bestCombo), 1_000_000),
    bossesDefeated: Math.min(safeCounter(value.bossesDefeated), 1_000_000),
    discoveredEnemies,
    characterRuns,
    runHistory
  };
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => {
      body += chunk;
      if (Buffer.byteLength(body) > bodyLimit) {
        reject(Object.assign(new Error("Request body is too large."), { status: 413 }));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(Object.assign(new Error("Request must contain valid JSON."), { status: 400 }));
      }
    });
    request.on("error", reject);
  });
}

function cookieValue(request) {
  const cookie = request.headers.cookie || "";
  for (const part of cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === cookieName) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return "";
}

function digestToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function sessionCookie(token, maxAge = Math.floor(sessionDuration / 1000)) {
  return `${cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function getAccount(request) {
  const token = cookieValue(request);
  if (!token || token.length > 128) return null;
  const row = database.prepare(`
    SELECT accounts.id, accounts.username, accounts.profile_json
    FROM sessions
    JOIN accounts ON accounts.id = sessions.account_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(digestToken(token), Date.now());
  if (!row) return null;
  try {
    return {
      user: { id: row.id, username: row.username },
      profile: sanitizeProfile(JSON.parse(row.profile_json))
    };
  } catch (error) {
    console.error("Could not read an account profile.", error);
    throw Object.assign(new Error("Saved account data could not be read."), { status: 500 });
  }
}

function createSession(accountId, response) {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = Date.now() + sessionDuration;
  database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  database.prepare("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)")
    .run(digestToken(token), accountId, expiresAt);
  response.setHeader("Set-Cookie", sessionCookie(token));
}

function checkRateLimit(request) {
  const now = Date.now();
  const address = request.socket.remoteAddress || "unknown";
  const attempts = authAttempts.get(address) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (attempts.resetAt <= now) {
    attempts.count = 0;
    attempts.resetAt = now + 15 * 60 * 1000;
  }
  attempts.count++;
  authAttempts.set(address, attempts);
  if (attempts.count > 30) {
    throw Object.assign(new Error("Too many account attempts. Try again in 15 minutes."), { status: 429 });
  }
  if (authAttempts.size > 5000) {
    for (const [key, entry] of authAttempts) {
      if (entry.resetAt <= now) authAttempts.delete(key);
    }
  }
}

function checkOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw Object.assign(new Error("Invalid request origin."), { status: 403 });
  }
  if (parsed.host !== request.headers.host) {
    throw Object.assign(new Error("Cross-origin requests are not allowed."), { status: 403 });
  }
}

async function handleApi(request, response, url) {
  if (request.method === "GET" && url.pathname === "/api/health") {
    const suppliedToken = request.headers["x-server-control-token"] || "";
    const managed = Boolean(controlToken) && typeof suppliedToken === "string"
      && suppliedToken.length === controlToken.length
      && crypto.timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(controlToken));
    return json(response, 200, { ok: true, service: "pocket-arena", managed });
  }

  if (request.method === "POST" && url.pathname === "/api/shutdown") {
    const address = request.socket.remoteAddress || "";
    const isLoopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
    const suppliedToken = request.headers["x-server-control-token"] || "";
    const authorized = Boolean(controlToken) && typeof suppliedToken === "string"
      && suppliedToken.length === controlToken.length
      && crypto.timingSafeEqual(Buffer.from(suppliedToken), Buffer.from(controlToken));
    if (!isLoopback || !authorized) return json(response, 403, { error: "Not authorized." });
    json(response, 202, { service: "pocket-arena" });
    setImmediate(() => closeServer());
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/me") {
    const account = getAccount(request);
    if (!account) return json(response, 200, { authenticated: false });
    return json(response, 200, { authenticated: true, ...account });
  }

  if (request.method !== "POST") {
    return json(response, 405, { error: "Method not allowed." }, { Allow: "GET, POST" });
  }
  checkOrigin(request);
  if (url.pathname === "/api/register" || url.pathname === "/api/login") checkRateLimit(request);

  if (url.pathname === "/api/register") {
    const body = await readBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(response, 400, { error: "Request must be a JSON object." });
    }
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
      return json(response, 400, { error: "Username must be 3–24 letters, numbers, or underscores." });
    }
    if (password.length < 8 || Buffer.byteLength(password) > 128) {
      return json(response, 400, { error: "Password must be at least 8 characters and no more than 128 bytes." });
    }
    const salt = crypto.randomBytes(16);
    const passwordHash = await scrypt(password, salt, 64, passwordOptions);
    const id = crypto.randomUUID();
    const legacy = body.legacyProfile;
    const profile = sanitizeProfile(legacy?.profile);
    if (legacy && Number.isSafeInteger(legacy.bestScore) && legacy.bestScore >= 0) {
      profile.bestScore = Math.min(legacy.bestScore, 1_000_000_000);
    }
    try {
      database.prepare(`
        INSERT INTO accounts (id, username, password_salt, password_hash, profile_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, username, salt.toString("hex"), passwordHash.toString("hex"), JSON.stringify(profile), Date.now());
    } catch (error) {
      if (String(error.message).includes("UNIQUE constraint failed")) {
        return json(response, 409, { error: "That username is already taken." });
      }
      throw error;
    }
    createSession(id, response);
    return json(response, 201, { user: { id, username }, profile });
  }

  if (url.pathname === "/api/login") {
    const body = await readBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(response, 400, { error: "Request must be a JSON object." });
    }
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (username.length > 24 || Buffer.byteLength(password) > 128) {
      return json(response, 400, { error: "Invalid username or password." });
    }
    const row = database.prepare("SELECT id, username, password_salt, password_hash, profile_json FROM accounts WHERE username = ?")
      .get(username);
    const salt = row ? Buffer.from(row.password_salt, "hex") : crypto.createHash("sha256").update("pocket-arena-dummy-salt").digest();
    const expected = row ? Buffer.from(row.password_hash, "hex") : Buffer.alloc(64);
    const actual = await scrypt(password, salt, 64, passwordOptions);
    if (!row || !crypto.timingSafeEqual(expected, actual)) {
      return json(response, 401, { error: "Invalid username or password." });
    }
    createSession(row.id, response);
    let profile;
    try {
      profile = sanitizeProfile(JSON.parse(row.profile_json));
    } catch (error) {
      console.error("Could not read the signed-in account profile.", error);
      return json(response, 500, { error: "Saved account data could not be read." });
    }
    return json(response, 200, { user: { id: row.id, username: row.username }, profile });
  }

  if (url.pathname === "/api/logout") {
    const token = cookieValue(request);
    if (token) database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(digestToken(token));
    response.setHeader("Set-Cookie", sessionCookie("", 0));
    return json(response, 200, { ok: true });
  }

  if (url.pathname === "/api/profile") {
    const account = getAccount(request);
    if (!account) return json(response, 401, { error: "Your session expired. Sign in again." });
    const body = await readBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)
      || !body.profile || typeof body.profile !== "object" || Array.isArray(body.profile)) {
      return json(response, 400, { error: "A profile object is required." });
    }
    const profile = sanitizeProfile(body.profile);
    database.prepare("UPDATE accounts SET profile_json = ? WHERE id = ?")
      .run(JSON.stringify(profile), account.user.id);
    return json(response, 200, { profile });
  }

  return json(response, 404, { error: "Not found." });
}

const indexPath = path.join(__dirname, "index.html");
const server = http.createServer(async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  try {
    const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      return await handleApi(request, response, url);
    }
    if (request.method !== "GET" || (url.pathname !== "/" && url.pathname !== "/index.html")) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return response.end("Not found");
    }
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    });
    return fs.createReadStream(indexPath).pipe(response);
  } catch (error) {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) console.error("Request failed.", error);
    if (!response.headersSent) return json(response, status, { error: status >= 500 ? "The server could not complete that request." : error.message });
    response.destroy(error);
  }
});

server.listen(port, host, () => {
  console.log(`Lantern Arena running at http://${host}:${port}`);
  console.log(`Account database: ${databasePath}`);
});

function closeServer() {
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on("SIGINT", closeServer);
process.on("SIGTERM", closeServer);
