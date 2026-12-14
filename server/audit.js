"use strict";

const fs = require("node:fs");
const path = require("node:path");
const config = require("./config");

function ensureLogsDir() {
  if (!fs.existsSync(config.logsDir)) {
    fs.mkdirSync(config.logsDir, { recursive: true, mode: 0o700 });
  }
}

function logAudit(event, req, details = {}) {
  try {
    ensureLogsDir();
    const entry = {
      ts: new Date().toISOString(),
      event,
      ip: req ? (req.ip || req.socket?.remoteAddress || "unknown") : "system",
      ua: req ? String(req.get("user-agent") || "").slice(0, 200) : "",
      user: req?.session?.user || details.user || null,
      ...details,
    };
    const logPath = path.join(config.logsDir, "admin-audit.log");
    fs.appendFileSync(logPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch (err) {
    console.error("Audit log failure:", err.message);
  }
}

function readRecentAudit(limit = 50) {
  const logPath = path.join(config.logsDir, "admin-audit.log");
  if (!fs.existsSync(logPath)) return [];
  const raw = fs.readFileSync(logPath, "utf8");
  const lines = raw.trim().split(/\r?\n/).filter(Boolean);
  return lines
    .slice(-Math.min(limit, 200))
    .reverse()
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { ts: "", event: "parse_error" };
      }
    });
}

function clearAudit() {
  ensureLogsDir();
  const logPath = path.join(config.logsDir, "admin-audit.log");
  fs.writeFileSync(logPath, "", { mode: 0o600 });
}

module.exports = { logAudit, readRecentAudit, clearAudit };
