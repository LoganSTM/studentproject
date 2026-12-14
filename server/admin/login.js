(function () {
  "use strict";

  var loginError = document.getElementById("loginError");
  var loginForm = document.getElementById("loginForm");

  loginForm.addEventListener("submit", async function (e) {
    e.preventDefault();
    loginError.hidden = true;
    loginError.textContent = "";
    var btn = document.getElementById("loginSubmit");
    btn.disabled = true;
    try {
      var res = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: document.getElementById("loginKey").value }),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        throw new Error(data.error || "Ошибка входа (" + res.status + ")");
      }
      window.location.reload();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.hidden = false;
      btn.disabled = false;
    }
  });
})();
