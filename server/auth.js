"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const net = require("node:net");
const config = require("./config");
const { logAudit } = require("./audit");
const { readJson, writeJsonAtomic } = require("./json-store");

const COOKIE_NAME = "tpek_sid";
const BANS_FILE = path.join(config.rootDir, "data", "bans.json");
const sessions = new Map();
const loginFailures = new Map();

const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const BAN_DURATIONS_MS = [60 * 60 * 1000, 24 * 60 * 60 * 1000];

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

function verifyPassword(password, stored) {
  if (typeof password !== "string" || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex || hashHex.length !== 128) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function signSessionId(sid) {
  const sig = crypto.createHmac("sha256", config.sessionSecret).update(sid).digest("hex");
  return `${sid}.${sig}`;
}

function verifySignedCookie(raw) {
  if (typeof raw !== "string") return null;
  const dot = raw.indexOf(".");
  if (dot === -1) return null;
  const sid = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^[a-f0-9]{64}$/.test(sid) || !/^[a-f0-9]{64}$/.test(sig)) return null;
  const expected = crypto.createHmac("sha256", config.sessionSecret).update(sid).digest("hex");
  const ok = crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
  return ok ? sid : null;
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function setSessionCookie(res, signedValue) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(signedValue)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (config.cookieSecure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(res) {
  const parts = [
    `${COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
  ];
  if (config.cookieSecure) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function createSession(username, role = "editor", permissions = []) {
  const sid = crypto.randomBytes(32).toString("hex");
  const csrfToken = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  const cleanRole = role === "master" ? "master" : "editor";
  const session = {
    sid,
    user: username,
    role: cleanRole,
    permissions: Array.isArray(permissions) ? [...permissions] : [],
    csrfToken,
    createdAt: now,
    lastSeenAt: now,
  };
  sessions.set(sid, session);
  return session;
}

function getSessionFromReq(req) {
  const cookies = parseCookies(req);
  const sid = verifySignedCookie(cookies[COOKIE_NAME]);
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session) return null;
  const now = Date.now();
  if (now - session.createdAt > config.sessionMaxMs || now - session.lastSeenAt > config.sessionIdleMs) {
    sessions.delete(sid);
    return null;
  }
  session.lastSeenAt = now;
  return session;
}

function destroySession(req, res) {
  const cookies = parseCookies(req);
  const sid = verifySignedCookie(cookies[COOKIE_NAME]);
  if (sid) sessions.delete(sid);
  clearSessionCookie(res);
}

function normalizeIp(ip) {
  let clean = String(ip || "").trim();
  if (clean.startsWith("::ffff:")) clean = clean.slice(7);
  return clean;
}

function getClientIp(req) {
  return normalizeIp(req?.ip || req?.socket?.remoteAddress || "unknown");
}

const readBansStore = () => readJson(BANS_FILE, {});
const writeBansStore = (data) => writeJsonAtomic(BANS_FILE, data);

function isBanActive(rec, now = Date.now()) {
  if (!rec) return false;
  return rec.until === 0 || rec.until > now;
}

function getActiveBanForIp(ip, scope = "admin") {
  const cleanIp = normalizeIp(ip);
  const bans = readBansStore();
  const rec = bans[cleanIp];
  if (!isBanActive(rec)) return null;
  const recScope = rec.scope || "admin";
  if (recScope === "both" || recScope === scope) {
    return rec;
  }
  return null;
}

function getActiveBan(req, scope = "admin") {
  return getActiveBanForIp(getClientIp(req), scope);
}

function isLockedOut(req) {
  return Boolean(getActiveBan(req, "admin"));
}

function banIp(ip, { scope = "both", durationHours = 24, reason = "" } = {}) {
  const cleanIp = normalizeIp(ip);
  if (!net.isIP(cleanIp)) {
    throw new Error("Некорректный IP-адрес");
  }
  const cleanScope = ["both", "site", "admin"].includes(scope) ? scope : "both";
  const hours = Number(durationHours);
  const now = Date.now();
  const until = hours === 0 ? 0 : now + Math.max(1, Math.min(hours || 24, 24 * 365)) * 3600 * 1000;
  const bans = readBansStore();
  const prevOffenses = bans[cleanIp]?.offenses || 0;
  bans[cleanIp] = {
    ip: cleanIp,
    scope: cleanScope,
    reason: String(reason || "Блокировка владельцем").trim().slice(0, 120) || "Блокировка владельцем",
    offenses: prevOffenses + 1,
    bannedAt: now,
    until,
    untilIso: until === 0 ? "permanent" : new Date(until).toISOString(),
  };
  writeBansStore(bans);
  return bans[cleanIp];
}

function recordLoginFailure(req) {
  const ip = getClientIp(req);
  const now = Date.now();
  const rec = loginFailures.get(ip);
  let count = 1;
  if (!rec || now > rec.resetAt) {
    loginFailures.set(ip, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
  } else {
    rec.count += 1;
    rec.resetAt = now + FAILURE_WINDOW_MS;
    count = rec.count;
  }

  if (count >= MAX_FAILURES) {
    loginFailures.delete(ip);
    const bans = readBansStore();
    const prevOffenses = bans[ip]?.offenses || 0;
    const duration = BAN_DURATIONS_MS[Math.min(prevOffenses, BAN_DURATIONS_MS.length - 1)];
    bans[ip] = {
      ip,
      scope: "admin",
      reason: "Подбор ключа доступа",
      offenses: prevOffenses + 1,
      bannedAt: now,
      until: now + duration,
      untilIso: new Date(now + duration).toISOString(),
    };
    writeBansStore(bans);
    logAudit("ip_banned", req, { ip, offenses: prevOffenses + 1, until: bans[ip].untilIso });
    return { count, banned: true, untilIso: bans[ip].untilIso };
  }
  return { count, banned: false };
}

function clearLoginFailures(req) {
  loginFailures.delete(getClientIp(req));
}

function listBans() {
  const now = Date.now();
  const bans = readBansStore();
  return Object.values(bans)
    .filter((b) => isBanActive(b, now))
    .sort((a, b) => b.bannedAt - a.bannedAt);
}

function unbanIp(ip) {
  const clean = normalizeIp(ip);
  if (!clean) throw new Error("Не указан IP");
  const bans = readBansStore();
  if (!bans[clean]) throw new Error("IP не найден в списке блокировок");
  delete bans[clean];
  writeBansStore(bans);
  loginFailures.delete(clean);
}

function requireAuth(req, res, next) {
  const session = getSessionFromReq(req);
  if (!session) {
    return res.status(401).json({ error: "Требуется авторизация" });
  }
  req.session = session;
  return next();
}

function requireMaster(req, res, next) {
  if (req.session?.role !== "master") {
    logAudit("master_forbidden", req);
    return res.status(403).json({ error: "Операция доступна только владельцу" });
  }
  return next();
}

function requirePermission(perm) {
  return (req, res, next) => {
    if (req.session?.role === "master") return next();
    if (Array.isArray(req.session?.permissions) && req.session.permissions.includes(perm)) {
      return next();
    }
    logAudit("permission_forbidden", req, { perm });
    return res.status(403).json({ error: "Недостаточно прав для этой операции" });
  };
}

function requireCsrf(req, res, next) {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return next();
  }
  const token = req.get("x-csrf-token") || "";
  const expected = req.session?.csrfToken || "";
  if (
    !token ||
    !expected ||
    token.length !== expected.length ||
    !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))
  ) {
    logAudit("csrf_rejected", req);
    return res.status(403).json({ error: "Недействительный CSRF-токен" });
  }
  return next();
}

setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions.entries()) {
    if (now - s.createdAt > config.sessionMaxMs || now - s.lastSeenAt > config.sessionIdleMs) {
      sessions.delete(sid);
    }
  }
  for (const [k, v] of loginFailures.entries()) {
    if (now > v.resetAt) loginFailures.delete(k);
  }
}, 5 * 60 * 1000).unref();

module.exports = {
  hashPassword,
  verifyPassword,
  signSessionId,
  setSessionCookie,
  clearSessionCookie,
  createSession,
  getSessionFromReq,
  destroySession,
  isLockedOut,
  getActiveBan,
  getActiveBanForIp,
  banIp,
  recordLoginFailure,
  clearLoginFailures,
  listBans,
  unbanIp,
  requireAuth,
  requireMaster,
  requirePermission,
  requireCsrf,
};
