function deadlineFields(prefix) {
  const submission = $(`${prefix}SubmissionDeadline`).value;
  const voting = $(`${prefix}VotingDeadline`).value;
  if (!submission && !voting) return { submission_deadline: null, voting_deadline: null };
  if (!submission || !voting || voting <= submission) {
    throw new Error("Preenche ambos os prazos; a votação deve terminar depois das submissões.");
  }
  return { submission_deadline: submission, voting_deadline: voting };
}

function localDeadline(timestamp) {
  if (timestamp == null) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestamp * 1000)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/* =============================================
   Clube de Cinema — admin.js
   No more alert()/prompt() — everything in-UI
   ============================================= */

const API = "";
const { getToken, setToken, clearToken, request } = window.CinemaApi;

function $(id) { return document.getElementById(id); }

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"
  }[c]));
}

/* ── Auth storage ── */
let currentWeekData = null;

/* ── Toast ── */
const ICONS = { success: "✓", error: "✕", info: "·" };

function ensureToastRoot() {
  let root = document.getElementById("toastRoot");
  if (!root) {
    root = document.createElement("div");
    root.id = "toastRoot";
    document.body.appendChild(root);
  }
  return root;
}

function toast(message, type = "info", ms = 3400) {
  const root = ensureToastRoot();
  const t = document.createElement("div");
  t.className = `toast toast--${type}`;
  t.innerHTML = `
    <div class="toast__icon">${ICONS[type] || "·"}</div>
    <div class="toast__msg">${escapeHtml(message)}</div>
    <button class="toast__x" aria-label="Fechar">✕</button>
  `;
  root.appendChild(t);
  const kill = () => { t.classList.add("toast--out"); setTimeout(() => t.remove(), 200); };
  t.querySelector(".toast__x").addEventListener("click", kill);
  setTimeout(kill, ms);
}

/* ── Confirm modal ── */
function showConfirm(message) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "hof-modal is-open";
    overlay.style.cssText = "display:flex";
    overlay.innerHTML = `
      <div class="hof-modal__backdrop"></div>
      <div class="hof-modal__panel" role="dialog" aria-modal="true" style="max-width:380px">
        <div class="hof-modal__head">
          <div class="hof-modal__title">Confirmar</div>
        </div>
        <div class="hof-modal__body">
          <p style="margin-bottom:18px; color:var(--ink-60)">${escapeHtml(message)}</p>
          <div style="display:flex; gap:10px; justify-content:flex-end">
            <button id="_cancelBtn" class="btn">Cancelar</button>
            <button id="_confirmBtn" class="btn primary">Confirmar</button>
          </div>
        </div>
      </div>
    `;
    (document.querySelector("dialog[open]") || document.body).appendChild(overlay);
    const close = (val) => { overlay.remove(); resolve(val); };
    overlay.querySelector("#_cancelBtn").addEventListener("click", () => close(false));
    overlay.querySelector("#_confirmBtn").addEventListener("click", () => close(true));
    overlay.querySelector(".hof-modal__backdrop").addEventListener("click", () => close(false));
  });
}

function showBanModal(user) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "hof-modal is-open";
    overlay.style.cssText = "display:flex";
    overlay.innerHTML = `
      <div class="hof-modal__backdrop"></div>
      <div class="hof-modal__panel" role="dialog" aria-modal="true" style="max-width:520px">
        <div class="hof-modal__head"><div><div class="hof-modal__title">Restringir @${escapeHtml(user.username)}</div>
          <div class="muted small">Continuará a poder navegar, conversar e reagir.</div></div>
          <button id="_banClose" class="btn ghost">✕</button></div>
        <div class="hof-modal__body" style="display:grid;gap:14px">
          <div><label class="muted small">Motivo (opcional)</label>
            <input id="_banReason" class="input" maxlength="500" placeholder="Mensagem que o membro verá" /></div>
          <div><label class="muted small">Filmes obrigatórios — um por linha (opcional)</label>
            <textarea id="_banFilms" class="input" rows="7" placeholder="Paris, Texas | 1984&#10;Persona | 1966"></textarea>
            <div class="muted small" style="margin-top:5px">Com filmes definidos, o membro pode auto-desbanir-se depois de os registar no Letterboxd. Formato: título | ano.</div></div>
          <div style="display:flex;gap:10px;justify-content:flex-end"><button id="_banCancel" class="btn">Cancelar</button>
            <button id="_banSave" class="btn primary">Aplicar restrição</button></div>
        </div></div>`;
    document.body.appendChild(overlay);
    const close = value => { overlay.remove(); resolve(value); };
    overlay.querySelector("#_banClose").addEventListener("click", () => close(null));
    overlay.querySelector("#_banCancel").addEventListener("click", () => close(null));
    overlay.querySelector(".hof-modal__backdrop").addEventListener("click", () => close(null));
    overlay.querySelector("#_banSave").addEventListener("click", () => {
      const requirements = overlay.querySelector("#_banFilms").value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
        const parts = line.split("|");
        const year = Number((parts[1] || "").trim());
        return { title: parts[0].trim(), year: year || null };
      }).filter(item => item.title);
      close({ reason: overlay.querySelector("#_banReason").value.trim(), requirements });
    });
  });
}

