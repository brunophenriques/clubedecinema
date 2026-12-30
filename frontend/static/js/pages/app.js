let _displayedWeek = null;
let _deadlineTimer = null;
function renderDeadlines(week) {
  _displayedWeek = week;
  clearTimeout(_deadlineTimer);
  const status = el("weekStatus");
  if (!status) return;
  let line = el("weekDeadlines");
  if (!line) {
    line = document.createElement("p");
    line.id = "weekDeadlines";
    line.className = "muted small";
    status.insertAdjacentElement("afterend", line);
  }
  const format = value => new Date(value * 1000).toLocaleString("pt-PT", {
    day:"2-digit", month:"short", hour:"2-digit", minute:"2-digit", timeZone:"Europe/Lisbon"
  });
  line.textContent = week.phase === "submissions" && week.submission_deadline != null
    ? `Submissões até ${format(week.submission_deadline)}`
    : ["voting", "paused"].includes(week.phase) && week.voting_deadline != null
      ? `Votação até ${format(week.voting_deadline)}` : "";
  const next = [week.submission_deadline, week.voting_deadline].find(value => value != null && value > week.server_time);
  if (next && week.is_open) {
    _deadlineTimer = setTimeout(() => load(), Math.min((next - week.server_time) * 1000 + 250, 2147483647));
  }
}

/* =============================================
   Clube de Cinema — app.js (index page)
   ============================================= */

const API = "";
const { getToken, setToken, clearToken, request } = window.CinemaApi;

function el(id) { return document.getElementById(id); }

function escapeHtml(s) {
  return String(s).replace(/[&<>\"']/g, (c) => ({
    "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#039;"
  }[c]));
}

/* ── Auth storage ── */
function votedKey(weekId) { return `cinema_club_voted_week_${weekId}`; }

/* ── Letterboxd member cache ── */
let _lbMembers = null; // { userId: {avatar_url, username, letterboxd_username} }

async function getLbMembers() {
  if (_lbMembers) return _lbMembers;
  try {
    const list = await apiGet("/letterboxd/members", { cacheTtl: 60000 });
    _lbMembers = {};
    for (const m of list) _lbMembers[m.user_id] = m;
  } catch { _lbMembers = {}; }
  return _lbMembers;
}

function invalidateLbCache() {
  _lbMembers = null;
  for (const key of _apiCache.keys()) if (key.startsWith("/letterboxd/")) _apiCache.delete(key);
}

/* ── Reactions ── */
const REACTION_EMOJIS = ["👍", "😐", "67", "🇮🇱"];
function encodeEmoji(e) { return encodeURIComponent(e).replace(/%/g, "_"); }

// Coalesce all reaction widgets rendered in the same turn into one request.
const _reactionQueue = new Map();
function reactionData(filmId) {
  return new Promise((resolve, reject) => {
    const key = String(filmId);
    const waiting = _reactionQueue.get(key) || [];
    waiting.push({ resolve, reject });
    _reactionQueue.set(key, waiting);
    if ([..._reactionQueue.values()].reduce((n, items) => n + items.length, 0) !== 1) return;
    queueMicrotask(async () => {
      const batch = new Map(_reactionQueue);
      _reactionQueue.clear();
      try {
        const ids = [...batch.keys()];
        // Bounded chunks also support the expanded film view.
        for (let offset = 0; offset < ids.length; offset += 100) {
          const chunk = ids.slice(offset, offset + 100);
          const data = await apiGet(`/films/reactions/batch?film_ids=${chunk.join(",")}`, {auth: !!getToken()});
          for (const id of chunk) for (const waiter of batch.get(id)) waiter.resolve(data[id]);
        }
      } catch (error) {
        for (const waiting of batch.values()) for (const waiter of waiting) waiter.reject(error);
      }
    });
  });
}

async function loadReactions(filmId) {
  try {
    const data = await reactionData(filmId);
    const counts = data;
    const mine = data;

    const chipsEl = document.getElementById(`chips-${filmId}`);
    if (!chipsEl) return;

    // Render only emojis that have at least 1 reaction
    const html = REACTION_EMOJIS
      .filter(e => (counts.counts?.[e] || 0) > 0)
      .map(e => {
        const count = counts.counts[e];
        const isMe = mine.emoji === e;
        return `<button class="reaction-chip${isMe ? " reaction-chip--mine" : ""}" data-film="${filmId}" data-emoji="${escapeHtml(e)}" title="${escapeHtml(e)}">
          <span>${e}</span><span class="reaction-chip__count">${count}</span>
        </button>`;
      }).join("");

    chipsEl.innerHTML = html;

    // Mark picker button active if user has reacted
    const addBtn = document.querySelector(`.reaction-add-btn[data-film="${filmId}"]`);
    if (addBtn) addBtn.classList.toggle("reaction-add-btn--active", !!mine.emoji);
  } catch {}
}

async function toggleReaction(filmId, emoji) {
  if (!getToken()) { toast("Precisas de login para reagir.", "info"); openAuthModal("login"); return; }
  try {
    const res = await apiPost(`/films/${filmId}/reactions`, { emoji }, { auth: true });
    await loadReactions(filmId);
  } catch (e) {
    toast(String(e?.message || "Erro."), "error");
  }
}

/* ── Toast system ── */
function ensureToastRoot() {
  let root = document.getElementById("toastRoot");
  if (!root) {
    root = document.createElement("div");
    root.id = "toastRoot";
    document.body.appendChild(root);
  }
  return root;
}

const ICONS = { success: "✓", error: "✕", info: "·" };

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

  const kill = () => {
    t.classList.add("toast--out");
    setTimeout(() => t.remove(), 200);
  };
  t.querySelector(".toast__x").addEventListener("click", kill);
  setTimeout(kill, ms);
}

/* ── HTTP helpers ── */
const _apiCache = new Map();
const _apiPending = new Map();

async function apiGet(path, { auth = false, cacheTtl = 0 } = {}) {
  const cacheKey = auth ? "" : path;
  if (cacheTtl && cacheKey) {
    const hit = _apiCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
  }
  const pendingKey = `${auth ? getToken() : "public"}:${path}`;
  if (_apiPending.has(pendingKey)) return _apiPending.get(pendingKey);
  const pending = request(`${API}${path}`, { auth }).then(value => {
    if (cacheTtl && cacheKey) _apiCache.set(cacheKey, { expiresAt: Date.now() + cacheTtl, value });
    return value;
  }).finally(() => _apiPending.delete(pendingKey));
  _apiPending.set(pendingKey, pending);
  return pending;
}

async function apiPost(path, body, { auth = false } = {}) {
  return request(`${API}${path}`, { method: "POST", body: body ?? {}, auth });
}

/* ── Error messages ── */
function prettyVoteError(e) {
  if (window.CinemaPreview && e?.status === 409) return e.message;
  const s = e?.status;
  const m = String(e?.message || "");
  if (s === 401) return "Tens de fazer login para votar.";
  if (m.includes("PARTICIPATION_BANNED")) return "A tua participação está temporariamente restringida.";
  if (m.includes("own film")) return "Deixa de ser paneleiro e não votes no teu próprio filme.";
  if (s === 403) return "Não podes votar neste filme.";
  if (m.includes("already voted")) return "Já votaste esta semana.";
  if (m.includes("Voting is closed")) return "A votação está fechada.";
  if (m.includes("Voting not started")) return "A votação ainda não começou.";
  return "Erro ao votar. Vê a consola.";
}

function prettySubmitError(e) {
  if (window.CinemaPreview && e?.status === 409) return e.message;
  const s = e?.status;
  const m = String(e?.message || "");
  if (s === 401) return "Tens de fazer login para submeter.";
  if (m.includes("PARTICIPATION_BANNED")) return "A tua participação está temporariamente restringida.";
  if (m.includes("Submissions are closed")) return "A fase de submissões terminou. Podes votar quando a votação estiver aberta.";
  if (m.includes("already submitted")) return "Já submeteste um filme esta semana.";
  if (m.includes("Week is closed")) return "A semana está fechada.";
  if (m.includes("title required")) return "Título obrigatório.";
  return "Erro ao submeter. Vê a consola.";
}

/* ── Auth modal ── */
let authFocusTimer;
function openAuthModal(mode = "login") {
  clearTimeout(authFocusTimer);
  setAuthMode(mode);
  el("authModal").style.display = "block";
  authFocusTimer = setTimeout(() => el("authUser")?.focus(), 50);
}

function closeAuthModal() {
  clearTimeout(authFocusTimer);
  const m = el("authModal");
  if (m) m.style.display = "none";
}

function setAuthMode(mode) {
  el("tabLogin")?.classList.toggle("is-active", mode === "login");
  el("tabRegister")?.classList.toggle("is-active", mode === "register");
  el("authSubmit").dataset.mode = mode;
  el("authSubmit").textContent = mode === "register" ? "Criar conta" : "Entrar";
  el("authPass").setAttribute("autocomplete", mode === "register" ? "new-password" : "current-password");
  el("authMsg").textContent = mode === "register"
    ? "Escolhe um username (mín. 3 caracteres) e password (mín. 4)."
    : "";
}

/* ── Current user (global) ── */
let _currentUser = null;

