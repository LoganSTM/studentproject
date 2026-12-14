(function () {
  "use strict";

  var DATA = window.TPEK_DATA;
  if (!DATA || !DATA.courses) {
    document.getElementById("nowTitle").textContent = "Данные расписания не загрузились";
    return;
  }

  var DAYS = ["Понедельник", "Вторник", "Среда", "Четверг", "Пятница", "Суббота", "Воскресенье"];
  var WEEK = DAYS.slice(0, 6);
  var MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня",
                "июля", "августа", "сентября", "октября", "ноября", "декабря"];

  var BELL_WEEKDAY = [
    [480, 575], [585, 680], [695, 790], [810, 905],
    [915, 1005], [1015, 1105], [1110, 1200]
  ];
  var BELL_SATURDAY = [
    [480, 540], [550, 610], [620, 680], [695, 755],
    [765, 825], [835, 895], [900, 960]
  ];

  function pairNo(startMin, dayName) {
    var table = dayName === "Суббота" ? BELL_SATURDAY : BELL_WEEKDAY;
    for (var i = 0; i < table.length; i++) {
      if (table[i][0] === startMin) return i + 1;
    }
    var best = 1;
    var bestDiff = Infinity;
    for (var j = 0; j < table.length; j++) {
      var diff = Math.abs(table[j][0] - startMin);
      if (diff < bestDiff) { bestDiff = diff; best = j + 1; }
    }
    return best;
  }

  var DAY_MIN = 60000;

  var store = {
    key: "tpek.selection",
    get: function () {
      try { return JSON.parse(localStorage.getItem(this.key)) || null; }
      catch (e) { return null; }
    },
    set: function (value) {
      try { localStorage.setItem(this.key, JSON.stringify(value)); } catch (e) {  }
    }
  };

  var mskOffset = localMskOffset();
  var timeSource = "local";

  function localMskOffset() {
    try {
      var fmt = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
      });
      var p = {};
      fmt.formatToParts(new Date()).forEach(function (part) {
        if (part.type !== "literal") p[part.type] = part.value;
      });
      var wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
      return wall - Math.floor(Date.now() / 1000) * 1000;
    } catch (e) {
      return 0;
    }
  }

  function nowMs() { return Date.now() + mskOffset; }
  function mskNow() { return new Date(nowMs()); }

  function syncTime() {
    var hosts = [
      "https://timeapi.io/api/time/current/zone?timeZone=Europe%2FMoscow",
      "https://www.timeapi.io/api/time/current/zone?timeZone=Europe%2FMoscow"
    ];

    function attempt(hostIndex, triesLeft) {
      var t0 = Date.now();
      var ctrl = new AbortController();
      var timer = setTimeout(function () { ctrl.abort(); }, 5000);

      fetch(hosts[hostIndex % hosts.length], { cache: "no-store", signal: ctrl.signal })
        .then(function (response) {
          if (!response.ok) throw new Error("HTTP " + response.status);
          return response.json();
        })
        .then(function (j) {
          if (typeof j.hour !== "number" || typeof j.year !== "number") throw new Error("bad payload");
          var t1 = Date.now();
          var wall = Date.UTC(j.year, j.month - 1, j.day, j.hour, j.minute, j.seconds || 0, j.milliSeconds || 0);
          mskOffset = Math.round(wall - (t0 + t1) / 2);
          timeSource = "api";
        })
        .catch(function () {
          timeSource = "local";
        })
        .then(function () {
          clearTimeout(timer);
          tick();

          if (timeSource !== "api") {
            if (triesLeft > 0) setTimeout(function () { attempt(hostIndex + 1, triesLeft - 1); }, 20000);
            else setTimeout(syncTime, 180000);
          }
        });
    }

    attempt(0, 5);
  }

  function indexPairs(list) {
    (list || []).forEach(function (pair) {
      var range = String(pair.time || "").split("-");
      pair._s = toMin(range[0]);
      pair._e = range[1] ? toMin(range[1]) : pair._s + 90;
    });
  }

  DATA.courses.forEach(function (course) {
    course.groups.forEach(function (group) {
      (group.days ? Object.keys(group.days) : []).forEach(function (day) {
        indexPairs(group.days[day]);
      });
      (group.overrides ? Object.keys(group.overrides) : []).forEach(function (dateKey) {
        indexPairs(group.overrides[dateKey]);
      });
    });
  });

  function toMin(text) {
    var parts = String(text || "").split(":");
    return (+parts[0] || 0) * 60 + (+parts[1] || 0);
  }

  function pad(n) { return n < 10 ? "0" + n : String(n); }

  function dayName(date) { return DAYS[(date.getUTCDay() + 6) % 7]; }

  function fmtLeft(ms) {
    var total = Math.max(0, Math.ceil(ms / DAY_MIN));
    if (total < 60) return total + " мин";
    return Math.floor(total / 60) + " ч " + pad(total % 60) + " мин";
  }

  var saved = store.get() || {};
  var state = {
    course: DATA.courses.some(function (c) { return c.course === saved.course; })
      ? saved.course : DATA.courses[0].course,
    group: saved.group || null,
    subgroup: saved.subgroup === "1" || saved.subgroup === "2" ? saved.subgroup : "all"
  };

  function currentCourse() {
    return DATA.courses.filter(function (c) { return c.course === state.course; })[0] || DATA.courses[0];
  }

  function currentGroup() {
    var course = currentCourse();
    var found = course.groups.filter(function (g) { return g.name === state.group; })[0];
    return found || course.groups[0];
  }

  function persist() {
    store.set({ course: state.course, group: state.group, subgroup: state.subgroup });
  }

  function buildWeek() {
    var now = mskNow();
    var dow = now.getUTCDay();
    var todayIdx = dow === 0 ? null : dow - 1;
    var todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    var monday = todayStart + (dow === 0 ? 1 : 1 - dow) * 86400000;

    var days = WEEK.map(function (name, i) {
      var d = new Date(monday + i * 86400000);
      return {
        name: name,
        idx: i,
        ms: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
        day: d.getUTCDate(),
        month: d.getUTCMonth(),
        isToday: todayIdx === i,
        iso: d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate()),
        label: pad(d.getUTCDate()) + "." + pad(d.getUTCMonth() + 1)
      };
    });

    return { days: days, todayIdx: todayIdx };
  }

  function filteredPairs(group, dayName, dateIso) {
    var hasOverride = group.overrides && dateIso && Object.prototype.hasOwnProperty.call(group.overrides, dateIso);
    var list = hasOverride ? (group.overrides[dateIso] || []) : ((group.days && group.days[dayName]) || []);
    if (state.subgroup === "all") return list.slice();
    return list.filter(function (p) {
      return p.subgroup === "all" || p.subgroup === state.subgroup;
    });
  }

  function pairPhase(pair, day, t) {
    var start = day.ms + pair._s * DAY_MIN;
    var end = day.ms + pair._e * DAY_MIN;
    if (t >= end) return { pct: 100, phase: "past", left: 0, start: start, end: end };
    if (t >= start) {
      return { pct: (t - start) / (end - start) * 100, phase: "run", left: end - t, start: start, end: end };
    }
    return { pct: 0, phase: "future", left: start - t, start: start, end: end };
  }

  function makeSegment(host, options, value, onChange) {
    host.innerHTML = "";
    options.forEach(function (opt) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", "radio");
      btn.dataset.value = opt.value;
      btn.textContent = opt.label;
      btn.title = opt.title || opt.label;
      btn.setAttribute("aria-checked", String(opt.value === value));
      btn.tabIndex = opt.value === value ? 0 : -1;
      btn.addEventListener("click", function () { onChange(opt.value); });
      host.appendChild(btn);
    });

    host.addEventListener("keydown", function (event) {
      var keys = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
      if (keys.indexOf(event.key) === -1) return;
      event.preventDefault();
      var buttons = Array.prototype.slice.call(host.children);
      var at = buttons.findIndex(function (b) { return b.getAttribute("aria-checked") === "true"; });
      var step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
      var next = (at + step + buttons.length) % buttons.length;
      onChange(buttons[next].dataset.value);
      buttons[next].focus();
    });
  }

  function renderCourseSegment() {
    makeSegment(
      document.getElementById("courseSegment"),
      DATA.courses.map(function (c) {
        return { value: String(c.course), label: String(c.course), title: c.course + " курс" };
      }),
      String(state.course),
      function (value) {
        state.course = +value;
        state.group = currentCourse().groups[0].name;
        state.subgroup = "all";
        persist();
        renderAll();
      }
    );
  }

  function renderGroupSelect() {
    var select = document.getElementById("groupSelect");
    var course = currentCourse();
    select.innerHTML = "";
    course.groups.forEach(function (group) {
      var opt = document.createElement("option");
      opt.value = group.name;
      opt.textContent = group.name;
      select.appendChild(opt);
    });
    select.value = currentGroup().name;
  }

  function renderSubgroup() {
    var host = document.getElementById("subgroupControl");
    var group = currentGroup();
    var split = (group.subgroups || 0) >= 2;
    host.hidden = !split;
    if (!split) {
      state.subgroup = "all";
      return;
    }
    makeSegment(
      document.getElementById("subgroupSegment"),
      [
        { value: "all", label: "Все", title: "Вся группа" },
        { value: "1", label: "1", title: "Первая подгруппа" },
        { value: "2", label: "2", title: "Вторая подгруппа" }
      ],
      state.subgroup,
      function (value) {
        state.subgroup = value;
        persist();
        renderAll();
      }
    );
  }

  var live = [];

  function buildPair(pair, day, showTime) {
    var card = document.createElement("article");
    card.className = "pair";

    var head = document.createElement("div");
    head.className = "pair-head";

    var subject = document.createElement("p");
    subject.className = "pair-subject";
    subject.textContent = pair.subject || "—";
    head.appendChild(subject);

    if (pair.subgroup === "1" || pair.subgroup === "2") {
      var chip = document.createElement("span");
      chip.className = "chip chip--" + pair.subgroup;
      chip.textContent = pair.subgroup;
      chip.title = pair.subgroup + " подгруппа";
      head.appendChild(chip);
    }

    card.appendChild(head);

    if (showTime) {
      var time = document.createElement("p");
      time.className = "pair-time";
      time.textContent = dashTime(pair.time);
      card.appendChild(time);
    }

    var meta = document.createElement("p");
    meta.className = "pair-meta";
    var room = (pair.room || "").trim();
    if (room) {
      var roomSpan = document.createElement("span");
      roomSpan.className = "pair-room";
      roomSpan.textContent = room;
      meta.appendChild(roomSpan);
    }
    if (room && pair.teacher) meta.appendChild(document.createTextNode(" · "));
    if (pair.teacher) meta.appendChild(document.createTextNode(pair.teacher));
    if (meta.childNodes.length) card.appendChild(meta);

    var track = document.createElement("div");
    track.className = "pair-bar";
    var fill = document.createElement("i");
    track.appendChild(fill);
    card.appendChild(track);

    var note = document.createElement("p");
    note.className = "pair-note";
    note.hidden = true;
    card.appendChild(note);

    live.push({ pair: pair, day: day, el: card, fill: fill, note: note });
    return card;
  }

  function renderGrid(group, week) {
    var grid = document.createElement("div");
    grid.className = "week-grid";

    var corner = document.createElement("div");
    corner.className = "day-head slot--head";
    grid.appendChild(corner);

    week.days.forEach(function (day) {
      var head = document.createElement("div");
      head.className = "day-head" + (day.isToday ? " day-head--today" : "");
      var name = document.createElement("p");
      name.className = "day-name";
      name.textContent = day.name;
      var sub = document.createElement("p");
      sub.className = "day-date";
      sub.textContent = day.label;
      head.appendChild(name);
      head.appendChild(sub);
      grid.appendChild(head);
    });

    var byDay = week.days.map(function (day) {
      var map = {};
      filteredPairs(group, day.name, day.iso).forEach(function (pair) {
        var n = pairNo(pair._s, day.name);
        (map[n] = map[n] || []).push(pair);
      });
      return map;
    });

    var usedSlots = {};
    byDay.forEach(function (map) {
      Object.keys(map).forEach(function (n) { usedSlots[n] = true; });
    });

    var slots = Object.keys(usedSlots).map(Number).sort(function (a, b) { return a - b; });

    if (!slots.length) {
      var empty = document.createElement("p");
      empty.className = "day-block-empty";
      empty.textContent = "На этой неделе пар нет.";
      return empty;
    }

    slots.forEach(function (slotNum) {
      var timeCell = document.createElement("div");
      timeCell.className = "slot";
      var num = document.createElement("span");
      num.className = "slot-n";
      num.textContent = String(slotNum);
      var time = document.createElement("span");
      time.className = "slot-t";
      var rowLabel = labelFor(byDay, slotNum);
      time.textContent = rowLabel;
      timeCell.appendChild(num);
      timeCell.appendChild(time);
      grid.appendChild(timeCell);

      week.days.forEach(function (day, di) {
        var cell = document.createElement("div");
        cell.className = "cell" + (day.isToday ? " cell--today" : "");
        var list = byDay[di][slotNum] || [];
        if (!list.length) cell.classList.add("cell-empty");
        list.forEach(function (pair) {
          var showTime = dashTime(pair.time) !== rowLabel;
          cell.appendChild(buildPair(pair, day, showTime));
        });
        grid.appendChild(cell);
      });
    });

    return grid;
  }

  function labelFor(byDay, slotNum) {
    for (var i = 0; i < byDay.length - 1; i++) {
      var list = byDay[i][slotNum];
      if (list && list.length) return dashTime(list[0].time);
    }
    var satList = byDay[byDay.length - 1] && byDay[byDay.length - 1][slotNum];
    if (satList && satList.length) return dashTime(satList[0].time);
    return "";
  }

  function dashTime(range) {
    return String(range || "").replace("-", "–");
  }

  function renderList(group, week) {
    var list = document.createElement("div");
    list.className = "week-list";

    week.days.forEach(function (day) {
      var block = document.createElement("section");
      block.className = "day-block" + (day.isToday ? " day-block--today" : "");

      var head = document.createElement("div");
      head.className = "day-block-head";
      var name = document.createElement("h3");
      name.className = "day-block-name";
      name.textContent = day.name;
      var date = document.createElement("span");
      date.className = "day-block-date";
      date.textContent = day.label;
      head.appendChild(name);
      head.appendChild(date);
      block.appendChild(head);

      var pairs = filteredPairs(group, day.name, day.iso).slice().sort(function (a, b) { return a._s - b._s; });
      if (!pairs.length) {
        var empty = document.createElement("p");
        empty.className = "day-block-empty";
        empty.textContent = "Пар нет.";
        block.appendChild(empty);
      } else {
        pairs.forEach(function (pair) { block.appendChild(buildPair(pair, day, true)); });
      }

      list.appendChild(block);
    });

    return list;
  }

  function updateNow(group, week) {
    var t = nowMs();
    var now = new Date(t);

    document.getElementById("nowTime").textContent = pad(now.getUTCHours()) + ":" + pad(now.getUTCMinutes());
    document.getElementById("nowDate").textContent =
      dayName(now) + ", " + now.getUTCDate() + " " + MONTHS[now.getUTCMonth()];
    var rawName = document.getElementById("nowGroup");
    rawName.textContent = group.name +
      (state.subgroup === "all" ? "" : " · подгруппа " + state.subgroup);
    rawName.title = rawName.textContent;

    var title = document.getElementById("nowTitle");
    var detail = document.getElementById("nowDetail");
    var fill = document.getElementById("nowFill");
    var leftNum = document.getElementById("nowLeftNum");
    var leftUnit = document.getElementById("nowLeftUnit");

    var todayDay = week.days.filter(function (d) { return d.isToday; })[0];

    if (!todayDay) {
      title.textContent = "Сегодня воскресенье";
      detail.textContent = "Выходной. Показана следующая неделя.";
      fill.style.width = "0%";
      leftNum.textContent = "—";
      leftUnit.textContent = "занятий нет";
      return;
    }

    var pairs = filteredPairs(group, todayDay.name, todayDay.iso).slice().sort(function (a, b) { return a._s - b._s; });
    if (!pairs.length) {
      title.textContent = "Пар на сегодня нет";
      detail.textContent = "Свободный день — следующая неделя начнётся в понедельник.";
      fill.style.width = "0%";
      leftNum.textContent = "—";
      leftUnit.textContent = "занятий нет";
      return;
    }

    var states = pairs.map(function (pair) { return { pair: pair, s: pairPhase(pair, todayDay, t) }; });
    var running = states.filter(function (x) { return x.s.phase === "run"; });
    var future = states.filter(function (x) { return x.s.phase === "future"; });
    var past = states.filter(function (x) { return x.s.phase === "past"; });

    if (running.length) {
      var current = running[0];
      title.textContent = current.pair.subject;
      var bits = [
        current.pair.room ? "каб. " + current.pair.room : "",
        current.pair.teacher || "",
        "до " + current.pair.time.split("-")[1]
      ].filter(Boolean);
      if (running.length > 1) {
        bits.push("параллельно: " + running.slice(1).map(function (x) {
          return x.pair.subject;
        }).join(", "));
      }
      detail.textContent = bits.join(" · ");
      fill.style.width = current.s.pct.toFixed(2) + "%";
      leftNum.textContent = String(Math.max(1, Math.ceil(current.s.left / DAY_MIN)));
      leftUnit.textContent = "мин до конца пары";
      return;
    }

    if (future.length && past.length) {
      var next = future[0];
      var prevEnd = Math.max.apply(null, past.map(function (x) { return x.s.end; }));
      var start = next.s.start;
      var span = Math.max(1, start - prevEnd);
      title.textContent = "Перемена";
      detail.textContent = "Дальше — " + next.pair.subject +
        (next.pair.room ? ", каб. " + next.pair.room : "") +
        ", в " + next.pair.time.split("-")[0];
      fill.style.width = Math.min(100, (t - prevEnd) / span * 100).toFixed(2) + "%";
      leftNum.textContent = next.pair.time.split("-")[0];
      leftUnit.textContent = "начало · через " + fmtLeft(next.s.left);
      return;
    }

    if (future.length) {
      var first = future[0];
      title.textContent = "Занятия ещё не начались";
      detail.textContent = "Первая пара — " + first.pair.subject +
        (first.pair.room ? ", каб. " + first.pair.room : "");
      fill.style.width = "0%";
      leftNum.textContent = first.pair.time.split("-")[0];
      leftUnit.textContent = "начало · через " + fmtLeft(first.s.left);
      return;
    }

    title.textContent = "Пары на сегодня закончились";
    detail.textContent = "";
    fill.style.width = "100%";
    leftNum.textContent = "—";
    leftUnit.textContent = "на сегодня всё";
  }

  function tick() {
    var t = nowMs();

    live.forEach(function (item) {

      if (!item.day.isToday) {
        item.fill.style.width = "100%";
        item.el.classList.add("pair--idle");
        item.el.classList.remove("pair--run", "pair--past");
        return;
      }

      var st = pairPhase(item.pair, item.day, t);
      item.fill.style.width = st.pct.toFixed(2) + "%";
      item.el.classList.toggle("pair--run", st.phase === "run");
      item.el.classList.toggle("pair--past", st.phase === "past");
      item.el.classList.remove("pair--idle");

      if (st.phase === "past") {
        item.note.hidden = true;
        return;
      }

      item.note.hidden = false;
      if (st.phase === "run") {
        item.note.textContent = "до " + item.pair.time.split("-")[1] + " · " + fmtLeft(st.left);
      } else {
        item.note.textContent = "в " + item.pair.time.split("-")[0] +
          " · через " + fmtLeft(st.left);
      }
    });

    if (currentWeek) updateNow(currentGroup(), currentWeek);
  }

  function renderTeachers() {
    var teachers = window.TPEK_TEACHERS || [];
    var host = document.getElementById("teachersList");
    host.innerHTML = "";

    teachers.forEach(function (teacher) {
      var item = document.createElement("li");
      item.className = "teacher";
      item.dataset.searchName = teacher.name.toLocaleLowerCase("ru-RU");

      var image = document.createElement("img");
      image.className = "teacher-photo";
      image.src = teacher.image;
      image.alt = teacher.name;
      image.loading = "lazy";
      image.decoding = "async";

      var body = document.createElement("div");
      var title = document.createElement("p");
      title.className = "teacher-name";
      title.textContent = teacher.name;

      body.appendChild(title);
      item.appendChild(image);
      item.appendChild(body);
      host.appendChild(item);
    });

    var search = document.getElementById("teacherSearch");
    if (search) search.addEventListener("input", filterTeachers);
  }

  function filterTeachers() {
    var query = document.getElementById("teacherSearch").value
      .toLocaleLowerCase("ru-RU").trim().replace(/ё/g, "е");
    var visible = 0;

    Array.prototype.forEach.call(document.querySelectorAll(".teacher"), function (item) {
      var name = (item.dataset.searchName || "").replace(/ё/g, "е");
      var match = !query || name.indexOf(query) !== -1;
      item.hidden = !match;
      if (match) visible += 1;
    });

    document.getElementById("teacherSearchEmpty").hidden = visible > 0;
  }

  var currentWeek = null;

  function renderWeek() {
    var host = document.getElementById("week");
    var group = currentGroup();
    currentWeek = buildWeek();

    host.innerHTML = "";
    live = [];
    host.appendChild(renderGrid(group, currentWeek));
    host.appendChild(renderList(group, currentWeek));

  }

  function renderAll() {
    state.group = currentGroup().name;
    renderCourseSegment();
    renderGroupSelect();
    renderSubgroup();
    renderWeek();
    tick();
    persist();
  }

  function setupNav() {
    var header = document.querySelector(".header");
    var burger = document.getElementById("burger");
    var nav = document.getElementById("nav");

    burger.addEventListener("click", function () {
      var open = header.classList.toggle("is-open");
      burger.setAttribute("aria-expanded", String(open));
    });

    nav.addEventListener("click", function (event) {
      if (event.target.closest("a")) {
        header.classList.remove("is-open");
        burger.setAttribute("aria-expanded", "false");
      }
    });

    var links = Array.prototype.slice.call(nav.querySelectorAll(".nav-link"));
    var sections = links.map(function (link) {
      return document.querySelector(link.getAttribute("href"));
    }).filter(Boolean);

    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (link) {
          link.classList.toggle("is-active",
            link.getAttribute("href") === "#" + entry.target.id);
        });
      });
    }, { rootMargin: "-45% 0px -50% 0px" });

    sections.forEach(function (section) { observer.observe(section); });
  }

  function init() {
    document.getElementById("groupSelect").addEventListener("change", function (event) {
      state.group = event.target.value;
      state.subgroup = "all";
      persist();
      renderAll();
    });

    renderAll();
    renderTeachers();
    setupNav();

    tick();
    setInterval(tick, 1000);

    syncTime();
    setInterval(syncTime, 15 * 60000);

    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) { syncTime(); tick(); }
    });
  }

  init();
})();
