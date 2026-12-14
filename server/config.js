"use strict";

const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");

const ROOT_DIR = path.resolve(__dirname, "..");

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv(path.join(ROOT_DIR, ".env"));

const NODE_ENV = process.env.NODE_ENV || "development";
const IS_PROD = NODE_ENV === "production";

function getSessionSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    return process.env.SESSION_SECRET;
  }
  if (IS_PROD) {
    throw new Error("SESSION_SECRET must be set (>= 32 chars) in production");
  }
  return crypto.randomBytes(32).toString("hex");
}

const config = {
  rootDir: ROOT_DIR,
  scheduleFile: path.join(ROOT_DIR, "schedule.data.js"),
  teachersFile: path.join(ROOT_DIR, "teachers.data.js"),
  backupsDir: path.join(ROOT_DIR, "backups"),
  logsDir: path.join(ROOT_DIR, "logs"),
  adminDir: path.join(__dirname, "admin"),
  nodeEnv: NODE_ENV,
  isProd: IS_PROD,
  host: process.env.HOST || "127.0.0.1",
  port: Number.parseInt(process.env.PORT || "3000", 10),
  trustProxy: process.env.TRUST_PROXY === "1" || process.env.TRUST_PROXY === "true",
  cookieSecure: process.env.COOKIE_SECURE === "true" || (IS_PROD && process.env.COOKIE_SECURE !== "false"),
  sessionSecret: getSessionSecret(),
  sessionIdleMs: Number.parseInt(process.env.SESSION_IDLE_MS || String(2 * 60 * 60 * 1000), 10),
  sessionMaxMs: Number.parseInt(process.env.SESSION_MAX_MS || String(8 * 60 * 60 * 1000), 10),
  adminKeyHashes: (process.env.ADMIN_KEY_HASHES || process.env.ADMIN_KEY_HASH || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  maxUploadBytes: 5 * 1024 * 1024,
  maxBackups: 30,
};

module.exports = config;