function showBanPopup(force = false) {
  const ban = _currentUser?.ban;
  if (!ban?.is_banned) return;
  if (el("banPopup")) el("banPopup").remove();
  const pop = document.createElement("div");
  pop.id = "banPopup";
  pop.className = "hof-modal is-open";
  pop.style.cssText = "display:flex;z-index:10020";
  const films = (ban.requirements || []).map(r => `
    <div style="display:flex;gap:10px;align-items:center;padding:9px 0;border-bottom:1px solid var(--line)">
      ${r.poster_url ? `<img src="${escapeHtml(r.poster_url)}" alt="" style="width:38px;height:56px;object-fit:cover;border-radius:5px">` : ""}
      <div style="flex:1"><strong>${escapeHtml(r.title)}</strong>${r.year ? ` <span class="muted">(${r.year})</span>` : ""}</div>
      <span class="badge ${r.watched ? "badge--open" : "badge--warn"}">${r.watched ? "Registado ✓" : "Por ver"}</span>
    </div>`).join("");
  pop.innerHTML = `<div class="hof-modal__backdrop"></div><div class="hof-modal__panel" role="dialog" aria-modal="true" style="max-width:520px">
    <div class="hof-modal__head"><div><div class="kicker kicker--soft">Participação suspensa</div><div class="hof-modal__title">Foste temporariamente restringido</div></div>
      <button class="btn ghost" data-ban-close>✕</button></div>
    <div class="hof-modal__body"><p>Podes continuar a usar o site, mas não podes submeter filmes nem votar por enquanto.</p>
      ${ban.reason ? `<p style="padding:10px 12px;background:var(--paper-2);border-radius:8px"><strong>Motivo:</strong> ${escapeHtml(ban.reason)}</p>` : ""}
      ${films ? `<div style="margin-top:14px"><strong>Filmes que tens de ver:</strong>${films}</div>` : `<p class="muted">O desbanimento terá de ser feito por um administrador.</p>`}
      <div id="banCheckMsg" class="muted small" style="margin-top:12px"></div>
      <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px;flex-wrap:wrap">
        ${!_currentUser.letterboxd_username && ban.requirements?.length ? `<button class="btn" data-ban-letterboxd>Ligar Letterboxd</button>` : ""}
        ${ban.requirements?.length ? `<button class="btn primary" data-ban-check>Já vi — verificar Letterboxd</button>` : ""}
        <button class="btn" data-ban-close>Continuar no site</button></div></div></div>`;
  document.body.appendChild(pop);
  pop.querySelectorAll("[data-ban-close]").forEach(b => b.addEventListener("click", () => pop.remove()));
  pop.querySelector(".hof-modal__backdrop")?.addEventListener("click", () => pop.remove());
  pop.querySelector("[data-ban-letterboxd]")?.addEventListener("click", () => { pop.remove(); showLetterboxdPopup(); });
  pop.querySelector("[data-ban-check]")?.addEventListener("click", async e => {
    const btn = e.currentTarget; const msg = pop.querySelector("#banCheckMsg");
    btn.disabled = true; btn.textContent = "A sincronizar e verificar…"; msg.textContent = "";
    try {
      const result = await apiPost("/auth/ban/check", {}, { auth: true });
      if (result.unbanned) { pop.remove(); toast("Restrição removida — já podes submeter e votar!", "success", 5000); await refreshAuthState(); await load(); }
      else { _currentUser.ban = result.ban; msg.textContent = `Ainda falta: ${(result.missing || []).map(f => f.title).join(", ")}.`; btn.disabled = false; btn.textContent = "Verificar novamente"; }
    } catch (e2) { msg.textContent = e2.message; btn.disabled = false; btn.textContent = "Verificar novamente"; }
  });
}

function renderBanState() {
  el("banReminder")?.remove();
  const ban = _currentUser?.ban;
  if (!ban?.is_banned) return;
  const reminder = document.createElement("button");
  reminder.id = "banReminder"; reminder.type = "button";
  reminder.className = "btn";
  reminder.style.cssText = "position:fixed;right:18px;bottom:18px;z-index:9000;border-color:#c94b45;background:#fff;color:#9d302c;box-shadow:0 8px 30px rgba(0,0,0,.18)";
  reminder.textContent = "⚠ Participação suspensa";
  reminder.addEventListener("click", () => showBanPopup(true));
  document.body.appendChild(reminder);
  const seenKey = `cinema_club_ban_seen_${ban.banned_at || "active"}`;
  if (!localStorage.getItem(seenKey)) { localStorage.setItem(seenKey, "1"); setTimeout(() => showBanPopup(), 350); }
}

/* ── Auth state ── */
async function refreshAuthState() {
  const line = el("authStatusLine");
  const btnLogin = el("btnLogin");
  const btnLogout = el("btnLogout");
  const navAdmin = el("navAdmin");

  if (navAdmin) navAdmin.style.display = "none";

  const token = getToken();
  if (!token) {
    _currentUser = null;
    renderBanState();
    if (line) line.textContent = "Não autenticado.";
    if (btnLogin) btnLogin.style.display = "";
    if (btnLogout) btnLogout.style.display = "none";
    const avatarPillOut = el("authAvatarPill");
    if (avatarPillOut) avatarPillOut.style.display = "none";
    const btnLbOut = el("btnLetterboxd");
    if (btnLbOut) btnLbOut.style.display = "none";
    return null;
  }

  try {
    const me = await apiGet("/auth/me", { auth: true });
    _currentUser = me;

    // Force username fix if invalid
    if (!isValidUsername(me.username)) {
      setTimeout(() => showForceUsernamePopup(me.username), 500);
    }

    // Update avatar in header
    updateHeaderAvatar(me);
    const avatarPill = el("authAvatarPill");
    if (avatarPill) avatarPill.style.display = me.letterboxd_avatar_url ? "" : "none";
    const btnLb = el("btnLetterboxd");
    if (btnLb) {
      btnLb.style.display = "";
      btnLb.title = me.letterboxd_username ? `Letterboxd: @${me.letterboxd_username}` : "Ligar Letterboxd";
      btnLb.classList.toggle("lb-connect-btn--connected", !!me.letterboxd_username);
    }

    if (line) {
      line.innerHTML = `<a class="auth-pill__user--link" href="/profile/${encodeURIComponent(me.username)}">@${escapeHtml(me.username)}</a>`;
    }
    if (btnLogin) btnLogin.style.display = "none";
    if (btnLogout) btnLogout.style.display = "";
    if (navAdmin && me?.is_admin) navAdmin.style.display = "";
    renderBanState();

    // Show letterboxd connect popup if not yet connected
    if (!me.letterboxd_username) {
      setTimeout(() => showLetterboxdPopup(), 800);
    }

    return me;
  } catch {
    _currentUser = null;
    renderBanState();
    clearToken();
    if (line) line.textContent = "Sessão expirada.";
    if (btnLogin) btnLogin.style.display = "";
    if (btnLogout) btnLogout.style.display = "none";
    return null;
  }
}

/* ── Week status ── */
function setWeekStatus(week, alreadyVoted) {
  const box = el("weekStatus");
  if (!box) return;

  if (!week) {
    box.dataset.state = "pending";
    box.textContent = "Sem semana criada.";
  } else if (!week.is_open || week.phase === "voting_closed") {
    box.dataset.state = "closed";
    box.textContent = "Votação encerrada.";
  } else if (!week.is_ready) {
    box.dataset.state = "pending";
    box.textContent = week.phase === "paused" ? "Votação pausada." : "Submissões abertas — a votação começa depois.";
  } else if (alreadyVoted) {
    box.dataset.state = "voted";
    box.textContent = "Voto registado ✓";
  } else {
    box.dataset.state = "open";
    box.textContent = "Votação aberta — escolhe um filme.";
  }
}

/* ── Avatar helpers ── */
function avatarHTML(user, size = 28) {
  const url = user?.avatar_url || user?.letterboxd_avatar_url;
  const name = user?.username || "?";
  if (url) {
    return `<img class="lb-avatar" src="${escapeHtml(url)}" alt="${escapeHtml(name)}" title="@${escapeHtml(name)}" width="${size}" height="${size}" style="width:${size}px;height:${size}px" />`;
  }
  const initials = name.slice(0, 2).toUpperCase();
  return `<div class="lb-avatar lb-avatar--initials" title="@${escapeHtml(name)}" style="width:${size}px;height:${size}px;font-size:${Math.round(size*0.38)}px">${escapeHtml(initials)}</div>`;
}

function updateHeaderAvatar(me) {
  let pill = el("authAvatarPill");
  if (!pill) return;
  const url = me?.letterboxd_avatar_url;
  if (url) {
    pill.innerHTML = `<img class="lb-avatar" src="${escapeHtml(url)}" alt="@${escapeHtml(me.username)}" width="28" height="28" />`;
  } else {
    pill.textContent = (me?.username || "?").slice(0, 2).toUpperCase();
  }
}