function confirmFilmMatch(match, index, total) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "hof-modal is-open";
    overlay.style.cssText = "display:flex";
    const score = match.match_score == null ? "" : ` · confiança ${Math.round(match.match_score * 100)}%`;
    overlay.innerHTML = `<div class="hof-modal__backdrop"></div>
      <div class="hof-modal__panel" role="dialog" aria-modal="true" style="max-width:440px">
        <div class="hof-modal__head"><div><div class="kicker kicker--soft">Filme ${index + 1} de ${total}</div>
          <div class="hof-modal__title">${match.matched ? "É este o filme?" : "Filme não encontrado no TMDB"}</div></div></div>
        <div class="hof-modal__body">
          <div style="display:flex;gap:18px;align-items:flex-start">
            ${match.poster_url ? `<img src="${escapeHtml(match.poster_url)}" alt="Poster" style="width:110px;aspect-ratio:2/3;object-fit:cover;border-radius:8px">` : `<div style="width:110px;aspect-ratio:2/3;border-radius:8px;background:var(--paper-2);display:grid;place-items:center" class="muted">Sem poster</div>`}
            <div><div class="muted small">Introduzido</div><div>${escapeHtml(match.submitted_title)}${match.submitted_year ? ` (${match.submitted_year})` : ""}</div>
              <div class="muted small" style="margin-top:14px">${match.matched ? "Correspondência TMDB" : "Será guardado como escrito"}</div>
              <h3 style="margin:4px 0">${escapeHtml(match.title)}${match.year ? ` (${match.year})` : ""}</h3>
              <div class="muted small">${match.tmdb_id ? `TMDB #${match.tmdb_id}${score}` : "Sem identificação TMDB"}</div></div>
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:22px">
            <button class="btn" data-match-cancel>Não, voltar</button><button class="btn primary" data-match-confirm>${match.matched ? "Sim, confirmar" : "Usar este texto"}</button>
          </div></div></div>`;
    document.body.appendChild(overlay);
    const close = value => { overlay.remove(); resolve(value); };
    overlay.querySelector("[data-match-cancel]").addEventListener("click", () => close(false));
    overlay.querySelector("[data-match-confirm]").addEventListener("click", () => close(true));
    overlay.querySelector(".hof-modal__backdrop").addEventListener("click", () => close(false));
  });
}

async function loadAccounts() {
  const box = $("accountsList");
  if (!box) return;
  box.innerHTML = `<div class="muted small">A carregar…</div>`;
  try {
    const users = await apiGet("/admin/users", { auth: true });
    box.innerHTML = users.map(user => {
      const ban = user.ban || {};
      const films = (ban.requirements || []).map(r => `${escapeHtml(r.title)}${r.year ? ` (${r.year})` : ""}`).join(" · ");
      return `<div class="admin-film${ban.is_banned ? " is-review" : ""}">
        <div class="admin-left"><div class="admin-title">@${escapeHtml(user.username)}
          ${user.is_admin ? `<span class="badge">Admin</span>` : ""}
          ${ban.is_banned ? `<span class="badge badge--warn">Restringido</span>` : ""}</div>
          <div class="admin-meta">${user.letterboxd_username ? `Letterboxd: @${escapeHtml(user.letterboxd_username)}` : "Sem Letterboxd ligado"}</div>
          ${ban.reason ? `<div class="admin-meta">Motivo: ${escapeHtml(ban.reason)}</div>` : ""}
          ${films ? `<div class="admin-meta">Filmes: ${films}</div>` : ""}</div>
        <div class="admin-right"><button class="btn" data-reset-password="${user.id}">Repor palavra-passe</button>${ban.is_banned
          ? `<button class="btn" data-unban-user="${user.id}">Desbanir</button>`
          : `<button class="btn" data-ban-user="${user.id}">Banir</button>`}</div></div>`;
    }).join("") || `<div class="muted small">Sem contas.</div>`;
    box.querySelectorAll("[data-reset-password]").forEach(btn => btn.addEventListener("click", async () => {
      const user = users.find(u => u.id === Number(btn.dataset.resetPassword));
      const dialog = document.createElement("dialog");
      dialog.className = "card";
      dialog.innerHTML = `<form style="display:grid;gap:14px;max-width:380px">
        <h2>Repor palavra-passe</h2><p></p>
        <label>Palavra-passe temporária<input class="input" type="password" autocomplete="new-password" minlength="8" required></label>
        <p>As sessões atuais serão terminadas. O membro terá de escolher uma nova palavra-passe ao entrar. Envia-lhe a temporária por mensagem privada.</p>
        <p role="alert"></p><button class="btn primary" type="submit">Aplicar reposição</button>
        <button class="btn" type="button">Cancelar</button></form>`;
      dialog.querySelector("p").textContent = `Membro: @${user.username} (ID ${user.id})`;
      dialog.querySelector('[type="button"]').onclick = () => dialog.remove();
      dialog.addEventListener("cancel", () => dialog.remove());
      dialog.querySelector("form").onsubmit = async event => {
        event.preventDefault();
        const submit = dialog.querySelector('[type="submit"]'); submit.disabled = true;
        try {
          await apiPost(`/admin/users/${user.id}/reset-password`, {temporary_password: dialog.querySelector("input").value}, {auth: true});
          dialog.remove(); toast("Palavra-passe temporária definida. Envia-a ao membro por mensagem privada.", "success", 6000);
        } catch (error) { dialog.querySelector('[role="alert"]').textContent = error.message; }
        finally { submit.disabled = false; }
      };
      document.body.appendChild(dialog); dialog.showModal(); dialog.querySelector("input").focus();
    }));
    box.querySelectorAll("[data-ban-user]").forEach(btn => btn.addEventListener("click", async () => {
      const user = users.find(u => u.id === Number(btn.dataset.banUser));
      const payload = await showBanModal(user); if (!payload) return;
      setBusy(btn, true, "A aplicar…");
      try {
        if (payload.requirements.length) {
          const preview = await apiPost("/admin/ban-requirements/preview", { requirements: payload.requirements }, { auth: true });
          for (let i = 0; i < preview.requirements.length; i++) {
            if (!await confirmFilmMatch(preview.requirements[i], i, preview.requirements.length)) {
              toast("Banimento cancelado — corrige os filmes e tenta novamente.", "info", 4500);
              setBusy(btn, false); return;
            }
          }
          payload.requirements = preview.requirements;
        }
        await apiPost(`/admin/users/${user.id}/ban`, payload, { auth: true }); toast("Restrição aplicada.", "success"); await loadAccounts();
      }
      catch (e) { toast(`Erro: ${e.message}`, "error", 5000); setBusy(btn, false); }
    }));
    box.querySelectorAll("[data-unban-user]").forEach(btn => btn.addEventListener("click", async () => {
      if (!await showConfirm("Desbanir este membro e remover os filmes obrigatórios?")) return;
      setBusy(btn, true, "A desbanir…");
      try { await apiPost(`/admin/users/${btn.dataset.unbanUser}/unban`, {}, { auth: true }); toast("Membro desbanido.", "success"); await loadAccounts(); }
      catch (e) { toast(`Erro: ${e.message}`, "error", 5000); setBusy(btn, false); }
    }));
  } catch (e) { box.innerHTML = `<div class="muted small">Erro ao carregar contas: ${escapeHtml(e.message)}</div>`; }
}

/* ── Edit film modal ── */
function showEditFilmModal(film) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "hof-modal is-open";
    overlay.style.cssText = "display:flex";
    overlay.innerHTML = `
      <div class="hof-modal__backdrop"></div>
      <div class="hof-modal__panel" role="dialog" aria-modal="true" style="max-width:460px">
        <div class="hof-modal__head">
          <div>
            <div class="hof-modal__title">Editar Filme</div>
            <div class="muted small">${escapeHtml(film.submitted_title || film.title || "—")}</div>
          </div>
          <button id="_editClose" class="btn ghost">✕</button>
        </div>
        <div class="hof-modal__body">
          <div style="display:grid; gap:10px">
            <div>
              <label class="muted small" style="display:block;margin-bottom:4px">Título</label>
              <input id="_editTitle" class="input" value="${escapeHtml(film.submitted_title || film.title || "")}" />
            </div>
            <div>
              <label class="muted small" style="display:block;margin-bottom:4px">Ano</label>
              <input id="_editYear" class="input" placeholder="(vazio = sem ano)" value="${film.submitted_year ?? film.year ?? ""}" inputmode="numeric" />
            </div>
          </div>
          <div style="display:flex; gap:10px; justify-content:flex-end; margin-top:18px">
            <button id="_editCancel" class="btn">Cancelar</button>
            <button id="_editSave" class="btn primary">Guardar e re-match</button>
          </div>
          <div class="muted small" id="_editMsg" style="margin-top:8px;text-align:center"></div>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);
    const close = (val) => { overlay.remove(); resolve(val); };

    overlay.querySelector("#_editClose").addEventListener("click", () => close(null));
    overlay.querySelector("#_editCancel").addEventListener("click", () => close(null));
    overlay.querySelector(".hof-modal__backdrop").addEventListener("click", () => close(null));
    overlay.querySelector("#_editSave").addEventListener("click", () => {
      const title = overlay.querySelector("#_editTitle").value.trim();
      const yearRaw = overlay.querySelector("#_editYear").value.trim();
      if (!title) { overlay.querySelector("#_editMsg").textContent = "Título obrigatório."; return; }
      close({ title, year: yearRaw ? Number(yearRaw) : null });
    });

    setTimeout(() => overlay.querySelector("#_editTitle")?.focus(), 50);
  });
}

