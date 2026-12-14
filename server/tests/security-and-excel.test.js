"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const zlib = require("node:zlib");

const auth = require("../auth");
const config = require("../config");
const { createApp } = require("../app");
const { parseChangesWorkbook, applyChangesToSchedule } = require("../changes-parser");

function buildTestXlsx(sheets) {
  function escXml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function colLetter(idx) {
    let n = idx + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  const files = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
        "</Types>"
      ),
    },
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        "<sheets>" +
        sheets.map((s, i) => `<sheet name="${escXml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
        "</sheets></workbook>"
      ),
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
        "</Relationships>"
      ),
    },
  ];

  sheets.forEach((sheet, idx) => {
    const rowsXml = sheet.rows
      .map((row, rIdx) => {
        const cellsXml = (row || [])
          .map((val, cIdx) => {
            if (val === undefined || val === null || val === "") return "";
            const ref = `${colLetter(cIdx)}${rIdx + 1}`;
            return `<c r="${ref}" t="inlineStr"><is><t>${escXml(val)}</t></is></c>`;
          })
          .filter(Boolean)
          .join("");
        return `<row r="${rIdx + 1}">${cellsXml}</row>`;
      })
      .join("");
    files.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        `<sheetData>${rowsXml}</sheetData></worksheet>`
      ),
    });
  });

  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const compressed = zlib.deflateRawSync(f.data);
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(f.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, compressed);

    const cdfh = Buffer.alloc(46 + nameBuf.length);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt16LE(8, 10);
    cdfh.writeUInt32LE(compressed.length, 20);
    cdfh.writeUInt32LE(f.data.length, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdfh, 46);
    cdParts.push(cdfh);

    offset += lfh.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function request(baseUrl, method, path, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

describe("TPEK admin security & upload suite", () => {
  let server;
  let baseUrl;
  const testKey = "tpek_Str0ngTestAccessKey2026_AbCdEfGhIjKl";

  before(async () => {
    try { auth.unbanIp("127.0.0.1"); } catch {}
    config.adminKeyHashes = [auth.hashPassword(testKey)];
    config.cookieSecure = false;

    const app = createApp();
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("blocks unauthenticated access to admin API and sensitive files", async () => {
    const r1 = await request(baseUrl, "GET", "/api/admin/overview");
    assert.equal(r1.status, 401);

    for (const p of ["/.env", "/server/config.js", "/server/keys.js", "/package.json", "/logs/admin-audit.log", "/data/keys.json", "/data/bans.json", "/backups/meta.json", "/admin/index.html", "/admin/login.html"]) {
      const r = await request(baseUrl, "GET", p);
      assert.equal(r.status, 404, `Expected 404 for ${p}`);
    }
  });

  it("sets strict security headers on /admin and hides dashboard DOM/JS when unauthenticated", async () => {
    const r = await request(baseUrl, "GET", "/admin");
    assert.equal(r.status, 200);
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.ok(r.headers["content-security-policy"].includes("default-src 'self'"));
    assert.equal(r.headers["x-powered-by"], undefined);
    assert.equal(r.text.includes("bansBody"), false);
    assert.equal(r.text.includes("dashView"), false);
    assert.equal(r.text.includes("admin.js"), false);

    const jsUnauth = await request(baseUrl, "GET", "/admin/admin.js");
    assert.equal(jsUnauth.status, 401);

    const ownerUnauth = await request(baseUrl, "GET", "/admin/owner.js");
    assert.equal(ownerUnauth.status, 401);

    const docNavJs = await request(baseUrl, "GET", "/admin/admin.js", {
      headers: { "Sec-Fetch-Dest": "document" },
    });
    assert.equal(docNavJs.status, 404);
  });

  it("enforces key login + CSRF + valid/invalid .xlsx upload", async () => {
    const loginRes = await request(baseUrl, "POST", "/api/auth/login", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: testKey }),
    });
    assert.equal(loginRes.status, 200);
    assert.ok(loginRes.json.csrfToken);
    const cookie = loginRes.headers["set-cookie"][0].split(";")[0];

    const noCsrf = await request(baseUrl, "POST", "/api/admin/backups/create", {
      headers: { Cookie: cookie },
    });
    assert.equal(noCsrf.status, 403);

    const overview = await request(baseUrl, "GET", "/api/admin/overview", {
      headers: { Cookie: cookie },
    });
    assert.equal(overview.status, 200);
    assert.ok(overview.json.stats.coursesCount >= 1);

    const boundary = "----tpektestboundary";
    const badBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bad.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`),
      Buffer.from("not-a-zip-file"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const badUpload = await request(baseUrl, "POST", "/api/admin/upload-excel", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: badBody,
    });
    assert.equal(badUpload.status, 400);

    const macroPayload = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from("...[Content_Types].xml...vbaProject.bin..."),
    ]);
    const macroBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="macro.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`),
      macroPayload,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const macroUpload = await request(baseUrl, "POST", "/api/admin/upload-excel", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: macroBody,
    });
    assert.equal(macroUpload.status, 400);

    const originalSchedule = fs.readFileSync(config.scheduleFile, "utf8");
    const goodPayload = buildTestXlsx([
      {
        name: "09.12",
        rows: [
          ["", "ИЗМЕНЕНИЯ В РАСПИСАНИИ"],
          ["", "на 9 декабря, среда"],
          ["По расписанию", "", "", "", "", "Замена"],
          ["Группа", "№ пары", "Дисциплина", "Преподаватель", "Кабинет", "№ пары", "Дисциплина", "Преподаватель", "Кабинет"],
          ["1-09АС", "2", "математика", "Петрова Т. Л.", "2.21", "2", "математика", "Воронина Т. С.", "2.21"],
          ["1-10ЗС", "2", "индивидуальный проект", "Васильева Ю. С.", "3.22", "", "отмена", "", ""],
          ["1-54ДС-2", "", "отработка", "", "", "1", "индивидуальный проект", "Журавская А. А.", "2.20"],
          ["2-10ЗС", "5", "информатика", "Муравьева Н. А.", "3.23", "2", "информатика", "Муравьева Н. А.", "3.23"],
        ],
      },
    ]);
    const goodBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="schedule.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`),
      goodPayload,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const goodUpload = await request(baseUrl, "POST", "/api/admin/upload-excel", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
      },
      body: goodBody,
    });
    fs.writeFileSync(config.scheduleFile, originalSchedule, "utf8");
    assert.equal(goodUpload.status, 200);
    assert.equal(goodUpload.json.ok, true);
    assert.equal(goodUpload.json.summary.applied, 4);
    assert.equal(goodUpload.json.summary.dates[0].iso, "2026-12-09");

    const delRes = await request(baseUrl, "DELETE", `/api/admin/uploads/${encodeURIComponent(goodUpload.json.file.id)}`, {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
      },
    });
    assert.equal(delRes.status, 200);

    const issueRes = await request(baseUrl, "POST", "/api/admin/keys", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Тестовый ключ", permissions: ["upload_excel"] }),
    });
    assert.equal(issueRes.status, 200);
    assert.match(issueRes.json.key, /^[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}$/);

    const loginWithIssued = await request(baseUrl, "POST", "/api/auth/login", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: issueRes.json.key.toLowerCase() }),
    });
    assert.equal(loginWithIssued.status, 200);
    assert.equal(loginWithIssued.json.role, "editor");
    assert.deepEqual(loginWithIssued.json.permissions, ["upload_excel"]);
    const editorCookie = loginWithIssued.headers["set-cookie"][0].split(";")[0];

    const editorOverview = await request(baseUrl, "GET", "/api/admin/overview", {
      headers: { Cookie: editorCookie },
    });
    assert.equal(editorOverview.status, 200);
    assert.equal(editorOverview.json.accessKeys, undefined);

    const editorOwnerJs = await request(baseUrl, "GET", "/admin/owner.js", {
      headers: { Cookie: editorCookie },
    });
    assert.equal(editorOwnerJs.status, 403);

    const masterOwnerJs = await request(baseUrl, "GET", "/admin/owner.js", {
      headers: { Cookie: cookie },
    });
    assert.equal(masterOwnerJs.status, 200);

    const masterDocNavApi = await request(baseUrl, "GET", "/api/admin/overview", {
      headers: { Cookie: cookie, "Sec-Fetch-Dest": "document" },
    });
    assert.equal(masterDocNavApi.status, 404);

    const editorBackupForbidden = await request(baseUrl, "POST", "/api/admin/backups/create", {
      headers: {
        Cookie: editorCookie,
        "X-CSRF-Token": loginWithIssued.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Нет прав" }),
    });
    assert.equal(editorBackupForbidden.status, 403);

    const updatePerms = await request(baseUrl, "POST", `/api/admin/keys/${encodeURIComponent(issueRes.json.record.id)}/permissions`, {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ permissions: ["upload_excel", "backup_create"] }),
    });
    assert.equal(updatePerms.status, 200);
    assert.deepEqual(updatePerms.json.record.permissions, ["upload_excel", "backup_create"]);

    const manualBan = await request(baseUrl, "POST", "/api/admin/bans", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ip: "203.0.113.55", scope: "site", durationHours: 24, reason: "Тест" }),
    });
    assert.equal(manualBan.status, 200);

    const banCheckBlocked = await request(baseUrl, "GET", "/_internal/ban-check", {
      headers: { "X-Real-IP": "203.0.113.55", "X-Original-URI": "/" },
    });
    assert.equal(banCheckBlocked.status, 403);

    const banCheckAdminAllowed = await request(baseUrl, "GET", "/_internal/ban-check", {
      headers: { "X-Real-IP": "203.0.113.55", "X-Original-URI": "/admin" },
    });
    assert.equal(banCheckAdminAllowed.status, 200);

    const unbanManual = await request(baseUrl, "POST", "/api/admin/bans/unban", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ip: "203.0.113.55" }),
    });
    assert.equal(unbanManual.status, 200);

    const revokeRes = await request(baseUrl, "DELETE", `/api/admin/keys/${encodeURIComponent(issueRes.json.record.id)}`, {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
      },
    });
    assert.equal(revokeRes.status, 200);

    const createBk = await request(baseUrl, "POST", "/api/admin/backups/create", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Перед правками" }),
    });
    assert.equal(createBk.status, 200);
    assert.ok(createBk.json.name);

    const renameBk = await request(baseUrl, "POST", "/api/admin/backups/rename", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: createBk.json.name, label: "Новое название" }),
    });
    assert.equal(renameBk.status, 200);

    const delBk = await request(baseUrl, "DELETE", `/api/admin/backups/${encodeURIComponent(createBk.json.name)}`, {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
      },
    });
    assert.equal(delBk.status, 200);

    const clearAuditRes = await request(baseUrl, "DELETE", "/api/admin/audit", {
      headers: {
        Cookie: cookie,
        "X-CSRF-Token": loginRes.json.csrfToken,
      },
    });
    assert.equal(clearAuditRes.status, 200);
  });

  it("bans IP after repeated failed key logins and allows master unban", async () => {
    const loginMaster = await request(baseUrl, "POST", "/api/auth/login", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: testKey }),
    });
    assert.equal(loginMaster.status, 200);
    const masterCookie = loginMaster.headers["set-cookie"][0].split(";")[0];

    for (let i = 0; i < 4; i++) {
      const r = await request(baseUrl, "POST", "/api/auth/login", {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "XXXXX-WRONG-KEY00-12345" }),
      });
      assert.equal(r.status, 401);
    }
    const bannedOn5th = await request(baseUrl, "POST", "/api/auth/login", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "XXXXX-WRONG-KEY00-12345" }),
    });
    assert.equal(bannedOn5th.status, 403);

    const stillBannedEvenWithGoodKey = await request(baseUrl, "POST", "/api/auth/login", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: testKey }),
    });
    assert.equal(stillBannedEvenWithGoodKey.status, 403);

    const ovBanned = await request(baseUrl, "GET", "/api/admin/overview", {
      headers: { Cookie: masterCookie },
    });
    assert.equal(ovBanned.status, 403);

    auth.unbanIp("127.0.0.1");

    const ovAfterUnban = await request(baseUrl, "GET", "/api/admin/overview", {
      headers: { Cookie: masterCookie },
    });
    assert.equal(ovAfterUnban.status, 200);
  });

  it("handles multi-pair, two blocks per sheet, subgroups, typos, and idempotent re-apply", () => {
    const baseData = {
      updated: "2026-12-09",
      courses: [
        {
          course: 3,
          groups: [
            {
              name: "3-10ЗС-1",
              subgroups: 2,
              days: {
                Вторник: [
                  { time: "9:40-11:10", room: "2.6", subject: "МДК 02.02", teacher: "Большаков С.В.", subgroup: "all" },
                  { time: "11:20-12:50", room: "2.6", subject: "МДК 02.02", teacher: "Большаков С.В.", subgroup: "all" },
                ],
                Понедельник: [
                  { time: "13:00-14:30", room: "3.7", subject: "МДК 01.01", teacher: "Клявин А.Я.", subgroup: "1" },
                  { time: "14:40-16:10", room: "3.7", subject: "МДК 01.01", teacher: "Клявин А.Я.", subgroup: "1" },
                  { time: "16:20-17:50", room: "3.7", subject: "МДК 01.01", teacher: "Клявин А.Я.", subgroup: "1" },
                ],
              },
            },
            {
              name: "4-09АС",
              subgroups: 2,
              days: {
                Пятница: [
                  { time: "16:20-17:50", room: "2.21", subject: "Экономика отрасли", teacher: "Киселева О.И.", subgroup: "all" },
                ],
              },
            },
          ],
        },
      ],
    };

    const xlsxBuf = buildTestXlsx([
      {
        name: "08.12 и 04.12",
        rows: [
          ["", "ИЗМЕНЕНИЯ В РАСПИСАНИИ"],
          ["", "на 8 декабря, суббота"],
          ["По расписанию", "", "", "", "", "Замена"],
          ["Группа", "№ пары", "Дисциплина", "Преподаватель", "Кабинет", "№ пары", "Дисциплина", "Преподаватель", "Кабинет"],
          ["3-10ЗС-1", "2.3", "МДК 02.02", "Большаков С. В.", "2.6", "2.3", "МДК 01.04", "Гапчич Н. И.", "2.6"],
          ["", "", "Диспетчер", "", "", "", "Ю. С. Васильева"],
          ["", "ИЗМЕНЕНИЯ В РАСПИСАНИИ"],
          ["", "на 4 декабря, пятница"],
          ["По расписанию", "", "", "", "", "Замена"],
          ["Группа", "№ пары", "Дисциплина", "Преподаватель", "Кабинет", "№ пары", "Дисциплина", "Преподаватель", "Кабинет"],
          [" 4-09AC ", "6", "экономика отрасли", "Киселева О. И.", "2.21", "3", "то же", "то же", "1.4"],
          ["3-10ЗС-1", "4,5,6", "МДК 01.01", "Клявин А. Я.", "3.7", "1,2,3", "МДК 01.01", "Клявин А. Я.", "3.7"],
        ],
      },
      { name: "Лист2", rows: [] },
    ]);

    const blocks = parseChangesWorkbook(xlsxBuf, baseData.updated);
    assert.equal(blocks.length, 2);
    const { data: applied1, summary } = applyChangesToSchedule(baseData, blocks);

    assert.equal(summary.applied, 3);
    assert.ok(summary.warnings.some((w) => w.includes("Суббота") && w.includes("Вторник")));

    const g1 = applied1.courses[0].groups[0];
    assert.equal(g1.overrides["2026-12-08"].length, 2);
    assert.equal(g1.overrides["2026-12-08"][0].subject, "МДК 01.04");
    assert.equal(g1.overrides["2026-12-08"][1].time, "11:20-12:50");

    const g2 = applied1.courses[0].groups[1];
    assert.equal(g2.overrides["2026-12-04"][0].time, "11:20-12:50");
    assert.equal(g2.overrides["2026-12-04"][0].subject, "Экономика отрасли");
    assert.equal(g2.overrides["2026-12-04"][0].room, "1.4");

    const { data: applied2 } = applyChangesToSchedule(applied1, blocks);
    assert.deepEqual(applied2.courses[0].groups[0].overrides["2026-12-08"], applied1.courses[0].groups[0].overrides["2026-12-08"]);

    const badDateBuf = buildTestXlsx([
      {
        name: "Лист1",
        rows: [
          ["", "ИЗМЕНЕНИЯ В РАСПИСАНИИ"],
          ["Группа", "№ пары", "Дисциплина", "Преподаватель", "Кабинет", "№ пары", "Дисциплина", "Преподаватель", "Кабинет"],
          ["4-09АС", "1", "экономика", "Киселева", "2.21", "1", "математика", "Петрова", "2.21"],
        ],
      },
    ]);
    assert.throws(() => parseChangesWorkbook(badDateBuf, "2026-12-09"), /не удалось определить дату/);

    const badRowsBuf = buildTestXlsx([
      {
        name: "09.12",
        rows: [
          ["", "ИЗМЕНЕНИЯ В РАСПИСАНИИ"],
          ["", "на 9 декабря, среда"],
          ["Группа", "№ пары", "Дисциплина", "Преподаватель", "Кабинет", "№ пары", "Дисциплина", "Преподаватель", "Кабинет"],
          ["4-09АС", "9", "экономика", "Киселева", "2.21", "1", "математика", "Петрова", "2.21"],
          ["9-99ХХ", "1", "математика", "Петрова", "2.21", "1", "физика", "Иванов", "1.1"],
          ["4-09АС", "", "отработка", "", "", "2", "", "Петрова", "2.21"],
          ["4-09АС", "1", "", "Киселева", "2.21", "1", "", "Петрова", "2.21"],
        ],
      },
    ]);
    const badBlocks = parseChangesWorkbook(badRowsBuf, "2026-12-09");
    assert.throws(
      () => applyChangesToSchedule(baseData, badBlocks),
      (err) =>
        err.message.includes("некорректный номер пары") &&
        err.message.includes("для отработки не указана дисциплина") &&
        err.message.includes("не указана дисциплина замены") &&
        err.message.includes("9-99ХХ")
    );
  });
});
