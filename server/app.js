"use strict";

const path = require("node:path");
const express = require("express");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");

const config = require("./config");
const auth = require("./auth");
const storage = require("./storage");
const keys = require("./keys");
const { parseChangesWorkbook, applyChangesToSchedule } = require("./changes-parser");
const { logAudit, readRecentAudit, clearAudit } = require("./audit");

function createApp() {
  const app = express();
  app.disable("x-powered-by");

  if (config.trustProxy) {
    app.set("trust proxy", 1);
  }

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "https://fonts.googleapis.com"],
          fontSrc: ["'self'", "https://fonts.gstatic.com"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'"],
          frameAncestors: ["'none'"],
          formAction: ["'self'"],
          baseUri: ["'self'"],
          objectSrc: ["'none'"],
          upgradeInsecureRequests: config.cookieSecure ? [] : null,
        },
      },
      crossOriginEmbedderPolicy: false,
      referrerPolicy: { policy: "no-referrer" },
      frameguard: { action: "deny" },
    })
  );

  app.use((req, res, next) => {
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    next();
  });

  app.use(express.json({ limit: "32kb" }));

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Слишком много попыток входа. Попробуйте позже." },
  });

  const adminLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Слишком много запросов. Подождите минуту." },
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      parts: 5,
    },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase();
      if (ext !== ".xlsx") {
        return cb(new Error("Разрешены только файлы формата .xlsx"));
      }
      return cb(null, true);
    },
  });

  function blockDocumentNav(req, res, next) {
    if ((req.get("sec-fetch-dest") || "").toLowerCase() === "document") {
      return res.status(404).end();
    }
    return next();
  }

  app.get("/_internal/ban-check", (req, res) => {
    const remote = String(req.socket?.remoteAddress || "");
    if (remote !== "127.0.0.1" && remote !== "::1" && remote !== "::ffff:127.0.0.1") {
      return res.status(404).end();
    }
    const ip = req.get("x-real-ip") || req.ip || "";
    const origUri = req.get("x-original-uri") || "/";
    const scope = origUri.startsWith("/admin") || origUri.startsWith("/api/") ? "admin" : "site";
    const ban = auth.getActiveBanForIp(ip, scope);
    if (ban) {
      return res.status(403).end();
    }
    return res.status(200).end();
  });

  app.get("/admin", (req, res) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    if (auth.getActiveBan(req, "admin")) {
      return res.status(403).type("text/plain; charset=utf-8").send("Доступ с вашего IP заблокирован.");
    }
    const session = auth.getSessionFromReq(req);
    if (!session) {
      return res.sendFile(path.join(config.adminDir, "login.html"));
    }
    return res.sendFile(path.join(config.adminDir, "index.html"));
  });

  app.get("/admin/admin.css", blockDocumentNav, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(path.join(config.adminDir, "admin.css"));
  });

  app.get("/admin/login.js", blockDocumentNav, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(path.join(config.adminDir, "login.js"));
  });

  app.get("/admin/admin.js", blockDocumentNav, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!auth.getSessionFromReq(req)) {
      return res.status(401).type("application/javascript").send("");
    }
    return res.sendFile(path.join(config.adminDir, "admin.js"));
  });

  app.get("/admin/owner.js", blockDocumentNav, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const session = auth.getSessionFromReq(req);
    if (!session) {
      return res.status(401).type("application/javascript").send("");
    }
    if (session.role !== "master") {
      return res.status(403).type("application/javascript").send("");
    }
    return res.sendFile(path.join(config.adminDir, "owner.js"));
  });

  app.use("/api", blockDocumentNav);

  app.get("/api/auth/session", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const session = auth.getSessionFromReq(req);
    if (!session) {
      return res.json({ authenticated: false });
    }
    return res.json({
      authenticated: true,
      user: session.user,
      role: session.role,
      permissions: session.permissions,
      csrfToken: session.csrfToken,
    });
  });

  app.post("/api/auth/login", loginLimiter, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!keys.hasAnyConfiguredKey()) {
      return res.status(503).json({ error: "Ключ доступа не настроен на сервере" });
    }

    const activeBan = auth.getActiveBan(req, "admin");
    if (activeBan) {
      logAudit("login_banned_attempt", req, { until: activeBan.untilIso });
      return res.status(403).json({ error: "Ваш IP заблокирован." });
    }

    const accessKey = typeof req.body?.key === "string" ? req.body.key.trim() : "";
    if (!accessKey || accessKey.length < 16) {
      const fail = auth.recordLoginFailure(req);
      logAudit("login_failed", req, { fails: fail.count, reason: "invalid_format" });
      if (fail.banned) {
        return res.status(403).json({ error: "Ваш IP заблокирован за подбор ключа доступа." });
      }
      return res.status(400).json({ error: "Введите корректный ключ доступа" });
    }

    const matched = keys.verifyAccessKey(accessKey);
    if (!matched) {
      const fail = auth.recordLoginFailure(req);
      logAudit("login_failed", req, { fails: fail.count });
      if (fail.banned) {
        return res.status(403).json({ error: "Ваш IP заблокирован за подбор ключа доступа." });
      }
      return res.status(401).json({ error: "Неверный ключ доступа" });
    }

    auth.clearLoginFailures(req);
    const session = auth.createSession(matched.label, matched.role, matched.permissions);
    auth.setSessionCookie(res, auth.signSessionId(session.sid));
    logAudit("login_success", req, { user: matched.label, role: matched.role });

    return res.json({
      user: session.user,
      role: session.role,
      permissions: session.permissions,
      csrfToken: session.csrfToken,
    });
  });

  app.post("/api/auth/logout", auth.requireAuth, auth.requireCsrf, (req, res) => {
    logAudit("logout", req);
    auth.destroySession(req, res);
    res.json({ ok: true });
  });

  app.use("/api/admin", adminLimiter, (req, res, next) => {
    if (auth.getActiveBan(req, "admin")) {
      return res.status(403).json({ error: "Ваш IP заблокирован." });
    }
    return next();
  }, auth.requireAuth, auth.requireCsrf, (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  function hasSessionPerm(session, perm) {
    return session.role === "master" || (Array.isArray(session.permissions) && session.permissions.includes(perm));
  }

  app.get("/api/admin/overview", (req, res) => {
    try {
      const s = req.session;
      const isMaster = s.role === "master";
      const stats = storage.getScheduleStats();
      const canSeeUploads = isMaster || hasSessionPerm(s, "upload_excel") || hasSessionPerm(s, "delete_upload");
      const canSeeBackups =
        isMaster ||
        hasSessionPerm(s, "backup_create") ||
        hasSessionPerm(s, "backup_rename") ||
        hasSessionPerm(s, "backup_restore") ||
        hasSessionPerm(s, "backup_delete");

      res.json({
        stats,
        uploads: canSeeUploads ? storage.listUploadedXlsx() : [],
        backups: canSeeBackups ? storage.listBackups() : [],
        accessKeys: isMaster ? keys.listKeys() : undefined,
        bans: isMaster ? auth.listBans() : undefined,
        audit: isMaster || hasSessionPerm(s, "view_audit") ? readRecentAudit(40) : [],
        role: s.role,
        permissions: isMaster ? keys.ALL_PERMISSIONS : s.permissions,
        allPermissions: keys.ALL_PERMISSIONS,
      });
    } catch (err) {
      res.status(500).json({ error: "Не удалось загрузить состояние: " + err.message });
    }
  });

  app.post("/api/admin/keys", auth.requireMaster, (req, res) => {
    try {
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      const permissions = Array.isArray(req.body?.permissions) ? req.body.permissions : null;
      const { rawKey, record } = keys.issueKey(label, "editor", permissions);
      logAudit("key_issued", req, { keyId: record.id, label: record.label, permissions: record.permissions });
      res.json({ ok: true, key: rawKey, record });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/keys/:id/permissions", auth.requireMaster, (req, res) => {
    try {
      const permissions = Array.isArray(req.body?.permissions) ? req.body.permissions : [];
      const updated = keys.updateKeyPermissions(req.params.id, permissions);
      logAudit("key_permissions_updated", req, { keyId: updated.id, permissions: updated.permissions });
      res.json({ ok: true, record: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete("/api/admin/keys/:id", auth.requireMaster, (req, res) => {
    try {
      const removed = keys.revokeKey(req.params.id, false);
      logAudit("key_revoked", req, { keyId: removed.id, label: removed.label });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/bans", auth.requireMaster, (req, res) => {
    try {
      const ip = typeof req.body?.ip === "string" ? req.body.ip : "";
      const scope = typeof req.body?.scope === "string" ? req.body.scope : "both";
      const durationHours = req.body?.durationHours ?? 24;
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
      const ban = auth.banIp(ip, { scope, durationHours, reason });
      logAudit("ip_banned_manual", req, { ip: ban.ip, scope: ban.scope, until: ban.untilIso, reason: ban.reason });
      res.json({ ok: true, ban });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/bans/unban", auth.requireMaster, (req, res) => {
    try {
      const ip = typeof req.body?.ip === "string" ? req.body.ip : "";
      auth.unbanIp(ip);
      logAudit("ip_unbanned", req, { ip });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete("/api/admin/audit", auth.requireMaster, (req, res) => {
    try {
      clearAudit();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/admin/upload-excel", auth.requirePermission("upload_excel"), (req, res) => {
    upload.single("file")(req, res, (err) => {
      if (err) {
        logAudit("upload_rejected", req, { reason: err.message });
        return res.status(400).json({ error: err.message });
      }
      if (!req.file) {
        return res.status(400).json({ error: "Файл не передан" });
      }
      const validationError = storage.validateXlsxBuffer(req.file.buffer);
      if (validationError) {
        logAudit("upload_rejected", req, { reason: validationError, name: req.file.originalname });
        return res.status(400).json({ error: validationError });
      }

      try {
        const currentSchedule = storage.readCurrentScheduleData();
        if (!currentSchedule) {
          return res.status(500).json({ error: "Базовое расписание (schedule.data.js) не найдено" });
        }
        const blocks = parseChangesWorkbook(req.file.buffer, currentSchedule.updated);
        if (!blocks.length) {
          logAudit("upload_rejected", req, { reason: "no_changes_found", name: req.file.originalname });
          return res.status(400).json({ error: "В файле не найдена таблица изменений в расписании" });
        }

        const { data: updatedSchedule, summary } = applyChangesToSchedule(currentSchedule, blocks);
        storage.atomicWriteSchedule(updatedSchedule);
        const meta = storage.saveUploadedXlsx(req.file.buffer, req.file.originalname);

        logAudit("upload_excel_applied", req, {
          id: meta.id,
          dates: summary.dates.map((d) => d.iso),
          applied: summary.applied,
          warnings: summary.warnings.length,
        });

        const datesText = summary.dates.map((d) => `${d.label} (${d.applied}/${d.total})`).join(", ");
        let msg = `Изменения применены: ${datesText}. Автоматический откат создан.`;
        if (summary.warnings.length > 0) {
          msg += ` Предупреждения (${summary.warnings.length}): ${summary.warnings.slice(0, 3).join("; ")}`;
        }

        return res.json({
          ok: true,
          file: meta,
          summary,
          message: msg,
        });
      } catch (parseErr) {
        logAudit("upload_rejected", req, { reason: parseErr.message, name: req.file.originalname });
        return res.status(400).json({
          error: parseErr.message || "Не удалось разобрать файл изменений",
          details: Array.isArray(parseErr.details) ? parseErr.details : undefined,
        });
      }
    });
  });

  app.delete("/api/admin/uploads/:id", auth.requirePermission("delete_upload"), (req, res) => {
    try {
      storage.deleteUploadedXlsx(req.params.id);
      logAudit("upload_deleted", req, { id: req.params.id });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/backups/create", auth.requirePermission("backup_create"), (req, res) => {
    try {
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      const name = storage.createScheduleBackup(label || "manual");
      logAudit("backup_created", req, { name, label });
      res.json({ ok: true, name });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/admin/backups/rename", auth.requirePermission("backup_rename"), (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      storage.renameBackup(name, label);
      logAudit("backup_renamed", req, { name, label });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/backups/restore", auth.requirePermission("backup_restore"), (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      storage.restoreBackup(name);
      logAudit("backup_restored", req, { name });
      res.json({ ok: true, stats: storage.getScheduleStats() });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete("/api/admin/backups/:name", auth.requirePermission("backup_delete"), (req, res) => {
    try {
      storage.deleteBackup(req.params.name);
      logAudit("backup_deleted", req, { name: req.params.name });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  const PUBLIC_FILES = new Set([
    "/index.html",
    "/style.css",
    "/script.js",
    "/schedule.data.js",
    "/teachers.data.js",
  ]);

  app.get("/", (req, res) => {
    if (auth.getActiveBan(req, "site")) {
      return res.status(403).type("text/plain; charset=utf-8").send("Доступ ограничен.");
    }
    res.sendFile(path.join(config.rootDir, "index.html"));
  });

  app.get(/^\/(index\.html|style\.css|script\.js|schedule\.data\.js|teachers\.data\.js)$/, (req, res) => {
    if (auth.getActiveBan(req, "site")) {
      return res.status(403).end();
    }
    if (!PUBLIC_FILES.has(req.path)) return res.status(404).end();
    res.sendFile(path.join(config.rootDir, req.path.slice(1)));
  });

  app.use("/images", express.static(path.join(config.rootDir, "images"), { dotfiles: "deny", index: false }));
  app.use("/fonts", express.static(path.join(config.rootDir, "fonts"), { dotfiles: "deny", index: false }));

  app.use((req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  return app;
}

module.exports = { createApp };