/* ── HTTP helpers ── */
async function apiGet(path, { auth = false } = {}) {
  return request(`${API}${path}`, { auth });
}

async function apiPost(path, body, { auth = false } = {}) {
  return request(`${API}${path}`, { method: "POST", body: body ?? {}, auth });
}

async function apiDelete(path) {
  return request(`${API}${path}`, { method: "DELETE", auth: true });
}

async function apiPatch(path, body) {
  return request(`${API}${path}`, { method: "PATCH", body: body || {}, auth: true });
}

/* ── Busy helper ── */
function setBusy(btn, busy, label = "A processar…") {
  if (!btn) return;
  btn.disabled = !!busy;
  if (busy) { btn.dataset.oldText = btn.textContent; btn.textContent = label; }
  else if (btn.dataset.oldText) { btn.textContent = btn.dataset.oldText; delete btn.dataset.oldText; }
}

/* ── Guard ── */
async function guardAdminOrRedirect() {
  const token = getToken();
  if (!token) { window.location.replace("/"); return false; }
  try {
    const res = await fetch(`${API}/auth/me`, { headers: { "Authorization": `Bearer ${token}` } });
    if (!res.ok) { clearToken(); window.location.replace("/"); return false; }
    const me = await res.json();
    if (!me?.is_admin) { window.location.replace("/"); return false; }
    return true;
  } catch {
    window.location.replace("/");
    return false;
  }
}

/* ── Auth modal ── */
function openAuthModal(mode = "login") {
  setAuthMode(mode);
  $("authModal").style.display = "block";
  setTimeout(() => $("authUser")?.focus(), 50);
}

function closeAuthModal() {
  const m = $("authModal");
  if (m) m.style.display = "none";
}

function setAuthMode(mode) {
  $("tabLogin")?.classList.toggle("is-active", mode === "login");
  $("tabRegister")?.classList.toggle("is-active", mode === "register");
  $("authSubmit").dataset.mode = mode;
  $("authSubmit").textContent = mode === "register" ? "Criar conta" : "Entrar";
  $("authPass").setAttribute("autocomplete", mode === "register" ? "new-password" : "current-password");
  $("authMsg").textContent = mode === "register" ? "Username (mín. 3) e password (mín. 4)." : "";
}

