"use strict";

const { readXlsxSheets } = require("./xlsx-reader");

const WEEKDAY_PAIR_TIMES = {
  1: "8:00-9:35",
  2: "9:45-11:20",
  3: "11:35-13:10",
  4: "13:30-15:05",
  5: "15:15-16:45",
  6: "16:55-18:25",
  7: "18:30-20:00",
  8: "20:05-21:35",
};

const SATURDAY_PAIR_TIMES = {
  1: "8:00-9:00",
  2: "9:10-10:10",
  3: "10:20-11:20",
  4: "11:35-12:35",
  5: "12:45-13:45",
  6: "13:55-14:55",
  7: "15:00-16:00",
  8: "16:05-17:05",
};

function getPairTime(pairNum, dayName) {
  const table = dayName === "Суббота" ? SATURDAY_PAIR_TIMES : WEEKDAY_PAIR_TIMES;
  return table[pairNum] || table[1];
}

const DAYS_BY_UTC_DOW = [
  "Воскресенье",
  "Понедельник",
  "Вторник",
  "Среда",
  "Четверг",
  "Пятница",
  "Суббота",
];

const WEEKDAY_ALIASES = {
  понедельник: "Понедельник",
  вторник: "Вторник",
  среда: "Среда",
  четверг: "Четверг",
  пятница: "Пятница",
  суббота: "Суббота",
  воскресенье: "Воскресенье",
};

const MONTHS_RU = {
  январ: 1,
  феврал: 2,
  март: 3,
  апрел: 4,
  мая: 5,
  май: 5,
  июн: 6,
  июл: 7,
  август: 8,
  сентябр: 9,
  октябр: 10,
  ноябр: 11,
  декабр: 12,
};

const LATIN_TO_CYR = {
  A: "А",
  B: "В",
  C: "С",
  E: "Е",
  H: "Н",
  K: "К",
  M: "М",
  O: "О",
  P: "Р",
  T: "Т",
  X: "Х",
};

