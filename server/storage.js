"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const config = require("./config");
const { readJson, writeJsonAtomic } = require("./json-store");

const UPLOADS_DIR = path.join(config.rootDir, "uploads");

function ensureDirs() {
  for (const dir of [config.backupsDir, config.logsDir, UPLOADS_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
}

function readCurrentScheduleData() {
  if (!fs.existsSync(config.scheduleFile)) {
    return null;
  }
  const raw = fs.readFileSync(config.scheduleFile, "utf8").trim();
  const prefix = "window.TPEK_DATA =";
  if (!raw.startsWith(prefix)) {
    throw new Error("Некорректный формат schedule.data.js");
  }
  let jsonText = raw.slice(prefix.length).trim();
  if (jsonText.endsWith(";")) {
    jsonText = jsonText.slice(0, -1).trim();
  }
  return JSON.parse(jsonText);
}

function getScheduleStats() {
  const data = readCurrentScheduleData();
  if (!data || !Array.isArray(data.courses)) {
    return { updated: null, coursesCount: 0, groupsCount: 0, lessonsCount: 0 };
  }
  let groupsCount = 0;
  let lessonsCount = 0;
  for (const course of data.courses) {
    if (!Array.isArray(course.groups)) continue;
    groupsCount += course.groups.length;
    for (const group of course.groups) {
      if (!group.days || typeof group.days !== "object") continue;
      for (const dayLessons of Object.values(group.days)) {
        if (Array.isArray(dayLessons)) lessonsCount += dayLessons.length;
      }
    }
  }
  return {
    updated: data.updated || null,
    coursesCount: data.courses.length,
    groupsCount,
    lessonsCount,
  };
}

function serializeScheduleJs(data) {
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `window.TPEK_DATA = ${json};\n`;
}

const BACKUP_META_FILE = path.join(config.backupsDir, "meta.json");
const BACKUP_NAME_RE = /^schedule\.data\.[0-9T\-Z]+\.[a-zA-Z0-9_-]+\.js$/;

const readBackupMeta = () => readJson(BACKUP_META_FILE, {});
const writeBackupMeta = (meta) => writeJsonAtomic(BACKUP_META_FILE, meta);

function createScheduleBackup(label = "auto") {
  ensureDirs();
  if (!fs.existsSync(config.scheduleFile)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const displayLabel = String(label || "").trim().slice(0, 80);
  const safeTag = displayLabel.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "snap";
  const filename = `schedule.data.${stamp}.${safeTag}.js`;
  const target = path.join(config.backupsDir, filename);
  fs.copyFileSync(config.scheduleFile, target);
  fs.chmodSync(target, 0o600);
  if (displayLabel) {
    const meta = readBackupMeta();
    meta[filename] = displayLabel;
    writeBackupMeta(meta);
  }
  pruneOldBackups();
  return filename;
}

function pruneOldBackups() {
  if (!fs.existsSync(config.backupsDir)) return;
  const files = fs
    .readdirSync(config.backupsDir)
    .filter((f) => BACKUP_NAME_RE.test(f))
    .sort()
    .reverse();
  const removed = files.slice(config.maxBackups);
  if (!removed.length) return;
  const meta = readBackupMeta();
  let metaChanged = false;
  for (const old of removed) {
    fs.unlinkSync(path.join(config.backupsDir, old));
    if (old in meta) {
      delete meta[old];
      metaChanged = true;
    }
  }
  if (metaChanged) writeBackupMeta(meta);
}

function listBackups() {
  ensureDirs();
  const meta = readBackupMeta();
  return fs
    .readdirSync(config.backupsDir)
    .filter((f) => BACKUP_NAME_RE.test(f))
    .sort()
    .reverse()
    .map((name) => {
      const st = fs.statSync(path.join(config.backupsDir, name));
      return {
        name,
        label: meta[name] || "",
        size: st.size,
        createdAt: st.mtime.toISOString(),
      };
    });
}

function resolveBackupPath(backupName) {
  if (!BACKUP_NAME_RE.test(String(backupName || ""))) {
    throw new Error("Недопустимое имя резервной копии");
  }
  const src = path.join(config.backupsDir, backupName);
  const resolved = path.resolve(src);
  if (!resolved.startsWith(path.resolve(config.backupsDir) + path.sep) || !fs.existsSync(resolved)) {
    throw new Error("Резервная копия не найдена");
  }
  return resolved;
}

function renameBackup(backupName, label) {
  resolveBackupPath(backupName);
  const cleanLabel = String(label || "").trim().slice(0, 80);
  const meta = readBackupMeta();
  if (cleanLabel) {
    meta[backupName] = cleanLabel;
  } else {
    delete meta[backupName];
  }
  writeBackupMeta(meta);
}

function deleteBackup(backupName) {
  const resolved = resolveBackupPath(backupName);
  fs.unlinkSync(resolved);
  const meta = readBackupMeta();
  if (backupName in meta) {
    delete meta[backupName];
    writeBackupMeta(meta);
  }
}

function atomicWriteSchedule(data) {
  ensureDirs();
  createScheduleBackup("pre-update");
  const content = serializeScheduleJs(data);
  const tmpPath = `${config.scheduleFile}.tmp.${crypto.randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o644 });
  fs.renameSync(tmpPath, config.scheduleFile);
}

function restoreBackup(backupName) {
  const resolved = resolveBackupPath(backupName);
  createScheduleBackup("pre-rollback");
  const tmpPath = `${config.scheduleFile}.tmp.${crypto.randomBytes(6).toString("hex")}`;
  fs.copyFileSync(resolved, tmpPath);
  fs.chmodSync(tmpPath, 0o644);
  fs.renameSync(tmpPath, config.scheduleFile);
}

function validateXlsxBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 30) {
    return "Файл пуст или повреждён";
  }
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b || buffer[2] !== 0x03 || buffer[3] !== 0x04) {
    return "Файл не является корректным .xlsx (неверная сигнатура)";
  }
  if (buffer.includes(Buffer.from("vbaProject.bin", "ascii"))) {
    return "Файлы с макросами (VBA) запрещены";
  }
  if (!buffer.includes(Buffer.from("[Content_Types].xml", "ascii"))) {
    return "Файл не содержит структуру OOXML (.xlsx)";
  }
  return null;
}

function saveUploadedXlsx(buffer, originalName) {
  ensureDirs();
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const id = crypto.randomBytes(6).toString("hex");
  const storedName = `schedule-${stamp}-${id}.xlsx`;
  const target = path.join(UPLOADS_DIR, storedName);
  fs.writeFileSync(target, buffer, { mode: 0o600 });

  const safeOrig = path
    .basename(String(originalName || "schedule.xlsx"))
    .replace(/[^\w.\-А-Яа-яЁё ]/g, "_")
    .slice(0, 120);

  const meta = {
    id: storedName,
    originalName: safeOrig,
    size: buffer.length,
    sha256,
    uploadedAt: new Date().toISOString(),
    status: "pending_parser",
  };
  fs.writeFileSync(path.join(UPLOADS_DIR, `${storedName}.meta.json`), JSON.stringify(meta), {
    mode: 0o600,
  });
  return meta;
}

function listUploadedXlsx() {
  ensureDirs();
  return fs
    .readdirSync(UPLOADS_DIR)
    .filter((f) => f.endsWith(".meta.json"))
    .sort()
    .reverse()
    .map((metaFile) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(UPLOADS_DIR, metaFile), "utf8"));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function deleteUploadedXlsx(id) {
  if (!/^schedule-[0-9T\-Z]+-[a-f0-9]{12}\.xlsx$/.test(id)) {
    throw new Error("Недопустимый идентификатор файла");
  }
  const xlsxPath = path.resolve(UPLOADS_DIR, id);
  const metaPath = path.resolve(UPLOADS_DIR, `${id}.meta.json`);
  const base = path.resolve(UPLOADS_DIR) + path.sep;
  if (!xlsxPath.startsWith(base) || !metaPath.startsWith(base)) {
    throw new Error("Недопустимый путь");
  }
  if (fs.existsSync(xlsxPath)) fs.unlinkSync(xlsxPath);
  if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
}

module.exports = {
  UPLOADS_DIR,
  ensureDirs,
  readCurrentScheduleData,
  getScheduleStats,
  createScheduleBackup,
  listBackups,
  renameBackup,
  deleteBackup,
  atomicWriteSchedule,
  restoreBackup,
  validateXlsxBuffer,
  saveUploadedXlsx,
  listUploadedXlsx,
  deleteUploadedXlsx,
};