async function refreshAuthState() {
  const line = $("authStatusLine");
  const btnLogin = $("btnLogin");
  const btnLogout = $("btnLogout");
  const avatarPill = $("authAvatarPill");
  const token = getToken();
  if (!token) {
    if (line) line.textContent = "Não autenticado.";
    if (btnLogin) btnLogin.style.display = "";
    if (btnLogout) btnLogout.style.display = "none";
    return null;
  }
  try {
    const me = await apiGet("/auth/me", { auth: true });
    if (line) line.innerHTML = `<a href="/profile/${encodeURIComponent(me.username)}" style="color:inherit;text-decoration:none">@${me.username}</a>`;
    if (btnLogin) btnLogin.style.display = "none";
    if (btnLogout) btnLogout.style.display = "";
    if (avatarPill && me.avatar_url) {
      avatarPill.innerHTML = `<img src="${me.avatar_url}" style="width:28px;height:28px;border-radius:50%;object-fit:cover" alt="avatar"/>`;
      avatarPill.style.display = "";
    }
    return me;
  } catch {
    clearToken();
    if (line) line.textContent = "Sessão expirada.";
    if (btnLogin) btnLogin.style.display = "";
    if (btnLogout) btnLogout.style.display = "none";
    return null;
  }
}

/* ── Needs review ── */
async function loadNeedsReview() {
  const box = $("needsReview");
  if (!box) return;

  try {
    const films = await apiGet("/admin/films/needs-review", { auth: true });
    if (!films.length) {
      box.innerHTML = `<div class="muted small">Nenhum filme para rever.</div>`;
      return;
    }

    box.innerHTML = "";
    films.forEach((f) => {
      const div = document.createElement("div");
      div.className = "admin-film is-review";
      div.innerHTML = `
        <div class="admin-left">
          <div class="admin-title">
            ${escapeHtml(f.title)} ${f.year ? `(${f.year})` : ""}
            <span class="badge badge--warn">Rever</span>
          </div>
          <div class="admin-meta">
            Submetido: <strong>${escapeHtml(f.submitted_title || "—")}</strong> · ${f.submitted_year || "—"}
          </div>
          <div class="admin-meta">
            tmdb_id: ${f.tmdb_id ?? "—"} · score: ${f.match_score ?? "—"} · week_id: ${f.week_id}
          </div>
        </div>
        <div class="admin-right">
          <button class="btn" data-nr-rematch="${f.id}">Fix match</button>
        </div>
      `;
      box.appendChild(div);

      div.querySelector(`[data-nr-rematch]`).addEventListener("click", async (ev) => {
        const btn = ev.currentTarget;
        setBusy(btn, true, "A corrigir…");
        try {
          await apiPost(`/admin/films/${f.id}/rematch`, {}, { auth: true });
          toast("Rematch feito ✓", "success");
          await load();
        } catch (e) {
          toast(`Erro: ${e.message}`, "error", 5000);
        } finally { setBusy(btn, false); }
      });
    });
  } catch {
    box.innerHTML = `<div class="muted small">Erro ao carregar.</div>`;
  }
}

/* ── Film buttons ── */
function connectFilmButtons(week) {
  const box = $("currentWeek");
  if (!box) return;

  /* Rematch */
  box.querySelectorAll("[data-rematch]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const filmId = Number(btn.getAttribute("data-rematch"));
      setBusy(btn, true, "A corrigir…");
      try {
        await apiPost(`/admin/films/${filmId}/rematch`, {}, { auth: true });
        toast("Rematch feito ✓", "success");
        await load();
      } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
      finally { setBusy(btn, false); }
    });
  });

  /* Edit */
  box.querySelectorAll("[data-edit]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const filmId = Number(btn.getAttribute("data-edit"));
      const film = (week.films || []).find((x) => Number(x.id) === filmId);
      if (!film) { toast("Filme não encontrado.", "error"); return; }

      const payload = await showEditFilmModal(film);
      if (!payload) return;

      setBusy(btn, true, "A guardar…");
      try {
        await apiPost(`/admin/films/${filmId}/rematch`, payload, { auth: true });
        toast("Atualizado e re-match feito ✓", "success");
        await load();
      } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
      finally { setBusy(btn, false); }
    });
  });

  /* Set winner */
  box.querySelectorAll("[data-set-winner]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const filmId = Number(btn.getAttribute("data-set-winner"));
      if (!currentWeekData) return;
      const film = (currentWeekData.films || []).find(f => Number(f.id) === filmId);
      const ok = await showConfirm(`Definir "${film?.title || filmId}" como vencedor?`);
      if (!ok) return;
      setBusy(btn, true, "A definir…");
      try {
        await apiPost(`/admin/weeks/${currentWeekData.id}/winner`, { film_id: filmId }, { auth: true });
        toast("Vencedor definido ✓", "success");
        await load();
      } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
      finally { setBusy(btn, false); }
    });
  });

  /* Delete film */
  box.querySelectorAll("[data-delete-film]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const filmId = Number(btn.getAttribute("data-delete-film"));
      const film = (week.films || []).find(f => Number(f.id) === filmId);
      const ok = await showConfirm(`Apagar o filme "${film?.title || filmId}"? Isto não tem volta.`);
      if (!ok) return;
      setBusy(btn, true, "A apagar…");
      try {
        await apiDelete(`/admin/films/${filmId}`);
        toast("Filme apagado.", "success");
        await load();
      } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
      finally { setBusy(btn, false); }
    });
  });
}

