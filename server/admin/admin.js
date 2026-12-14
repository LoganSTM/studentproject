(function () {
  "use strict";

  var PERM_LABELS = {
    upload_excel: "Загрузка .xlsx",
    delete_upload: "Удаление .xlsx",
    backup_create: "Создание снимка",
    backup_rename: "Подпись снимка",
    backup_restore: "Откат расписания",
    backup_delete: "Удаление снимка",
    view_audit: "Журнал безопасности",
  };

  var csrfToken = "";
  var currentRole = "editor";
  var currentPerms = new Set();
  var ownerLoaded = false;

  var userLabel = document.getElementById("userLabel");
  var uploadCard = document.getElementById("uploadCard");
  var uploadForm = document.getElementById("uploadForm");
  var keysCard = document.getElementById("keysCard");
  var backupsCard = document.getElementById("backupsCard");
  var createBackupForm = document.getElementById("createBackupForm");
  var bansCard = document.getElementById("bansCard");
  var auditCard = document.getElementById("auditCard");
  var clearAuditBtn = document.getElementById("clearAuditBtn");

  var uploadStatus = document.getElementById("uploadStatus");
  var backupStatus = document.getElementById("backupStatus");

  function hasPerm(perm) {
    return currentRole === "master" || currentPerms.has(perm);
  }

  function showAlert(el, msg, isError) {
    el.textContent = msg;
    el.className = isError ? "alert alert--error" : "alert";
    el.hidden = false;
  }

  function clearAlert(el) {
    el.hidden = true;
    el.textContent = "";
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "—";
    if (bytes < 1024) return bytes + " Б";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " КБ";
    return (bytes / (1024 * 1024)).toFixed(2) + " МБ";
  }

  function formatDate(iso) {
    if (!iso) return "—";
    if (iso === "permanent") return "Навсегда";
    try {
      return new Date(iso).toLocaleString("ru-RU");
    } catch {
      return iso;
    }
  }

  function renderCell(text, cls) {
    var td = document.createElement("td");
    td.textContent = text;
    if (cls) td.className = cls;
    return td;
  }

  async function api(url, options) {
    var opts = Object.assign({ credentials: "same-origin" }, options || {});
    opts.headers = Object.assign({}, opts.headers || {});
    if (csrfToken && opts.method && opts.method !== "GET") {
      opts.headers["X-CSRF-Token"] = csrfToken;
    }
    var res = await fetch(url, opts);
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      if (res.status === 401) window.location.reload();
      throw new Error(data.error || "Ошибка запроса (" + res.status + ")");
    }
    return data;
  }

  window.__TPEK_ADMIN = {
    PERM_LABELS: PERM_LABELS,
    api: api,
    renderCell: renderCell,
    formatDate: formatDate,
    showAlert: showAlert,
    clearAlert: clearAlert,
    reload: loadOverview,
    renderOwnerSections: null,
  };

  function ensureOwnerScript(cb) {
    if (ownerLoaded) return cb();
    var s = document.createElement("script");
    s.src = "/admin/owner.js";
    s.onload = function () {
      ownerLoaded = true;
      cb();
    };
    document.body.appendChild(s);
  }

  function applyVisibility() {
    uploadCard.hidden = !(hasPerm("upload_excel") || hasPerm("delete_upload"));
    uploadForm.hidden = !hasPerm("upload_excel");

    var anyBackup =
      hasPerm("backup_create") ||
      hasPerm("backup_rename") ||
      hasPerm("backup_restore") ||
      hasPerm("backup_delete");
    backupsCard.hidden = !anyBackup;
    createBackupForm.hidden = !hasPerm("backup_create");

    keysCard.hidden = currentRole !== "master";
    bansCard.hidden = currentRole !== "master";
    auditCard.hidden = !hasPerm("view_audit");
    clearAuditBtn.hidden = currentRole !== "master";
  }

  async function loadOverview() {
    var data = await api("/api/admin/overview");
    currentRole = data.role === "master" ? "master" : "editor";
    currentPerms = new Set(data.permissions || []);
    applyVisibility();

    document.getElementById("statUpdated").textContent = data.stats.updated || "—";
    document.getElementById("statCourses").textContent = String(data.stats.coursesCount);
    document.getElementById("statGroups").textContent = String(data.stats.groupsCount);
    document.getElementById("statLessons").textContent = String(data.stats.lessonsCount);

    var uploadsBody = document.getElementById("uploadsBody");
    uploadsBody.innerHTML = "";
    if (!data.uploads.length) {
      var trEmpty = document.createElement("tr");
      var tdEmpty = renderCell("Загруженных файлов пока нет");
      tdEmpty.colSpan = 5;
      trEmpty.appendChild(tdEmpty);
      uploadsBody.appendChild(trEmpty);
    } else {
      data.uploads.forEach(function (u) {
        var tr = document.createElement("tr");
        tr.appendChild(renderCell(u.originalName));
        tr.appendChild(renderCell(formatBytes(u.size)));
        tr.appendChild(renderCell(u.status === "pending_parser" ? "Ожидает парсер" : u.status));
        tr.appendChild(renderCell(formatDate(u.uploadedAt)));
        var tdAct = document.createElement("td");
        if (hasPerm("delete_upload")) {
          var delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn btn--ghost btn--sm";
          delBtn.textContent = "Удалить";
          delBtn.addEventListener("click", async function () {
            try {
              await api("/api/admin/uploads/" + encodeURIComponent(u.id), { method: "DELETE" });
              loadOverview();
            } catch (err) {
              showAlert(uploadStatus, err.message, true);
            }
          });
          tdAct.appendChild(delBtn);
        }
        tr.appendChild(tdAct);
        uploadsBody.appendChild(tr);
      });
    }

    var backupsBody = document.getElementById("backupsBody");
    backupsBody.innerHTML = "";
    if (!data.backups.length) {
      var trBEmpty = document.createElement("tr");
      var tdBEmpty = renderCell("Резервных копий пока нет");
      tdBEmpty.colSpan = 5;
      trBEmpty.appendChild(tdBEmpty);
      backupsBody.appendChild(trBEmpty);
    } else {
      data.backups.forEach(function (b) {
        var tr = document.createElement("tr");
        tr.appendChild(renderCell(b.label || "—"));
        tr.appendChild(renderCell(b.name, "mono"));
        tr.appendChild(renderCell(formatBytes(b.size)));
        tr.appendChild(renderCell(formatDate(b.createdAt)));
        var tdAct = document.createElement("td");
        var actWrap = document.createElement("div");
        actWrap.className = "row-actions";

        if (hasPerm("backup_rename")) {
          var renameBtn = document.createElement("button");
          renameBtn.type = "button";
          renameBtn.className = "btn btn--ghost btn--sm";
          renameBtn.textContent = "Подписать";
          renameBtn.addEventListener("click", async function () {
            var nextLabel = window.prompt("Название снимка:", b.label || "");
            if (nextLabel === null) return;
            try {
              await api("/api/admin/backups/rename", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: b.name, label: nextLabel }),
              });
              showAlert(backupStatus, "Подпись снимка обновлена", false);
              loadOverview();
            } catch (err) {
              showAlert(backupStatus, err.message, true);
            }
          });
          actWrap.appendChild(renameBtn);
        }

        if (hasPerm("backup_restore")) {
          var restoreBtn = document.createElement("button");
          restoreBtn.type = "button";
          restoreBtn.className = "btn btn--ghost btn--sm";
          restoreBtn.textContent = "Откатить";
          restoreBtn.addEventListener("click", async function () {
            if (!window.confirm("Восстановить расписание из " + (b.label || b.name) + "?")) return;
            try {
              await api("/api/admin/backups/restore", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: b.name }),
              });
              showAlert(backupStatus, "Расписание восстановлено из снимка " + (b.label || b.name), false);
              loadOverview();
            } catch (err) {
              showAlert(backupStatus, err.message, true);
            }
          });
          actWrap.appendChild(restoreBtn);
        }

        if (hasPerm("backup_delete")) {
          var delBackupBtn = document.createElement("button");
          delBackupBtn.type = "button";
          delBackupBtn.className = "btn btn--ghost btn--sm";
          delBackupBtn.textContent = "Удалить";
          delBackupBtn.addEventListener("click", async function () {
            if (!window.confirm("Удалить снимок " + (b.label || b.name) + "?")) return;
            try {
              await api("/api/admin/backups/" + encodeURIComponent(b.name), { method: "DELETE" });
              showAlert(backupStatus, "Снимок удалён", false);
              loadOverview();
            } catch (err) {
              showAlert(backupStatus, err.message, true);
            }
          });
          actWrap.appendChild(delBackupBtn);
        }

        tdAct.appendChild(actWrap);
        tr.appendChild(tdAct);
        backupsBody.appendChild(tr);
      });
    }

    var auditBody = document.getElementById("auditBody");
    auditBody.innerHTML = "";
    if (hasPerm("view_audit")) {
      (data.audit || []).forEach(function (a) {
        var tr = document.createElement("tr");
        tr.appendChild(renderCell(formatDate(a.ts)));
        tr.appendChild(renderCell(a.event || "", "mono"));
        tr.appendChild(renderCell(a.user || "—"));
        tr.appendChild(renderCell(a.ip || "—", "mono"));
        auditBody.appendChild(tr);
      });
    }

    if (currentRole === "master") {
      ensureOwnerScript(function () {
        if (window.__TPEK_ADMIN.renderOwnerSections) {
          window.__TPEK_ADMIN.renderOwnerSections(data);
        }
      });
    }
  }

  document.getElementById("logoutBtn").addEventListener("click", async function () {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch { /* ignore */ }
    window.location.reload();
  });

  var fileInput = document.getElementById("excelFile");
  var dropzone = document.getElementById("dropzone");
  var fileLabel = document.getElementById("fileLabel");

  fileInput.addEventListener("change", function () {
    fileLabel.textContent = fileInput.files[0] ? fileInput.files[0].name : "Выберите или перетащите файл .xlsx";
  });

  dropzone.addEventListener("dragover", function (e) {
    e.preventDefault();
    dropzone.classList.add("is-drag");
  });
  dropzone.addEventListener("dragleave", function () {
    dropzone.classList.remove("is-drag");
  });
  dropzone.addEventListener("drop", function (e) {
    e.preventDefault();
    dropzone.classList.remove("is-drag");
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      fileInput.files = e.dataTransfer.files;
      fileLabel.textContent = e.dataTransfer.files[0].name;
    }
  });

  uploadForm.addEventListener("submit", async function (e) {
    e.preventDefault();
    clearAlert(uploadStatus);
    if (!fileInput.files[0]) {
      return showAlert(uploadStatus, "Выберите файл .xlsx", true);
    }
    var btn = document.getElementById("uploadBtn");
    btn.disabled = true;
    try {
      var fd = new FormData();
      fd.append("file", fileInput.files[0]);
      var res = await api("/api/admin/upload-excel", {
        method: "POST",
        body: fd,
      });
      showAlert(uploadStatus, res.message || "Файл загружен", false);
      fileInput.value = "";
      fileLabel.textContent = "Выберите или перетащите файл .xlsx";
      loadOverview();
    } catch (err) {
      showAlert(uploadStatus, err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  createBackupForm.addEventListener("submit", async function (e) {
    e.preventDefault();
    clearAlert(backupStatus);
    var labelInput = document.getElementById("backupLabelInput");
    try {
      var res = await api("/api/admin/backups/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: labelInput.value }),
      });
      labelInput.value = "";
      showAlert(backupStatus, "Создан снимок: " + res.name, false);
      loadOverview();
    } catch (err) {
      showAlert(backupStatus, err.message, true);
    }
  });

  (async function init() {
    try {
      var s = await api("/api/auth/session");
      if (!s.authenticated) {
        window.location.reload();
        return;
      }
      csrfToken = s.csrfToken;
      currentRole = s.role === "master" ? "master" : "editor";
      currentPerms = new Set(s.permissions || []);
      userLabel.textContent = currentRole === "master" ? "Владелец" : s.user;
      loadOverview();
    } catch {
      window.location.reload();
    }
  })();
})();
