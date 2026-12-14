"use strict";

const crypto = require("node:crypto");
const keys = require("./keys");
const auth = require("./auth");

const args = process.argv.slice(2);
const envMode = args.includes("--env");
const isMaster = args.includes("--master");
const label = args.filter((a) => a !== "--env" && a !== "--master").join(" ") || (isMaster ? "Владелец" : "Редактор");

if (envMode) {
  const rawKey = keys.generateFormattedKey();
  const keyHash = auth.hashPassword(rawKey);
  const sessionSecret = crypto.randomBytes(48).toString("hex");
  console.log("=== МАСТЕР-КЛЮЧ ДОСТУПА ===");
  console.log(rawKey);
  console.log("");
  console.log("=== .env ===");
  console.log("NODE_ENV=production");
  console.log("HOST=127.0.0.1");
  console.log("PORT=3000");
  console.log("TRUST_PROXY=true");
  console.log("COOKIE_SECURE=true");
  console.log(`SESSION_SECRET=${sessionSecret}`);
  console.log(`ADMIN_KEY_HASH=${keyHash}`);
} else {
  const role = isMaster ? "master" : "editor";
  const { rawKey, record } = keys.issueKey(label, role);
  console.log(`=== НОВЫЙ КЛЮЧ (${role === "master" ? "МАСТЕР" : "РЕДАКТОР"}) ===`);
  console.log(rawKey);
  console.log(`Метка: ${record.label} | Роль: ${record.role} | ID: ${record.id}`);
}
