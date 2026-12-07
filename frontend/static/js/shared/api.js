/* Shared session storage and JSON request helpers for all frontend pages. */
(function () {
  const TOKEN_KEY = "cinema_club_token";

  function getToken() {
    return localStorage.getItem(TOKEN_KEY);
  }

  function setToken(token) {
    localStorage.setItem(TOKEN_KEY, token);
  }

  function clearToken() {
    localStorage.removeItem(TOKEN_KEY);
  }

  function authHeaders() {
    const token = getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  async function errorFor(response) {
    let detail = `HTTP ${response.status}`;
    try {
      const payload = response.headers.get("content-type")?.includes("application/json")
        ? await response.json()
        : await response.text();
      detail = typeof payload === "string"
        ? (payload || detail)
        : String(payload?.detail ?? payload?.message ?? detail);
    } catch {}
    return Object.assign(new Error(detail), { status: response.status });
  }

  function previewPath(path) {
    if (window.location.pathname !== "/preview" || !window.CinemaPreview || !/^\/(weeks|films|letterboxd)(\/|\?|$)/.test(path)) return path;
    return `/preview/data?${new URLSearchParams({path, stage: window.CinemaPreview.stage})}`;
  }

  async function request(path, { method = "GET", body, auth = false, headers = {} } = {}) {
    if (method !== "GET" && previewPath(path) !== path) {
      throw Object.assign(new Error("Dados de demonstração: esta ação não é guardada."), {status: 409});
    }
    const requestHeaders = { ...headers };
    if (auth) Object.assign(requestHeaders, authHeaders());
    if (body !== undefined) requestHeaders["Content-Type"] = "application/json";

    const response = await fetch(previewPath(path), {
      method,
      headers: requestHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw await errorFor(response);
    const payload = response.status === 204 ? null : await response.json();
    if (payload?.password_change_required && payload.token) {
      return requirePasswordChange(payload);
    }
    return payload;
  }

  function requirePasswordChange(login) {
    return new Promise((resolve, reject) => {
      const dialog = document.createElement("dialog");
      dialog.className = "card";
      dialog.innerHTML = `<form style="display:grid;gap:14px;max-width:380px">
        <h2>Escolhe uma nova palavra-passe</h2>
        <p>A tua palavra-passe é temporária. Altera-a para continuar.</p>
        <label>Nova palavra-passe<input class="input" name="password" type="password" autocomplete="new-password" minlength="8" required></label>
        <label>Confirmar palavra-passe<input class="input" name="confirmation" type="password" autocomplete="new-password" minlength="8" required></label>
        <p role="alert" class="muted"></p>
        <button class="btn primary" type="submit">Guardar e entrar</button>
        <button class="btn" type="button">Cancelar</button></form>`;
      const cancel = () => { dialog.remove(); reject(new Error("Alteração cancelada. Entra novamente para escolher a nova palavra-passe.")); };
      dialog.addEventListener("cancel", event => { event.preventDefault(); cancel(); });
      dialog.querySelector('[type="button"]').addEventListener("click", cancel);
      dialog.querySelector("form").addEventListener("submit", async event => {
        event.preventDefault();
        const form = event.target;
        const message = dialog.querySelector('[role="alert"]');
        if (form.elements.password.value !== form.elements.confirmation.value) {
          message.textContent = "As palavras-passe não coincidem."; return;
        }
        const submit = form.querySelector('[type="submit"]');
        submit.disabled = true;
        try {
          const result = await request("/auth/change-password", {method: "POST",
            headers: {Authorization: `Bearer ${login.token}`}, body: {password: form.elements.password.value}});
          dialog.remove(); resolve(result);
        } catch (error) { message.textContent = error.message; }
        finally { submit.disabled = false; }
      });
      document.body.appendChild(dialog);
      dialog.showModal();
      dialog.querySelector("input").focus();
    });
  }

  window.CinemaApi = Object.freeze({
    getToken,
    setToken,
    clearToken,
    authHeaders,
    previewPath,
    request,
  });
})();