/* ── Render current week ── */
async function openBackdropPicker(film) {
  const trigger = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.className = "backdrop-picker";
  dialog.setAttribute("aria-label", `Imagem de destaque de ${film.title}`);
  dialog.innerHTML = `<form method="dialog" class="backdrop-picker__head"><div><h2>Imagem de destaque</h2><p>${escapeHtml(film.title)}</p></div><button class="btn" aria-label="Fechar seletor" title="Fechar" value="close">Fechar</button></form>
    <p class="small">A seleção automática favorece panorâmicas de boa resolução e sem idioma associado. Isso não garante que sejam fotografias de cenas.</p>
    <div class="backdrop-picker__options" role="group" aria-label="Escolher imagem"><label class="backdrop-option backdrop-option--auto"><input type="radio" name="backdrop" value="" checked> Automática</label></div>
    <div class="backdrop-picker__previews"><figure><div class="backdrop-preview backdrop-preview--desktop"></div><figcaption>Recorte desktop</figcaption></figure><figure><div class="backdrop-preview backdrop-preview--mobile"></div><figcaption>Recorte mobile</figcaption></figure></div>
    <div class="backdrop-picker__crop"><label>Posição horizontal <input type="range" min="0" max="100" value="50" data-crop="x"><output data-output="x">50%</output></label><label>Posição vertical <input type="range" min="0" max="100" value="42" data-crop="y"><output data-output="y">42%</output></label></div>
    <div class="backdrop-picker__footer"><button type="button" class="btn primary" data-save>Guardar escolha</button><span class="small" role="status" aria-live="polite" data-status>A carregar imagens…</span></div>`;
  document.body.append(dialog);
  dialog.showModal();
  dialog.addEventListener("close", () => { dialog.remove(); trigger?.focus(); });
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });
  let data = null;
  const status = dialog.querySelector("[data-status]");
  const save = dialog.querySelector("[data-save]");
  save.disabled = true;
  const updatePreview = () => {
    const path = dialog.querySelector('input[name="backdrop"]:checked')?.value || "";
    const selected = data?.backdrops.find(item => item.file_path === path);
    const url = path ? selected?.url || data?.selected_url : data?.automatic_url;
    const x = path ? dialog.querySelector('[data-crop="x"]').value : 50;
    const y = path ? dialog.querySelector('[data-crop="y"]').value : 42;
    dialog.querySelectorAll("[data-crop]").forEach(input => {
      input.disabled = !path;
      dialog.querySelector(`[data-output="${input.dataset.crop}"]`).textContent = `${input.value}%`;
    });
    dialog.querySelectorAll(".backdrop-preview").forEach(preview => {
      preview.replaceChildren();
      if (!url) { preview.textContent = "Sem backdrop adequado · será usado o poster separado."; return; }
      const image = new Image();
      image.alt = `Pré-visualização de ${film.title}`;
      image.src = url;
      image.style.objectPosition = `${x}% ${y}%`;
      image.addEventListener("error", () => { if (image.parentElement === preview) preview.textContent = "Imagem indisponível · será usado o poster separado."; });
      preview.append(image);
    });
  };
  dialog.addEventListener("change", updatePreview);
  dialog.querySelectorAll("[data-crop]").forEach(input => input.addEventListener("input", updatePreview));
  save.addEventListener("click", async () => {
    const path = dialog.querySelector('input[name="backdrop"]:checked')?.value || null;
    save.disabled = true;
    status.textContent = "A guardar…";
    try {
      await apiPatch(`/admin/films/${film.id}/backdrop`, {file_path:path,
        position_x:Number(dialog.querySelector('[data-crop="x"]').value),
        position_y:Number(dialog.querySelector('[data-crop="y"]').value)});
      toast(path ? "Imagem de destaque guardada." : "Seleção automática restaurada.", "success");
      dialog.close();
    } catch (error) { status.textContent = error.message; save.disabled = false; }
  });
  try {
    data = await apiGet(`/admin/films/${film.id}/backdrops`, {auth:true});
    if (!dialog.isConnected) return;
    const options = dialog.querySelector(".backdrop-picker__options");
    const images = [...data.backdrops];
    if (data.selected_path && !images.some(item => item.file_path === data.selected_path)) {
      images.unshift({file_path:data.selected_path,thumbnail_url:data.selected_url,width:null,height:null,language:null});
    }
    images.forEach((item,index) => {
      const label = document.createElement("label");
      label.className = "backdrop-option";
      label.innerHTML = `<input type="radio" name="backdrop" value="${escapeHtml(item.file_path)}"><img src="${escapeHtml(item.thumbnail_url)}" loading="lazy" alt="Backdrop ${index+1} de ${escapeHtml(film.title)}"><span>${item.width ? `${item.width} × ${item.height}` : "Escolha guardada"} · ${item.language ? escapeHtml(item.language) : "sem idioma"}${item.verified_scene ? " · fotografia verificada" : ""}</span>`;
      label.querySelector("input").checked = item.file_path === data.selected_path;
      label.querySelector("img").addEventListener("error", event => { event.target.hidden = true; });
      options.append(label);
    });
    dialog.querySelector('input[value=""]').checked = !data.selected_path;
    dialog.querySelector('[data-crop="x"]').value = data.position.x;
    dialog.querySelector('[data-crop="y"]').value = data.position.y;
    status.textContent = images.length ? `${images.length} imagens disponíveis.` : "Não há backdrops disponíveis para este filme.";
    save.disabled = false;
    updatePreview();
  } catch (error) {
    if (!dialog.isConnected) return;
    status.textContent = `${error.message} Podes guardar Automática para remover uma escolha anterior.`;
    save.disabled = false;
    updatePreview();
  }
}

