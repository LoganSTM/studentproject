"use strict";

const zlib = require("node:zlib");

const MAX_ENTRIES = 200;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractZipEntries(buffer) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Некорректный ZIP-архив (.xlsx)");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ENTRIES) {
    throw new Error("Слишком много файлов внутри .xlsx");
  }

  const entries = new Map();
  let offset = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error("Повреждённый каталог ZIP внутри .xlsx");
    }

    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);

    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLen);
    offset += 46 + nameLen + extraLen + commentLen;

    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error("Слишком большой XML-файл внутри .xlsx");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error("Превышен допустимый размер распакованных данных .xlsx");
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error("Повреждённый заголовок файла внутри .xlsx");
    }
    const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error("Неожиданный конец данных внутри .xlsx");
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      continue;
    }

    entries.set(name, data);
  }

  return entries;
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const strings = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    let text = "";
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tRe.exec(inner)) !== null) {
      text += decodeXmlEntities(tm[1]);
    }
    strings.push(text);
  }
  return strings;
}

function colRefToIndex(ref) {
  const letters = ref.replace(/\d+$/, "");
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function parseAttrs(attrStr) {
  const attrs = {};
  const re = /([a-zA-Z0-9:_-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function parseWorksheetRows(xml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml)) !== null) {
    const rowAttrs = parseAttrs(rm[1]);
    const rowIdx = rowAttrs.r ? parseInt(rowAttrs.r, 10) - 1 : rows.length;
    const cells = [];

    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2])) !== null) {
      const attrs = parseAttrs(cm[1]);
      const body = cm[2] || "";
      const colIdx = attrs.r ? colRefToIndex(attrs.r) : cells.length;
      if (colIdx < 0) continue;

      let value = "";
      if (attrs.t === "s") {
        const vm = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        if (vm) {
          const idx = parseInt(vm[1].trim(), 10);
          value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : "";
        }
      } else if (attrs.t === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(body)) !== null) {
          value += decodeXmlEntities(tm[1]);
        }
      } else {
        const vm = /<v[^>]*>([\s\S]*?)<\/v>/.exec(body);
        if (vm) {
          value = decodeXmlEntities(vm[1]);
        }
      }

      cells[colIdx] = value;
    }

    rows[rowIdx] = cells;
  }
  return rows;
}

function readXlsxSheets(buffer) {
  const entries = extractZipEntries(buffer);
  const workbookBuf = entries.get("xl/workbook.xml");
  if (!workbookBuf) {
    throw new Error("Внутри .xlsx отсутствует xl/workbook.xml");
  }

  const sharedBuf = entries.get("xl/sharedStrings.xml");
  const sharedStrings = sharedBuf ? parseSharedStrings(sharedBuf.toString("utf8")) : [];

  const relsBuf = entries.get("xl/_rels/workbook.xml.rels");
  const relMap = new Map();
  if (relsBuf) {
    const relsXml = relsBuf.toString("utf8");
    const relRe = /<Relationship\b([^>]+)\/?>/g;
    let m;
    while ((m = relRe.exec(relsXml)) !== null) {
      const attrs = parseAttrs(m[1]);
      if (attrs.Id && attrs.Target) {
        const target = attrs.Target.replace(/^\/+/, "").replace(/^xl\//, "");
        relMap.set(attrs.Id, `xl/${target}`);
      }
    }
  }

  const wbXml = workbookBuf.toString("utf8");
  const sheets = [];
  const sheetRe = /<sheet\b([^>]+)\/?>/g;
  let sm;
  let fallbackIdx = 1;
  while ((sm = sheetRe.exec(wbXml)) !== null) {
    const attrs = parseAttrs(sm[1]);
    const rId = attrs["r:id"];
    const targetPath = (rId && relMap.get(rId)) || `xl/worksheets/sheet${fallbackIdx}.xml`;
    fallbackIdx++;

    const sheetBuf = entries.get(targetPath);
    if (!sheetBuf) continue;
    sheets.push({
      name: decodeXmlEntities(attrs.name || `Sheet${sheets.length + 1}`),
      rows: parseWorksheetRows(sheetBuf.toString("utf8"), sharedStrings),
    });
  }

  if (sheets.length === 0) {
    throw new Error("Внутри .xlsx не найдено ни одного листа");
  }

  return sheets;
}

module.exports = {
  readXlsxSheets,
};