/* ── Letterboxd connect / settings popup ── */
function showLetterboxdPopup() {
  if (el("lbPopup")) el("lbPopup").remove();

  const me = _currentUser;
  const isConnected = !!(me?.letterboxd_username);
  const avatarUrl = me?.avatar_url || "";
  const syncedText = me?.letterboxd_synced_at
    ? new Date(me.letterboxd_synced_at * 1000).toLocaleString("pt", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : null;

  const pop = document.createElement("div");
  pop.id = "lbPopup";
  pop.innerHTML = `
    <div class="lb-popup__panel">
      <button class="lb-popup__close" id="lbPopupClose" type="button" aria-label="Fechar">✕</button>

      <div class="lb-popup__title">Perfil</div>

      <!-- Avatar upload -->
      <div class="lb-popup__avatar-row">
        <div class="lb-popup__avatar-preview" id="lbAvatarPreview">
          ${avatarUrl
            ? `<img src="${escapeHtml(avatarUrl)}" alt="avatar" />`
            : `<div class="lb-avatar lb-avatar--initials" style="width:60px;height:60px;font-size:20px">${escapeHtml((me?.username||"?").slice(0,2).toUpperCase())}</div>`
          }
        </div>
        <div class="lb-popup__avatar-inputs">
          <div class="lb-popup__label">Foto de perfil</div>
          <label class="lb-popup__upload-btn" for="lbAvatarFile" role="button" tabindex="0">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            Escolher imagem
          </label>
          <input type="file" id="lbAvatarFile" accept="image/*" style="display:none" />
          <div class="lb-popup__avatar-hint">JPG, PNG ou GIF · máx 2MB</div>
          <button class="btn primary" id="lbAvatarSave" type="button" style="display:none;margin-top:4px">Guardar foto</button>
        </div>
      </div>

      ${isConnected
        ? `<div class="lb-popup__logo">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2"/><path d="M8 12l3 3 5-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Letterboxd · <strong>@${escapeHtml(me.letterboxd_username)}</strong>
          </div>
          <div class="lb-popup__sub">${syncedText ? `Ultima sincronizacao: ${escapeHtml(syncedText)}` : "Ainda sem sincronizacao registada."}</div>`
        : `<div class="lb-popup__logo">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="2"/><path d="M8 12l3 3 5-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Letterboxd
          </div>
          <div class="lb-popup__sub">Liga para ver quem viu os filmes e as suas avaliações.</div>`
      }

      <!-- Username -->
      <label class="lb-popup__label">Username do Letterboxd</label>
      <div style="display:flex;gap:8px">
        <input id="lbPopupInput" class="input" placeholder="username" value="${escapeHtml(me?.letterboxd_username || "")}" autocomplete="off" style="flex:1" />
        <button class="btn primary" id="lbPopupSave" type="button">${isConnected ? "Atualizar" : "Ligar"}</button>
      </div>

      <div class="lb-popup__msg" id="lbPopupMsg"></div>

      ${isConnected ? `<button class="btn lb-popup__sync" id="lbPopupSync" type="button">↻ Sincronizar Letterboxd</button>` : ""}
      <button class="btn ghost" id="logoutAllSessions" type="button">Terminar sessoes noutros dispositivos</button>
      <button class="btn ghost lb-popup__skip" id="lbPopupSkip" type="button">Fechar</button>
    </div>
  `;
  document.body.appendChild(pop);

  pop.querySelector('.lb-popup__upload-btn').addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      el('lbAvatarFile')?.click();
    }
  });

  // Close
  el("lbPopupClose")?.addEventListener("click", () => pop.remove());
  el("lbPopupSkip")?.addEventListener("click", () => pop.remove());

  // Clicking the preview also opens file picker
  el("lbAvatarPreview")?.addEventListener("click", () => el("lbAvatarFile")?.click());

  // File picker → base64 preview
  el("lbAvatarFile")?.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2_500_000) {
      el("lbPopupMsg").textContent = "Imagem demasiado grande (máx 2MB).";
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const dataUrl = ev.target.result;
      el("lbAvatarPreview").innerHTML = `<img src="${escapeHtml(dataUrl)}" alt="avatar" />`;
      el("lbAvatarSave").style.display = "";
      el("lbAvatarSave").dataset.dataUrl = dataUrl;
    };
    reader.readAsDataURL(file);
  });

  // Save avatar
  el("lbAvatarSave")?.addEventListener("click", async () => {
    const dataUrl = el("lbAvatarSave").dataset.dataUrl;
    if (!dataUrl) return;
    const btn = el("lbAvatarSave");
    btn.disabled = true; btn.textContent = "A guardar…";
    try {
      await apiPatch("/auth/avatar", { avatar_url: dataUrl }, { auth: true });
      invalidateLbCache();
      await refreshAuthState();
      const msg = el("lbPopupMsg");
      if (msg) { msg.textContent = "Foto atualizada ✓"; msg.style.color = "#2a9d5c"; }
      btn.style.display = "none";
      setTimeout(() => { if (el("lbPopupMsg")) { el("lbPopupMsg").textContent = ""; el("lbPopupMsg").style.color = ""; } }, 2500);
    } catch (e) {
      const msg = el("lbPopupMsg");
      if (msg) { msg.textContent = String(e?.message || "Erro ao guardar."); msg.style.color = ""; }
      btn.disabled = false; btn.textContent = "Guardar foto";
    }
  });

  // Save username + sync
  el("lbPopupSave")?.addEventListener("click", async () => {
    const username = (el("lbPopupInput")?.value || "").trim();
    if (!username) { el("lbPopupMsg").textContent = "Introduz o teu username."; return; }
    const btn = el("lbPopupSave");
    btn.disabled = true; btn.textContent = "A ligar…";
    el("lbPopupMsg").textContent = "";
    try {
      const res = await apiPatch("/auth/letterboxd", { letterboxd_username: username }, { auth: true });
      if (res.error && res.synced === 0) {
        el("lbPopupMsg").textContent = `Nao conseguimos sincronizar esse Letterboxd: ${res.error}`;
        btn.disabled = false; btn.textContent = isConnected ? "Atualizar" : "Ligar";
        return;
      }
      invalidateLbCache();
      toast(`Letterboxd ligado! ${res.synced} entradas sincronizadas.`, "success", 4000);
      pop.remove();
      await refreshAuthState();
      await load();
    } catch (e) {
      el("lbPopupMsg").textContent = String(e?.message || "Erro ao ligar Letterboxd. Confirma o username e tenta outra vez.");
      btn.disabled = false; btn.textContent = isConnected ? "Atualizar" : "Ligar";
    }
  });

  // Manual sync
  el("lbPopupSync")?.addEventListener("click", async () => {
    const btn = el("lbPopupSync");
    btn.disabled = true; btn.textContent = "A sincronizar…";
    try {
      const res = await apiPost("/auth/letterboxd/sync", {}, { auth: true });
      invalidateLbCache();
      await refreshAuthState();
      toast(`Sincronizado! ${res.synced} entradas.`, "success", 3000);
      const msg = el("lbPopupMsg");
      if (msg) { msg.textContent = `Última sync: agora · ${res.synced} entradas`; msg.style.color = "#2a9d5c"; }
    } catch (e) {
      const msg = el("lbPopupMsg");
      if (msg) { msg.textContent = String(e?.message || "Erro na sync."); msg.style.color = ""; }
    } finally { btn.disabled = false; btn.textContent = "↻ Sincronizar Letterboxd"; }
  });

  el("logoutAllSessions")?.addEventListener("click", async () => {
    const btn = el("logoutAllSessions");
    btn.disabled = true;
    btn.textContent = "A terminar...";
    try {
      await apiPost("/auth/logout-all", {}, { auth: true });
      clearToken();
      pop.remove();
      toast("Sessoes terminadas.", "success", 2500);
      await refreshAuthState();
      await load();
    } catch (e) {
      const msg = el("lbPopupMsg");
      if (msg) msg.textContent = String(e?.message || "Erro ao terminar sessoes.");
      btn.disabled = false;
      btn.textContent = "Terminar sessoes noutros dispositivos";
    }
  });

  el("lbPopupInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") el("lbPopupSave")?.click();
  });

  requestAnimationFrame(() => pop.classList.add("lb-popup--visible"));
}

/* ── HTTP PATCH helper ── */
async function apiPatch(path, body, { auth = false } = {}) {
  return request(`${API}${path}`, { method: "PATCH", body: body ?? {}, auth });
}

/* ── Letterboxd watcher strip ── */
async function buildWatcherStrip(tmdbId) {
  if (!tmdbId) return "";
  try {
    const watchers = await apiGet(`/letterboxd/film/${tmdbId}`, { cacheTtl: 60000 });
    if (!watchers || watchers.length === 0) return "";

    const stars = (r) => {
      if (r == null) return "";
      const full = Math.floor(r);
      const half = (r % 1) >= 0.5 ? 1 : 0;
      return "★".repeat(full) + (half ? "½" : "");
    };

    const avatars = watchers.map(w => {
      const lbUser = w.letterboxd_username || w.username;
      return `<span class="lb-watcher" title="@${escapeHtml(lbUser)}${w.rating != null ? ` · ${stars(w.rating)}` : ''}">
        ${avatarHTML(w, 24)}
        ${w.rating != null ? `<span class="lb-watcher__stars">${stars(w.rating)}</span>` : ""}
      </span>`;
    }).join("");

    return `<div class="lb-strip"><span class="lb-strip__label">Visto por</span><div class="lb-strip__avatars">${avatars}</div></div>`;
  } catch {
    return "";
  }
}

/* ── Poster HTML ── */
function posterHTML(f) {
  const posterContent = f.poster_url
    ? `<img src="${escapeHtml(f.poster_url)}" alt="${escapeHtml(f.title)}" loading="lazy"/>`
    : `<span>${escapeHtml((f.title || "").split(" ").slice(0,2).map(s => s[0]?.toUpperCase()).join("") || "🎬")}</span>`;

  const posterClass = f.poster_url ? "poster" : "poster placeholder";

  return `
    <div class="${posterClass}" tabindex="0" aria-label="Mostrar ações de ${escapeHtml(f.title)}" data-title="${escapeHtml(f.title)}">
      ${posterContent}
      <div class="poster-overlay">
        <button type="button" class="poster-btn poster-btn--know" data-film-details data-film-id="${escapeHtml(f.id)}" data-tmdb-id="${escapeHtml(f.tmdb_id || '')}" data-title="${escapeHtml(f.title)}" data-year="${escapeHtml(f.year || '')}" data-poster="${escapeHtml(f.poster_url || '')}" data-director="${escapeHtml(f.director || '')}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
          Saber mais
        </button>
        <button class="poster-btn poster-btn--play" data-tmdb="${escapeHtml(f.tmdb_id || "")}" data-title="${escapeHtml(f.title)}" data-year="${escapeHtml(f.year || "")}">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
          Trailer
        </button>
      </div>
    </div>`;
}