function renderCurrent(week) {
  currentWeekData = week;
  $("editSubmissionDeadline").value = localDeadline(week?.submission_deadline);
  $("editVotingDeadline").value = localDeadline(week?.voting_deadline);
  $("saveDeadlines").disabled = !week;

  const status = $("currentStatus");
  const box = $("currentWeek");
  const startBtn = $("startVoting");
  const stopBtn = $("stopVoting");
  const closeBtn = $("closeWeek");
  const openBtn = $("openWeek");
  const deleteBtn = $("deleteWeek");

  if (!week) {
    if (status) status.innerHTML = `<span class="muted">Sem semana criada ainda.</span>`;
    if (box) box.innerHTML = "";
    if ($("lotteryDeletionNote")) $("lotteryDeletionNote").hidden = true;
    [startBtn, stopBtn, closeBtn, openBtn, deleteBtn].forEach(b => { if (b) b.disabled = true; });
    return;
  }

  if (status) {
    const stateClass = week.is_open ? "badge--open" : "badge--closed";
    const stateText = week.is_open ? "Aberta" : "Fechada";
    const reviewFlag = (week.films || []).some(f => f.needs_review)
      ? `<span class="badge badge--warn">⚠ Filmes a rever</span>` : "";

    status.innerHTML = `
      <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center">
        <span class="badge">Week #${week.id}</span>
        <span class="badge ${stateClass}">${stateText}</span>
        <span class="badge">${(week.films || []).reduce((total, film) => total + (film.votes || 0), 0)} votos registados</span>
        <span class="badge">${({submissions:"Submissões", voting:"Votação", paused:"Votação pausada", voting_closed:"Votação terminada", closed:"Fechada"})[week.phase] || "—"}</span>
        ${reviewFlag}
      </div>
    `;
  }

  if ($("weekId")) $("weekId").value = String(week.id);

  const films = [...(week.films || [])].sort((a, b) => (b.votes || 0) - (a.votes || 0));
  const winnerObj = films.find(f => Number(f.id) === Number(week.winner_film_id));

  const filmsHtml = films.map((f) => {
    const isWinner = Number(week.winner_film_id) === Number(f.id);
    const ms = f.match_score == null ? "—" : String(f.match_score);
    const classes = ["admin-film", isWinner ? "is-winner" : "", f.needs_review ? "is-review" : ""].filter(Boolean).join(" ");

    return `
      <div class="${classes}">
        <div class="admin-left">
          <div class="admin-title">
            ${escapeHtml(f.title)} ${f.year ? `(${f.year})` : ""}
            ${f.needs_review ? `<span class="badge badge--warn">Rever</span>` : ""}
            ${isWinner ? `<span class="badge" style="background:var(--gold-dim);border-color:rgba(200,150,62,.3);color:var(--gold)">🏆 Vencedor</span>` : ""}
          </div>
          <div class="admin-meta">submitter: <strong>${escapeHtml(f.submitter_key || "—")}</strong> · votos: ${f.votes}</div>
          <div class="admin-meta">submetido: ${escapeHtml(f.submitted_title || "—")} · ${f.submitted_year || "—"} · tmdb: ${f.tmdb_id ?? "—"} · score: ${ms}</div>
        </div>
        <div class="admin-right">
          <button class="btn" data-set-winner="${f.id}">Set winner</button>
          ${f.needs_review ? `<button class="btn" data-rematch="${f.id}">Fix</button>` : ""}
          <button class="btn" data-edit="${f.id}">Editar</button>
          <button class="btn" data-backdrop="${f.id}" ${f.tmdb_id ? "" : "disabled"} title="${f.tmdb_id ? "Escolher imagem de destaque" : "Associa primeiro o filme ao TMDB"}">Imagem de destaque</button>
          <button class="btn" data-delete-film="${f.id}">Apagar</button>
          ${f.poster_url ? `<a class="btn" target="_blank" href="${escapeHtml(f.poster_url)}">Poster ↗</a>` : ""}
        </div>
      </div>
    `;
  }).join("");

  if (box) {
    box.innerHTML = `
      <div class="muted small" style="margin-bottom:8px">
        Vencedor: <strong>${winnerObj ? escapeHtml(winnerObj.title) : "—"}</strong>
      </div>
      <div class="admin-films">
        ${filmsHtml || `<div class="muted small" style="padding:12px 0">Ainda sem filmes adicionados.</div>`}
      </div>
    `;
  }

  connectFilmButtons(week);
  box?.querySelectorAll("[data-backdrop]").forEach(button => button.addEventListener("click", () => {
    const film = films.find(item => item.id === Number(button.dataset.backdrop));
    if (film) openBackdropPicker(film);
  }));

  if (startBtn) startBtn.disabled = !week.is_open || week.voting_open || (week.submission_deadline != null && week.phase !== "paused");
  if (stopBtn)  stopBtn.disabled  = !week.voting_open;
  if (closeBtn) closeBtn.disabled = !week.is_open;
  if (openBtn)  openBtn.disabled  = !!week.is_open;
  if (deleteBtn) {
    deleteBtn.disabled = !!week.lottery_confirmed;
    deleteBtn.title = week.lottery_confirmed ? "N\u00e3o é possível apagar uma semana com sorteio confirmado." : "";
  }
  const deletionNote = $("lotteryDeletionNote");
  if (deletionNote) deletionNote.hidden = !week.lottery_confirmed;
}

/* ── Load ── */
async function load() {
  try {
    const week = await apiGet("/admin/weeks/current", { auth: true });
    renderCurrent(week);
    await loadNeedsReview();
    await loadAccounts();
  } catch (e) {
    if (e?.status === 404) { renderCurrent(null); await loadNeedsReview(); await loadAccounts(); return; }
    if (e?.status === 401) clearToken();
    window.location.replace("/");
  }
}

