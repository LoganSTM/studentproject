(function () {
  "use strict";

  var bridge = window.__TPEK_ADMIN;
  if (!bridge) return;

  var PERM_LABELS = bridge.PERM_LABELS;
  var SCOPE_LABELS = {
    both: "Сайт + админка",
    site: "Только сайт",
    admin: "Только админка",
  };

  var api = bridge.api;
  var renderCell = bridge.renderCell;
  var formatDate = bridge.formatDate;
  var showAlert = bridge.showAlert;
  var clearAlert = bridge.clearAlert;

  var keyError = document.getElementById("keyError");
  var banStatus = document.getElementById("banStatus");
  var newKeyBox = document.getElementById("newKeyBox");
  var newKeyValue = document.getElementById("newKeyValue");
  var permEditor = document.getElementById("permEditor");
  var clearAuditBtn = document.getElementById("clearAuditBtn");
  var editingKeyId = "";

  function renderPermCheckboxes(container, selectedPerms) {
    container.innerHTML = "";
    var selectedSet = new Set(selectedPerms || []);
    Object.keys(PERM_LABELS).forEach(function (perm) {
      var label = document.createElement("label");
      label.className = "perm-chip";
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = perm;
      cb.checked = selectedSet.has(perm);
      var span = document.createElement("span");
      span.textContent = PERM_LABELS[perm];
      label.appendChild(cb);
      label.appendChild(span);
      container.appendChild(label);
    });
  }

  function readCheckedPerms(container) {
    var out = [];
    container.querySelectorAll('input[type="checkbox"]:checked').forEach(function (cb) {
      out.push(cb.value);
    });
    return out;
  }

  bridge.renderOwnerSections = function (data) {
    var keysBody = document.getElementById("keysBody");
    keysBody.innerHTML = "";
    var accessKeys = data.accessKeys || [];
    if (!accessKeys.length) {
      var trKEmpty = document.createElement("tr");
      var tdKEmpty = renderCell("Ключей нет");
      tdKEmpty.colSpan = 6;
      trKEmpty.appendChild(tdKEmpty);
      keysBody.appendChild(trKEmpty);
    } else {
      accessKeys.forEach(function (k) {
        var tr = document.createElement("tr");
        tr.appendChild(renderCell(k.role === "master" ? "Владелец" : k.label));
        tr.appendChild(renderCell(k.prefix, "mono"));
        var permSummary =
          k.role === "master"
            ? "Все права"
            : (k.permissions || []).map(function (p) { return PERM_LABELS[p] || p; }).join(", ") || "Нет прав";
        tr.appendChild(renderCell(permSummary));
        tr.appendChild(renderCell(formatDate(k.createdAt)));
        tr.appendChild(renderCell(k.lastUsedAt ? formatDate(k.lastUsedAt) : "—"));
        var tdAct = document.createElement("td");
        if (k.role !== "master") {
          var wrap = document.createElement("div");
          wrap.className = "row-actions";

          var editPermBtn = document.createElement("button");
          editPermBtn.type = "button";
          editPermBtn.className = "btn btn--ghost btn--sm";
          editPermBtn.textContent = "Права";
          editPermBtn.addEventListener("click", function () {
            editingKeyId = k.id;
            document.getElementById("permEditorTitle").textContent = "Права ключа: " + k.label;
            renderPermCheckboxes(document.getElementById("editPermGrid"), k.permissions || []);
            permEditor.hidden = false;
          });

          var revBtn = document.createElement("button");
          revBtn.type = "button";
          revBtn.className = "btn btn--ghost btn--sm";
          revBtn.textContent = "Отозвать";
          revBtn.addEventListener("click", async function () {
            clearAlert(keyError);
            if (!window.confirm("Отозвать ключ «" + k.label + "»?")) return;
            try {
              await api("/api/admin/keys/" + encodeURIComponent(k.id), { method: "DELETE" });
              bridge.reload();
            } catch (err) {
              showAlert(keyError, err.message, true);
            }
          });

          wrap.appendChild(editPermBtn);
          wrap.appendChild(revBtn);
          tdAct.appendChild(wrap);
        }
        tr.appendChild(tdAct);
        keysBody.appendChild(tr);
      });
    }

    var bansBody = document.getElementById("bansBody");
    bansBody.innerHTML = "";
    var bans = data.bans || [];
    if (!bans.length) {
      var trBanEmpty = document.createElement("tr");
      var tdBanEmpty = renderCell("Заблокированных IP нет");
      tdBanEmpty.colSpan = 5;
      trBanEmpty.appendChild(tdBanEmpty);
      bansBody.appendChild(trBanEmpty);
    } else {
      bans.forEach(function (b) {
        var tr = document.createElement("tr");
        tr.appendChild(renderCell(b.ip, "mono"));
        tr.appendChild(renderCell(SCOPE_LABELS[b.scope] || b.scope || "Админка"));
        tr.appendChild(renderCell(b.reason || "—"));
        tr.appendChild(renderCell(formatDate(b.untilIso)));
        var tdAct = document.createElement("td");
        var unbanBtn = document.createElement("button");
        unbanBtn.type = "button";
        unbanBtn.className = "btn btn--ghost btn--sm";
        unbanBtn.textContent = "Разблокировать";
        unbanBtn.addEventListener("click", async function () {
          await api("/api/admin/bans/unban", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ip: b.ip }),
          });
          showAlert(banStatus, "IP " + b.ip + " разблокирован", false);
          bridge.reload();
        });
        tdAct.appendChild(unbanBtn);
        tr.appendChild(tdAct);
        bansBody.appendChild(tr);
      });
    }
  };

  renderPermCheckboxes(document.getElementById("issuePermGrid"), ["upload_excel", "backup_create"]);

  document.getElementById("issueKeyForm").addEventListener("submit", async function (e) {
    e.preventDefault();
    clearAlert(keyError);
    newKeyBox.hidden = true;
    var btn = document.getElementById("issueKeyBtn");
    btn.disabled = true;
    try {
      var labelInput = document.getElementById("keyLabelInput");
      var perms = readCheckedPerms(document.getElementById("issuePermGrid"));
      var res = await api("/api/admin/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: labelInput.value, permissions: perms }),
      });
      newKeyValue.textContent = res.key;
      newKeyBox.hidden = false;
      labelInput.value = "";
      bridge.reload();
    } catch (err) {
      showAlert(keyError, err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("permEditorClose").addEventListener("click", function () {
    permEditor.hidden = true;
    editingKeyId = "";
  });

  document.getElementById("permEditorSave").addEventListener("click", async function () {
    if (!editingKeyId) return;
    clearAlert(keyError);
    try {
      var perms = readCheckedPerms(document.getElementById("editPermGrid"));
      await api("/api/admin/keys/" + encodeURIComponent(editingKeyId) + "/permissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissions: perms }),
      });
      permEditor.hidden = true;
      editingKeyId = "";
      bridge.reload();
    } catch (err) {
      showAlert(keyError, err.message, true);
    }
  });

  document.getElementById("copyKeyBtn").addEventListener("click", async function () {
    if (!newKeyValue.textContent) return;
    try {
      await navigator.clipboard.writeText(newKeyValue.textContent);
      this.textContent = "Скопировано";
      var btn = this;
      setTimeout(function () { btn.textContent = "Копировать"; }, 1500);
    } catch { /* ignore */ }
  });

  document.getElementById("banIpForm").addEventListener("submit", async function (e) {
    e.preventDefault();
    clearAlert(banStatus);
    try {
      var ip = document.getElementById("banIpInput").value;
      var scope = document.getElementById("banScopeSelect").value;
      var durationHours = Number(document.getElementById("banDurationSelect").value);
      var reason = document.getElementById("banReasonInput").value;
      await api("/api/admin/bans", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ip: ip, scope: scope, durationHours: durationHours, reason: reason }),
      });
      document.getElementById("banIpInput").value = "";
      document.getElementById("banReasonInput").value = "";
      showAlert(banStatus, "IP " + ip + " заблокирован", false);
      bridge.reload();
    } catch (err) {
      showAlert(banStatus, err.message, true);
    }
  });

  clearAuditBtn.addEventListener("click", async function () {
    if (!window.confirm("Очистить весь журнал безопасности?")) return;
    await api("/api/admin/audit", { method: "DELETE" });
    bridge.reload();
  });
})();