/* ── Player Modal ── */
function youtubeTrailerSearch(title, year) {
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(`${title || ""} ${year || ""} trailer`)}`;
}

async function getTrailerUrl(tmdbId) {
  const data = await apiGet(`/movies/${encodeURIComponent(tmdbId)}/trailer`, { cacheTtl: 60 * 60 * 1000 });
  return data.embed_url || data.trailer_url || "";
}

async function openTrailerModal(tmdbId, title, year) {
  if (!tmdbId) {
    window.open(youtubeTrailerSearch(title, year), "_blank", "noopener,noreferrer");
    return;
  }

  let modal = document.getElementById("playerModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "playerModal";
    modal.innerHTML = `
      <div class="player-modal__backdrop" id="playerBackdrop"></div>
      <div class="player-modal__panel" role="dialog" aria-modal="true">
        <div class="player-modal__head">
          <div class="player-modal__title" id="playerTitle"></div>
          <button class="btn ghost" id="playerClose" type="button">✕</button>
        </div>
        <div class="player-modal__body">
          <iframe id="playerIframe" allowfullscreen allow="fullscreen; picture-in-picture" frameborder="0"></iframe>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    document.getElementById("playerBackdrop").addEventListener("click", closePlayerModal);
    document.getElementById("playerClose").addEventListener("click", closePlayerModal);
    window.addEventListener("keydown", (e) => { if (e.key === "Escape") closePlayerModal(); });
  }
  document.getElementById("playerTitle").textContent = `${title} - trailer`;
  document.getElementById("playerIframe").src = "";
  document.getElementById("playerIframe").srcdoc = "<body style='margin:0;background:#000;color:#fff;display:grid;place-items:center;font-family:sans-serif'>A carregar trailer...</body>";
  modal.style.display = "flex";
  document.body.style.overflow = "hidden";

  try {
    const url = await getTrailerUrl(tmdbId);
    if (url) {
      document.getElementById("playerIframe").removeAttribute("srcdoc");
      document.getElementById("playerIframe").src = url;
      return;
    }
  } catch {}

  closePlayerModal();
  window.open(youtubeTrailerSearch(title, year), "_blank", "noopener,noreferrer");
}

function closePlayerModal() {
  const modal = document.getElementById("playerModal");
  if (modal) {
    modal.style.display = "none";
    const iframe = document.getElementById("playerIframe");
    if (iframe) {
      iframe.src = "";
      iframe.removeAttribute("srcdoc");
    }
    document.body.style.overflow = "";
  }
}

/* ── Film card ── */
function filmCard(week, f, alreadyVoted) {
  const div = document.createElement("div");
  const isMyVote = String(localStorage.getItem(votedKey(week.id))) === String(f.id);
  div.className = "film-card fade-in" + (isMyVote ? " is-my-vote" : "");

  const votingEnabled = week.voting_open;
  const gateBlocked = week.first_vote_gate && Number(_currentUser?.id) !== week.first_vote_gate.user_id;
  const canVote = votingEnabled && !alreadyVoted && !gateBlocked;
  const isWinner = (!week.is_open || week.phase === "voting_closed") && week.winner_film_id && String(week.winner_film_id) === String(f.id);

  div.classList.toggle("is-winner", Boolean(isWinner));
  const votingClosed = !week.is_open || week.phase === "voting_closed";
  const btnLabel = isMyVote ? "✓ O teu voto" : alreadyVoted ? "Voto registado"
    : (!week.is_open || week.phase === "voting_closed") ? "Encerrado"
    : gateBlocked ? "A aguardar o voto do Diogo"
    : !week.is_ready ? "Em breve"
    : "Votar";

  div.innerHTML = `
    ${posterHTML(f)}
    <div class="film-body">
      <div class="film-top">
        <h3 class="film-title">
          <span class="film-name">${escapeHtml(f.title)}</span>
          ${f.year ? `<span class="year">(${f.year})</span>` : ""}
          ${isWinner ? `<span class="trophy">🏆</span>` : ""}
        </h3>
        <div class="film-meta">
          ${f.director ? `Dir. ${escapeHtml(f.director)} · ` : ""}${f.votes} voto${f.votes !== 1 ? "s" : ""}
        </div>
        <div class="lb-strip-placeholder"></div>
      </div>
      <div class="reaction-bar" id="reactions-${f.id}">
        <div class="reaction-add-wrap">
          <button class="reaction-add-btn" data-film="${f.id}" title="Reagir">😊</button>
          <div class="reaction-picker" id="picker-${f.id}">
            ${REACTION_EMOJIS.map(e => `
              <button class="reaction-picker__btn" data-film="${f.id}" data-emoji="${escapeHtml(e)}">${e}</button>
            `).join("")}
          </div>
        </div>
        <div class="reaction-chips" id="chips-${f.id}"></div>
      </div>
      <div class="film-actions">
        ${!votingClosed ? `<button class="btn${canVote ? " primary" : ""}" ${canVote ? "" : "disabled"}>
          ${btnLabel}
        </button>` : ""}
        ${isWinner ? `<span class="badge badge--open">Vencedor</span>` : ""}
      </div>
    </div>
  `;

  // Async: inject watcher strip once loaded
  if (f.tmdb_id) {
    buildWatcherStrip(f.tmdb_id).then(html => {
      const placeholder = div.querySelector(".lb-strip-placeholder");
      if (placeholder && html) placeholder.outerHTML = html;
      else if (placeholder) placeholder.remove();
    });
  } else {
    div.querySelector(".lb-strip-placeholder")?.remove();
  }

  const btn = div.querySelector(".film-actions button");
  btn?.addEventListener("click", async () => {
    if (!canVote) return;
    if (!getToken()) { toast("Precisas de login para votar.", "info"); openAuthModal("login"); return; }

    btn.disabled = true;
    btn.textContent = "A votar…";

    try {
      const updated = await apiPost(`/weeks/${week.id}/vote`, { film_id: f.id }, { auth: true });
      localStorage.setItem(votedKey(week.id), String(f.id));
      toast("Voto registado ✓", "success");
      if (!Object.hasOwn(updated, "lottery") && _displayedWeek?.id === updated.id) updated.lottery = _displayedWeek.lottery;
    render(updated);
    } catch (e) {
      btn.disabled = false;
      btn.textContent = "Votar";
      toast(prettyVoteError(e), "error", 4500);
    }
  });

  return div;
}