/* ── Boot ── */
document.addEventListener("DOMContentLoaded", async () => {
  // Theme
  const savedTheme = localStorage.getItem("cc_theme") || "light";
  document.documentElement.setAttribute("data-theme", savedTheme);
  $("btnTheme")?.addEventListener("click", () => {
    const html = document.documentElement;
    html.classList.add("theme-transitioning");
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    localStorage.setItem("cc_theme", next);
    setTimeout(() => html.classList.remove("theme-transitioning"), 300);
  });

  const ok = await guardAdminOrRedirect();
  if (!ok) return;

  if ($("apiLabel")) $("apiLabel").textContent = API || "(mesmo servidor)";

  $("btnLogin")?.addEventListener("click", () => openAuthModal("login"));
  $("btnLogout")?.addEventListener("click", async () => {
    try { await apiPost("/auth/logout", {}, { auth: true }); } catch {}
    clearToken();
    window.location.replace("/");
  });

  $("authClose")?.addEventListener("click", closeAuthModal);
  $("authBackdrop")?.addEventListener("click", closeAuthModal);
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAuthModal(); });

  $("tabLogin")?.addEventListener("click", () => setAuthMode("login"));
  $("tabRegister")?.addEventListener("click", () => setAuthMode("register"));

  $("authForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const mode = $("authSubmit").dataset.mode || "login";
    const username = ($("authUser").value || "").trim();
    const password = $("authPass").value || "";
    $("authMsg").textContent = "";
    $("authSubmit").disabled = true;
    try {
      const path = mode === "register" ? "/auth/register" : "/auth/login";
      const out = await apiPost(path, { username, password });
      if (out?.token) {
        setToken(out.token);
        const ok2 = await guardAdminOrRedirect();
        if (!ok2) return;
        closeAuthModal();
        await refreshAuthState();
        await load();
      } else {
        $("authMsg").textContent = "Resposta inesperada do servidor.";
      }
    } catch (err) {
      if (err?.status === 409) $("authMsg").textContent = "Esse username já existe.";
      else if (err?.status === 401) $("authMsg").textContent = "Credenciais inválidas.";
      else $("authMsg").textContent = String(err?.message || "Erro no login.");
    } finally {
      $("authSubmit").disabled = false;
    }
  });

  $("saveDeadlines")?.addEventListener("click", async () => {
    if (!currentWeekData) return;
    const btn = $("saveDeadlines");
    try {
      const deadlines = deadlineFields("edit");
      setBusy(btn, true, "A guardar…");
      const week = await apiPost(`/admin/weeks/${currentWeekData.id}/deadlines`, deadlines, { auth: true });
      renderCurrent(week);
      toast("Prazos guardados.", "success");
    } catch (e) { toast(e.message, "error", 5000); }
    finally { setBusy(btn, false); }
  });

  $("refresh")?.addEventListener("click", load);
  $("refreshAccounts")?.addEventListener("click", loadAccounts);

  /* ── Create week ── */
  $("previewWeek")?.addEventListener("click", () => {
    const title = $("newWeekTitle").value.trim();
    const theme = $("newWeekTheme")?.value.trim().toLowerCase() || "";
    const params = new URLSearchParams({ theme, preview: "1" });
    if (title) params.set("previewTitle", title);
    const previewUrl = `/preview?${params.toString()}`;
    const previewWindow = window.open(previewUrl, "_blank");
    if (!previewWindow) window.location.assign(previewUrl);
  });

  $("createWeek")?.addEventListener("click", async () => {
    const btn = $("createWeek");
    const title = $("newWeekTitle").value.trim();
    const theme = $("newWeekTheme")?.value.trim().toLowerCase() || null;
    if (!title) { toast("Insere um título para a semana.", "error"); $("newWeekTitle").focus(); return; }
    try {
      setBusy(btn, true, "A criar…");
      await apiPost("/admin/weeks", { title, theme, ...deadlineFields("new") }, { auth: true });
      $("newSubmissionDeadline").value = "";
      $("newVotingDeadline").value = "";
      $("newWeekTitle").value = "";
      if ($("newWeekTheme")) $("newWeekTheme").value = "";
      toast(`Semana "${title}" criada ✓`, "success");
      await load();
    } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
    finally { setBusy(btn, false); }
  });

  /* ── Add film ── */
  $("syncLetterboxdAll")?.addEventListener("click", async () => {
    const btn = $("syncLetterboxdAll");
    const status = $("letterboxdSyncStatus");
    const ok = await showConfirm("Sincronizar agora os Letterboxd de todos os membros ligados? Pode demorar alguns segundos.");
    if (!ok) return;

    setBusy(btn, true, "A sincronizar...");
    if (status) status.textContent = "A sincronizar Letterboxd...";

    try {
      const res = await apiPost("/admin/letterboxd/sync-all", {}, { auth: true });
      const failed = (res.results || []).filter(r => r.error);
      const lines = [
        `${res.attempted || 0} membro(s) processado(s)`,
        `${res.synced_total || 0} entrada(s) sincronizada(s)`,
      ];
      if (failed.length) {
        lines.push(`${failed.length} erro(s): ${failed.map(r => `@${r.username}: ${r.error}`).join(" | ")}`);
      }
      if (status) status.textContent = lines.join(" · ");
      toast(failed.length ? "Sync concluida com erros." : "Letterboxd sincronizado.", failed.length ? "info" : "success", 5000);
      await load();
    } catch (e) {
      if (status) status.textContent = `Erro: ${e.message}`;
      toast(`Erro: ${e.message}`, "error", 5000);
    } finally {
      setBusy(btn, false);
    }
  });

  $("addFilm")?.addEventListener("click", async () => {
    const btn = $("addFilm");
    const weekId = Number($("weekId").value);
    const title = $("filmTitle").value.trim();
    const yearRaw = $("filmYear").value.trim();
    const director = $("filmDirector").value.trim();
    const submitter_key = $("submitterKey").value.trim();

    if (!weekId) { toast("Week ID inválido.", "error"); return; }
    if (!title)  { toast("Título obrigatório.", "error"); $("filmTitle").focus(); return; }
    if (!submitter_key) { toast("submitter_key obrigatório.", "error"); $("submitterKey").focus(); return; }

    try {
      setBusy(btn, true, "A adicionar…");
      await apiPost(`/admin/weeks/${weekId}/films`, {
        title, year: yearRaw ? Number(yearRaw) : null,
        director: director || null, submitter_key,
      }, { auth: true });
      $("filmTitle").value = ""; $("filmYear").value = "";
      $("filmDirector").value = ""; $("submitterKey").value = "";
      toast("Filme adicionado ✓", "success");
      await load();
    } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
    finally { setBusy(btn, false); }
  });

  /* ── Week action helpers ── */
  async function weekAction(btnId, endpoint, busyLabel, successMsg) {
    const btn = $(btnId);
    if (!btn || !currentWeekData) return;
    const weekId = currentWeekData.id;
    setBusy(btn, true, busyLabel);
    try {
      await apiPost(`/admin/weeks/${weekId}/${endpoint}`, {}, { auth: true });
      toast(successMsg, "success");
      await load();
    } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
    finally { setBusy(btn, false); }
  }

  $("startVoting")?.addEventListener("click", () => weekAction("startVoting", "start-voting", "A abrir…", "Votação aberta ✓"));
  $("stopVoting")?.addEventListener("click",  () => weekAction("stopVoting",  "stop-voting",  "A parar…",  "Votação pausada ✓"));
  $("closeWeek")?.addEventListener("click",   () => weekAction("closeWeek",   "close",         "A fechar…", "Semana fechada ✓"));
  $("openWeek")?.addEventListener("click",    () => weekAction("openWeek",    "open",          "A reabrir…","Semana reaberta ✓"));

  /* ── Delete week ── */
  $("deleteWeek")?.addEventListener("click", async () => {
    if (!currentWeekData) return;
    const ok = await showConfirm(`Apagar a semana "${currentWeekData.title}"? Isto apaga todos os filmes e votos. Sem volta.`);
    if (!ok) return;
    const btn = $("deleteWeek");
    setBusy(btn, true, "A apagar…");
    try {
      await apiDelete(`/admin/weeks/${currentWeekData.id}`);
      toast("Semana apagada.", "success");
      renderCurrent(null);
      await load();
    } catch (e) { toast(`Erro: ${e.message}`, "error", 5000); }
    finally { setBusy(btn, false); }
  });

  await refreshAuthState();
  await load();
});