function cleanCell(val) {
  return String(val ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeGroupKey(raw) {
  const cleaned = cleanCell(raw)
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/[ABCEHKMOPTX]/g, (ch) => LATIN_TO_CYR[ch] || ch);
  return cleaned;
}

function extractGroupAndSubgroup(raw) {
  let text = cleanCell(raw);
  let subgroup = null;

  const subMatch = text.match(/(?:\(|,|\s)\s*([12])\s*(?:п\/?г|подгр\.?|подгруппа|пг)?\s*\)?$/i);
  if (subMatch && /(?:п\/?г|подгр|пг|\()/i.test(subMatch[0])) {
    subgroup = subMatch[1];
    text = text.slice(0, subMatch.index).trim();
  }

  return {
    groupRaw: text,
    groupKey: normalizeGroupKey(text),
    subgroup,
  };
}

function parsePairNumbers(raw) {
  const s = cleanCell(raw);
  if (!s) return [];

  if (/^\d+\.\d+$/.test(s)) {
    const rounded = String(Number(s));
    const parts = rounded.split(".");
    if (parts.length === 2) {
      const a = parseInt(parts[0], 10);
      const b = parseInt(parts[1], 10);
      if (a >= 1 && a <= 8 && b >= 1 && b <= 8) return [a, b];
    }
  }

  const rangeMatch = s.match(/^([1-8])\s*[-–—]\s*([1-8])$/);
  if (rangeMatch) {
    const start = parseInt(rangeMatch[1], 10);
    const end = parseInt(rangeMatch[2], 10);
    if (end >= start) {
      const out = [];
      for (let i = start; i <= end; i++) out.push(i);
      return out;
    }
  }

  const tokens = s.split(/[,;.\s/и]+/i).filter(Boolean);
  const nums = [];
  for (const t of tokens) {
    if (!/^[1-8]$/.test(t)) return [];
    const n = parseInt(t, 10);
    if (!nums.includes(n)) nums.push(n);
  }
  return nums;
}

function inferYear(month, refDateStr) {
  const ref = refDateStr && /^\d{4}-\d{2}-\d{2}$/.test(refDateStr)
    ? new Date(refDateStr + "T00:00:00Z")
    : new Date();
  const refYear = ref.getUTCFullYear();
  const refMonth = ref.getUTCMonth() + 1;
  if (refMonth === 12 && month === 1) return refYear + 1;
  if (refMonth === 1 && month === 12) return refYear - 1;
  return refYear;
}

function resolveDateInfo(text, refDateStr) {
  const s = cleanCell(text).toLowerCase();
  if (!s) return null;

  let day = null;
  let month = null;
  let year = null;

  const ruMatch = s.match(/(?:на\s+)?(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?/);
  if (ruMatch) {
    const d = parseInt(ruMatch[1], 10);
    const mWord = ruMatch[2];
    for (const [stem, mNum] of Object.entries(MONTHS_RU)) {
      if (mWord.startsWith(stem)) {
        day = d;
        month = mNum;
        if (ruMatch[3]) year = parseInt(ruMatch[3], 10);
        break;
      }
    }
  }

  if (!day || !month) {
    const numMatch = s.match(/(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?/);
    if (numMatch) {
      day = parseInt(numMatch[1], 10);
      month = parseInt(numMatch[2], 10);
      if (numMatch[3]) {
        const y = parseInt(numMatch[3], 10);
        year = y < 100 ? 2000 + y : y;
      }
    }
  }

  if (!day || !month || day < 1 || day > 31 || month < 1 || month > 12) {
    return null;
  }

  const finalYear = year || inferYear(month, refDateStr);
  const dt = new Date(Date.UTC(finalYear, month - 1, day));
  if (dt.getUTCMonth() + 1 !== month || dt.getUTCDate() !== day) {
    return null;
  }

  const iso = `${finalYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const actualWeekday = DAYS_BY_UTC_DOW[dt.getUTCDay()];

  let writtenWeekday = null;
  for (const [alias, canonical] of Object.entries(WEEKDAY_ALIASES)) {
    if (s.includes(alias)) {
      writtenWeekday = canonical;
      break;
    }
  }

  return {
    iso,
    dayName: actualWeekday,
    writtenWeekday,
    label: `${String(day).padStart(2, "0")}.${String(month).padStart(2, "0")}`,
  };
}

function rowText(row) {
  return (row || []).map(cleanCell).filter(Boolean).join(" ");
}

function detectColumns(headerRow) {
  const defaults = {
    group: 0,
    oldPair: 1,
    oldSubject: 2,
    oldTeacher: 3,
    oldRoom: 4,
    newPair: 5,
    newSubject: 6,
    newTeacher: 7,
    newRoom: 8,
  };
  if (!Array.isArray(headerRow)) return defaults;

  const cols = { ...defaults };
  let seenPair = 0;
  let seenSubject = 0;
  let seenTeacher = 0;
  let seenRoom = 0;

  for (let i = 0; i < headerRow.length; i++) {
    const cell = cleanCell(headerRow[i]).toLowerCase();
    if (!cell) continue;
    if (cell.includes("групп")) {
      cols.group = i;
    } else if (cell.includes("пар") || cell === "№") {
      if (seenPair === 0) cols.oldPair = i;
      else cols.newPair = i;
      seenPair++;
    } else if (cell.includes("дисциплин") || cell.includes("предмет")) {
      if (seenSubject === 0) cols.oldSubject = i;
      else cols.newSubject = i;
      seenSubject++;
    } else if (cell.includes("преподават")) {
      if (seenTeacher === 0) cols.oldTeacher = i;
      else cols.newTeacher = i;
      seenTeacher++;
    } else if (cell.includes("кабинет") || cell.includes("ауд")) {
      if (seenRoom === 0) cols.oldRoom = i;
      else cols.newRoom = i;
      seenRoom++;
    }
  }
  return cols;
}

function isCancelText(val) {
  const s = cleanCell(val).toLowerCase();
  return /^(отмена|отменена|отменён|отменен|снята|снято|нет\s+пары)$/.test(s) || s.startsWith("отмена ");
}

function isAdditionHint(val) {
  const s = cleanCell(val).toLowerCase();
  return !s || /^(отработка|доп\.?\s*пара|дополнительно|нет|добавление|-|—)$/.test(s);
}

function isSameAsBefore(val) {
  const s = cleanCell(val).toLowerCase();
  return !s || /^(то\s*же|та\s*же|без\s*изменений|-|—)$/.test(s);
}

function formatSubject(raw) {
  const s = cleanCell(raw);
  if (!s) return "";
  if (/^[А-ЯЁ]{2,}/.test(s)) return s;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function parseChangesWorkbook(buffer, refDateStr) {
  const sheets = readXlsxSheets(buffer);
  const blocks = [];

  for (const sheet of sheets) {
    const rows = sheet.rows || [];
    let currentBlock = null;
    let cols = detectColumns(null);
    let inTable = false;

    const flushBlock = () => {
      if (currentBlock && !inTable && currentBlock.items.length === 0 && currentBlock.errors.length === 0) {
        currentBlock.errors.push(`Лист "${sheet.name}": не найдена шапка таблицы (Группа, № пары, Дисциплина)`);
      }
      if (currentBlock && (currentBlock.items.length > 0 || currentBlock.errors.length > 0)) {
        blocks.push(currentBlock);
      }
      currentBlock = null;
      inTable = false;
    };

    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      if (!row) continue;
      const joined = rowText(row);
      if (!joined) continue;
      const lower = joined.toLowerCase();

      if (lower.includes("изменения в расписании")) {
        flushBlock();
        const fallbackDate = resolveDateInfo(sheet.name, refDateStr);
        currentBlock = {
          sheetName: sheet.name,
          dateInfo: fallbackDate,
          items: [],
          warnings: [],
          errors: [],
        };
        continue;
      }

      if (lower.includes("диспетчер")) {
        flushBlock();
        continue;
      }

      const maybeHeader = row.some((c) => cleanCell(c).toLowerCase().includes("групп")) &&
        row.some((c) => {
          const lc = cleanCell(c).toLowerCase();
          return lc.includes("дисциплин") || lc.includes("предмет") || lc.includes("пар");
        });

      if (maybeHeader) {
        if (!currentBlock) {
          currentBlock = {
            sheetName: sheet.name,
            dateInfo: resolveDateInfo(sheet.name, refDateStr),
            items: [],
            warnings: [],
            errors: [],
          };
        }
        cols = detectColumns(row);
        inTable = true;
        continue;
      }

      if (!inTable) {
        const parsedDate = resolveDateInfo(joined, refDateStr);
        if (parsedDate) {
          if (!currentBlock) {
            currentBlock = {
              sheetName: sheet.name,
              dateInfo: parsedDate,
              items: [],
              warnings: [],
              errors: [],
            };
          } else {
            currentBlock.dateInfo = parsedDate;
          }
        }
        continue;
      }

      if (!currentBlock) continue;

      const groupCell = cleanCell(row[cols.group]);
      const oldPairRaw = cleanCell(row[cols.oldPair]);
      const oldSubject = cleanCell(row[cols.oldSubject]);
      const oldTeacher = cleanCell(row[cols.oldTeacher]);
      const oldRoom = cleanCell(row[cols.oldRoom]);
      const newPairRaw = cleanCell(row[cols.newPair]);
      const newSubject = cleanCell(row[cols.newSubject]);
      const newTeacher = cleanCell(row[cols.newTeacher]);
      const newRoom = cleanCell(row[cols.newRoom]);
      const loc = `Лист "${sheet.name}", строка ${r + 1}`;

      if (!groupCell) {
        if (oldPairRaw || oldSubject || newPairRaw || newSubject || newTeacher) {
          currentBlock.errors.push(`${loc}: не указана группа`);
        }
        continue;
      }

      const { groupRaw, groupKey, subgroup } = extractGroupAndSubgroup(groupCell);
      if (!groupKey) {
        currentBlock.errors.push(`${loc}: пустое название группы`);
        continue;
      }

      const oldPairs = parsePairNumbers(oldPairRaw);
      const newPairs = parsePairNumbers(newPairRaw);
      const cancelled =
        isCancelText(newSubject) ||
        isCancelText(newPairRaw) ||
        isCancelText(newTeacher) ||
        isCancelText(newRoom);

      if (oldPairRaw && oldPairs.length === 0) {
        currentBlock.errors.push(
          `${loc} (${groupRaw}): некорректный номер пары "По расписанию" ("${oldPairRaw}") — допустимы 1–8`
        );
        continue;
      }
      if (newPairRaw && !isCancelText(newPairRaw) && newPairs.length === 0) {
        currentBlock.errors.push(
          `${loc} (${groupRaw}): некорректный номер пары "Замена" ("${newPairRaw}") — допустимы 1–8`
        );
        continue;
      }

      let type = "replace";
      if (cancelled) {
        type = "cancel";
      } else if (oldPairs.length === 0 && isAdditionHint(oldSubject)) {
        type = "add";
      }

      if (type === "cancel" && oldPairs.length === 0) {
        currentBlock.errors.push(`${loc} (${groupRaw}): не указан номер отменяемой пары`);
        continue;
      }
      if (type === "add") {
        if (newPairs.length === 0) {
          currentBlock.errors.push(`${loc} (${groupRaw}): для отработки не указан номер новой пары`);
          continue;
        }
        if (!newSubject) {
          currentBlock.errors.push(`${loc} (${groupRaw}): для отработки не указана дисциплина`);
          continue;
        }
      }
      if (type === "replace") {
        if (newPairs.length === 0 && oldPairs.length === 0) {
          currentBlock.errors.push(`${loc} (${groupRaw}): не указан номер пары`);
          continue;
        }
        if (isSameAsBefore(newSubject) && !oldSubject) {
          currentBlock.errors.push(`${loc} (${groupRaw}): не указана дисциплина замены`);
          continue;
        }
      }

      currentBlock.items.push({
        rowNum: r + 1,
        groupRaw,
        groupKey,
        subgroup,
        type,
        oldPairs,
        oldSubject,
        oldTeacher,
        oldRoom,
        newPairs: newPairs.length > 0 ? newPairs : oldPairs,
        newSubject,
        newTeacher,
        newRoom,
      });
    }

    flushBlock();
  }

  for (const b of blocks) {
    if (!b.dateInfo) {
      throw new Error(`На листе "${b.sheetName}" не удалось определить дату изменений`);
    }
    if (b.dateInfo.writtenWeekday && b.dateInfo.writtenWeekday !== b.dateInfo.dayName) {
      b.warnings.push(
        `Дата ${b.dateInfo.label}: в файле указано "${b.dateInfo.writtenWeekday}", по календарю — "${b.dateInfo.dayName}"`
      );
    }
  }

  return blocks;
}

function toMin(t) {
  const parts = String(t || "").split(":");
  if (parts.length !== 2) return 0;
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
}

function pairNumberFromTime(timeStr, dayName) {
  const table = dayName === "Суббота" ? SATURDAY_PAIR_TIMES : WEEKDAY_PAIR_TIMES;
  const start = String(timeStr || "").split("-")[0].trim();
  for (const [num, range] of Object.entries(table)) {
    if (range.split("-")[0] === start) return Number(num);
  }
  const mins = toMin(start);
  let bestNum = 1;
  let bestDiff = Infinity;
  for (const [num, range] of Object.entries(table)) {
    const diff = Math.abs(toMin(range.split("-")[0]) - mins);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestNum = Number(num);
    }
  }
  return bestNum;
}

function normalizeMatchText(s) {
  return cleanCell(s)
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]/g, "");
}

function scoreLessonMatch(lesson, item) {
  let score = 0;
  if (item.subgroup && lesson.subgroup === item.subgroup) score += 50;
  const lSubj = normalizeMatchText(lesson.subject);
  const iSubj = normalizeMatchText(item.oldSubject);
  if (lSubj && iSubj) {
    if (lSubj === iSubj) score += 30;
    else if (lSubj.includes(iSubj) || iSubj.includes(lSubj)) score += 18;
  }
  const lTeach = normalizeMatchText(lesson.teacher);
  const iTeach = normalizeMatchText(item.oldTeacher);
  if (lTeach && iTeach) {
    if (lTeach === iTeach) score += 20;
    else if (lTeach.includes(iTeach.slice(0, 6)) || iTeach.includes(lTeach.slice(0, 6))) score += 12;
  }
  const lRoom = normalizeMatchText(lesson.room);
  const iRoom = normalizeMatchText(item.oldRoom);
  if (lRoom && iRoom && lRoom === iRoom) score += 10;
  return score;
}

function sortLessons(lessons) {
  const subOrder = { all: 0, "1": 1, "2": 2 };
  return lessons.sort((a, b) => {
    const sa = toMin(String(a.time || "").split("-")[0]);
    const sb = toMin(String(b.time || "").split("-")[0]);
    if (sa !== sb) return sa - sb;
    return (subOrder[a.subgroup] ?? 9) - (subOrder[b.subgroup] ?? 9);
  });
}

function applyChangesToSchedule(scheduleData, blocks) {
  const data = JSON.parse(JSON.stringify(scheduleData));
  const groupByKey = new Map();

  for (const course of data.courses || []) {
    for (const group of course.groups || []) {
      groupByKey.set(normalizeGroupKey(group.name), group);
    }
  }

  const allWarnings = [];
  const allErrors = [];
  const appliedDates = [];
  let totalApplied = 0;

  for (const block of blocks) {
    const { iso, dayName, label } = block.dateInfo;
    allWarnings.push(...block.warnings);
    if (Array.isArray(block.errors)) {
      allErrors.push(...block.errors);
    }

    const byGroup = new Map();
    for (const item of block.items) {
      if (!byGroup.has(item.groupKey)) {
        byGroup.set(item.groupKey, []);
      }
      byGroup.get(item.groupKey).push(item);
    }

    let blockApplied = 0;

    for (const [groupKey, items] of byGroup.entries()) {
      const group = groupByKey.get(groupKey);
      if (!group) {
        const rowsList = items.map((i) => i.rowNum).join(", ");
        allErrors.push(`Лист "${block.sheetName}", дата ${label}, строка ${rowsList}: группа "${items[0].groupRaw}" не найдена в расписании`);
        continue;
      }

      if (!group.overrides || typeof group.overrides !== "object") {
        group.overrides = {};
      }

      const baseLessons = ((group.days && group.days[dayName]) || []).map((l) => ({ ...l }));
      const working = baseLessons.map((l, idx) => ({
        ...l,
        _pairNum: pairNumberFromTime(l.time, dayName),
        _id: idx,
      }));
      const removedIds = new Set();
      const additions = [];

      const findMatches = (pairNum, item) => {
        const candidates = working.filter((l) => !removedIds.has(l._id) && l._pairNum === pairNum);
        if (candidates.length <= 1) return candidates;

        const scored = candidates.map((c) => ({ c, s: scoreLessonMatch(c, item) }));
        scored.sort((a, b) => b.s - a.s);
        const top = scored[0].s;
        if (top === 0) return candidates;
        return scored.filter((x) => x.s === top).map((x) => x.c);
      };

      for (const item of items) {
        if (item.type === "cancel") {
          let hit = false;
          for (const pNum of item.oldPairs) {
            const matches = findMatches(pNum, item);
            for (const m of matches) {
              removedIds.add(m._id);
              hit = true;
            }
          }
          if (!hit) {
            allWarnings.push(`${label}, ${group.name}: отменяемая пара №${item.oldPairs.join(",")} не найдена в базе`);
          }
          blockApplied++;
          continue;
        }

        if (item.type === "add") {
          for (const pNum of item.newPairs) {
            additions.push({
              time: getPairTime(pNum, dayName),
              room: item.newRoom,
              subject: formatSubject(item.newSubject),
              teacher: item.newTeacher,
              subgroup: item.subgroup || "all",
            });
          }
          blockApplied++;
          continue;
        }

        const matchedByOldPair = [];
        for (const pNum of item.oldPairs) {
          const matches = findMatches(pNum, item);
          for (const m of matches) {
            removedIds.add(m._id);
          }
          matchedByOldPair.push(matches);
        }

        const allMatched = matchedByOldPair.flat();
        if (allMatched.length === 0) {
          allWarnings.push(
            `${label}, ${group.name}: исходная пара №${item.oldPairs.join(",")} не найдена, добавлена замена на №${item.newPairs.join(",")}`
          );
          for (const pNum of item.newPairs) {
            additions.push({
              time: getPairTime(pNum, dayName),
              room: item.newRoom,
              subject: formatSubject(isSameAsBefore(item.newSubject) ? item.oldSubject : item.newSubject),
              teacher: isSameAsBefore(item.newTeacher) ? item.oldTeacher : item.newTeacher,
              subgroup: item.subgroup || "all",
            });
          }
          blockApplied++;
          continue;
        }

        const fallbackSample = allMatched[0];
        const isOneToOne = item.oldPairs.length === item.newPairs.length;

        item.newPairs.forEach((pNum, idx) => {
          const slotMatches = isOneToOne && matchedByOldPair[idx].length > 0
            ? matchedByOldPair[idx]
            : allMatched;
          const sample = slotMatches[0] || fallbackSample;
          const sgs = item.subgroup
            ? [item.subgroup]
            : [...new Set(slotMatches.map((m) => m.subgroup || "all"))];

          for (const sg of sgs) {
            additions.push({
              time: getPairTime(pNum, dayName) || sample.time,
              room: item.newRoom,
              subject: formatSubject(
                isSameAsBefore(item.newSubject) ? (sample.subject || item.oldSubject) : item.newSubject
              ),
              teacher: isSameAsBefore(item.newTeacher) ? (sample.teacher || item.oldTeacher) : item.newTeacher,
              subgroup: sg,
            });
          }
        });
        blockApplied++;
      }

      const finalLessons = working
        .filter((l) => !removedIds.has(l._id))
        .map(({ _pairNum, _id, ...clean }) => clean)
        .concat(additions);

      group.overrides[iso] = sortLessons(finalLessons);
    }

    appliedDates.push({ iso, label, applied: blockApplied, total: block.items.length });
    totalApplied += blockApplied;
  }

  if (allErrors.length > 0) {
    const head = allErrors.slice(0, 5).join("; ");
    const tail = allErrors.length > 5 ? ` (и ещё ${allErrors.length - 5})` : "";
    const err = new Error(`Ошибки в файле изменений: ${head}${tail}`);
    err.details = allErrors;
    throw err;
  }

  if (totalApplied === 0) {
    throw new Error("В файле не найдено ни одной корректной строки изменений");
  }

  if (appliedDates.length > 0) {
    const latestIso = appliedDates.map((d) => d.iso).sort().pop();
    if (!data.updated || latestIso > data.updated) {
      data.updated = latestIso;
    }
  }

  return {
    data,
    summary: {
      dates: appliedDates,
      applied: totalApplied,
      warnings: allWarnings,
    },
  };
}

module.exports = {
  parseChangesWorkbook,
  applyChangesToSchedule,
  parsePairNumbers,
  resolveDateInfo,
};
