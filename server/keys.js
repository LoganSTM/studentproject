"use strict";

const path = require("node:path");
const crypto = require("node:crypto");
const config = require("./config");
const auth = require("./auth");
const { readJson, writeJsonAtomic } = require("./json-store");

const DATA_DIR = path.join(config.rootDir, "data");
const KEYS_FILE = path.join(DATA_DIR, "keys.json");
const KEY_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

const ALL_PERMISSIONS = [
  "upload_excel",
  "delete_upload",
  "backup_create",
  "backup_rename",
  "backup_restore",
  "backup_delete",
  "view_audit",
];

function sanitizePermissions(perms) {
  if (!Array.isArray(perms)) return ["upload_excel", "backup_create"];
  const valid = new Set(ALL_PERMISSIONS);
  return [...new Set(perms.filter((p) => typeof p === "string" && valid.has(p)))];
}

function generateFormattedKey() {
  const groups = [];
  for (let g = 0; g < 4; g++) {
    let part = "";
    for (let i = 0; i < 5; i++) {
      part += KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)];
    }
    groups.push(part);
  }
  return groups.join("-");
}

function normalizeKey(raw) {
  return String(raw || "").trim().toUpperCase();
}

const readKeysStore = () => readJson(KEYS_FILE, []);
const writeKeysStore = (records) => writeJsonAtomic(KEYS_FILE, records);

function listKeys() {
  return readKeysStore().map((k) => ({
    id: k.id,
    label: k.label,
    role: k.role || "editor",
    permissions: k.role === "master" ? ALL_PERMISSIONS : (Array.isArray(k.permissions) ? k.permissions : ALL_PERMISSIONS),
    prefix: k.prefix,
    createdAt: k.createdAt,
    lastUsedAt: k.lastUsedAt || null,
  }));
}

function issueKey(label, role = "editor", permissions = null) {
  const cleanRole = role === "master" ? "master" : "editor";
  const cleanLabel = String(label || "Ключ доступа").trim().slice(0, 60) || "Ключ доступа";
  const cleanPerms = cleanRole === "master" ? ALL_PERMISSIONS : sanitizePermissions(permissions);
  const rawKey = generateFormattedKey();
  const record = {
    id: crypto.randomBytes(8).toString("hex"),
    label: cleanLabel,
    role: cleanRole,
    permissions: cleanPerms,
    prefix: rawKey.slice(0, 5) + "-•••••-•••••-" + rawKey.slice(-5),
    hash: auth.hashPassword(rawKey),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  const records = readKeysStore();
  records.unshift(record);
  writeKeysStore(records);
  return {
    rawKey,
    record: {
      id: record.id,
      label: record.label,
      role: record.role,
      permissions: record.permissions,
      prefix: record.prefix,
      createdAt: record.createdAt,
      lastUsedAt: null,
    },
  };
}

function updateKeyPermissions(id, permissions) {
  if (!/^[a-f0-9]{16}$/.test(String(id || ""))) {
    throw new Error("Некорректный идентификатор ключа");
  }
  const records = readKeysStore();
  const rec = records.find((r) => r.id === id);
  if (!rec) throw new Error("Ключ не найден");
  if ((rec.role || "editor") === "master") {
    throw new Error("Права владельца нельзя ограничить");
  }
  rec.permissions = sanitizePermissions(permissions);
  writeKeysStore(records);
  return {
    id: rec.id,
    label: rec.label,
    role: rec.role,
    permissions: rec.permissions,
  };
}

function revokeKey(id, allowMaster = false) {
  if (!/^[a-f0-9]{16}$/.test(String(id || ""))) {
    throw new Error("Некорректный идентификатор ключа");
  }
  const records = readKeysStore();
  const idx = records.findIndex((r) => r.id === id);
  if (idx === -1) {
    throw new Error("Ключ не найден");
  }
  if ((records[idx].role || "editor") === "master" && !allowMaster) {
    throw new Error("Мастер-ключ можно отозвать только на сервере");
  }
  if (records.length <= 1 && !config.adminKeyHashes.length) {
    throw new Error("Нельзя удалить последний активный ключ");
  }
  const [removed] = records.splice(idx, 1);
  writeKeysStore(records);
  return removed;
}

function hasAnyConfiguredKey() {
  return readKeysStore().length > 0 || config.adminKeyHashes.length > 0;
}

function verifyAccessKey(rawInput) {
  const candidate = normalizeKey(rawInput);
  if (!candidate || candidate.length < 16) return null;

  const records = readKeysStore();
  let matchedRecord = null;
  for (const rec of records) {
    if (auth.verifyPassword(candidate, rec.hash)) {
      matchedRecord = rec;
    }
  }
  if (matchedRecord) {
    matchedRecord.lastUsedAt = new Date().toISOString();
    writeKeysStore(records);
    const role = matchedRecord.role === "master" ? "master" : "editor";
    const permissions =
      role === "master"
        ? ALL_PERMISSIONS
        : (Array.isArray(matchedRecord.permissions) ? matchedRecord.permissions : ALL_PERMISSIONS);
    return {
      label: matchedRecord.label || `key:${matchedRecord.id.slice(0, 6)}`,
      role,
      permissions,
    };
  }

  for (let i = 0; i < config.adminKeyHashes.length; i++) {
    if (auth.verifyPassword(String(rawInput || "").trim(), config.adminKeyHashes[i])) {
      return { label: `master#${i + 1}`, role: "master", permissions: ALL_PERMISSIONS };
    }
  }
  return null;
}

module.exports = {
  DATA_DIR,
  KEYS_FILE,
  ALL_PERMISSIONS,
  generateFormattedKey,
  listKeys,
  issueKey,
  updateKeyPermissions,
  revokeKey,
  hasAnyConfiguredKey,
  verifyAccessKey,
};