async function openLotteryDialog() {
  const week = currentWeekData;
  if (!week) return;
  const dialog = document.createElement("dialog");
  dialog.className = "submission-dialog lottery-dialog";
  dialog.setAttribute("aria-labelledby", "lotteryTitle");
  dialog.innerHTML = `<button type="button" class="btn dialog-close" aria-label="Fechar">×</button>
    <h2 id="lotteryTitle">Sorteio de submissões</h2>
    <p class="muted">Marca os membros indisponíveis. As restrições de participação são respeitadas.</p>
    <div class="lottery-members" aria-live="polite">A carregar…</div>
    <p class="lottery-count" aria-live="polite"></p><div class="lottery-result" aria-live="polite"></div>
    <p class="lottery-error" role="alert"></p>
    <div class="hero-actions"><button class="btn" data-close type="button">Cancelar</button>
    <button class="btn" data-draw type="button" disabled>Efetuar sorteio</button>
    <button class="btn primary" data-confirm type="button" disabled>Confirmar sorteio</button></div>`;
  document.body.append(dialog);
  const close = () => dialog.close();
  dialog.addEventListener("close", () => dialog.remove());
  dialog.querySelector(".dialog-close").onclick = close;
  dialog.querySelector("[data-close]").onclick = close;
  dialog.showModal();
  const list = dialog.querySelector(".lottery-members"), count = dialog.querySelector(".lottery-count");
  const result = dialog.querySelector(".lottery-result"), error = dialog.querySelector(".lottery-error");
  const draw = dialog.querySelector("[data-draw]"), confirm = dialog.querySelector("[data-confirm]");
  let token = null, generation = 0;
  function updateCount() {
    const eligible = list.querySelectorAll('input:not(:disabled):not(:checked)').length;
    count.textContent = `${eligible} ${eligible === 1 ? "membro elegível" : "membros elegíveis"}`;
    generation++; token = null; confirm.disabled = true; result.textContent = "";
  }
  try {
    const data = await apiGet(`/admin/weeks/${week.id}/lottery`, {auth:true});
    if (data.confirmed) {
      list.innerHTML = `<p>O sorteio desta semana já foi confirmado.</p>`;
      result.innerHTML = `<strong>Selecionados:</strong> ${data.confirmed.members.filter(m => m.status === "selected").map(m => escapeHtml(m.username)).join(", ") || "—"}`;
      return;
    }
    list.innerHTML = data.members.map(m => `<label class="lottery-member"><input type="checkbox" value="${m.id}" ${m.status === "banned" ? "disabled data-banned" : ""}> <span>${escapeHtml(m.username)}</span> <small>${m.status === "banned" ? "Impedido de participar" : "Indisponível"}</small></label>`).join("");
    list.addEventListener("change", updateCount);
    updateCount(); draw.disabled = false;
    draw.onclick = async () => {
      draw.disabled = true; confirm.disabled = true; error.textContent = "";
      const currentGeneration = generation;
      const controls = [...list.querySelectorAll("input")];
      controls.forEach(input => { input.disabled = true; });
      try {
        const unavailable = [...list.querySelectorAll("input:checked")].map(input => Number(input.value));
        const data = await apiPost(`/admin/weeks/${week.id}/lottery/draw`, {unavailable}, {auth:true});
        if (generation !== currentGeneration) return;
        token = data.token;
        result.innerHTML = `<strong>Selecionados:</strong> ${data.members.filter(m => m.status === "selected").map(m => escapeHtml(m.username)).join(", ") || "Nenhum membro elegível"}`;
        draw.textContent = "Repetir sorteio"; confirm.disabled = false;
      } catch (e) { error.textContent = e.message; }
      finally { controls.forEach(input => { input.disabled = input.hasAttribute("data-banned"); }); if (generation !== currentGeneration) updateCount(); draw.disabled = false; }
    };
    confirm.onclick = async () => {
      const reviewedToken = token, reviewedGeneration = generation;
      if (!reviewedToken || !await showConfirm("Confirmar este sorteio? Depois de confirmado não pode ser alterado.")) return;
      if (token !== reviewedToken || generation !== reviewedGeneration) return;
      confirm.disabled = true; draw.disabled = true; error.textContent = "";
      try {
        await apiPost(`/admin/weeks/${week.id}/lottery/confirm`, {token: reviewedToken}, {auth:true});
        toast("Sorteio confirmado.", "success"); close(); await load();
      } catch (e) { error.textContent = e.message; draw.disabled = false; confirm.disabled = false; }
    };
  } catch (e) { list.textContent = "Não foi possível carregar o sorteio."; error.textContent = e.message; }
}
document.addEventListener("DOMContentLoaded", () => {
  $("openLottery")?.addEventListener("click", openLotteryDialog);
});