/* ── Render week ── */
let featuredRequest = 0;
function renderFeaturedFilm(week) {
  const request = ++featuredRequest;
  const hero = el("heroSection");
  if (!hero) return;
  hero.querySelectorAll(".feature-visual, .feature-meta, .feature-result, .feature-action").forEach(node => node.remove());
  const films = week.films || [];
  const closed = !week.is_open || week.phase === "voting_closed";
  // The backend assigns this field. A leading candidate is never presented as a winner.
  const winner = closed && films.find(f => String(f.id) === String(week.winner_film_id));
  const total = films.reduce((sum, film) => sum + Number(film.votes || 0), 0);
  const top = Math.max(0, ...films.map(film => Number(film.votes || 0)));
  const tied = closed && !winner && top > 0 && films.filter(film => Number(film.votes || 0) === top).length > 1;
  const subject = winner;
  hero.classList.add("cinema-cover");
  hero.classList.remove("cinema-feature");
  hero.classList.toggle("is-winner", Boolean(winner));
  hero.classList.toggle("selection-edition", !winner);
  hero.classList.toggle("is-awaiting", closed && !winner);
  hero.classList.remove("has-backdrop", "has-poster");

  const state = winner ? "Filme da semana" : tied ? "Empate na votação" : closed ? "Votação encerrada" : week.voting_open ? "Votação aberta" : week.phase === "paused" ? "Votação pausada" : "Submissões abertas";
  el("heroKicker").textContent = `${week.title} · ${state}`;
  el("heroTitle").textContent = winner ? winner.title : "Seleção da semana";
  const synopsis = el("heroSub");
  synopsis.removeAttribute("lang");
  synopsis.textContent = winner ? "" : tied ? "Empate entre os mais votados · sem vencedor atribuído." : closed ? total ? "Resultado por publicar." : "Sem votos registados." : week.voting_open ? "Vota num dos filmes abaixo." : week.phase === "paused" ? "Votação temporariamente pausada." : "Submete um filme para esta semana.";

  const actions = hero.querySelector(".hero-actions");
  if (el("openSubmission")) el("openSubmission").hidden = !week.submissions_open;
  const info = actions.querySelector('a[href="/como-funciona"]');
  if (info) info.hidden = true;
  el("weekStatus")?.classList.add("cover-status");
  const scrollToSelection = () => {
    const selection = el("films").closest("section");
    selection.scrollIntoView({behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start"});
    selection.querySelector("h2")?.focus({preventScroll: true});
  };
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn feature-action" + (winner || week.voting_open ? " primary" : "");
  button.textContent = winner ? "Conhecer o filme" : week.voting_open ? "Escolher e votar" : "Ver seleção";
  button.addEventListener("click", () => winner ? window.CinemaMovieDetails.open({...winner, film_id: winner.id, directors: winner.director ? [winner.director] : []}) : scrollToSelection());
  actions.prepend(button);
  if (winner) {
    const results = document.createElement("button");
    results.type = "button";
    results.className = "btn feature-action";
    results.textContent = "Ver resultados";
    results.addEventListener("click", scrollToSelection);
    button.after(results);
    const meta = document.createElement("p");
    meta.className = "feature-meta";
    meta.textContent = [winner.year, winner.director].filter(Boolean).join(" · ");
    el("heroTitle").after(meta);
  }

  const result = document.createElement("div");
  result.className = "feature-result cover-result";
  result.innerHTML = `<span>${winner ? "Resultado da votação" : tied ? "Empate · sem vencedor atribuído" : closed ? "Sem vencedor atribuído" : "Seleção da semana"}</span><strong>${winner ? `${Number(winner.votes || 0)} de ${total} votos` : `${films.length} filme${films.length === 1 ? "" : "s"} · ${total} voto${total === 1 ? "" : "s"}`}</strong>`;
  hero.append(result);

  const edition = document.createElement("span");
  edition.className = "feature-meta edition-stamp";
  edition.textContent = week.title || `Semana ${week.id}`;
  edition.setAttribute("aria-label", `Edição: ${edition.textContent}`);
  hero.append(edition);

  const visual = document.createElement("div");
  visual.className = "feature-visual cover-art";
  visual.setAttribute("aria-label", subject ? `Imagem de ${subject.title}` : "");
  hero.prepend(visual);
  if (!subject) return;
  const poster = document.createElement("img");
  poster.className = "feature-poster";
  poster.alt = `Poster de ${subject.title}`;
  poster.decoding = "async";
  poster.hidden = true;
  const setPoster = value => {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:") return;
      poster.src = url.href;
      poster.hidden = false;
      hero.classList.add("has-poster");
    } catch {}
  };
  poster.addEventListener("error", () => { poster.hidden = true; hero.classList.remove("has-poster"); });
  setPoster(subject.poster_url);
  visual.append(poster);

  // Club details apply the persisted per-film choice before the TMDB automatic image.
  const endpoint = `/films/${encodeURIComponent(subject.id)}/details`;
  apiGet(endpoint).then(data => {
    if (request !== featuredRequest) return;
    if (!subject.poster_url && data.poster_url) setPoster(data.poster_url);
    if (winner) {
      const meta = hero.querySelector(".feature-meta");
      if (!winner.director && data.directors?.length) meta.textContent = [winner.year || data.year, data.directors.join(", ")].filter(Boolean).join(" · ");
      if (data.overview) {
        const short = data.overview.slice(0, 230);
        synopsis.textContent = data.overview.length > 230 ? `${short.slice(0, short.lastIndexOf(" "))}…` : data.overview;
        if (data.overview_language) synopsis.lang = data.overview_language;
      }
    }
    if (!data.backdrop_url) return;
    const url = new URL(data.backdrop_url);
    if (url.protocol !== "https:") return;
    const backdrop = new Image();
    backdrop.className = "feature-image";
    backdrop.alt = `Imagem de destaque de ${subject.title}`;
    const position = data.backdrop_position || {x:50,y:42};
    backdrop.style.objectPosition = `${position.x}% ${position.y}%`;
    backdrop.decoding = "async";
    backdrop.fetchPriority = "high";
    backdrop.addEventListener("load", () => {
      if (request !== featuredRequest || backdrop.naturalWidth <= backdrop.naturalHeight) return;
      visual.prepend(backdrop);
      hero.classList.add("has-backdrop");
    });
    backdrop.src = url.href;
  }).catch(() => {});
}


let firstVotePoll = null;
let firstVotePollGeneration = 0;
function renderFirstVoteGate(week) {
  document.getElementById("firstVoteGate")?.remove();
  clearTimeout(firstVotePoll);
  const generation = ++firstVotePollGeneration;
  const gate = week.first_vote_gate;
  if (!gate) return;
  const notice = document.createElement("aside");
  notice.id = "firstVoteGate";
  notice.className = "first-vote-gate";
  notice.setAttribute("aria-label", "Abertura especial da votação");
  notice.innerHTML = `${gate.avatar_url ? `<img class="first-vote-gate__photo" src="${escapeHtml(gate.avatar_url)}" alt="Diogo" />` : ""}<div>
    <h2>Devido a atividades de anti-jogo fortíssimo, a votação só poderá ser iniciada após o voto do Diogo.</h2></div>`;
  notice.querySelector("img")?.addEventListener("error", event => {
    event.target.remove();
  });
  const section = el("films")?.closest("section");
  section?.before(notice);
  async function checkFirstVote() {
    if (generation !== firstVotePollGeneration || _chatWeekId !== week.id) return;
    if (document.hidden) {
      firstVotePoll = setTimeout(checkFirstVote, 60000);
      return;
    }
    try {
      const updated = await apiGet(`/weeks/${week.id}/gate`);
      if (generation !== firstVotePollGeneration || _chatWeekId !== week.id) return;
      if (!updated.first_vote_gate) {
        const fullWeek = await apiGet(`/weeks/${week.id}`);
        if (generation === firstVotePollGeneration && _chatWeekId === week.id) render(fullWeek);
        return;
      }
    } catch { /* Retry later without rebuilding the page. */ }
    if (generation === firstVotePollGeneration && _chatWeekId === week.id) {
      firstVotePoll = setTimeout(checkFirstVote, 60000);
    }
  }
  firstVotePoll = setTimeout(checkFirstVote, 60000);
}

function renderLottery(week) {
  const box = el("lotteryResults");
  if (!box) return;
  const lottery = week.lottery;
  box.hidden = !lottery;
  if (!lottery) { box.innerHTML = ""; return; }
  const names = status => lottery.members.filter(m => status.includes(m.status)).map(m => escapeHtml(m.username)).join(", ") || "—";
  const me = lottery.members.find(m => Number(m.id) === Number(_currentUser?.id));
  let message = "";
  if (_currentUser?.ban?.is_banned) message = "A tua participação está temporariamente restringida.";
  else if (me?.status === "selected") message = "Foste selecionado para submeter um filme esta semana.";
  else if (me) message = "Não foste selecionado nesta semana, mas podes participar na votação.";
  else if (_currentUser) message = "Não tens lugar neste sorteio, mas podes participar na votação.";
  else message = "Entra para ver se podes submeter. Os membros elegíveis podem votar.";
  box.innerHTML = `<h2>Sorteio de submissões</h2><p>${escapeHtml(message)}</p>
    <p><strong>Selecionados:</strong> ${names(["selected"])}</p>
    <p><strong>Não selecionados:</strong> ${names(["missed"])}</p>
    <p><strong>Impedidos:</strong> ${names(["banned"])}</p>
    <p><strong>Indisponíveis:</strong> ${names(["unavailable"])}</p>`;
}

function render(week) {
  if (_chatWeekId !== null && _chatWeekId !== week.id) { closeChat(); _chatGeneration++; }
  _chatWeekId = week.id;
  renderFirstVoteGate(week);
  renderLottery(week);
  const previewTitle = new URLSearchParams(window.location.search).get("previewTitle");
  const displayTitle = previewTitle || week.title;
  el("weekTitle").textContent = displayTitle;
  el("heroTitle").textContent = displayTitle;
  const openSubmission = el("openSubmission");
  if (openSubmission) {
    openSubmission.disabled = !week.submissions_open || (!!week.lottery && !!_currentUser && (Boolean(_currentUser.ban?.is_banned) || !week.lottery.members.some(m => Number(m.id) === Number(_currentUser.id) && m.status === "selected")));
    openSubmission.textContent = week.submissions_open ? "+ Submeter filme" : "Submissões encerradas";
  }
  const filmsHeading = el("films")?.closest("section")?.querySelector("h2");
  if (filmsHeading) filmsHeading.textContent = week.submissions_open ? "Os candidatos da semana" : week.voting_open ? "Em votação esta semana" : "A seleção da semana";

  // Apply week theme if set
  applyTheme(_requestedTheme ?? week.theme);
  renderFeaturedFilm(week);

  // Show chat button
  const btnChat = el("btnChat");
  if (btnChat) btnChat.style.display = "";

  const hint = el("filmsHint");
  if (hint) hint.textContent = week.winner_film_id && (!week.is_open || week.phase === "voting_closed") ? "Resultados finais."
    : (!week.is_open || week.phase === "voting_closed") && !(week.films || []).some(film => Number(film.votes || 0) > 0) ? ""
    : week.voting_open ? "Podes votar mesmo sem ter submetido um filme."
    : week.submissions_open ? "Escolhe o teu candidato. A votação começa após as submissões."
    : week.phase === "voting_closed" ? "Votação terminada · resultado por publicar."
    : week.phase === "paused" ? "A votação está pausada." : "Resultados finais.";
  renderDeadlines(week);
  if (hint) hint.hidden = !hint.textContent.trim();

  const votedFilmId = localStorage.getItem(votedKey(week.id));
  const alreadyVoted = Boolean(votedFilmId);

  setWeekStatus(week, alreadyVoted);

  const filmsEl = el("films");
  filmsEl.innerHTML = "";

  const all = week.films || [];
  const LIMIT = 12;
  const btnMore = el("filmsMore");
  let expanded = localStorage.getItem(`cinema_club_films_expanded_${week.id}`) === "1";
  const shown = (!expanded && all.length > LIMIT) ? all.slice(0, LIMIT) : all;
  // Distribute extra rows evenly instead of leaving one poster on a final row.
  for (const [name, maximum] of [["--film-columns", 7], ["--film-columns-medium", 4], ["--film-columns-tablet", 3], ["--film-columns-mobile", 2]]) {
    const columns = shown.length ? Math.ceil(shown.length / Math.ceil(shown.length / maximum)) : 1;
    filmsEl.style.setProperty(name, columns);
  }

  shown.forEach(f => {
    filmsEl.appendChild(filmCard(week, f, alreadyVoted));
    loadReactions(f.id);
  });

  if (btnMore) {
    if (all.length <= LIMIT) {
      btnMore.style.display = "none";
    } else {
      btnMore.style.display = "flex";
      btnMore.textContent = expanded ? "↑ Ver menos" : `↓ Ver mais (${all.length - LIMIT} filmes)`;
      btnMore.onclick = () => {
        expanded = !expanded;
        localStorage.setItem(`cinema_club_films_expanded_${week.id}`, expanded ? "1" : "0");
        render(week);
      };
    }
  }

  if (el("subBtn")) el("subBtn").disabled = !week.submissions_open;
  const submitHint = el("submitHint");
  if (submitHint) {
    if (!getToken()) submitHint.textContent = "Faz login para submeter e votar.";
    else if (!week.submissions_open) submitHint.textContent = "Submissões encerradas. Não precisas de ter submetido para votar.";
    else submitHint.textContent = "Podes submeter 1 filme por semana.";
  }
}

/* ── Load ── */
async function load() {
  const apiLabel = el("apiLabel");
  if (apiLabel) apiLabel.textContent = API || "(mesmo servidor)";

  try {
    const week = await apiGet("/weeks/current");
    render(week);
  } catch (e) {
    el("weekTitle").textContent = "Sem semana criada";
    el("heroTitle").textContent = "Clube de Cinema";
    const ws = el("weekStatus");
    if (ws) { ws.dataset.state = "pending"; ws.textContent = "Sem semana criada."; }
    el("films").innerHTML = "";
  }

  // Load "visto pelo clube" section independently
  loadClubWatched();
}

/* ── "Visto pelo Clube" section ── */
async function loadClubWatched() {
  const section = el("clubWatchedSection");
  if (!section) return;

  try {
    // Fetch only the six winning films needed by this section
    const weeks = await apiGet("/weeks/recent-winners", { cacheTtl: 30000 });
    const winners = weeks
      .filter(w => !w.is_open && w.winner_film_id)
      .slice(0, 6);

    if (!winners.length) { section.style.display = "none"; return; }

    // For each winner fetch letterboxd data
    const cards = await Promise.all(winners.map(async (w) => {
      const win = (w.films || []).find(f => Number(f.id) === Number(w.winner_film_id));
      if (!win) return null;

      let watchers = [];
      if (win.tmdb_id) {
        try { watchers = await apiGet(`/letterboxd/film/${win.tmdb_id}`, { cacheTtl: 60000 }); } catch {}
      }
      return { week: w, film: win, watchers };
    }));

    const valid = cards.filter(Boolean);
    if (!valid.length) { section.style.display = "none"; return; }

    // Only show section if at least one film has watchers
    const hasAnyWatchers = valid.some(c => c.watchers.length > 0);

    section.style.display = "";
    const grid = el("clubWatchedGrid");
    if (!grid) return;
    grid.innerHTML = "";

    valid.forEach(({ week: w, film, watchers }) => {
      const card = buildWatchedCard(w, film, watchers);
      grid.appendChild(card);
    });

    // Hide section header hint if no watchers at all
    const hint = el("clubWatchedHint");
    if (hint) hint.textContent = hasAnyWatchers
      ? "O que o clube achou dos vencedores recentes."
      : "Liga o teu Letterboxd para ver quem viu o quê.";

  } catch (e) {
    section.style.display = "none";
  }
}

function starsHTML(rating) {
  if (rating == null) return "";
  const full = Math.floor(rating);
  const half = (rating % 1) >= 0.5;
  let s = "★".repeat(full);
  if (half) s += "½";
  return s;
}

function buildWatchedCard(week, film, watchers) {
  const div = document.createElement("div");
  div.className = "watched-card";

  const raters = watchers.filter(w => w.rating != null);
  const avg = raters.length
    ? (raters.reduce((s, w) => s + Number(w.rating), 0) / raters.length).toFixed(1)
    : null;

  // Watcher avatars — each is a link to their Letterboxd profile
  const watcherAvatars = watchers.map(w => {
    const lbUser = w.letterboxd_username || w.username;
    const stars = starsHTML(w.rating);
    const tip = `@${lbUser}${w.rating != null ? ` · ${stars}` : ""}`;
    const href = `https://letterboxd.com/${encodeURIComponent(lbUser)}/`;

    const avatarEl = w.avatar_url
      ? `<img class="wc-avatar" src="${escapeHtml(w.avatar_url)}" alt="@${escapeHtml(lbUser)}" title="${escapeHtml(tip)}" width="36" height="36"/>`
      : `<div class="wc-avatar wc-avatar--initials" title="${escapeHtml(tip)}">${escapeHtml(lbUser.slice(0,2).toUpperCase())}</div>`;

    return `<a class="wc-watcher" href="${href}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(lbUser)}${w.rating != null ? `, ${w.rating} / 5` : ", sem nota"}" title="${escapeHtml(tip)}">
      ${avatarEl}
      ${stars ? `<span class="wc-stars">${escapeHtml(stars)}</span>` : `<span class="wc-stars" style="opacity:0">·</span>`}
    </a>`;
  }).join("");

  const noWatchers = watchers.length === 0;

  // avg badge shown on poster on hover
  const avgBadge = avg != null ? `
    <div class="wc-avg-badge">
      <span class="wc-avg-badge__stars">${escapeHtml(starsHTML(parseFloat(avg)))}</span>
      <span class="wc-avg-badge__num">${avg}</span>
    </div>` : "";

  div.innerHTML = `
    <div class="wc-poster-wrap">
      ${film.poster_url
        ? `<img class="wc-poster" src="${escapeHtml(film.poster_url)}" alt="${escapeHtml(film.title)}" loading="lazy"/>`
        : `<div class="wc-poster wc-poster--ph">${escapeHtml((film.title||"").slice(0,2).toUpperCase())}</div>`
      }
      <div class="wc-trophy">🏆</div>
      ${avgBadge}
    </div>
    <div class="wc-body">
      <div class="wc-week">${escapeHtml(week.title)}</div>
      <div class="wc-title">${escapeHtml(film.title)}${film.year ? `<span class="wc-year"> (${film.year})</span>` : ""}</div>
      ${film.director ? `<div class="wc-director">Dir. ${escapeHtml(film.director)}</div>` : ""}
      ${avg != null ? `<div class="wc-rating" aria-label="M\u00e9dia ${avg} de 5"><strong>${avg}</strong><span>/ 5 \u00b7 ${raters.length} avalia\u00e7\u00f5es</span></div>` : `<div class="wc-unseen">Sem avalia\u00e7\u00f5es</div>`}
      ${!noWatchers ? `
        <div class="wc-member-preview" aria-hidden="true">${watchers.slice(0, 5).map(w => w.avatar_url ? `<img class="wc-avatar" src="${escapeHtml(w.avatar_url)}" alt="" loading="lazy"/>` : `<span class="wc-avatar wc-avatar--initials">${escapeHtml((w.letterboxd_username || w.username).slice(0, 2).toUpperCase())}</span>`).join("")}</div>
        <details class="wc-watchers">
          <summary>${watchers.length} membro${watchers.length === 1 ? "" : "s"} \u00b7 Ver avalia\u00e7\u00f5es</summary>
          <div class="wc-watchers__row">${watcherAvatars}</div>
        </details>
      ` : `<div class="wc-unseen">Ninguém viu ainda</div>`}
    </div>
  `;

  return div;
}

/* ── Submit film ── */
async function submitFilmCurrentWeek() {
  if (!getToken()) {
    el("submissionDialog")?.close();
    toast("Precisas de login para submeter.", "info");
    openAuthModal("login");
    return;
  }

  let week;
  try { week = await apiGet("/weeks/current"); }
  catch { toast("Sem semana criada.", "error"); return; }

  if (!week?.submissions_open) { toast("Submissões encerradas — podes participar na votação.", "error", 4500); return; }

  const title = (el("subTitle").value || "").trim();
  const yearRaw = (el("subYear").value || "").trim();
  const director = (el("subDirector").value || "").trim();
  const year = yearRaw ? Number(yearRaw) : null;

  if (!title) { toast("Título obrigatório.", "error"); el("subTitle").focus(); return; }
  if (yearRaw && (!Number.isFinite(year) || year < 1880 || year > 2100)) {
    toast("Ano inválido.", "error"); el("subYear").focus(); return;
  }

  const btn = el("subBtn");
  btn.disabled = true;
  btn.textContent = "A submeter…";

  try {
    const updated = await apiPost(`/weeks/${week.id}/submissions`, {
      title, year: year || null, director: director || null
    }, { auth: true });

    toast("Filme submetido ✓", "success");
    el("submissionDialog")?.close();
    el("subTitle").value = "";
    el("subYear").value = "";
    el("subDirector").value = "";
    if (!Object.hasOwn(updated, "lottery") && _displayedWeek?.id === updated.id) updated.lottery = _displayedWeek.lottery;
    render(updated);
  } catch (e) {
    toast(prettySubmitError(e), "error", 4500);
  } finally {
    btn.disabled = !_displayedWeek?.submissions_open;
    btn.textContent = "Submeter";
  }
}

/* ── Username validation ── */
const USERNAME_RE = /^[a-zA-Z0-9_.\-]{3,32}$/;

function isValidUsername(u) { return USERNAME_RE.test(u || ""); }

function showForceUsernamePopup(currentUsername) {
  if (el("forceUsernamePopup")) return;

  const pop = document.createElement("div");
  pop.id = "forceUsernamePopup";
  pop.innerHTML = `
    <div class="force-username__backdrop"></div>
    <div class="force-username__panel">
      <div class="force-username__icon">⚠️</div>
      <div class="force-username__title">O teu username precisa de ser alterado</div>
      <div class="force-username__sub">
        O username <strong>${escapeHtml(currentUsername)}</strong> tem caracteres inválidos.<br>
        Usa apenas letras, números, <code>_</code>, <code>.</code> ou <code>-</code> (sem espaços ou ~).
      </div>
      <input id="forceUsernameInput" class="input" placeholder="novo username" maxlength="32" autocomplete="off" />
      <div class="force-username__rules">3–32 caracteres · letras, números, _ . -</div>
      <button class="btn primary" id="forceUsernameSave" type="button" style="width:100%">Guardar username</button>
      <div class="force-username__msg" id="forceUsernameMsg"></div>
    </div>
  `;
  document.body.appendChild(pop);
  requestAnimationFrame(() => pop.classList.add("force-username--visible"));
  el("forceUsernameInput")?.focus();

  el("forceUsernameSave")?.addEventListener("click", async () => {
    const val = (el("forceUsernameInput")?.value || "").trim();
    const msg = el("forceUsernameMsg");
    if (!isValidUsername(val)) {
      msg.textContent = "Username inválido — usa só letras, números, _ . -";
      return;
    }
    const btn = el("forceUsernameSave");
    btn.disabled = true; btn.textContent = "A guardar…";
    try {
      await apiPatch("/auth/username", { username: val }, { auth: true });
      pop.remove();
      await refreshAuthState();
      toast(`Username alterado para @${val} ✓`, "success", 3000);
    } catch (e) {
      msg.textContent = String(e?.message || "Erro ao guardar.");
      btn.disabled = false; btn.textContent = "Guardar username";
    }
  });

  el("forceUsernameInput")?.addEventListener("keydown", e => {
    if (e.key === "Enter") el("forceUsernameSave")?.click();
  });
}
/* ── Service Worker ── */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

/* ── Theme ── */
/* ── Italian theme ── */
const _themeParams = new URLSearchParams(window.location.search);
const _requestedTheme = _themeParams.has("theme") ? _themeParams.get("theme").trim().toLowerCase() : null;
let _activeTheme = null;
let _themeOriginalCopy = null;

function applyTheme(theme) {
  if (window.__PT_PAGE) return;
  theme = String(theme || "").trim().toLowerCase();
  if (_activeTheme === theme) return;
  const brandSub = document.querySelector(".brand-sub");
  const kicker = el("heroKicker");
  if (!_themeOriginalCopy) _themeOriginalCopy = { brandSub: brandSub?.textContent, kicker: kicker?.textContent };
  document.body.classList.remove("theme-italian", "theme-netflix", "theme-halloween");
  document.querySelectorAll(".it-flag-left, .it-flag-right, .netflix-brand-mark, [data-halloween-decoration]").forEach(node => node.remove());
  ["itStripeTop","itColiseum","itPisatower","itLambreta","itPinocchio","itFarioli","itWhyBtn","itPopupBd"].forEach(id => { const node = el(id); if (node) node.style.display = "none"; });
  if (brandSub && _activeTheme === "italian") brandSub.textContent = _displayedWeek?.title || _themeOriginalCopy.brandSub;
  if (kicker) kicker.textContent = _themeOriginalCopy.kicker;
  _activeTheme = theme;

  if (theme === "italian") {
    document.body.classList.add("theme-italian");

    // Inject flag side divs
    if (!document.querySelector(".it-flag-left")) {
      const l = document.createElement("div"); l.className = "it-flag-left";
      const r = document.createElement("div"); r.className = "it-flag-right";
      document.body.appendChild(l);
      document.body.appendChild(r);
    }

    const toShow = ["itStripeTop","itColiseum","itPisatower","itLambreta","itPinocchio","itFarioli","itWhyBtn"];
    toShow.forEach(id => {
      const node = el(id);
      if (!node) return;
      node.style.display = "";
      // Decorative files must not be downloaded by the neutral homepage.
      if (node.dataset.themeSrc && !node.hasAttribute("src")) node.src = node.dataset.themeSrc;
    });

    const brandSub = document.querySelector(".brand-sub");
    if (brandSub) brandSub.textContent = "Settimana Italiana";

    const bd = el("itPopupBd");
    if (bd && !bd._wired) {
      bd._wired = true;
      el("itWhyBtn")?.addEventListener("click", () => { bd.style.display = "flex"; });
      el("itPopupClose")?.addEventListener("click", () => { bd.style.display = "none"; });
      el("itPopupX")?.addEventListener("click", () => { bd.style.display = "none"; });
      bd.addEventListener("click", (e) => { if (e.target === bd) bd.style.display = "none"; });
    }
  } else if (theme === "halloween") {
    document.body.classList.add("theme-halloween");
    const edition = document.createElement("div");
    edition.className = "halloween-edition";
    edition.dataset.halloweenDecoration = "";
    edition.textContent = "Edição Halloween";
    document.querySelector(".brand")?.before(edition);
    // Archive portraits occupy dedicated collage slots, never the winner image.
    const portrait = (name, className) => {
      const slot = document.createElement("div");
      slot.className = `halloween-portrait ${className}`;
      slot.dataset.halloweenDecoration = "";
      slot.setAttribute("aria-hidden", "true");
      const image = document.createElement("img");
      image.src = {nosferatu: "/static/images/halloween/nosferatu.jpg", phantom: "/static/images/halloween/phantom.jpg"}[name];
      image.alt = "";
      image.width = name === "nosferatu" ? 705 : 1625;
      image.height = name === "nosferatu" ? 900 : 2040;
      image.decoding = "async";
      slot.append(image);
      return slot;
    };
    const head = el("films")?.closest("section")?.querySelector(".section-head");
    head?.append(portrait("nosferatu", "halloween-portrait--nosferatu"));
    const divider = document.createElement("div");
    divider.className = "halloween-divider";
    divider.dataset.halloweenDecoration = "";
    divider.setAttribute("aria-hidden", "true");
    divider.append(portrait("phantom", "halloween-portrait--phantom"));
    el("films")?.closest("section")?.after(divider);
  } else if (theme === "netflix") {
    document.body.classList.add("theme-netflix");

    if (!document.querySelector(".netflix-brand-mark")) {
      const brandMark = document.createElement("img");
      brandMark.className = "netflix-brand-mark";
      brandMark.src = "/static/images/netflix-n.png";
      brandMark.alt = "";
      brandMark.setAttribute("aria-hidden", "true");
      el("heroSection")?.appendChild(brandMark);
    }

    const kicker = el("heroKicker");
    if (kicker) kicker.textContent = "SÓ NA NETFLIX";
  }
}

function initTheme() {
  const saved = localStorage.getItem("cc_theme") || "light";
  document.documentElement.setAttribute("data-theme", saved);
}

function toggleTheme() {
  const html = document.documentElement;
  html.classList.add("theme-transitioning");
  const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
  html.setAttribute("data-theme", next);
  localStorage.setItem("cc_theme", next);
  setTimeout(() => html.classList.remove("theme-transitioning"), 300);
}

initTheme();

/* ── Chat ── */
let _chatWeekId = null;
let _chatPollInterval = null;
let _chatLastCount = 0;
let _chatMessages = [];
let _chatLastId = 0;
let _chatRequestedWeek = null;
let _chatGeneration = 0;
let _chatInFlight = null;
let _chatDelay = 12000;

function chatIsOpen() { return el("chatPanel")?.classList.contains("chat-panel--open"); }
function scheduleChatPoll() {
  clearTimeout(_chatPollInterval);
  if (!chatIsOpen() || document.hidden) return;
  _chatPollInterval = setTimeout(async () => {
    await fetchChat(false);
    scheduleChatPoll();
  }, _chatDelay);
}

function openChat(weekId, weekTitle) {
  clearTimeout(_chatPollInterval);
  _chatWeekId = weekId;
  el("chatWeekLabel").textContent = weekTitle || `Semana #${weekId}`;
  el("chatPanel").classList.add("chat-panel--open");
  el("chatOverlay").classList.add("chat-overlay--visible");
  document.body.style.overflow = "hidden";
  el("chatBadge").style.display = "none";
  _chatDelay = 12000;
  if (_chatRequestedWeek !== weekId) {
    _chatRequestedWeek = weekId;
    _chatGeneration++;
    _chatMessages = [];
    _chatLastId = 0;
    _chatLastCount = 0;
    el("chatMessages").innerHTML = "";
  }
  // Refresh the snapshot on reopen so deletions remain visible, while retaining
  // the existing display until it arrives. Repeated opens share the request.
  fetchChat(true).finally(scheduleChatPoll);
  setTimeout(() => el("chatInput")?.focus(), 300);
}

function closeChat() {
  el("chatPanel").classList.remove("chat-panel--open");
  el("chatOverlay").classList.remove("chat-overlay--visible");
  document.body.style.overflow = "";
  clearTimeout(_chatPollInterval);
  _chatPollInterval = null;
}

document.addEventListener("visibilitychange", () => {
  clearTimeout(_chatPollInterval);
  if (!document.hidden && chatIsOpen()) {
    _chatDelay = 12000;
    fetchChat(false).finally(scheduleChatPoll);
  }
});

async function fetchChat(initial = false) {
  if (!_chatWeekId || document.hidden) return;
  const weekId = _chatWeekId;
  const generation = _chatGeneration;
  if (_chatInFlight?.generation === generation) {
    const pending = _chatInFlight;
    await pending.promise;
    // Explicit snapshot refreshes (including deletion) must not be lost behind
    // an already running incremental poll.
    if (initial && !pending.initial) return fetchChat(true);
    return;
  }
  const operation = {generation, initial};
  operation.promise = (async () => {
    try {
      const cursor = initial || !_chatLastId ? "" : `&since_id=${_chatLastId}`;
      const data = await apiGet(`/weeks/${weekId}/chat?limit=50&compact=true${cursor}`);
      if (generation !== _chatGeneration || weekId !== _chatWeekId) return;
      const msgs = Array.isArray(data) ? data : data.messages.map(m => ({...m, user: data.users[String(m.user_id)]}));
      if (initial) {
        _chatMessages = msgs;
        el("chatMessages").innerHTML = "";
      } else if (msgs.length) {
        const seen = new Set(_chatMessages.map(m => m.id));
        _chatMessages = _chatMessages.concat(msgs.filter(m => !seen.has(m.id))).sort((a, b) => a.id - b.id).slice(-100);
      }
      if (initial) _chatLastId = 0;
      if (msgs.length) _chatLastId = Math.max(_chatLastId, ...msgs.map(m => Number(m.id) || 0));
      _chatDelay = msgs.length ? 12000 : Math.min(_chatDelay * 2, 60000);
      renderChatMessages(_chatMessages);
    } catch { if (generation === _chatGeneration) _chatDelay = Math.min(_chatDelay * 2, 60000); }
  })();
  _chatInFlight = operation;
  try { await operation.promise; }
  finally { if (_chatInFlight === operation) _chatInFlight = null; }
}

function renderChatMessages(msgs) {
  const container = el("chatMessages");
  const empty = el("chatEmpty");
  if (!msgs.length) { if (empty) empty.style.display = ""; return; }
  if (empty) empty.style.display = "none";

  const wasAtBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 60;
  const prevCount = container.querySelectorAll(".chat-msg").length;

  // A full rolling window can change even when its count stays the same.
  if (msgs.length === prevCount && container.lastElementChild?.dataset.id === String(msgs.at(-1)?.id)) return;

  container.innerHTML = "";
  const me = _currentUser;

  msgs.forEach(msg => {
    const isMe = me && msg.user.id === me.id;
    const div = document.createElement("div");
    div.className = `chat-msg ${isMe ? "chat-msg--me" : ""}`;
    div.dataset.id = msg.id;

    const avatar = msg.user.avatar_url
      ? `<img class="lb-avatar chat-msg__avatar" src="${escapeHtml(msg.user.avatar_url)}" alt="${escapeHtml(msg.user.username)}" width="28" height="28"/>`
      : `<div class="lb-avatar lb-avatar--initials chat-msg__avatar" style="width:28px;height:28px;font-size:10px">${escapeHtml(msg.user.username.slice(0,2).toUpperCase())}</div>`;

    const time = new Date(msg.created_at * 1000).toLocaleTimeString("pt", { hour: "2-digit", minute: "2-digit" });

    div.innerHTML = `
      ${!isMe ? avatar : ""}
      <div class="chat-msg__bubble">
        ${!isMe ? `<div class="chat-msg__name">${escapeHtml(msg.user.username)}</div>` : ""}
        <div class="chat-msg__text">${escapeHtml(msg.content)}</div>
        <div class="chat-msg__time">${time}${isMe ? ` <button class="chat-msg__del" data-id="${msg.id}" title="Apagar">✕</button>` : ""}</div>
      </div>
      ${isMe ? avatar : ""}
    `;
    container.appendChild(div);
  });

  if (wasAtBottom || msgs.length !== prevCount) {
    container.scrollTop = container.scrollHeight;
  }

  _chatLastCount = msgs.length;
}

async function sendChatMessage() {
  if (!getToken()) { toast("Precisas de login para comentar.", "info"); openAuthModal("login"); return; }
  if (!_chatWeekId) return;
  const input = el("chatInput");
  const content = (input.value || "").trim();
  if (!content) return;

  const btn = el("chatSend");
  btn.disabled = true;
  input.disabled = true;

  try {
    const sentWeek = _chatWeekId;
    const msg = await apiPost(`/weeks/${sentWeek}/chat`, { content }, { auth: true });
    if (_chatWeekId === sentWeek) {
      if (!_chatMessages.some(item => item.id === msg.id)) _chatMessages = _chatMessages.concat(msg).sort((a, b) => a.id - b.id).slice(-100);
      // Do not advance the polling cursor: other users may have posted between polls.
      renderChatMessages(_chatMessages);
    }
    input.value = "";
    input.style.height = "auto";
    _chatDelay = 12000;
    scheduleChatPoll();
  } catch (e) {
    toast(String(e?.message || "Erro ao enviar."), "error");
  } finally {
    btn.disabled = false;
    input.disabled = false;
    input.focus();
  }
}

/* ── Boot ── */
document.addEventListener("DOMContentLoaded", async () => {
  el("refresh")?.addEventListener("click", () => { toast("A atualizar…", "info", 1200); load(); });

  el("btnLogin")?.addEventListener("click", () => openAuthModal("login"));
  el("btnLogout")?.addEventListener("click", async () => {
    try { await apiPost("/auth/logout", {}, { auth: true }); } catch {}
    clearToken();
    toast("Sessão terminada.", "success");
    await refreshAuthState();
    await load();
  });

  el("authClose")?.addEventListener("click", closeAuthModal);
  el("authBackdrop")?.addEventListener("click", closeAuthModal);
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") closeAuthModal(); });

  el("tabLogin")?.addEventListener("click", () => setAuthMode("login"));
  el("tabRegister")?.addEventListener("click", () => setAuthMode("register"));

  el("authForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const mode = el("authSubmit").dataset.mode || "login";
    const username = (el("authUser").value || "").trim();
    const password = el("authPass").value || "";

    el("authMsg").textContent = "";
    el("authSubmit").disabled = true;

    try {
      const path = mode === "register" ? "/auth/register" : "/auth/login";
      const out = await apiPost(path, { username, password });
      if (out?.token) {
        setToken(out.token);
        toast(mode === "register" ? "Conta criada ✓" : "Login ✓", "success");
        closeAuthModal();
        await refreshAuthState();
        await load();
      } else {
        el("authMsg").textContent = "Resposta inesperada do servidor.";
      }
    } catch (err) {
      if (err?.status === 409) el("authMsg").textContent = "Esse username já existe.";
      else if (err?.status === 401) el("authMsg").textContent = "Credenciais inválidas.";
      else el("authMsg").textContent = String(err?.message || "Erro no login.");
    } finally {
      el("authSubmit").disabled = false;
    }
  });

  el("submitForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    await submitFilmCurrentWeek();
  });

  await refreshAuthState();
  await load();

  // Apply URL theme param for preview (e.g. ?theme=italian)
  if (_requestedTheme !== null) {
    applyTheme(_requestedTheme);
    const previewTitle = new URLSearchParams(window.location.search).get("previewTitle");
    if (previewTitle) {
      if (el("weekTitle")) el("weekTitle").textContent = previewTitle;
      if (el("heroTitle") && !el("heroSection")?.classList.contains("is-winner")) el("heroTitle").textContent = previewTitle;
    }
  }
  el("films")?.addEventListener("click", (e) => {
    const btn = e.target.closest(".poster-btn--play");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const tmdbId = btn.dataset.tmdb;
    const title = btn.dataset.title;
    const year = btn.dataset.year;
    openTrailerModal(tmdbId, title, year);
  });

  // Reaction picker toggle
  el("films")?.addEventListener("click", (e) => {
    const addBtn = e.target.closest(".reaction-add-btn");
    if (addBtn) {
      e.preventDefault(); e.stopPropagation();
      const picker = addBtn.closest(".reaction-add-wrap")?.querySelector(".reaction-picker");
      document.querySelectorAll(".reaction-picker--open").forEach(p => {
        if (p !== picker) p.classList.remove("reaction-picker--open");
      });
      picker?.classList.toggle("reaction-picker--open");
      return;
    }
    // Picker emoji click
    const pickerBtn = e.target.closest(".reaction-picker__btn");
    if (pickerBtn) {
      e.preventDefault(); e.stopPropagation();
      pickerBtn.closest(".reaction-picker")?.classList.remove("reaction-picker--open");
      toggleReaction(pickerBtn.dataset.film, pickerBtn.dataset.emoji);
      return;
    }
    // Chip click (toggle off)
    const chip = e.target.closest(".reaction-chip");
    if (chip) {
      e.preventDefault(); e.stopPropagation();
      toggleReaction(chip.dataset.film, chip.dataset.emoji);
      return;
    }
  });

  // Close picker when clicking outside
  document.addEventListener("click", () => {
    document.querySelectorAll(".reaction-picker--open").forEach(p => p.classList.remove("reaction-picker--open"));
  });

  // Chat delete delegation
  el("chatMessages")?.addEventListener("click", async (e) => {
    const btn = e.target.closest(".chat-msg__del");
    if (!btn) return;
    const id = btn.dataset.id;
    try {
      await fetch(`${API}/chat/${id}`, { method: "DELETE", headers: { Authorization: `Bearer ${getToken()}` } });
      await fetchChat(true);
    } catch {}
  });

  // Chat panel
  el("btnChat")?.addEventListener("click", () => {
    if (_chatWeekId) openChat(_chatWeekId, el("weekTitle")?.textContent);
  });
  el("chatClose")?.addEventListener("click", closeChat);
  el("chatOverlay")?.addEventListener("click", closeChat);
  el("chatSend")?.addEventListener("click", sendChatMessage);
  el("chatInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendChatMessage(); }
  });
  el("chatInput")?.addEventListener("input", (e) => {
    e.target.style.height = "auto";
    e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px";
  });

  el("btnTheme")?.addEventListener("click", toggleTheme);

  // Letterboxd settings button + avatar both open popup
  el("btnLetterboxd")?.addEventListener("click", () => showLetterboxdPopup());
  el("authAvatarPill")?.addEventListener("click", () => { if (getToken()) showLetterboxdPopup(); });
});

// Reveal poster controls before touch activation; keyboard focus also exposes them.
document.addEventListener("pointerdown", event => {
  if (event.pointerType === "mouse") return;
  const poster = event.target.closest(".film-card .poster");
  document.querySelectorAll(".poster.is-revealed").forEach(other => {
    if (other !== poster) other.classList.remove("is-revealed");
  });
  if (poster && !poster.classList.contains("is-revealed")) {
    poster.classList.add("is-revealed");
    event.preventDefault();
  }
}, true);
document.addEventListener("keydown", event => {
  if (event.key === "Escape") document.querySelectorAll(".poster.is-revealed").forEach(p => p.classList.remove("is-revealed"));
});
