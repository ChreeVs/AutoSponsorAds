/* ============================================================================
   AutoSponsorAds - Simplified Frontend & Guided Setup Controller (v6.0)
============================================================================ */

const SESSION_TOKEN_KEY = "autosponsor_session_token";
const ONBOARDING_DISMISSED_KEY = "autosponsor_onboarding_dismissed";

const state = {
  authenticated: false,
  setupRequired: false,
  metaConnected: false,
  metaUserName: "",
  automations: [],
  autoStatusFilter: "ALL",
  allAdAccounts: [],
  hiddenAccounts: [],
  adAccounts: [],
  campaignsByAccount: {},
  adsetsByCampaign: {},
  rulesByAccount: {},
  sourcesByAccount: {},
  manualPosts: [],
  manualSelectedPostIds: new Set(),
  pubblieStatus: { configured: false, connection: { ok: false } },
  pubblieProjects: [],
  archivedProjectIds: [],
  pubblieMappings: [],
  timelineItems: [],
  tlStatusFilter: "",
  nextCheckInfo: null,
  countdownTimerId: null,
  // Automation Modal state
  autoWizIsEditing: false,
  autoNameManuallyEdited: false,
  autoFilterMode: "ALL",
  manualCtaExpanded: false,
  conflictingAuto: null,
  // Guided Pubblie Channel Wizard state
  pmWizStep: 1
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function getStoredSessionToken() {
  try {
    return localStorage.getItem(SESSION_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

function setStoredSessionToken(token) {
  try {
    if (token) localStorage.setItem(SESSION_TOKEN_KEY, token);
    else localStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {}
}

// ============================================================================
// Authentication & Session Protection
// ============================================================================
async function checkAuthStatus() {
  try {
    const token = getStoredSessionToken();
    const headers = token ? { "x-session-token": token } : {};
    const res = await fetch("/api/auth/status", {
      headers,
      credentials: "same-origin",
      cache: "no-store"
    });
    const data = await res.json();
    state.authenticated = Boolean(data.authenticated);
    state.setupRequired = Boolean(data.setupRequired);
    return data;
  } catch (err) {
    console.error("Auth check failed:", err);
    return { authenticated: false, setupRequired: false };
  }
}

function updateAuthUI() {
  const overlay = $("#authOverlay");
  const setupGroup = $("#authSetupGroup");
  const loginGroup = $("#authLoginGroup");
  const infoBanner = $("#authInfoBanner");
  const submitText = $("#authSubmitBtnText");
  const subtitle = $("#authSubtitle");

  if (state.authenticated) {
    overlay?.classList.add("hidden");
    return;
  }

  overlay?.classList.remove("hidden");
  if (state.setupRequired) {
    if (setupGroup) setupGroup.style.display = "block";
    if (loginGroup) loginGroup.style.display = "none";
    if (subtitle) subtitle.textContent = "Configurazione Iniziale";
    if (infoBanner) {
      infoBanner.innerHTML = "<strong>Benvenuto!</strong> Crea una <strong>Master Password</strong> per proteggere l'accesso.";
    }
    if (submitText) submitText.textContent = "Imposta Password e Accedi";
    if ($("#authNewPassword")) $("#authNewPassword").required = true;
    if ($("#authPassword")) $("#authPassword").required = false;
  } else {
    if (setupGroup) setupGroup.style.display = "none";
    if (loginGroup) loginGroup.style.display = "block";
    if (subtitle) subtitle.textContent = "Accesso Protetto";
    if (infoBanner) {
      infoBanner.innerHTML = "Inserisci la <strong>Master Password</strong> per accedere ai profili e alle campagne Meta Ads.";
    }
    if (submitText) submitText.textContent = "Accedi al Pannello";
    if ($("#authNewPassword")) $("#authNewPassword").required = false;
    if ($("#authPassword")) $("#authPassword").required = true;
  }
}

function bindAuthEvents() {
  const authForm = $("#authForm");
  const alertBox = $("#authAlert");
  const spinner = $("#authSpinner");
  const submitBtn = $("#authSubmitBtn");

  $("#togglePwdBtn")?.addEventListener("click", () => {
    const inp = $("#authPassword");
    if (!inp) return;
    const isPwd = inp.type === "password";
    inp.type = isPwd ? "text" : "password";
    $("#togglePwdBtn").textContent = isPwd ? "NASCONDI" : "MOSTRA";
  });

  $("#toggleNewPwdBtn")?.addEventListener("click", () => {
    const inp = $("#authNewPassword");
    if (!inp) return;
    const isPwd = inp.type === "password";
    inp.type = isPwd ? "text" : "password";
    $("#toggleNewPwdBtn").textContent = isPwd ? "NASCONDI" : "MOSTRA";
  });

  authForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (alertBox) alertBox.style.display = "none";
    if (spinner) spinner.style.display = "inline-block";
    if (submitBtn) submitBtn.disabled = true;

    try {
      const endpoint = state.setupRequired ? "/api/auth/setup" : "/api/auth/login";
      const password = state.setupRequired
        ? ($("#authNewPassword")?.value || "").trim()
        : ($("#authPassword")?.value || "").trim();

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ password })
      });
      const data = await res.json();

      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Password non valida");
      }

      if (data.token) setStoredSessionToken(data.token);

      state.authenticated = true;
      state.setupRequired = false;
      updateAuthUI();
      await bootDashboardData();
    } catch (err) {
      if (alertBox) {
        alertBox.textContent = err.message;
        alertBox.style.display = "block";
      }
    } finally {
      if (spinner) spinner.style.display = "none";
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $("#logoutBtn")?.addEventListener("click", async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } catch {}
    setStoredSessionToken("");
    state.authenticated = false;
    updateAuthUI();
  });
}

// ============================================================================
// API Helper & Formatting Utilities
// ============================================================================
async function api(url, options = {}) {
  const token = getStoredSessionToken();
  const headers = {
    "Content-Type": "application/json",
    ...(token ? { "x-session-token": token } : {}),
    ...(options.headers || {})
  };

  const res = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers
  });

  const data = await res.json().catch(() => ({}));

  if (res.status === 401 && !url.startsWith("/api/auth/") && (data.code === "SESSION_UNAUTHORIZED" || data.error === "UNAUTHORIZED")) {
    setStoredSessionToken("");
    state.authenticated = false;
    updateAuthUI();
    throw new Error("Sessione scaduta. Effettua nuovamente l'accesso.");
  }

  if (!res.ok || data.error) {
    throw new Error(data.error || `Errore richiesta (${res.status})`);
  }
  return data;
}

function showBanner(message, type = "info") {
  const banner = $("#globalBanner");
  const text = $("#globalBannerText");
  const icon = banner?.querySelector(".banner-icon");
  if (!banner || !text) return;

  banner.className = `banner ${type}`;
  if (icon) {
    icon.textContent = type === "error" ? "[ERRORE]" : type === "success" ? "[OK]" : "[INFO]";
  }
  text.textContent = message;
  banner.hidden = false;

  clearTimeout(banner._hideTimer);
  banner._hideTimer = setTimeout(() => {
    banner.hidden = true;
  }, 6500);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripAnyEmoji(str = "") {
  return String(str || "")
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function getThumbUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return trimmed;
  return `https://wsrv.nl/?url=${encodeURIComponent(trimmed)}&w=100&h=100&fit=cover&q=72&output=webp`;
}

function formatDateTime(iso) {
  if (!iso) return "Mai eseguito";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString("it-IT", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function formatTimeShort(iso) {
  if (!iso) return "--:--";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
}

function getLocalDayKey(dateInput) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return "Senza Data";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseLocalDayKey(dayKey) {
  const parts = String(dayKey).split("-").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return null;
  return new Date(parts[0], parts[1] - 1, parts[2]);
}

function formatDurationHMS(ms) {
  if (ms === null || ms === undefined || ms < 0) return "--:--:--";
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const m = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

function requiresCtaByObjective(objectiveStr = "") {
  const obj = String(objectiveStr || "").toUpperCase();
  return (
    obj.includes("TRAFFIC") ||
    obj.includes("LINK_CLICKS") ||
    obj.includes("SALES") ||
    obj.includes("CONVERSIONS") ||
    obj.includes("LEAD")
  );
}

// ============================================================================
// Navigation, Top Status Chips & Guided Onboarding
// ============================================================================
function switchMainTab(targetId) {
  $$(".nav-tab").forEach((b) => {
    const isActive = b.dataset.tab === targetId;
    b.classList.toggle("active", isActive);
    b.setAttribute("aria-selected", String(isActive));
  });
  $$(".app-view").forEach((view) => {
    const isMatch = view.id === targetId;
    view.classList.toggle("active", isMatch);
    view.hidden = !isMatch;
  });

  if (targetId === "timelineView") {
    loadTimelineFeed();
  } else if (targetId === "logsView") {
    loadLogsAndHistory();
  }
}

function bindNavigation() {
  $$(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => switchMainTab(btn.dataset.tab));
  });

  $("#topMetaChip")?.addEventListener("click", () => switchMainTab("guideView"));
  $("#topPubblieChip")?.addEventListener("click", () => openPubblieModal());

  $("#globalBannerClose")?.addEventListener("click", () => {
    const b = $("#globalBanner");
    if (b) b.hidden = true;
  });

  $("#dismissOnboardingBtn")?.addEventListener("click", () => {
    try { localStorage.setItem(ONBOARDING_DISMISSED_KEY, "1"); } catch {}
    const card = $("#onboardingCard");
    if (card) card.hidden = true;
  });

  $("#showGuideChecklistBtn")?.addEventListener("click", () => {
    try { localStorage.removeItem(ONBOARDING_DISMISSED_KEY); } catch {}
    updateOnboardingUI(true);
  });

  $("#obActionMeta")?.addEventListener("click", () => switchMainTab("guideView"));
  $("#obActionProfile")?.addEventListener("click", () => openAutomationModal(null));
  $("#obActionPubblie")?.addEventListener("click", () => openPubblieModal());

  $$("#logsSubTabs .pill-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.subtab;
      $$("#logsSubTabs .pill-tab").forEach((b) => b.classList.toggle("active", b === btn));
      $("#processedPane").hidden = target !== "processedPane";
      $("#executionsPane").hidden = target !== "executionsPane";
    });
  });

  const hostOnly = window.location.host || "autosponsorads.workers.dev";
  const isLocal = hostOnly.startsWith("localhost") || hostOnly.startsWith("127.0.0.1");
  const oauthProto = isLocal ? "http" : "https";

  if ($("#guideCronUrl")) {
    $("#guideCronUrl").value = `${window.location.origin}/api/cron/check-and-sponsor`;
  }
  if ($("#guideAppDomain")) {
    $("#guideAppDomain").value = hostOnly;
  }
  if ($("#guideOAuthRedirectUrl")) {
    $("#guideOAuthRedirectUrl").value = `${oauthProto}://${hostOnly}/auth/callback`;
  }

  $("#copyAppDomainBtn")?.addEventListener("click", () => {
    navigator.clipboard?.writeText($("#guideAppDomain")?.value || "");
    showBanner("Dominio dell'app copiato negli appunti!", "success");
  });

  $("#copyOAuthRedirectBtn")?.addEventListener("click", () => {
    navigator.clipboard?.writeText($("#guideOAuthRedirectUrl")?.value || "");
    showBanner("URI di reindirizzamento OAuth copiato negli appunti!", "success");
  });

  $("#copyCronUrlBtn")?.addEventListener("click", () => {
    navigator.clipboard?.writeText($("#guideCronUrl")?.value || "");
    showBanner("URL Webhook Cron copiato negli appunti!", "success");
  });

  $("#saveMetaTokenBtn")?.addEventListener("click", async () => {
    const tokenVal = ($("#manualMetaTokenInput")?.value || "").trim();
    if (!tokenVal) {
      showBanner("Incolla prima un Access Token Meta valido.", "error");
      return;
    }
    const btn = $("#saveMetaTokenBtn");
    btn.disabled = true;
    btn.textContent = "Verifica...";
    try {
      const res = await api("/api/meta/save-token", {
        method: "POST",
        body: JSON.stringify({ token: tokenVal })
      });
      $("#manualMetaTokenInput").value = "";
      if (res.health?.ok) {
        showBanner(`Token Meta verificato e salvato! Connesso come ${res.health.user?.name || "Utente Meta"}.`, "success");
      } else {
        showBanner(`Token salvato, ma Meta ha restituito un avviso: ${res.health?.error || "Verifica permessi"}`, "error");
      }
      state.campaignsByAccount = {};
      state.adsetsByCampaign = {};
      state.sourcesByAccount = {};
      await Promise.all([loadStatusAndKPIs(), loadMetaConfig()]);
    } catch (err) {
      showBanner(err.message, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = "Verifica e Salva";
    }
  });

  $("#guideSavePubblieKeyBtn")?.addEventListener("click", () => {
    savePubblieApiKeyFromInput("#guidePubblieKeyInput", "#guideSavePubblieKeyBtn");
  });

  $("#guideOpenChannelsBtn")?.addEventListener("click", () => openPubblieModal());

  $("#disconnectPubblieBtn")?.addEventListener("click", async () => {
    if (!confirm("Vuoi scollegare la chiave API di Pubblie.io?")) return;
    try {
      await api("/api/pubblie/disconnect", { method: "POST" });
      showBanner("Pubblie scollegato.", "info");
      await loadPubblieStatusAndData();
      await loadTimelineFeed();
    } catch (err) {
      showBanner(err.message, "error");
    }
  });
}

function updateOnboardingUI(forceVisible = false) {
  const card = $("#onboardingCard");
  if (!card) return;

  const hasMeta = state.metaConnected;
  const hasProfiles = state.automations.length > 0;
  const hasPubblie = Boolean(state.pubblieStatus?.configured && state.pubblieStatus?.connection?.ok);

  $("#obStepMeta")?.classList.toggle("done", hasMeta);
  if ($("#obBadgeMeta")) $("#obBadgeMeta").textContent = hasMeta ? "✓" : "1";
  if ($("#obTextMeta")) {
    $("#obTextMeta").textContent = hasMeta
      ? `Connesso come ${state.metaUserName || "Account Meta"}.`
      : "Autorizza Facebook e Instagram per leggere pagine e campagne.";
  }
  if ($("#obActionMeta")) $("#obActionMeta").textContent = hasMeta ? "Gestisci" : "Collega Meta";

  $("#obStepProfile")?.classList.toggle("done", hasProfiles);
  if ($("#obBadgeProfile")) $("#obBadgeProfile").textContent = hasProfiles ? "✓" : "2";
  if ($("#obTextProfile")) {
    $("#obTextProfile").textContent = hasProfiles
      ? `${state.automations.length} ${state.automations.length === 1 ? "profilo configurato" : "profili configurati"}.`
      : "Scegli con il wizard quale Pagina FB o Profilo IG sponsorizzare.";
  }

  $("#obStepPubblie")?.classList.toggle("done", hasPubblie);
  if ($("#obBadgePubblie")) $("#obBadgePubblie").textContent = hasPubblie ? "✓" : "3";
  if ($("#obTextPubblie")) {
    $("#obTextPubblie").textContent = hasPubblie
      ? `Collegato (${state.pubblieMappings.length} canali mappati).`
      : "Collega Pubblie.io per vedere e filtrare in anticipo i post programmati.";
  }

  let dismissed = false;
  try { dismissed = localStorage.getItem(ONBOARDING_DISMISSED_KEY) === "1"; } catch {}

  if (forceVisible) {
    card.hidden = false;
  } else if (dismissed) {
    card.hidden = true;
  } else {
    card.hidden = hasMeta && hasProfiles;
  }
}

// ============================================================================
// Boot & Platform Status
// ============================================================================
async function bootDashboardData() {
  const params = new URLSearchParams(window.location.search);
  if (params.get("login") === "ok") {
    showBanner("Connessione Facebook completata! Token Meta salvato per 60 giorni.", "success");
    window.history.replaceState({}, "", "/");
  } else if (params.get("login_error")) {
    showBanner(`Errore autenticazione Meta: ${params.get("login_error")}`, "error");
    window.history.replaceState({}, "", "/");
  }

  await Promise.all([
    loadStatusAndKPIs(),
    loadMetaConfig(),
    loadAutomations(),
    loadPubblieStatusAndData()
  ]);

  updateOnboardingUI();
  loadTimelineFeed();
  loadLogsAndHistory();
  startCountdownLoop();
}

async function loadStatusAndKPIs() {
  try {
    const status = await api("/api/status");

    const dbTypeEl = $("#kpiDbType");
    if (dbTypeEl) {
      dbTypeEl.textContent = status.dbType === "postgres" ? "PG Cloud" : (status.dbType === "sqlite" ? "SQLite" : "JSON");
    }

    const metaStatusEl = $("#kpiMetaStatus");
    const metaIndEl = $("#kpiMetaIndicator");
    const connMetaBadge = $("#connMetaBadge");
    const connMetaDesc = $("#connMetaDesc");

    state.metaConnected = Boolean(status.tokenHealth?.ok);
    state.metaUserName = status.tokenHealth?.user?.name || "";

    if (state.metaConnected) {
      if (metaStatusEl) metaStatusEl.textContent = state.metaUserName || "Connesso";
      if (metaIndEl) metaIndEl.className = "status-indicator ok";
      if (connMetaBadge) {
        connMetaBadge.className = "status-pill SUCCESS";
        connMetaBadge.textContent = "CONNESSO";
      }
      if (connMetaDesc) {
        connMetaDesc.textContent = `Connesso a Meta Graph API come ${state.metaUserName || "Utente Autorizzato"}.`;
      }
    } else {
      if (metaStatusEl) metaStatusEl.textContent = "Da collegare";
      if (metaIndEl) metaIndEl.className = "status-indicator err";
      if (connMetaBadge) {
        connMetaBadge.className = "status-pill ERROR";
        connMetaBadge.textContent = "NON CONNESSO";
      }
    }

    const sched = status.scheduler || status.nextCheck;
    if (sched) {
      state.nextCheckInfo = { ...sched, fetchedAt: Date.now() };
      renderCountdownUI();
    }
    updateOnboardingUI();
  } catch (err) {
    console.warn("Status load warning:", err.message);
  }
}

function startCountdownLoop() {
  if (state.countdownTimerId) clearInterval(state.countdownTimerId);
  state.countdownTimerId = setInterval(renderCountdownUI, 1000);
}

function renderCountdownUI() {
  const info = state.nextCheckInfo;
  const kpiVal = $("#kpiNextCheckTimer");
  const kpiSub = $("#kpiNextCheckSub");
  const kpiInd = $("#kpiNextCheckIndicator");

  if (!info) {
    if (kpiVal) kpiVal.textContent = "--:--:--";
    if (kpiSub) kpiSub.textContent = "Check 18:00:";
    if (kpiInd) kpiInd.className = "status-indicator";
    return;
  }

  if (info.isRunning) {
    if (kpiVal) kpiVal.textContent = "In corso...";
    if (kpiSub) kpiSub.textContent = "Check:";
    if (kpiInd) kpiInd.className = "status-indicator ok";
    return;
  }

  const elapsed = Date.now() - (info.fetchedAt || Date.now());
  const remaining = Math.max(0, (info.nextDueMs || 0) - elapsed);
  if (kpiVal) kpiVal.textContent = formatDurationHMS(remaining);
  if (kpiInd) kpiInd.className = info.hasActive ? "status-indicator ok" : "status-indicator";
  if (kpiSub) kpiSub.textContent = info.hasActive ? "Check 18:00 tra:" : "Alle 18:00 (pausa):";
}

// ============================================================================
// Meta Accounts, Campaigns, AdSets & Sources Helpers
// ============================================================================
async function loadMetaConfig() {
  try {
    const cfg = await api("/api/meta/config");
    state.allAdAccounts = cfg.adAccounts || [];
    state.hiddenAccounts = cfg.hiddenAccounts || [];
    recomputeVisibleAdAccounts();
    renderAccountsVisibilityList();
    populateAdAccountSelectors();
  } catch (err) {
    console.warn("Meta config error:", err.message);
  }
}

function recomputeVisibleAdAccounts() {
  const visible = state.allAdAccounts.filter((a) => !state.hiddenAccounts.includes(a.id));
  state.adAccounts = visible.length ? visible : [...state.allAdAccounts];
  const lbl = $("#visibleAccountsCountLabel");
  if (lbl) {
    lbl.textContent = `${state.adAccounts.length} su ${state.allAdAccounts.length}`;
  }
}

function renderAccountsVisibilityList() {
  const container = $("#accountsVisibilityList");
  if (!container) return;

  if (!state.allAdAccounts.length) {
    container.innerHTML = `<span class="form-hint">Nessun account pubblicitario caricato. Collega prima Meta Ads.</span>`;
    return;
  }

  container.innerHTML = state.allAdAccounts.map((acc) => {
    const isVisible = !state.hiddenAccounts.includes(acc.id);
    return `
      <label class="acc-vis-item">
        <input type="checkbox" class="js-acc-vis-chk" data-id="${escapeHtml(acc.id)}" ${isVisible ? "checked" : ""}>
        <span><strong>${escapeHtml(acc.name || acc.id)}</strong> <small class="mono" style="color: var(--text-muted);">(${escapeHtml(acc.id)})</small></span>
      </label>
    `;
  }).join("");

  container.querySelectorAll(".js-acc-vis-chk").forEach((chk) => {
    chk.addEventListener("change", async () => {
      const id = chk.dataset.id;
      const nextHidden = chk.checked
        ? state.hiddenAccounts.filter((x) => x !== id)
        : [...new Set([...state.hiddenAccounts, id])];

      state.hiddenAccounts = nextHidden;
      recomputeVisibleAdAccounts();
      populateAdAccountSelectors();

      try {
        await api("/api/settings/hidden-accounts", {
          method: "POST",
          body: JSON.stringify({ hiddenAccounts: nextHidden })
        });
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });
}

function populateAdAccountSelectors(extraIncludeId = null) {
  const list = [...state.adAccounts];
  if (extraIncludeId && !list.some((a) => a.id === extraIncludeId)) {
    const extra = state.allAdAccounts.find((a) => a.id === extraIncludeId);
    if (extra) list.unshift(extra);
  }

  const selects = [$("#autoAdAccount"), $("#manualAdAccount"), $("#mapMetaAdAccount"), $("#ptAdAccount")];
  selects.forEach((sel) => {
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = list.length
      ? list.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name || a.id)} (${escapeHtml(a.id)})</option>`).join("")
      : `<option value="">Collega prima Meta Ads...</option>`;
    if (current && list.some((a) => a.id === current)) {
      sel.value = current;
    }
  });

  if (list.length > 0) {
    const manualAcc = $("#manualAdAccount")?.value || list[0].id;
    const mapAcc = $("#mapMetaAdAccount")?.value || list[0].id;
    onManualAccountChange(manualAcc);
    onMapMetaAccountChange(mapAcc);
  }
}

async function fetchSourcesForAccount(accountId) {
  if (!accountId) return { facebookPages: [], instagramAccounts: [] };
  if (state.sourcesByAccount[accountId]) return state.sourcesByAccount[accountId];
  const data = await api(`/api/meta/sources?accountId=${encodeURIComponent(accountId)}`);
  state.sourcesByAccount[accountId] = data;
  return data;
}

async function fetchCampaignsForAccount(accountId) {
  if (!accountId) return [];
  if (state.campaignsByAccount[accountId]) return state.campaignsByAccount[accountId];
  const res = await api(`/api/meta/campaigns?accountId=${encodeURIComponent(accountId)}`);
  state.campaignsByAccount[accountId] = res.data || [];
  return state.campaignsByAccount[accountId];
}

async function fetchAdsetsForCampaign(accountId, campaignId, force = false) {
  if (!accountId || !campaignId) return [];
  const key = `${accountId}_${campaignId}`;
  if (!force && state.adsetsByCampaign[key]) return state.adsetsByCampaign[key];
  const res = await api(`/api/meta/adsets?accountId=${encodeURIComponent(accountId)}&campaignId=${encodeURIComponent(campaignId)}`);
  state.adsetsByCampaign[key] = res.data || [];
  return state.adsetsByCampaign[key];
}

async function fetchRulesForAccount(accountId) {
  if (!accountId) return [];
  if (state.rulesByAccount[accountId]) return state.rulesByAccount[accountId];
  const res = await api(`/api/meta/rules?accountId=${encodeURIComponent(accountId)}`);
  state.rulesByAccount[accountId] = res.data || [];
  return state.rulesByAccount[accountId];
}

// ============================================================================
// VIEW 1: Profili Monitorati (Simplified Cards)
// ============================================================================
async function loadAutomations() {
  try {
    const res = await api("/api/automations");
    state.automations = res.data || [];
    renderAutomations();
    updateAutomationKPIs();
    populateAutomationLinkSelect();
    updateOnboardingUI();
  } catch (err) {
    showBanner(`Errore caricamento profili: ${err.message}`, "error");
  }
}

function updateAutomationKPIs() {
  const total = state.automations.length;
  const active = state.automations.filter((a) => a.enabled).length;
  const paused = total - active;

  if ($("#badgeActiveCount")) $("#badgeActiveCount").textContent = String(active);
  if ($("#kpiActiveAutomations")) $("#kpiActiveAutomations").textContent = String(active);
  if ($("#kpiTotalAutomations")) $("#kpiTotalAutomations").textContent = `/ ${total}`;

  if ($("#autoCountAll")) $("#autoCountAll").textContent = String(total);
  if ($("#autoCountActive")) $("#autoCountActive").textContent = String(active);
  if ($("#autoCountPaused")) $("#autoCountPaused").textContent = String(paused);
}

function renderAutomations() {
  const container = $("#automationsGrid");
  if (!container) return;

  const query = ($("#autoSearchInput")?.value || "").toLowerCase().trim();
  const statusFilter = state.autoStatusFilter || "ALL";

  const filtered = state.automations.filter((a) => {
    if (statusFilter === "ACTIVE" && !a.enabled) return false;
    if (statusFilter === "PAUSED" && a.enabled) return false;
    if (query) {
      const hay = `${a.name} ${a.source_name} ${a.campaign_name} ${a.adset_name} ${a.reel_campaign_name || ""} ${a.reel_adset_name || ""} ${a.filter_keywords || ""}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    const isEmptyTotal = state.automations.length === 0;
    container.innerHTML = `
      <div class="empty-box">
        <h3>${isEmptyTotal ? "Nessun profilo configurato" : "Nessun profilo trovato per questo filtro"}</h3>
        <p>${isEmptyTotal
          ? "Configura un profilo Instagram o Facebook (o entrambi in 1 click) e smista automaticamente Foto/Caroselli e Video/Reel."
          : "Prova a cambiare filtro o parola cercata."
        }</p>
        ${isEmptyTotal ? `<button class="btn btn-primary btn-sm" id="emptyBoxStartWizardBtn" type="button">+ Nuova Automazione Profilo</button>` : ""}
      </div>
    `;
    $("#emptyBoxStartWizardBtn")?.addEventListener("click", () => openAutomationModal(null));
    return;
  }

  container.innerHTML = filtered.map((auto) => {
    const isFb = auto.platform === "Facebook";
    const statusDotClass = auto.last_run_status || "IDLE";
    const intervalNum = Number(auto.check_interval_hours || 24);
    const scheduleLabel = intervalNum === 24
      ? "Ogni giorno alle 18:00"
      : (intervalNum < 1 ? `Ogni ${Math.round(intervalNum * 60)} min` : `Ogni ${intervalNum}h`);
    const hasError = auto.last_run_status === "ERROR" && auto.last_run_message;
    const routingMode = String(auto.content_routing_mode || "SINGLE").toUpperCase();

    let routingBadgeHtml = "";
    if (routingMode === "SPLIT_BY_FORMAT") {
      routingBadgeHtml = `<span class="route-pill split" title="Smistamento attivo per tipologia post">SMISTAMENTO FORMATI</span>`;
    } else if (routingMode === "ONLY_PHOTO_CAROUSEL") {
      routingBadgeHtml = `<span class="route-pill photo" title="Sponsorizza solo Foto e Caroselli">SOLO FOTO/CAROSELLI</span>`;
    } else if (routingMode === "ONLY_VIDEO_REEL") {
      routingBadgeHtml = `<span class="route-pill reel" title="Sponsorizza solo Video e Reel">SOLO VIDEO/REEL</span>`;
    }

    let routeDisplayHtml = "";
    if (routingMode === "SPLIT_BY_FORMAT") {
      const reelCamp = auto.reel_campaign_name || auto.reel_campaign_id || auto.campaign_name || auto.campaign_id;
      const reelAdset = auto.reel_adset_name || auto.reel_adset_id || "-";
      routeDisplayHtml = `
        <div class="route-lines-stack">
          <div class="route-arrow-box" title="Foto e Caroselli: ${escapeHtml(auto.campaign_name || auto.campaign_id)} -> ${escapeHtml(auto.adset_name || auto.adset_id)}">
            <span class="route-format-chip photo">FOTO/CAROSELLI</span>
            <strong>${escapeHtml(auto.campaign_name || auto.campaign_id)}</strong>
            <span class="arrow-sep">&rarr;</span>
            <span>${escapeHtml(auto.adset_name || auto.adset_id)}</span>
          </div>
          <div class="route-arrow-box" title="Video e Reel: ${escapeHtml(reelCamp)} -> ${escapeHtml(reelAdset)}">
            <span class="route-format-chip reel">VIDEO/REEL</span>
            <strong>${escapeHtml(reelCamp)}</strong>
            <span class="arrow-sep">&rarr;</span>
            <span>${escapeHtml(reelAdset)}</span>
          </div>
        </div>
      `;
    } else if (routingMode === "ONLY_PHOTO_CAROUSEL" || routingMode === "ONLY_VIDEO_REEL") {
      const isOnlyReel = routingMode === "ONLY_VIDEO_REEL";
      routeDisplayHtml = `
        <div class="route-arrow-box" title="${escapeHtml(auto.campaign_name || auto.campaign_id)} -> ${escapeHtml(auto.adset_name || auto.adset_id)}">
          <span class="route-format-chip ${isOnlyReel ? "reel" : "photo"}">${isOnlyReel ? "VIDEO/REEL" : "FOTO/CAROSELLI"}</span>
          <strong>${escapeHtml(auto.campaign_name || auto.campaign_id)}</strong>
          <span class="arrow-sep">&rarr;</span>
          <span>${escapeHtml(auto.adset_name || auto.adset_id)}</span>
        </div>
      `;
    } else {
      routeDisplayHtml = `
        <div class="route-arrow-box" title="${escapeHtml(auto.campaign_name || auto.campaign_id)} -> ${escapeHtml(auto.adset_name || auto.adset_id)}">
          <strong>${escapeHtml(auto.campaign_name || auto.campaign_id)}</strong>
          <span class="arrow-sep">&rarr;</span>
          <span>${escapeHtml(auto.adset_name || auto.adset_id)}</span>
        </div>
      `;
    }

    return `
      <article class="profile-card ${auto.enabled ? "" : "paused"}" data-id="${escapeHtml(auto.id)}">
        <div class="profile-col-info">
          <div class="auto-row-badges">
            <span class="platform-tag ${isFb ? "fb" : "ig"}">${isFb ? "FACEBOOK" : "INSTAGRAM"}</span>
            <span class="badge-tag ${auto.enabled ? "" : "muted"}">${auto.enabled ? "ATTIVO" : "IN PAUSA"}</span>
            ${routingBadgeHtml}
            ${auto.filter_keywords ? `<span class="keyword-badge" title="Filtro attivo">${escapeHtml(auto.filter_keywords)}</span>` : ""}
          </div>
          <h3 class="auto-title" title="${escapeHtml(auto.name)}">${escapeHtml(auto.name)}</h3>
          <div class="auto-source-line" title="${escapeHtml(auto.source_name || auto.source_id)}">
            ${escapeHtml(auto.source_name || auto.source_id)}
          </div>
        </div>

        <div class="profile-col-route">
          ${routeDisplayHtml}
          <div class="profile-meta-sub">
            <span>${escapeHtml(scheduleLabel)}</span>
            <span>&middot;</span>
            <span title="${escapeHtml(auto.last_run_message || "")}">
              <span class="dot-status ${escapeHtml(statusDotClass)}"></span>
              Ultimo check: ${escapeHtml(formatDateTime(auto.last_checked_at))}
            </span>
          </div>
          ${hasError ? `<div class="profile-error-note">${escapeHtml(auto.last_run_message.slice(0, 140))}</div>` : ""}
        </div>

        <div class="profile-col-actions">
          <label class="toggle-switch" title="${auto.enabled ? "Metti in pausa" : "Attiva monitoraggio"}">
            <input type="checkbox" class="js-toggle-auto" aria-label="Attiva ${escapeHtml(auto.name)}" data-id="${escapeHtml(auto.id)}" ${auto.enabled ? "checked" : ""}>
            <span class="toggle-slider"></span>
          </label>
          <button class="btn btn-secondary btn-xs js-run-auto" data-id="${escapeHtml(auto.id)}" type="button" title="Controlla subito nuovi post">
            Controlla
          </button>
          <button class="btn btn-ghost btn-xs js-preview-auto" data-id="${escapeHtml(auto.id)}" type="button" title="Simula smistamento e verifica anti-duplicati senza creare inserzioni">
            Simula
          </button>
          <button class="btn btn-ghost btn-xs js-edit-auto" data-id="${escapeHtml(auto.id)}" type="button">
            Modifica
          </button>
          <button class="btn btn-ghost btn-xs js-dup-auto" data-id="${escapeHtml(auto.id)}" type="button" title="Duplica profilo">
            Duplica
          </button>
          <button class="btn btn-danger-ghost btn-xs js-delete-auto" data-id="${escapeHtml(auto.id)}" type="button" title="Elimina profilo">
            Elimina
          </button>
        </div>
      </article>
    `;
  }).join("");

  container.querySelectorAll(".js-toggle-auto").forEach((chk) => {
    chk.addEventListener("change", async (e) => {
      const id = e.target.dataset.id;
      const enabled = e.target.checked;
      try {
        await api(`/api/automations/${encodeURIComponent(id)}/toggle`, {
          method: "POST",
          body: JSON.stringify({ enabled })
        });
        showBanner(`Profilo ${enabled ? "attivato" : "messo in pausa"}.`, "success");
        await loadAutomations();
        await loadStatusAndKPIs();
      } catch (err) {
        e.target.checked = !enabled;
        showBanner(err.message, "error");
      }
    });
  });

  container.querySelectorAll(".js-run-auto").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const orig = btn.textContent;
      btn.disabled = true;
      btn.textContent = "Verifica...";
      try {
        const res = await api(`/api/automations/${encodeURIComponent(id)}/run`, { method: "POST" });
        const rep = res.report || {};
        showBanner(
          `Controllo completato: ${rep.postsFound || 0} post letti, ${rep.adsCreated || 0} nuove inserzioni create.`,
          rep.errorsCount > 0 ? "error" : "success"
        );
        await loadAutomations();
        await loadStatusAndKPIs();
      } catch (err) {
        showBanner(`Errore controllo: ${err.message}`, "error");
      } finally {
        btn.disabled = false;
        btn.textContent = orig;
      }
    });
  });

  container.querySelectorAll(".js-preview-auto").forEach((btn) => {
    btn.addEventListener("click", () => {
      const auto = state.automations.find((a) => a.id === btn.dataset.id);
      openAutomationPreviewModal({
        automationId: btn.dataset.id,
        title: auto ? `Simulazione: ${auto.name}` : "Simulazione Automazione"
      });
    });
  });

  container.querySelectorAll(".js-edit-auto").forEach((btn) => {
    btn.addEventListener("click", () => {
      const auto = state.automations.find((a) => a.id === btn.dataset.id);
      if (auto) openAutomationModal(auto);
    });
  });

  container.querySelectorAll(".js-dup-auto").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        const res = await api(`/api/automations/${encodeURIComponent(btn.dataset.id)}/duplicate`, { method: "POST" });
        showBanner("Profilo duplicato (in pausa). Puoi ora modificarlo e attivarlo.", "success");
        await loadAutomations();
        if (res.data) openAutomationModal(res.data);
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });

  container.querySelectorAll(".js-delete-auto").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      const auto = state.automations.find((a) => a.id === id);
      if (!confirm(`Vuoi eliminare il profilo "${auto?.name || id}"?`)) return;
      try {
        await api(`/api/automations/${encodeURIComponent(id)}`, { method: "DELETE" });
        showBanner("Profilo eliminato.", "success");
        await loadAutomations();
        await loadStatusAndKPIs();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });
}

// ============================================================================
// AUTOMAZIONE UNIFICATA: Creazione Semplificata, Smistamento Formati & Simulazione
// ============================================================================
function toLocalDatetimeInputValue(dateObj = new Date()) {
  const d = dateObj instanceof Date && !isNaN(dateObj.getTime()) ? dateObj : new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function isVideoOnlyGoal(goal = "") {
  const g = String(goal || "").toUpperCase().trim();
  return g === "THRUPLAY" || g === "TWO_SECOND_CONTINUOUS_VIDEO_VIEWS" || g === "VIDEO_VIEWS";
}

function formatAdsetGoalTag(goal = "") {
  const g = String(goal || "").toUpperCase().trim();
  if (!g) return "";
  if (isVideoOnlyGoal(g)) return "[SOLO VIDEO / THRUPLAY]";
  if (g === "POST_ENGAGEMENT" || g === "PAGE_LIKES" || g === "EVENT_RESPONSES") return "[INTERAZIONI POST]";
  if (g === "REACH" || g === "IMPRESSIONS" || g === "AD_RECALL_LIFT") return "[COPERTURA]";
  if (g === "LINK_CLICKS" || g === "LANDING_PAGE_VIEWS") return "[TRAFFICO / LINK]";
  if (g.includes("CONVERSION") || g.includes("LEAD") || g === "CONVERSATIONS") return "[CONVERSIONI / LEAD]";
  return `[${g}]`;
}

function formatsOverlapClient(modeA = "SINGLE", modeB = "SINGLE") {
  const getSet = (m) => {
    const norm = String(m || "SINGLE").toUpperCase();
    if (norm === "ONLY_PHOTO_CAROUSEL") return ["PHOTO_CAROUSEL"];
    if (norm === "ONLY_VIDEO_REEL") return ["VIDEO_REEL"];
    return ["PHOTO_CAROUSEL", "VIDEO_REEL"];
  };
  const setA = getSet(modeA);
  const setB = getSet(modeB);
  return setA.some((f) => setB.includes(f));
}

function showAutoWizardError(msg = "") {
  const box = $("#autoWizardError");
  if (!box) return;
  if (!msg) {
    box.hidden = true;
    box.textContent = "";
  } else {
    box.textContent = msg;
    box.hidden = false;
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

function updatePrimaryGoalWarning() {
  const warnBox = $("#autoPrimaryGoalWarning");
  if (!warnBox) return;
  const mode = ($("#autoRoutingMode")?.value || "SINGLE").toUpperCase();
  const goal = $("#autoAdset")?.selectedOptions?.[0]?.dataset?.goal || "";
  warnBox.hidden = !(mode !== "ONLY_VIDEO_REEL" && isVideoOnlyGoal(goal));
}

function checkDuplicateChannelInModal() {
  const alertBox = $("#autoDuplicateAlert");
  const alertText = $("#autoDuplicateAlertText");
  if (!alertBox || !alertText) return;

  const currentId = $("#autoId")?.value || "";
  const platform = $("#autoPlatform")?.value || "Instagram";
  const routingMode = $("#autoRoutingMode")?.value || "SINGLE";
  const primarySourceId = $("#autoSource")?.value || "";
  const dualFbSourceId = $("#autoSourceFb")?.value || "";

  const pairsToCheck = [];
  if (platform === "BOTH") {
    if (primarySourceId) pairsToCheck.push({ platform: "Instagram", sourceId: primarySourceId });
    if (dualFbSourceId) pairsToCheck.push({ platform: "Facebook", sourceId: dualFbSourceId });
  } else if (primarySourceId) {
    pairsToCheck.push({ platform, sourceId: primarySourceId });
  }

  let conflict = null;
  for (const pair of pairsToCheck) {
    conflict = state.automations.find((a) => {
      if (!a.enabled) return false;
      if (currentId && a.id === currentId) return false;
      if (String(a.platform || "").toLowerCase() !== pair.platform.toLowerCase()) return false;
      if (String(a.source_id || "").trim() !== String(pair.sourceId).trim()) return false;
      return formatsOverlapClient(a.content_routing_mode || "SINGLE", routingMode);
    });
    if (conflict) break;
  }

  state.conflictingAuto = conflict || null;
  if (conflict) {
    alertText.innerHTML = `<strong>Anti-Duplicati:</strong> esiste gia il profilo attivo <strong>"${escapeHtml(conflict.name)}"</strong> per questo canale. Per non creare inserzioni doppie, modificalo direttamente (es. attivando lo Smistamento per Tipologia) oppure mettilo prima in pausa.`;
    alertBox.hidden = false;
  } else {
    alertText.textContent = "";
    alertBox.hidden = true;
  }
}

function autoMatchDualFbPage() {
  const platform = $("#autoPlatform")?.value || "Instagram";
  if (platform !== "BOTH") return;

  const igOpt = $("#autoSource")?.selectedOptions?.[0];
  const fbSel = $("#autoSourceFb");
  if (!igOpt || !fbSel || !fbSel.options.length) return;

  const linkedPageId = igOpt.dataset.pageId || "";
  if (linkedPageId && Array.from(fbSel.options).some((o) => o.value === linkedPageId)) {
    fbSel.value = linkedPageId;
    return;
  }

  const cleanIg = igOpt.textContent.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (cleanIg.length >= 4) {
    const matched = Array.from(fbSel.options).find((o) => {
      const cleanFb = o.textContent.toLowerCase().replace(/[^a-z0-9]/g, "");
      return cleanFb && (cleanFb.includes(cleanIg) || cleanIg.includes(cleanFb));
    });
    if (matched) fbSel.value = matched.value;
  }
}

function autoSuggestProfileName() {
  if (state.autoWizIsEditing || state.autoNameManuallyEdited) return;
  const platform = $("#autoPlatform")?.value || "Instagram";
  const sourceOpt = $("#autoSource")?.selectedOptions?.[0];
  const sourceLabel = sourceOpt?.value ? sourceOpt.textContent.trim() : "";
  if (!sourceLabel || !$("#autoName")) return;

  if (platform === "BOTH") {
    $("#autoName").value = sourceLabel.replace(/\s*\(@[^)]+\)\s*$/, "").trim() || sourceLabel;
  } else {
    $("#autoName").value = `${sourceLabel} — ${platform}`;
  }
}

function setAutoPlatformChoice(platform) {
  const sel = $("#autoPlatform");
  if (sel) sel.value = platform;
  $$("#autoPlatformCards .choice-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.platform === platform);
  });

  const singleLbl = $("#autoSingleSourceLabel");
  if (singleLbl) {
    singleLbl.innerHTML = platform === "Facebook"
      ? `Pagina Facebook <span class="req">*</span>`
      : `Profilo Instagram <span class="req">*</span>`;
  }

  const dualGroup = $("#autoDualFbSourceGroup");
  if (dualGroup) dualGroup.hidden = platform !== "BOTH";
}

function setAutoRoutingMode(mode) {
  const validModes = ["SINGLE", "SPLIT_BY_FORMAT", "ONLY_PHOTO_CAROUSEL", "ONLY_VIDEO_REEL"];
  const norm = validModes.includes(String(mode || "").toUpperCase())
    ? String(mode).toUpperCase()
    : "SINGLE";

  const inp = $("#autoRoutingMode");
  if (inp) inp.value = norm;

  $$("#autoRoutingModeCards .choice-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.routing === norm);
  });

  const primaryTitle = $("#autoPrimaryRouteTitle");
  if (primaryTitle) {
    if (norm === "SPLIT_BY_FORMAT") {
      primaryTitle.textContent = "📷 Destinazione Foto e Caroselli";
    } else if (norm === "ONLY_PHOTO_CAROUSEL") {
      primaryTitle.textContent = "📷 Destinazione Foto e Caroselli (Video e Reel saltati)";
    } else if (norm === "ONLY_VIDEO_REEL") {
      primaryTitle.textContent = "🎬 Destinazione Video e Reel (Foto e Caroselli saltati)";
    } else {
      primaryTitle.textContent = "Destinazione Campagna e Gruppo di Inserzioni (Tutti i formati)";
    }
  }

  const reelBox = $("#autoReelRouteBox");
  if (reelBox) reelBox.hidden = norm !== "SPLIT_BY_FORMAT";

  updatePrimaryGoalWarning();
  updateAutoCampaignObjectiveHint();
  checkDuplicateChannelInModal();
  updateAutoWizardSummary();
}

function setAutoFilterMode(mode) {
  state.autoFilterMode = mode;
  $$("#autoFilterModeCards .choice-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.filterMode === mode);
  });
  const kwBox = $("#autoKeywordsBox");
  if (kwBox) kwBox.hidden = mode !== "KEYWORDS";
}

function updateAutoCampaignObjectiveHint() {
  const accId = $("#autoAdAccount")?.value || "";
  const campId = $("#autoCampaign")?.value || "";
  const routingMode = ($("#autoRoutingMode")?.value || "SINGLE").toUpperCase();
  const reelCampId = $("#autoReelCampaign")?.value || "";
  const campaigns = state.campaignsByAccount[accId] || [];

  const camp = campaigns.find((c) => c.id === campId);
  const reelCamp = routingMode === "SPLIT_BY_FORMAT" ? campaigns.find((c) => c.id === reelCampId) : null;
  const needsCta = (camp ? requiresCtaByObjective(camp.objective) : false) ||
    (reelCamp ? requiresCtaByObjective(reelCamp.objective) : false);

  const hasExistingLink = Boolean(($("#autoCtaLink")?.value || "").trim());
  const box = $("#autoSmartCtaBox");
  const notice = $("#autoObjectiveNotice");

  if (box) {
    box.classList.toggle("highlight-required", needsCta);
    box.hidden = !(needsCta || hasExistingLink || state.manualCtaExpanded);
  }
  if (notice) notice.hidden = !needsCta;
}

function updateAutoWizardSummary() {
  const box = $("#autoWizardSummary");
  if (!box) return;

  const platform = $("#autoPlatform")?.value || "Instagram";
  const sourceText = $("#autoSource")?.selectedOptions?.[0]?.textContent || "-";
  const fbText = $("#autoSourceFb")?.selectedOptions?.[0]?.textContent || "-";
  const routingMode = ($("#autoRoutingMode")?.value || "SINGLE").toUpperCase();

  const campOpt = $("#autoCampaign")?.selectedOptions?.[0];
  const campText = campOpt?.dataset?.rawName || campOpt?.textContent || "-";
  const adsetOpt = $("#autoAdset")?.selectedOptions?.[0];
  const adsetText = adsetOpt?.dataset?.rawName || adsetOpt?.textContent || "-";

  const reelCampOpt = $("#autoReelCampaign")?.selectedOptions?.[0];
  const reelCampText = reelCampOpt?.dataset?.rawName || reelCampOpt?.textContent || "-";
  const reelAdsetOpt = $("#autoReelAdset")?.selectedOptions?.[0];
  const reelAdsetText = reelAdsetOpt?.dataset?.rawName || reelAdsetOpt?.textContent || "-";

  const intervalText = $("#autoInterval")?.selectedOptions?.[0]?.textContent || "Ogni giorno alle ore 18:00";
  const startVal = $("#autoStartTime")?.value;
  const startLabel = startVal ? formatDateTime(new Date(startVal).toISOString()) : "Da adesso";
  const kw = state.autoFilterMode === "KEYWORDS" ? ($("#autoKeywords")?.value || "").trim() : "";

  const channelSummary = platform === "BOTH"
    ? `Instagram (${sourceText}) + Facebook (${fbText})`
    : `${platform} · ${sourceText}`;

  let routeRowsHtml = "";
  if (routingMode === "SPLIT_BY_FORMAT") {
    routeRowsHtml = `
      <div class="wizard-summary-row"><span>📷 Foto e Caroselli:</span> <strong>${escapeHtml(campText)} &rarr; ${escapeHtml(adsetText)}</strong></div>
      <div class="wizard-summary-row"><span>🎬 Video e Reel:</span> <strong>${escapeHtml(reelCampText)} &rarr; ${escapeHtml(reelAdsetText)}</strong></div>
    `;
  } else if (routingMode === "ONLY_PHOTO_CAROUSEL") {
    routeRowsHtml = `<div class="wizard-summary-row"><span>📷 Solo Foto/Caroselli:</span> <strong>${escapeHtml(campText)} &rarr; ${escapeHtml(adsetText)} (Reel ignorati)</strong></div>`;
  } else if (routingMode === "ONLY_VIDEO_REEL") {
    routeRowsHtml = `<div class="wizard-summary-row"><span>🎬 Solo Video/Reel:</span> <strong>${escapeHtml(campText)} &rarr; ${escapeHtml(adsetText)} (Foto ignorate)</strong></div>`;
  } else {
    routeRowsHtml = `<div class="wizard-summary-row"><span>Destinazione Unica:</span> <strong>${escapeHtml(campText)} &rarr; ${escapeHtml(adsetText)}</strong></div>`;
  }

  box.innerHTML = `
    <div style="font-weight: 800; color: var(--neon); margin-bottom: 4px;">Riepilogo Automazione e Anti-Duplicati</div>
    <div class="wizard-summary-row"><span>Canale monitorato:</span> <strong>${escapeHtml(channelSummary)}</strong></div>
    ${routeRowsHtml}
    <div class="wizard-summary-row"><span>Filtro contenuti:</span> <strong>${kw ? `Solo post con: ${escapeHtml(kw)}` : "Tutti i nuovi post (Storie 24h escluse)"}</strong></div>
    <div class="wizard-summary-row"><span>Anti-duplicati &amp; avvio:</span> <strong>Post usciti dopo ${escapeHtml(startLabel)} &middot; ${escapeHtml(intervalText)}</strong></div>
  `;
}

function buildAndValidateAutomationPayload({ forPreview = false } = {}) {
  showAutoWizardError("");

  const id = $("#autoId")?.value || "";
  const accountId = $("#autoAdAccount")?.value || "";
  const accountObj = state.allAdAccounts.find((a) => a.id === accountId);
  const platform = $("#autoPlatform")?.value || "Instagram";
  const routingMode = ($("#autoRoutingMode")?.value || "SINGLE").toUpperCase();
  const baseName = ($("#autoName")?.value || "").trim();

  const sourceId = $("#autoSource")?.value || "";
  const sourceOpt = $("#autoSource")?.selectedOptions?.[0];
  const sourceName = sourceOpt ? sourceOpt.textContent.trim() : sourceId;
  const pageId = sourceOpt?.dataset?.pageId || (platform === "Facebook" ? sourceId : "");

  const fbSourceId = $("#autoSourceFb")?.value || "";
  const fbSourceOpt = $("#autoSourceFb")?.selectedOptions?.[0];
  const fbSourceName = fbSourceOpt ? fbSourceOpt.textContent.trim() : fbSourceId;

  if (!accountId) {
    showAutoWizardError("Seleziona un Account Pubblicitario Meta. Se non ne vedi, collega prima Meta Ads nella scheda Connessioni.");
    return null;
  }
  if (!sourceId) {
    showAutoWizardError("Seleziona il profilo Instagram o la Pagina Facebook da monitorare.");
    return null;
  }
  if (platform === "BOTH" && !fbSourceId) {
    showAutoWizardError("Seleziona anche la Pagina Facebook abbinata (oppure scegli 'Solo Instagram').");
    return null;
  }
  if (!forPreview && !baseName) {
    showAutoWizardError("Inserisci un nome identificativo per il profilo.");
    $("#autoName")?.focus();
    return null;
  }

  const campaignId = $("#autoCampaign")?.value || "";
  const campOpt = $("#autoCampaign")?.selectedOptions?.[0];
  const campaignName = campOpt?.dataset?.rawName || campOpt?.textContent || campaignId;
  const adsetId = $("#autoAdset")?.value || "";
  const adsetOpt = $("#autoAdset")?.selectedOptions?.[0];
  const adsetName = adsetOpt?.dataset?.rawName || adsetOpt?.textContent || adsetId;

  if (!campaignId || !adsetId) {
    showAutoWizardError("Seleziona Campagna e Gruppo di Inserzioni (AdSet) di destinazione.");
    return null;
  }

  const reelCampaignId = routingMode === "SPLIT_BY_FORMAT" ? ($("#autoReelCampaign")?.value || "") : "";
  const reelCampOpt = $("#autoReelCampaign")?.selectedOptions?.[0];
  const reelCampaignName = routingMode === "SPLIT_BY_FORMAT"
    ? (reelCampOpt?.dataset?.rawName || reelCampOpt?.textContent || reelCampaignId)
    : "";
  const reelAdsetId = routingMode === "SPLIT_BY_FORMAT" ? ($("#autoReelAdset")?.value || "") : "";
  const reelAdsetOpt = $("#autoReelAdset")?.selectedOptions?.[0];
  const reelAdsetName = routingMode === "SPLIT_BY_FORMAT"
    ? (reelAdsetOpt?.dataset?.rawName || reelAdsetOpt?.textContent || reelAdsetId)
    : "";

  if (routingMode === "SPLIT_BY_FORMAT") {
    if (!reelCampaignId || !reelAdsetId) {
      showAutoWizardError("Hai scelto 'Smista per Tipologia': seleziona anche Campagna e Gruppo di Inserzioni dedicati a Video e Reel.");
      return null;
    }
    if (reelAdsetId === adsetId) {
      showAutoWizardError("Per lo Smistamento per Tipologia scegli due Gruppi di Inserzioni diversi (uno per Foto/Caroselli e uno per Video/Reel), oppure usa 'Tutti nello stesso AdSet'.");
      return null;
    }
  }

  const campaigns = state.campaignsByAccount[accountId] || [];
  const campObj = campaigns.find((c) => c.id === campaignId);
  const reelCampObj = routingMode === "SPLIT_BY_FORMAT" ? campaigns.find((c) => c.id === reelCampaignId) : null;
  const ctaLink = ($("#autoCtaLink")?.value || "").trim();
  const ctaType = $("#autoCtaType")?.value || "LEARN_MORE";

  if (!forPreview && ((campObj && requiresCtaByObjective(campObj.objective)) || (reelCampObj && requiresCtaByObjective(reelCampObj.objective))) && !ctaLink) {
    state.manualCtaExpanded = true;
    updateAutoCampaignObjectiveHint();
    showAutoWizardError("La campagna scelta ha obiettivo Traffico/Conversioni: inserisci l'URL Sito Web (CTA) per evitare errori Meta (#1443128).");
    $("#autoCtaLink")?.focus();
    return null;
  }

  const ruleId = $("#autoRule")?.value || "";
  const ruleName = ruleId ? ($("#autoRule")?.selectedOptions?.[0]?.textContent || "") : "";
  const startLocal = $("#autoStartTime")?.value;
  const startTimeIso = startLocal ? new Date(startLocal).toISOString() : new Date().toISOString();
  const filterKeywords = state.autoFilterMode === "KEYWORDS" ? ($("#autoKeywords")?.value || "").trim() : "";

  const payload = {
    name: baseName || `${sourceName} — ${platform === "BOTH" ? "Instagram" : platform}`,
    platform: platform === "BOTH" ? "Instagram" : platform,
    source_id: sourceId,
    source_name: sourceName,
    page_id: pageId,
    ad_account_id: accountId,
    ad_account_name: accountObj?.name || accountId,
    content_routing_mode: routingMode,
    campaign_id: campaignId,
    campaign_name: campaignName,
    adset_id: adsetId,
    adset_name: adsetName,
    reel_campaign_id: reelCampaignId,
    reel_campaign_name: reelCampaignName,
    reel_adset_id: reelAdsetId,
    reel_adset_name: reelAdsetName,
    reel_cta_link: ctaLink,
    reel_cta_type: ctaType,
    rule_id: ruleId || "",
    rule_name: ruleName,
    filter_keywords: filterKeywords,
    exclude_keywords: ($("#autoExcludeKeywords")?.value || "").trim(),
    ad_name_pattern: ($("#autoNamePattern")?.value || "ADV - {platform} - {type} - {post}").trim(),
    check_interval_hours: Number($("#autoInterval")?.value || 24),
    ad_status: $("#autoAdStatus")?.value || "ACTIVE",
    adset_full_strategy: $("#autoAdsetFullStrategy")?.value || "ROTATE_OLDEST",
    adset_clone_source_id: $("#autoCloneSourceAdset")?.value || "",
    adset_clone_name_pattern: ($("#autoCloneNamePattern")?.value || "{adset} - Auto {date}").trim(),
    cta_link: ctaLink,
    cta_type: ctaType,
    start_time: startTimeIso,
    enabled: Boolean($("#autoEnabled")?.checked)
  };

  if (!id && !forPreview && platform === "BOTH") {
    const cleanRoot = baseName
      .replace(/\s*[—-]\s*(Instagram|Facebook)\s*$/i, "")
      .trim() || sourceName;
    payload.channels = [
      {
        name: `${cleanRoot} — Instagram`,
        platform: "Instagram",
        source_id: sourceId,
        source_name: sourceName,
        page_id: pageId || fbSourceId
      },
      {
        name: `${cleanRoot} — Facebook`,
        platform: "Facebook",
        source_id: fbSourceId,
        source_name: fbSourceName,
        page_id: fbSourceId
      }
    ];
  }

  return { id, platform, payload };
}

async function cloneAdsetInline({ isReel = false } = {}) {
  const accountId = $("#autoAdAccount")?.value;
  const campaignId = isReel ? $("#autoReelCampaign")?.value : $("#autoCampaign")?.value;
  const adsetSel = isReel ? $("#autoReelAdset") : $("#autoAdset");
  const adsetId = adsetSel?.value;
  const adsetOpt = adsetSel?.selectedOptions?.[0];

  if (!accountId || !campaignId || !adsetId) {
    showAutoWizardError("Seleziona prima un Gruppo di Inserzioni da duplicare.");
    return;
  }

  const baseName = (adsetOpt?.dataset?.rawName || adsetOpt?.textContent || "AdSet").trim();
  const suffix = isReel ? "Reel AutoSponsor" : "Post/Caroselli AutoSponsor";
  const suggested = `${baseName} - ${suffix}`;
  const newName = prompt("Nome del nuovo Gruppo di Inserzioni duplicato (verra creato ATTIVO su Meta):", suggested);
  if (newName === null) return;

  const btn = isReel ? $("#autoCloneReelAdsetInlineBtn") : $("#autoCloneAdsetInlineBtn");
  const origText = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Duplicazione in corso...";
  }

  try {
    const res = await api("/api/meta/adsets/clone", {
      method: "POST",
      body: JSON.stringify({ accountId, adsetId, newName: newName.trim() })
    });
    await fetchAdsetsForCampaign(accountId, campaignId, true);
    if (isReel) {
      await onAutoModalReelCampaignChange(accountId, campaignId, res.data?.id);
    } else {
      await onAutoModalCampaignChange(accountId, campaignId, res.data?.id);
    }
    if ($("#autoCampaign")?.value === $("#autoReelCampaign")?.value) {
      if (isReel) {
        await onAutoModalCampaignChange(accountId, campaignId, $("#autoAdset")?.value);
      } else {
        await onAutoModalReelCampaignChange(accountId, campaignId, $("#autoReelAdset")?.value);
      }
    }
    showBanner(`Nuovo Gruppo Inserzioni "${res.data?.name}" creato e selezionato!`, "success");
  } catch (err) {
    showAutoWizardError(`Impossibile duplicare AdSet: ${err.message}`);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

async function openAutomationPreviewModal({ automationId = "", draftPayload = null, title = "Anteprima Smistamento e Anti-Duplicati" } = {}) {
  const modal = $("#previewModal");
  const titleEl = $("#previewModalTitle");
  const summaryEl = $("#previewModalSummary");
  const tbody = $("#previewModalBody");
  if (!modal || !summaryEl || !tbody) return;

  if (titleEl) titleEl.textContent = title;
  summaryEl.innerHTML = `<div style="color: var(--text-secondary);">Lettura post recenti e verifica anti-duplicati su DB + AdSet Meta in corso...</div>`;
  tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color: var(--text-muted); padding: 22px;">Simulazione in corso (nessuna inserzione verra creata)...</td></tr>`;
  modal.hidden = false;

  try {
    const res = automationId
      ? await api(`/api/automations/${encodeURIComponent(automationId)}/preview`, { method: "POST" })
      : await api("/api/automations/preview", { method: "POST", body: JSON.stringify(draftPayload || {}) });

    const preview = res.preview || {};
    const items = preview.items || [];

    summaryEl.innerHTML = `
      <div style="font-weight: 800; color: var(--neon); margin-bottom: 6px;">Esito Simulazione (Zero inserzioni create)</div>
      <div class="wizard-summary-row"><span>Post standard letti dal canale:</span> <strong>${escapeHtml(preview.postsFetched ?? 0)}</strong></div>
      <div class="wizard-summary-row"><span>Verrebbero sponsorizzati ora:</span> <strong style="color: var(--neon);">${escapeHtml(preview.wouldSponsorCount ?? 0)}</strong></div>
      <div class="wizard-summary-row"><span>Bloccati da Anti-Duplicati (DB o gia nell'AdSet Meta):</span> <strong>${escapeHtml(preview.alreadySponsoredCount ?? 0)}</strong></div>
      <div class="wizard-summary-row"><span>Saltati (usciti prima della data avvio o altro formato):</span> <strong>${escapeHtml(preview.skippedCount ?? 0)}</strong></div>
    `;

    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color: var(--text-muted); padding: 22px;">Nessun post recente trovato su questo canale (le Storie 24h vengono automaticamente ignorate).</td></tr>`;
      return;
    }

    tbody.innerHTML = items.map((item) => {
      const isReel = item.postFormat === "VIDEO_REEL";
      const chipClass = isReel ? "reel" : "photo";
      const snippet = escapeHtml(item.message || "(Post senza testo)");
      const linkHtml = item.permalink
        ? `<a href="${escapeHtml(item.permalink)}" target="_blank" rel="noopener" style="font-size:0.74rem; color: var(--neon); display:inline-block; margin-top:2px;">Apri post &nearr;</a>`
        : "";

      let outcomeHtml = "";
      if (item.wouldSponsor) {
        outcomeHtml = `
          <span class="status-pill SUCCESS">VERRA SPONSORIZZATO</span>
          <div style="font-size: 0.77rem; margin-top: 4px; color: var(--text-primary);">
            <strong>${escapeHtml(item.targetCampaignName || "-")}</strong> &rarr; ${escapeHtml(item.targetAdsetName || "-")}
          </div>
        `;
      } else if (item.decision === "ALREADY_SPONSORED") {
        outcomeHtml = `
          <span class="badge-tag muted">ANTI-DUPLICATO</span>
          <div style="font-size: 0.75rem; margin-top: 4px; color: var(--text-muted);">${escapeHtml(item.reason || "Gia sponsorizzato")}</div>
        `;
      } else {
        outcomeHtml = `
          <span class="badge-tag muted">SALTATO</span>
          <div style="font-size: 0.75rem; margin-top: 4px; color: var(--text-muted);">${escapeHtml(item.reason || "Non idoneo")}</div>
        `;
      }

      return `
        <tr>
          <td style="white-space: nowrap;">${escapeHtml(formatDateTime(item.createdTime))}</td>
          <td><span class="route-format-chip ${chipClass}">${escapeHtml(item.postFormatLabel || (isReel ? "VIDEO / REEL" : "FOTO / CAROSELLO"))}</span></td>
          <td style="max-width: 280px;">
            <div style="font-size: 0.81rem; color: var(--text-primary);">${snippet}</div>
            ${linkHtml}
          </td>
          <td>${outcomeHtml}</td>
        </tr>
      `;
    }).join("");
  } catch (err) {
    summaryEl.innerHTML = `<div style="color: var(--danger); font-weight: 700;">Impossibile completare la simulazione: ${escapeHtml(err.message)}</div>`;
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color: var(--text-muted); padding: 18px;">Verifica la connessione Meta Ads e riprova.</td></tr>`;
  }
}

function closePreviewModal() {
  const modal = $("#previewModal");
  if (modal) modal.hidden = true;
}

function bindAutomationModal() {
  $("#openNewAutoModalBtn")?.addEventListener("click", () => openAutomationModal(null));
  $("#emptyStateNewBtn")?.addEventListener("click", () => openAutomationModal(null));
  $("#closeAutoModalBtn")?.addEventListener("click", closeAutomationModal);
  $("#cancelAutoModalBtn")?.addEventListener("click", closeAutomationModal);

  $("#closePreviewModalBtn")?.addEventListener("click", closePreviewModal);
  $("#donePreviewModalBtn")?.addEventListener("click", closePreviewModal);

  $$("#autoStatusPills .pill-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.autoStatusFilter = btn.dataset.status || "ALL";
      $$("#autoStatusPills .pill-tab").forEach((b) => b.classList.toggle("active", b === btn));
      renderAutomations();
    });
  });

  $("#autoSearchInput")?.addEventListener("input", renderAutomations);

  $$("#autoPlatformCards .choice-card").forEach((card) => {
    card.addEventListener("click", async () => {
      setAutoPlatformChoice(card.dataset.platform);
      await populateAutoModalSources($("#autoAdAccount")?.value);
      autoSuggestProfileName();
      updateAutoWizardSummary();
    });
  });

  $$("#autoRoutingModeCards .choice-card").forEach((card) => {
    card.addEventListener("click", () => {
      setAutoRoutingMode(card.dataset.routing);
    });
  });

  $$("#autoFilterModeCards .choice-card").forEach((card) => {
    card.addEventListener("click", () => {
      setAutoFilterMode(card.dataset.filterMode);
      if (card.dataset.filterMode === "KEYWORDS") {
        $("#autoKeywords")?.focus();
      }
      updateAutoWizardSummary();
    });
  });

  $("#autoName")?.addEventListener("input", () => {
    state.autoNameManuallyEdited = Boolean(($("#autoName")?.value || "").trim());
  });

  $("#autoSource")?.addEventListener("change", () => {
    autoMatchDualFbPage();
    autoSuggestProfileName();
    checkDuplicateChannelInModal();
    updateAutoWizardSummary();
  });

  $("#autoSourceFb")?.addEventListener("change", () => {
    checkDuplicateChannelInModal();
    updateAutoWizardSummary();
  });

  $("#autoEditExistingConflictBtn")?.addEventListener("click", () => {
    if (state.conflictingAuto) {
      openAutomationModal(state.conflictingAuto);
    }
  });

  $("#autoAdAccount")?.addEventListener("change", (e) => onAutoModalAccountChange(e.target.value));

  $("#autoCampaign")?.addEventListener("change", (e) => {
    updateAutoCampaignObjectiveHint();
    onAutoModalCampaignChange($("#autoAdAccount")?.value, e.target.value);
  });

  $("#autoAdset")?.addEventListener("change", () => {
    updatePrimaryGoalWarning();
    updateAutoWizardSummary();
  });

  $("#autoReelCampaign")?.addEventListener("change", (e) => {
    updateAutoCampaignObjectiveHint();
    onAutoModalReelCampaignChange($("#autoAdAccount")?.value, e.target.value);
  });

  $("#autoReelAdset")?.addEventListener("change", () => {
    updateAutoWizardSummary();
  });

  $("#autoCloneAdsetInlineBtn")?.addEventListener("click", () => cloneAdsetInline({ isReel: false }));
  $("#autoCloneReelAdsetInlineBtn")?.addEventListener("click", () => cloneAdsetInline({ isReel: true }));

  $("#autoStartNowBtn")?.addEventListener("click", () => {
    if ($("#autoStartTime")) {
      $("#autoStartTime").value = toLocalDatetimeInputValue(new Date());
      updateAutoWizardSummary();
    }
  });

  $("#autoStartTodayBtn")?.addEventListener("click", () => {
    if ($("#autoStartTime")) {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      $("#autoStartTime").value = toLocalDatetimeInputValue(todayStart);
      updateAutoWizardSummary();
    }
  });

  $("#autoToggleCtaManualBtn")?.addEventListener("click", () => {
    state.manualCtaExpanded = !state.manualCtaExpanded;
    updateAutoCampaignObjectiveHint();
    if (state.manualCtaExpanded) $("#autoCtaLink")?.focus();
  });

  $("#autoAdsetFullStrategy")?.addEventListener("change", (e) => {
    const val = e.target.value;
    const row = $("#autoCloneOptionsRow");
    if (row) row.hidden = !(val === "CLONE_EXISTING_ADSET" || val === "CREATE_NEW_ADSET");
  });

  ["#autoKeywords", "#autoInterval", "#autoAdStatus", "#autoStartTime"].forEach((sel) => {
    $(sel)?.addEventListener("input", updateAutoWizardSummary);
    $(sel)?.addEventListener("change", updateAutoWizardSummary);
  });

  $("#autoPreviewDraftBtn")?.addEventListener("click", async () => {
    const built = buildAndValidateAutomationPayload({ forPreview: true });
    if (!built) return;
    const labelSuffix = built.platform === "BOTH" ? " (Anteprima Canale Instagram)" : "";
    await openAutomationPreviewModal({
      draftPayload: built.payload,
      title: `Simulazione: ${built.payload.name}${labelSuffix}`
    });
  });

  $("#globalRunBtn")?.addEventListener("click", async () => {
    const btn = $("#globalRunBtn");
    const spinner = $("#globalRunSpinner");
    const text = $("#globalRunText");
    if (btn) btn.disabled = true;
    if (spinner) spinner.hidden = false;
    if (text) text.textContent = "Controllo...";

    try {
      const res = await api("/api/automations/run-all", { method: "POST" });
      showBanner(
        `Controllo completato su ${res.result?.executedCount || 0} profili attivi.`,
        "success"
      );
      await loadAutomations();
      await loadStatusAndKPIs();
    } catch (err) {
      showBanner(`Errore controllo globale: ${err.message}`, "error");
    } finally {
      if (btn) btn.disabled = false;
      if (spinner) spinner.hidden = true;
      if (text) text.textContent = "Controlla Tutti Ora";
    }
  });

  $("#automationForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const built = buildAndValidateAutomationPayload({ forPreview: false });
    if (!built) return;

    const saveBtn = $("#saveAutoBtn");
    const spinner = $("#saveAutoSpinner");
    if (saveBtn) saveBtn.disabled = true;
    if (spinner) spinner.hidden = false;

    try {
      const { id, platform, payload } = built;

      if (id) {
        await api(`/api/automations/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify(payload)
        });
        showBanner("Automazione aggiornata con successo!", "success");
      } else {
        const res = await api("/api/automations", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        const count = Array.isArray(res.createdList) ? res.createdList.length : 1;
        showBanner(
          platform === "BOTH" && count > 1
            ? "Profili Instagram e Facebook creati e attivati con controllo anti-duplicati!"
            : "Nuova automazione configurata e attiva!",
          "success"
        );
      }

      closeAutomationModal();
      await loadAutomations();
      await loadStatusAndKPIs();
    } catch (err) {
      showAutoWizardError(err.message);
    } finally {
      if (saveBtn) saveBtn.disabled = false;
      if (spinner) spinner.hidden = true;
    }
  });
}

async function openAutomationModal(auto = null) {
  const modal = $("#automationModal");
  if (!modal) return;

  populateAdAccountSelectors(auto?.ad_account_id || null);

  state.autoWizIsEditing = Boolean(auto);
  state.autoNameManuallyEdited = Boolean(auto?.name);
  state.manualCtaExpanded = Boolean((auto?.cta_link || "").trim());
  state.conflictingAuto = null;
  showAutoWizardError("");

  const bothCard = $("#autoBothPlatformCard");
  if (bothCard) bothCard.hidden = Boolean(auto);

  $("#modalTitle").textContent = auto ? `Modifica Automazione: ${auto.name}` : "Nuova Automazione Profilo";
  $("#saveAutoBtnLabel").textContent = auto ? "Salva Modifiche" : "Salva e Attiva Automazione";

  $("#autoId").value = auto?.id || "";
  $("#autoName").value = auto?.name || "";
  setAutoPlatformChoice(auto?.platform || "Instagram");

  const defaultRouting = auto ? (auto.content_routing_mode || "SINGLE") : "SPLIT_BY_FORMAT";
  setAutoRoutingMode(defaultRouting);

  const existingKw = (auto?.filter_keywords || "").trim();
  $("#autoKeywords").value = existingKw;
  setAutoFilterMode(existingKw ? "KEYWORDS" : "ALL");

  $("#autoExcludeKeywords").value = auto?.exclude_keywords || "";
  $("#autoInterval").value = String(auto?.check_interval_hours || 24);
  $("#autoAdStatus").value = auto?.ad_status || "ACTIVE";
  $("#autoNamePattern").value = auto?.ad_name_pattern || "ADV - {platform} - {type} - {post}";
  $("#autoAdsetFullStrategy").value = auto?.adset_full_strategy || "ROTATE_OLDEST";
  $("#autoCloneNamePattern").value = auto?.adset_clone_name_pattern || "{adset} - Auto {date}";
  $("#autoCtaLink").value = auto?.cta_link || "";
  $("#autoCtaType").value = auto?.cta_type || "LEARN_MORE";
  $("#autoEnabled").checked = auto ? Boolean(auto.enabled) : true;

  const cloneRow = $("#autoCloneOptionsRow");
  if (cloneRow) {
    const strat = $("#autoAdsetFullStrategy").value;
    cloneRow.hidden = !(strat === "CLONE_EXISTING_ADSET" || strat === "CREATE_NEW_ADSET");
  }

  const dt = auto?.start_time ? new Date(auto.start_time) : new Date();
  $("#autoStartTime").value = toLocalDatetimeInputValue(dt);

  const targetAcc = auto?.ad_account_id || state.adAccounts[0]?.id || "";
  if ($("#autoAdAccount")) $("#autoAdAccount").value = targetAcc;

  modal.hidden = false;

  await onAutoModalAccountChange(targetAcc, auto);
  if (!auto) autoSuggestProfileName();
  checkDuplicateChannelInModal();
  updateAutoWizardSummary();
}

function closeAutomationModal() {
  const modal = $("#automationModal");
  if (modal) modal.hidden = true;
}

async function onAutoModalAccountChange(accountId, presetAuto = null) {
  if (!accountId) return;
  await Promise.all([
    populateAutoModalSources(accountId, presetAuto?.source_id),
    populateAutoModalCampaigns(accountId, presetAuto),
    populateAutoModalRules(accountId, presetAuto?.rule_id)
  ]);
  if (!presetAuto) autoSuggestProfileName();
  checkDuplicateChannelInModal();
  updateAutoWizardSummary();
}

async function populateAutoModalSources(accountId, selectedSourceId = null) {
  const sel = $("#autoSource");
  const fbSel = $("#autoSourceFb");
  if (!sel) return;
  sel.innerHTML = `<option value="">Caricamento profili...</option>`;
  if (fbSel) fbSel.innerHTML = `<option value="">Caricamento pagine...</option>`;

  try {
    const sources = await fetchSourcesForAccount(accountId);
    const platform = $("#autoPlatform")?.value || "Instagram";
    const igList = sources.instagramAccounts || [];
    const fbList = sources.facebookPages || [];
    const primaryList = platform === "Facebook" ? fbList : igList;

    if (!primaryList.length) {
      const label = platform === "Facebook" ? "Pagina Facebook" : "Profilo Instagram";
      sel.innerHTML = `<option value="">Nessun ${label} trovato su questo account</option>`;
    } else {
      sel.innerHTML = primaryList.map((s) =>
        `<option value="${escapeHtml(s.id)}" data-page-id="${escapeHtml(s.pageId || "")}">${escapeHtml(s.label || s.name || s.id)}</option>`
      ).join("");

      if (selectedSourceId && primaryList.some((s) => s.id === selectedSourceId)) {
        sel.value = selectedSourceId;
      }
    }

    if (fbSel) {
      if (!fbList.length) {
        fbSel.innerHTML = `<option value="">Nessuna Pagina Facebook trovata</option>`;
      } else {
        fbSel.innerHTML = fbList.map((s) =>
          `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label || s.name || s.id)}</option>`
        ).join("");
      }
    }

    autoMatchDualFbPage();
    checkDuplicateChannelInModal();
  } catch {
    sel.innerHTML = `<option value="">Errore lettura profili Meta</option>`;
    if (fbSel) fbSel.innerHTML = `<option value="">Errore lettura pagine</option>`;
  }
}

async function populateAutoModalCampaigns(accountId, presetAuto = null) {
  const campSel = $("#autoCampaign");
  const reelCampSel = $("#autoReelCampaign");
  if (!campSel) return;
  campSel.innerHTML = `<option value="">Caricamento campagne...</option>`;
  if (reelCampSel) reelCampSel.innerHTML = `<option value="">Caricamento campagne...</option>`;

  try {
    const campaigns = await fetchCampaignsForAccount(accountId);
    if (!campaigns.length) {
      campSel.innerHTML = `<option value="">Nessuna campagna trovata</option>`;
      if ($("#autoAdset")) $("#autoAdset").innerHTML = `<option value="">Nessun gruppo inserzioni</option>`;
      if (reelCampSel) reelCampSel.innerHTML = `<option value="">Nessuna campagna trovata</option>`;
      if ($("#autoReelAdset")) $("#autoReelAdset").innerHTML = `<option value="">Nessun gruppo inserzioni</option>`;
      return;
    }

    const optionsHtml = campaigns.map((c) =>
      `<option value="${escapeHtml(c.id)}" data-raw-name="${escapeHtml(c.name)}">${escapeHtml(c.name)} (${escapeHtml(c.status)})</option>`
    ).join("");

    campSel.innerHTML = optionsHtml;
    if (reelCampSel) reelCampSel.innerHTML = optionsHtml;

    const selectedCampaignId = presetAuto?.campaign_id || null;
    const preferredPrimary = campaigns.find((c) => c.status === "ACTIVE" && !/video|reel/i.test(`${c.name} ${c.objective || ""}`))
      || campaigns.find((c) => c.status === "ACTIVE")
      || campaigns[0];

    const targetCamp = (selectedCampaignId && campaigns.some((c) => c.id === selectedCampaignId))
      ? selectedCampaignId
      : preferredPrimary.id;
    campSel.value = targetCamp;

    const selectedReelCampaignId = presetAuto?.reel_campaign_id || null;
    const preferredReelCamp = campaigns.find((c) => c.status === "ACTIVE" && /reel|video/i.test(`${c.name} ${c.objective || ""}`))
      || campaigns.find((c) => /reel|video/i.test(`${c.name} ${c.objective || ""}`));
    const targetReelCamp = (selectedReelCampaignId && campaigns.some((c) => c.id === selectedReelCampaignId))
      ? selectedReelCampaignId
      : (preferredReelCamp ? preferredReelCamp.id : targetCamp);

    if (reelCampSel) reelCampSel.value = targetReelCamp;

    updateAutoCampaignObjectiveHint();
    await onAutoModalCampaignChange(accountId, targetCamp, presetAuto?.adset_id, presetAuto?.adset_clone_source_id);
    if (reelCampSel) {
      await onAutoModalReelCampaignChange(accountId, targetReelCamp, presetAuto?.reel_adset_id);
    }
  } catch {
    campSel.innerHTML = `<option value="">Errore lettura campagne</option>`;
    if (reelCampSel) reelCampSel.innerHTML = `<option value="">Errore lettura campagne</option>`;
  }
}

async function onAutoModalCampaignChange(accountId, campaignId, selectedAdsetId = null, selectedCloneId = null) {
  const adsetSel = $("#autoAdset");
  const cloneSel = $("#autoCloneSourceAdset");
  if (!adsetSel) return;
  adsetSel.innerHTML = `<option value="">Caricamento gruppi inserzioni...</option>`;

  try {
    const adsets = await fetchAdsetsForCampaign(accountId, campaignId);
    if (!adsets.length) {
      adsetSel.innerHTML = `<option value="">Nessun gruppo inserzioni in questa campagna</option>`;
      updatePrimaryGoalWarning();
      updateAutoWizardSummary();
      return;
    }

    adsetSel.innerHTML = adsets.map((a) => {
      const goalTag = formatAdsetGoalTag(a.optimization_goal);
      return `<option value="${escapeHtml(a.id)}" data-raw-name="${escapeHtml(a.name)}" data-goal="${escapeHtml(a.optimization_goal || "")}">${escapeHtml(a.name)} ${goalTag ? `${escapeHtml(goalTag)} ` : ""}(${escapeHtml(a.status)})</option>`;
    }).join("");

    const mode = ($("#autoRoutingMode")?.value || "SINGLE").toUpperCase();
    if (selectedAdsetId && adsets.some((a) => a.id === selectedAdsetId)) {
      adsetSel.value = selectedAdsetId;
    } else if (mode !== "ONLY_VIDEO_REEL") {
      const nonVideoAdset = adsets.find((a) => a.status === "ACTIVE" && !isVideoOnlyGoal(a.optimization_goal) && !/\breel\b/i.test(a.name))
        || adsets.find((a) => !isVideoOnlyGoal(a.optimization_goal));
      if (nonVideoAdset) adsetSel.value = nonVideoAdset.id;
    }

    if (cloneSel) {
      cloneSel.innerHTML = `<option value="">Usa lo stesso AdSet selezionato</option>` +
        adsets.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join("");
      if (selectedCloneId) cloneSel.value = selectedCloneId;
    }

    updatePrimaryGoalWarning();
    updateAutoWizardSummary();
  } catch {
    adsetSel.innerHTML = `<option value="">Errore caricamento AdSet</option>`;
  }
}

async function onAutoModalReelCampaignChange(accountId, campaignId, selectedReelAdsetId = null) {
  const reelAdsetSel = $("#autoReelAdset");
  if (!reelAdsetSel) return;
  reelAdsetSel.innerHTML = `<option value="">Caricamento gruppi inserzioni Reel...</option>`;

  try {
    const adsets = await fetchAdsetsForCampaign(accountId, campaignId);
    if (!adsets.length) {
      reelAdsetSel.innerHTML = `<option value="">Nessun gruppo inserzioni in questa campagna</option>`;
      updateAutoWizardSummary();
      return;
    }

    reelAdsetSel.innerHTML = adsets.map((a) => {
      const goalTag = formatAdsetGoalTag(a.optimization_goal);
      return `<option value="${escapeHtml(a.id)}" data-raw-name="${escapeHtml(a.name)}" data-goal="${escapeHtml(a.optimization_goal || "")}">${escapeHtml(a.name)} ${goalTag ? `${escapeHtml(goalTag)} ` : ""}(${escapeHtml(a.status)})</option>`;
    }).join("");

    if (selectedReelAdsetId && adsets.some((a) => a.id === selectedReelAdsetId)) {
      reelAdsetSel.value = selectedReelAdsetId;
    } else {
      const primaryAdsetId = $("#autoAdset")?.value || "";
      const preferredReel = adsets.find((a) => a.id !== primaryAdsetId && (isVideoOnlyGoal(a.optimization_goal) || /reel|video/i.test(a.name)))
        || adsets.find((a) => isVideoOnlyGoal(a.optimization_goal) || /reel|video/i.test(a.name))
        || adsets.find((a) => a.id !== primaryAdsetId)
        || adsets[0];
      if (preferredReel) reelAdsetSel.value = preferredReel.id;
    }

    updateAutoWizardSummary();
  } catch {
    reelAdsetSel.innerHTML = `<option value="">Errore caricamento AdSet Reel</option>`;
  }
}

async function populateAutoModalRules(accountId, selectedRuleId = null) {
  const ruleSel = $("#autoRule");
  if (!ruleSel) return;
  try {
    const rules = await fetchRulesForAccount(accountId);
    ruleSel.innerHTML = `<option value="">Nessuna regola automatica</option>` +
      rules.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join("");
    if (selectedRuleId) ruleSel.value = selectedRuleId;
  } catch {
    ruleSel.innerHTML = `<option value="">Nessuna regola automatica</option>`;
  }
}

// ============================================================================
// VIEW 2 & GUIDED WIZARD 2: Timeline Post & Pubblie Channel Wizard
// ============================================================================
async function savePubblieApiKeyFromInput(inputSel, btnSel) {
  const inp = $(inputSel);
  const btn = $(btnSel);
  const apiKey = (inp?.value || "").trim();
  if (!apiKey) {
    showBanner("Inserisci una Personal API Key di Pubblie valida.", "error");
    return false;
  }
  const orig = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Connessione...";
  }
  try {
    await api("/api/pubblie/save-key", {
      method: "POST",
      body: JSON.stringify({ apiKey })
    });
    showBanner("Pubblie.io collegato con successo!", "success");
    if (inp) inp.value = "";
    await loadPubblieStatusAndData();
    await loadTimelineFeed();
    updatePubblieModalKeyGate();
    return true;
  } catch (err) {
    showBanner(err.message, "error");
    return false;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
}

async function runAutoMapPubblie(btnEl) {
  if (!btnEl) return;
  const origText = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Sincronizzazione...";
  try {
    const res = await api("/api/pubblie/auto-map", { method: "POST", body: JSON.stringify({}) });
    const count = res.syncedCount || 0;
    showBanner(
      count > 0
        ? `Sincronizzati ${count} nuovi canali Pubblie dai tuoi Profili Meta attivi!`
        : "Tutti i canali compatibili risultano gia collegati.",
      "success"
    );
    await loadPubblieStatusAndData();
    await loadTimelineFeed();
  } catch (err) {
    showBanner(err.message, "error");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = origText;
  }
}

function setPubblieModalTab(tabId) {
  $$("#pubblieModalTabs .pill-tab").forEach((b) => {
    b.classList.toggle("active", b.dataset.pmtab === tabId);
  });
  $("#pmTabWizard").hidden = tabId !== "pmTabWizard";
  $("#pmTabMappings").hidden = tabId !== "pmTabMappings";
  $("#pmTabVisibility").hidden = tabId !== "pmTabVisibility";
}

function showPmWizardError(msg = "") {
  const box = $("#pmWizardError");
  if (!box) return;
  if (!msg) {
    box.hidden = true;
    box.textContent = "";
  } else {
    box.textContent = msg;
    box.hidden = false;
  }
}

function setPmWizardStep(step) {
  state.pmWizStep = step;
  showPmWizardError("");

  $("#pmStep1").hidden = step !== 1;
  $("#pmStep2").hidden = step !== 2;
  $("#pmStep3").hidden = step !== 3;

  $$("#pmWizardStepper .wizard-step-tab").forEach((t) => {
    const s = Number(t.dataset.pmstep);
    t.classList.toggle("active", s === step);
    t.classList.toggle("completed", s < step);
  });

  $("#pmPrevBtn").hidden = step === 1;
  $("#pmNextBtn").hidden = step === 3;
  $("#pmSubmitBtn").hidden = step !== 3;

  if (step === 3) populateMapMetaSourcesForStep3();
}

function validatePmWizardStep() {
  if (state.pmWizStep === 1) {
    if (!state.pubblieStatus?.configured) {
      showPmWizardError("Collega prima la tua API Key di Pubblie nel riquadro qui sopra.");
      return false;
    }
    if (!$("#mapPubblieProject")?.value) {
      showPmWizardError("Seleziona un Progetto cliente su Pubblie.");
      return false;
    }
    if (!$("#mapPubblieChannel")?.value) {
      showPmWizardError("Seleziona il canale Facebook o Instagram da collegare.");
      return false;
    }
    return true;
  }

  if (state.pmWizStep === 2) {
    if (!$("#mapMetaAdAccount")?.value || !$("#mapMetaCampaign")?.value || !$("#mapMetaAdset")?.value) {
      showPmWizardError("Seleziona Account Pubblicitario, Campagna e Gruppo di Inserzioni.");
      return false;
    }
    return true;
  }

  return true;
}

function updatePubblieModalKeyGate() {
  const isConnected = Boolean(state.pubblieStatus?.configured && state.pubblieStatus?.connection?.ok);
  const gate = $("#pubblieKeyGate");
  const wrap = $("#pubblieWizardWrap");
  if (gate) gate.hidden = isConnected;
  if (wrap) wrap.style.opacity = isConnected ? "1" : "0.5";
}

async function autoSuggestMetaTargetForSelectedChannel() {
  const projectId = $("#mapPubblieProject")?.value || "";
  const channelId = $("#mapPubblieChannel")?.value || "";
  const channelOpt = $("#mapPubblieChannel")?.selectedOptions?.[0];
  const provider = (channelOpt?.dataset?.provider || "").toLowerCase();
  if (!projectId || !channelId) return;

  const existing = state.pubblieMappings.find((m) => m.project_id === projectId && m.channel_id === channelId);
  if (existing) {
    if ($("#mapMetaAdAccount") && existing.ad_account_id) {
      $("#mapMetaAdAccount").value = existing.ad_account_id;
      await onMapMetaAccountChange(existing.ad_account_id, existing.campaign_id, existing.adset_id);
    }
    if ($("#mapMetaAutomation")) $("#mapMetaAutomation").value = existing.automation_id || "";
    if ($("#mapCtaLink")) $("#mapCtaLink").value = existing.cta_link || "";
    if ($("#mapCtaType") && existing.cta_type) $("#mapCtaType").value = existing.cta_type;
    if ($("#mapAutoSponsor")) $("#mapAutoSponsor").checked = Boolean(existing.auto_sponsor_on_publish);
    return;
  }

  const projObj = state.pubblieProjects.find((p) => p.id === projectId);
  const projName = (projObj?.name || "").toLowerCase().trim();
  const targetPlat = provider.includes("insta") ? "instagram" : "facebook";
  const matchedAuto = state.automations.find((a) => {
    if ((a.platform || "").toLowerCase() !== targetPlat) return false;
    const hay = `${a.name || ""} ${a.source_name || ""} ${a.campaign_name || ""}`.toLowerCase();
    return projName && hay.includes(projName);
  });

  if (matchedAuto && $("#mapMetaAdAccount")) {
    $("#mapMetaAdAccount").value = matchedAuto.ad_account_id;
    await onMapMetaAccountChange(matchedAuto.ad_account_id, matchedAuto.campaign_id, matchedAuto.adset_id);
    if ($("#mapMetaAutomation")) $("#mapMetaAutomation").value = matchedAuto.id;
  }
}

async function populateMapMetaSourcesForStep3() {
  const createAuto = Boolean($("#mapCreateAutoCheck")?.checked);
  const srcBox = $("#mapMetaSourceBox");
  const existBox = $("#mapExistingAutoBox");
  if (srcBox) srcBox.hidden = !createAuto;
  if (existBox) existBox.hidden = createAuto;

  if (!createAuto) return;

  const accountId = $("#mapMetaAdAccount")?.value || "";
  const chOpt = $("#mapPubblieChannel")?.selectedOptions?.[0];
  const provider = (chOpt?.dataset?.provider || "").toLowerCase();
  const chName = (chOpt?.dataset?.name || "").toLowerCase();
  const isFb = provider.includes("face") || provider === "fb";

  const sel = $("#mapMetaSource");
  if (!sel || !accountId) return;
  sel.innerHTML = `<option value="">Caricamento profili Meta...</option>`;

  try {
    const sources = await fetchSourcesForAccount(accountId);
    const list = isFb ? (sources.facebookPages || []) : (sources.instagramAccounts || []);
    if (!list.length) {
      sel.innerHTML = `<option value="">Nessun profilo ${isFb ? "Facebook" : "Instagram"} trovato su questo account</option>`;
      return;
    }

    sel.innerHTML = list.map((s) =>
      `<option value="${escapeHtml(s.id)}" data-page-id="${escapeHtml(s.pageId || "")}" data-platform="${isFb ? "Facebook" : "Instagram"}">${escapeHtml(s.label || s.name || s.id)}</option>`
    ).join("");

    if (chName) {
      const cleanCh = chName.replace(/^(instagram|facebook)\s*:\s*/i, "").replace(/[^a-z0-9]/g, "");
      const best = list.find((s) => {
        const cleanSrc = String(s.label || s.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
        return cleanSrc && cleanCh && (cleanSrc.includes(cleanCh) || cleanCh.includes(cleanSrc));
      });
      if (best) sel.value = best.id;
    }
  } catch {
    sel.innerHTML = `<option value="">Errore lettura profili Meta</option>`;
  }
}

function bindTimelineEvents() {
  $("#refreshTimelineBtn")?.addEventListener("click", () => loadTimelineFeed());
  $("#openPubblieModalBtn")?.addEventListener("click", () => openPubblieModal());
  $("#closePubblieModalBtn")?.addEventListener("click", closePubblieModal);
  $("#donePubblieModalBtn")?.addEventListener("click", closePubblieModal);

  $("#autoMapPubblieBtn")?.addEventListener("click", () => runAutoMapPubblie($("#autoMapPubblieBtn")));
  $("#quickAutoMapBannerBtn")?.addEventListener("click", () => runAutoMapPubblie($("#quickAutoMapBannerBtn")));

  $$("#pubblieModalTabs .pill-tab").forEach((btn) => {
    btn.addEventListener("click", () => setPubblieModalTab(btn.dataset.pmtab));
  });

  $("#pmNextBtn")?.addEventListener("click", () => {
    if (!validatePmWizardStep()) return;
    setPmWizardStep(Math.min(3, state.pmWizStep + 1));
  });

  $("#pmPrevBtn")?.addEventListener("click", () => {
    setPmWizardStep(Math.max(1, state.pmWizStep - 1));
  });

  $$("#pmWizardStepper .wizard-step-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = Number(tab.dataset.pmstep);
      if (target < state.pmWizStep) setPmWizardStep(target);
      else if (target === state.pmWizStep + 1 && validatePmWizardStep()) setPmWizardStep(target);
    });
  });

  $("#mapCreateAutoCheck")?.addEventListener("change", populateMapMetaSourcesForStep3);

  $$("#tlStatusPills .pill-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tlStatusFilter = btn.dataset.status || "";
      $$("#tlStatusPills .pill-tab").forEach((b) => b.classList.toggle("active", b === btn));
      renderTimeline();
    });
  });

  $("#tlFilterProject")?.addEventListener("change", () => loadTimelineFeed());
  $("#tlFilterPlatform")?.addEventListener("change", () => loadTimelineFeed());
  $("#tlFilterDays")?.addEventListener("change", () => loadTimelineFeed());
  $("#tlSearchInput")?.addEventListener("input", () => renderTimeline());

  $("#tlIncludeAllBtn")?.addEventListener("click", () => bulkUpdateTimelineItems(getVisibleTimelineItems(), "INCLUDED"));
  $("#tlExcludeAllBtn")?.addEventListener("click", () => bulkUpdateTimelineItems(getVisibleTimelineItems(), "EXCLUDED"));

  $("#savePubblieKeyBtn")?.addEventListener("click", () => {
    savePubblieApiKeyFromInput("#pubblieApiKeyInput", "#savePubblieKeyBtn");
  });

  $("#mapPubblieProject")?.addEventListener("change", (e) => {
    loadProjectChannelsForMapping(e.target.value);
  });

  $("#mapPubblieChannel")?.addEventListener("change", () => {
    autoSuggestMetaTargetForSelectedChannel();
  });

  $("#mapMetaAdAccount")?.addEventListener("change", (e) => {
    onMapMetaAccountChange(e.target.value);
  });

  $("#mapMetaCampaign")?.addEventListener("change", (e) => {
    onMapMetaCampaignChange($("#mapMetaAdAccount")?.value, e.target.value);
  });

  $("#pubblieMappingForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.pmWizStep < 3) {
      if (validatePmWizardStep()) setPmWizardStep(state.pmWizStep + 1);
      return;
    }

    const createAuto = Boolean($("#mapCreateAutoCheck")?.checked);
    const metaSourceId = $("#mapMetaSource")?.value || "";
    if (createAuto && !metaSourceId) {
      showPmWizardError("Seleziona la Pagina FB o il Profilo IG corrispondente, oppure deseleziona l'opzione di creazione automatica.");
      return;
    }

    const submitBtn = $("#pmSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    try {
      const projectId = $("#mapPubblieProject")?.value || "";
      const projectName = $("#mapPubblieProject")?.selectedOptions?.[0]?.textContent || projectId;
      const channelOpt = $("#mapPubblieChannel")?.selectedOptions?.[0];
      const channelId = $("#mapPubblieChannel")?.value || "";
      const channelName = channelOpt?.dataset?.name || channelOpt?.textContent || channelId;
      const channelProvider = channelOpt?.dataset?.provider || "meta";

      const adAccountId = $("#mapMetaAdAccount")?.value || "";
      const adAccountObj = state.allAdAccounts.find((a) => a.id === adAccountId);
      const adAccountName = adAccountObj?.name || $("#mapMetaAdAccount")?.selectedOptions?.[0]?.textContent || adAccountId;
      const campaignId = $("#mapMetaCampaign")?.value || "";
      const campaignName = $("#mapMetaCampaign")?.selectedOptions?.[0]?.textContent || campaignId;
      const adsetId = $("#mapMetaAdset")?.value || "";
      const adsetName = $("#mapMetaAdset")?.selectedOptions?.[0]?.textContent || adsetId;
      const automationId = !createAuto ? ($("#mapMetaAutomation")?.value || "") : "";
      const ctaLink = ($("#mapCtaLink")?.value || "").trim();
      const ctaType = $("#mapCtaType")?.value || "LEARN_MORE";
      const autoSponsor = Boolean($("#mapAutoSponsor")?.checked);

      const metaSrcOpt = $("#mapMetaSource")?.selectedOptions?.[0];

      const res = await api("/api/pubblie/mappings", {
        method: "POST",
        body: JSON.stringify({
          project_id: projectId,
          project_name: projectName,
          channel_id: channelId,
          channel_name: channelName,
          channel_provider: channelProvider,
          ad_account_id: adAccountId,
          ad_account_name: adAccountName,
          campaign_id: campaignId,
          campaign_name: campaignName,
          adset_id: adsetId,
          adset_name: adsetName,
          automation_id: automationId,
          cta_link: ctaLink,
          cta_type: ctaType,
          auto_sponsor_on_publish: autoSponsor,
          create_automation: createAuto,
          meta_source_id: createAuto ? metaSourceId : "",
          meta_source_name: createAuto ? (metaSrcOpt?.textContent || channelName) : "",
          meta_page_id: createAuto ? (metaSrcOpt?.dataset?.pageId || "") : "",
          meta_platform: createAuto ? (metaSrcOpt?.dataset?.platform || "") : ""
        })
      });

      showBanner(
        res.createdAutomation
          ? `Canale collegato e Profilo Automatico "${res.createdAutomation.name}" attivato!`
          : "Canale Pubblie collegato con successo alla Timeline!",
        "success"
      );

      closePubblieModal();
      await Promise.all([loadPubblieStatusAndData(), loadAutomations(), loadStatusAndKPIs()]);
      await loadTimelineFeed();
    } catch (err) {
      showPmWizardError(err.message);
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  $("#closePostTargetModalBtn")?.addEventListener("click", closePostTargetModal);
  $("#cancelPostTargetBtn")?.addEventListener("click", closePostTargetModal);
  $("#ptAdAccount")?.addEventListener("change", (e) => onPtAccountChange(e.target.value));
  $("#ptCampaign")?.addEventListener("change", (e) => onPtCampaignChange($("#ptAdAccount")?.value, e.target.value));

  $("#postTargetForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const postId = $("#ptPostId")?.value;
    if (!postId) return;

    const item = state.timelineItems.find((i) => i.id === postId);
    const adAccountId = $("#ptAdAccount")?.value || "";
    const adAccountObj = state.allAdAccounts.find((a) => a.id === adAccountId);
    const adAccountName = adAccountObj?.name || $("#ptAdAccount")?.selectedOptions?.[0]?.textContent || adAccountId;
    const campaignId = $("#ptCampaign")?.value || "";
    const campaignName = $("#ptCampaign")?.selectedOptions?.[0]?.textContent || campaignId;
    const adsetId = $("#ptAdset")?.value || "";
    const adsetName = $("#ptAdset")?.selectedOptions?.[0]?.textContent || adsetId;
    const ctaLink = ($("#ptCtaLink")?.value || "").trim();
    const ctaType = $("#ptCtaType")?.value || "LEARN_MORE";

    const newCustomTarget = {
      ad_account_id: adAccountId,
      ad_account_name: adAccountName,
      campaign_id: campaignId,
      campaign_name: campaignName,
      adset_id: adsetId,
      adset_name: adsetName,
      cta_link: ctaLink,
      cta_type: ctaType
    };

    try {
      const nextStatus = item?.flowStatus === "EXCLUDED" ? "INCLUDED" : (item?.flowStatus || "INCLUDED");
      await api("/api/timeline/decision", {
        method: "POST",
        body: JSON.stringify({
          postId,
          status: nextStatus,
          source: item?.primaryProvider || "pubblie",
          projectId: item?.projectId || "",
          channelId: item?.channelId || "",
          postText: item?.text || "",
          postPermalink: item?.link || "",
          customTarget: newCustomTarget
        })
      });

      if (item) {
        item.customTarget = newCustomTarget;
        item.flowStatus = nextStatus;
      }
      closePostTargetModal();
      renderTimelineStats();
      renderTimeline();
      showBanner("Campagna personalizzata salvata per questo post!", "success");
    } catch (err) {
      showBanner(err.message, "error");
    }
  });

  $("#resetPostTargetBtn")?.addEventListener("click", async () => {
    const postId = $("#ptPostId")?.value;
    if (!postId) return;
    const item = state.timelineItems.find((i) => i.id === postId);
    try {
      await api("/api/timeline/decision", {
        method: "POST",
        body: JSON.stringify({
          postId,
          status: item?.flowStatus || "INCLUDED",
          source: item?.primaryProvider || "pubblie",
          projectId: item?.projectId || "",
          channelId: item?.channelId || "",
          resetCustomTarget: true
        })
      });
      if (item) item.customTarget = null;
      closePostTargetModal();
      renderTimeline();
      showBanner("Ripristinata la campagna predefinita del canale.", "info");
    } catch (err) {
      showBanner(err.message, "error");
    }
  });
}

async function loadPubblieStatusAndData() {
  try {
    const st = await api("/api/pubblie/status");
    state.pubblieStatus = st;

    const dot = $("#pubblieStatusDot");
    const txt = $("#pubblieStatusText");
    const connBadge = $("#connPubblieBadge");
    const discBtn = $("#disconnectPubblieBtn");

    if (st.configured && st.connection?.ok) {
      if (dot) dot.className = "status-indicator ok";
      if (txt) txt.textContent = "Connesso";
      if (connBadge) {
        connBadge.className = "status-pill SUCCESS";
        connBadge.textContent = "CONNESSO";
      }
      if (discBtn) discBtn.hidden = false;
    } else if (st.configured) {
      if (dot) dot.className = "status-indicator err";
      if (txt) txt.textContent = "Errore chiave";
      if (connBadge) {
        connBadge.className = "status-pill ERROR";
        connBadge.textContent = "ERRORE API KEY";
      }
      if (discBtn) discBtn.hidden = false;
    } else {
      if (dot) dot.className = "status-indicator";
      if (txt) txt.textContent = "Opzionale";
      if (connBadge) {
        connBadge.className = "status-pill WARNING";
        connBadge.textContent = "NON COLLEGATO";
      }
      if (discBtn) discBtn.hidden = true;
    }

    const [projRes, mapRes] = await Promise.all([
      st.configured ? api("/api/pubblie/projects").catch(() => ({ data: [], archivedProjectIds: [] })) : Promise.resolve({ data: [], archivedProjectIds: [] }),
      api("/api/pubblie/mappings").catch(() => ({ data: [] }))
    ]);

    state.pubblieProjects = projRes.data || [];
    state.archivedProjectIds = projRes.archivedProjectIds || [];
    state.pubblieMappings = mapRes.data || [];

    if ($("#pmMappingsCount")) $("#pmMappingsCount").textContent = String(state.pubblieMappings.length);
    const openBtn = $("#openPubblieModalBtn");
    if (openBtn) {
      openBtn.textContent = state.pubblieMappings.length
        ? `Canali Collegati (${state.pubblieMappings.length})`
        : "+ Collega Canale Timeline";
    }

    populatePubblieProjectSelectors();
    renderPubblieMappingsTable();
    renderPubblieProjectsVisibilityTable();
    updatePubblieModalKeyGate();
    updateOnboardingUI();
  } catch (err) {
    console.warn("Pubblie status error:", err.message);
  }
}

function populatePubblieProjectSelectors() {
  const filterSel = $("#tlFilterProject");
  const mapSel = $("#mapPubblieProject");
  const activeProjects = state.pubblieProjects.filter((p) => !state.archivedProjectIds.includes(p.id));

  if (filterSel) {
    const curr = filterSel.value;
    filterSel.innerHTML = `<option value="">Tutti i Clienti / Progetti (${activeProjects.length})</option>` +
      activeProjects.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.teamName ? ` (${escapeHtml(p.teamName)})` : ""}</option>`).join("");
    if (curr && activeProjects.some((p) => p.id === curr)) filterSel.value = curr;
  }

  if (mapSel) {
    const curr = mapSel.value;
    mapSel.innerHTML = activeProjects.length
      ? activeProjects.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}${p.teamName ? ` (${escapeHtml(p.teamName)})` : ""}</option>`).join("")
      : `<option value="">Nessun progetto Pubblie disponibile</option>`;
    if (curr && activeProjects.some((p) => p.id === curr)) mapSel.value = curr;
    if (mapSel.value) loadProjectChannelsForMapping(mapSel.value);
  }
}

async function loadProjectChannelsForMapping(projectId, preferredChannelId = "") {
  const chSel = $("#mapPubblieChannel");
  const hintEl = $("#mapPubblieChannelHint");
  if (!chSel || !projectId) return;
  chSel.innerHTML = `<option value="">Caricamento canali Meta...</option>`;
  try {
    const res = await api(`/api/pubblie/projects/${encodeURIComponent(projectId)}/channels`);
    const allChannels = res.data || [];
    const metaChannels = allChannels.filter((c) => {
      if (typeof c.isMetaCompatible === "boolean") return c.isMetaCompatible;
      const prov = (c.provider || "").toLowerCase();
      return prov.includes("insta") || prov.includes("face") || prov === "ig" || prov === "fb";
    });
    const hiddenNonMetaCount = Math.max(0, allChannels.length - metaChannels.length);

    if (hintEl) {
      hintEl.textContent = metaChannels.length
        ? `Canali Meta disponibili: ${metaChannels.length}${hiddenNonMetaCount > 0 ? ` (${hiddenNonMetaCount} canali non-Meta nascosti in automatico)` : ""}.`
        : "Nessun canale Facebook o Instagram trovato in questo progetto.";
    }

    if (!metaChannels.length) {
      chSel.innerHTML = `<option value="">Nessun canale Facebook o Instagram in questo progetto</option>`;
      return;
    }

    chSel.innerHTML = metaChannels.map((c) => {
      const platLabel = (c.metaPlatform || (c.provider?.includes("insta") ? "Instagram" : "Facebook")).toUpperCase();
      const userSuffix = c.accountUsername ? ` (@${c.accountUsername})` : "";
      return `<option value="${escapeHtml(c.id)}" data-name="${escapeHtml(`${platLabel}: ${c.name}${userSuffix}`)}" data-provider="${escapeHtml((c.metaPlatform || c.provider || "meta").toLowerCase())}">[${escapeHtml(platLabel)}] ${escapeHtml(c.name)}${escapeHtml(userSuffix)}</option>`;
    }).join("");

    if (preferredChannelId && metaChannels.some((c) => c.id === preferredChannelId)) {
      chSel.value = preferredChannelId;
    }
    await autoSuggestMetaTargetForSelectedChannel();
  } catch {
    chSel.innerHTML = `<option value="">Errore caricamento canali</option>`;
  }
}

async function onMapMetaAccountChange(accountId, preferredCampaignId = null, preferredAdsetId = null) {
  const campSel = $("#mapMetaCampaign");
  if (!campSel || !accountId) return;
  campSel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const campaigns = await fetchCampaignsForAccount(accountId);
    campSel.innerHTML = campaigns.length
      ? campaigns.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("")
      : `<option value="">Nessuna campagna</option>`;
    if (preferredCampaignId && campaigns.some((c) => c.id === preferredCampaignId)) {
      campSel.value = preferredCampaignId;
    }
    const chosenCampId = campSel.value || campaigns[0]?.id;
    if (chosenCampId) {
      await onMapMetaCampaignChange(accountId, chosenCampId, preferredAdsetId);
    }
  } catch {
    campSel.innerHTML = `<option value="">Errore campagne</option>`;
  }
}

async function onMapMetaCampaignChange(accountId, campaignId, preferredAdsetId = null) {
  const adsetSel = $("#mapMetaAdset");
  if (!adsetSel || !accountId || !campaignId) return;
  adsetSel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const adsets = await fetchAdsetsForCampaign(accountId, campaignId);
    adsetSel.innerHTML = adsets.length
      ? adsets.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join("")
      : `<option value="">Nessun gruppo inserzioni</option>`;
    if (preferredAdsetId && adsets.some((a) => a.id === preferredAdsetId)) {
      adsetSel.value = preferredAdsetId;
    }
  } catch {
    adsetSel.innerHTML = `<option value="">Errore AdSet</option>`;
  }
}

function populateAutomationLinkSelect() {
  const sel = $("#mapMetaAutomation");
  if (!sel) return;
  sel.innerHTML = `<option value="">Nessuno (solo visualizzazione Timeline)</option>` +
    state.automations.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)} (${escapeHtml(a.platform)})</option>`).join("");
}

function renderPubblieMappingsTable() {
  const tbody = $("#pubblieMappingsTableBody");
  if (!tbody) return;

  if (!state.pubblieMappings.length) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color: var(--text-muted);">Nessun canale collegato. Usa "+ Collega Canale (Guidato)" o clicca su "Sincronizza in 1-Click dai Profili".</td></tr>`;
    return;
  }

  tbody.innerHTML = state.pubblieMappings.map((m) => `
    <tr>
      <td>
        <strong style="color: var(--text-primary);">${escapeHtml(m.project_name)}</strong><br>
        <small>[${escapeHtml((m.channel_provider || "").toUpperCase())}] ${escapeHtml(m.channel_name)}</small>
      </td>
      <td>
        <strong style="color: var(--text-primary);">${escapeHtml(m.campaign_name || m.campaign_id)}</strong> &rarr; ${escapeHtml(m.adset_name || m.adset_id)}<br>
        <small>${escapeHtml(m.ad_account_name || m.ad_account_id)}${m.cta_link ? ` &middot; CTA: ${escapeHtml(m.cta_link)}` : ""}</small>
      </td>
      <td>
        <span class="status-pill ${m.auto_sponsor_on_publish ? "SUCCESS" : "WARNING"}">
          ${m.auto_sponsor_on_publish ? "DA SPONSORIZZARE" : "ESCLUSO"}
        </span>
      </td>
      <td>
        <button class="btn btn-danger-ghost btn-xs js-del-mapping" data-id="${escapeHtml(m.id)}" type="button">Scollega</button>
      </td>
    </tr>
  `).join("");

  tbody.querySelectorAll(".js-del-mapping").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(`/api/pubblie/mappings/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
        await loadPubblieStatusAndData();
        await loadTimelineFeed();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });
}

function renderPubblieProjectsVisibilityTable() {
  const tbody = $("#pubblieProjectsVisibilityBody");
  if (!tbody) return;

  if (!state.pubblieProjects.length) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color: var(--text-muted);">Nessun progetto caricato.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.pubblieProjects.map((p) => {
    const isArchived = state.archivedProjectIds.includes(p.id);
    return `
      <tr>
        <td><strong style="color: var(--text-primary);">${escapeHtml(p.name)}</strong></td>
        <td>${escapeHtml(p.teamName || "-")}</td>
        <td>
          <span class="status-pill ${isArchived ? "WARNING" : "SUCCESS"}">
            ${isArchived ? "NASCOSTO" : "VISIBILE"}
          </span>
        </td>
        <td>
          <button class="btn btn-secondary btn-xs js-toggle-proj-vis" data-id="${escapeHtml(p.id)}" type="button">
            ${isArchived ? "Mostra" : "Nascondi"}
          </button>
        </td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll(".js-toggle-proj-vis").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const pid = btn.dataset.id;
      const next = state.archivedProjectIds.includes(pid)
        ? state.archivedProjectIds.filter((x) => x !== pid)
        : [...state.archivedProjectIds, pid];
      try {
        await api("/api/pubblie/archived-projects", {
          method: "POST",
          body: JSON.stringify({ archivedProjectIds: next })
        });
        state.archivedProjectIds = next;
        populatePubblieProjectSelectors();
        renderPubblieProjectsVisibilityTable();
        await loadPubblieStatusAndData();
        await loadTimelineFeed();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });
}

async function openPubblieModal(preselect = null) {
  const modal = $("#pubblieModal");
  if (!modal) return;
  modal.hidden = false;

  updatePubblieModalKeyGate();
  setPubblieModalTab("pmTabWizard");
  setPmWizardStep(1);

  if (preselect?.projectId && $("#mapPubblieProject")) {
    $("#mapPubblieProject").value = preselect.projectId;
    await loadProjectChannelsForMapping(preselect.projectId, preselect.channelId || "");
  }
}

function closePubblieModal() {
  const modal = $("#pubblieModal");
  if (modal) modal.hidden = true;
}

// ============================================================================
// Timeline Feed Loading, Optimistic Updates & Rendering
// ============================================================================
let timelineFollowUpTimer = null;

async function loadTimelineFeed(followUpDepth = 0) {
  const spinner = $("#refreshTimelineSpinner");
  if (spinner && followUpDepth === 0) spinner.hidden = false;
  if (followUpDepth === 0 && timelineFollowUpTimer) {
    clearTimeout(timelineFollowUpTimer);
    timelineFollowUpTimer = null;
  }

  try {
    const projectId = $("#tlFilterProject")?.value || "";
    const platform = $("#tlFilterPlatform")?.value || "meta";
    const days = $("#tlFilterDays")?.value || "30";

    const qs = new URLSearchParams({ projectId, platform, days });
    const res = await api(`/api/timeline/feed?${qs.toString()}`);

    state.timelineItems = res.data || [];
    if (res.mappings) state.pubblieMappings = res.mappings;

    renderTimelineStats();
    renderUnmappedChannelsBanner();
    renderTimeline();

    // Se ci sono ulteriori post da arricchire (per rispettare il limite di subrequest), completa in background
    if (Number(res.stats?.pendingEnrichmentCount || 0) > 0 && followUpDepth < 3) {
      timelineFollowUpTimer = setTimeout(() => {
        loadTimelineFeed(followUpDepth + 1);
      }, 350);
    }
  } catch (err) {
    if (followUpDepth === 0) {
      showBanner(`Errore caricamento Timeline: ${err.message}`, "error");
    }
  } finally {
    if (spinner && followUpDepth === 0) spinner.hidden = true;
  }
}

function renderTimelineStats() {
  const items = state.timelineItems;
  const total = items.length;
  const included = items.filter((i) => i.flowStatus === "INCLUDED").length;
  const excluded = items.filter((i) => i.flowStatus === "EXCLUDED").length;
  const published = items.filter((i) => !i.isFuture).length;
  const sponsored = items.filter((i) => i.flowStatus === "SPONSORED").length;

  if ($("#badgeTimelineCount")) $("#badgeTimelineCount").textContent = String(total);
  if ($("#tlPillAll")) $("#tlPillAll").textContent = String(total);
  if ($("#tlPillIncluded")) $("#tlPillIncluded").textContent = String(included);
  if ($("#tlPillExcluded")) $("#tlPillExcluded").textContent = String(excluded);
  if ($("#tlPillPublished")) $("#tlPillPublished").textContent = String(published);
  if ($("#tlPillSponsored")) $("#tlPillSponsored").textContent = String(sponsored);
}

function renderUnmappedChannelsBanner() {
  const banner = $("#unmappedChannelsBanner");
  const chipsEl = $("#unmappedChannelsChips");
  if (!banner || !chipsEl) return;

  const unmappedMap = new Map();
  state.timelineItems.forEach((item) => {
    if (!item.mapping && !item.customTarget && item.projectId) {
      const key = `${item.projectId}::${item.channelId || item.channelName}`;
      if (!unmappedMap.has(key)) {
        unmappedMap.set(key, {
          projectId: item.projectId,
          channelId: item.channelId || "",
          label: `${item.platform === "Instagram" ? "IG" : "FB"} · ${item.channelName}`
        });
      }
    }
  });

  if (unmappedMap.size === 0) {
    banner.hidden = true;
    return;
  }

  banner.hidden = false;
  chipsEl.innerHTML = Array.from(unmappedMap.values()).slice(0, 5).map((ch) => `
    <button type="button" class="unmapped-chip-btn js-quick-map-ch" data-project="${escapeHtml(ch.projectId)}" data-channel="${escapeHtml(ch.channelId)}">
      + Collega ${escapeHtml(ch.label)}
    </button>
  `).join("");

  chipsEl.querySelectorAll(".js-quick-map-ch").forEach((btn) => {
    btn.addEventListener("click", () => {
      openPubblieModal({ projectId: btn.dataset.project, channelId: btn.dataset.channel });
    });
  });
}

function getVisibleTimelineItems() {
  const search = ($("#tlSearchInput")?.value || "").toLowerCase().trim();
  const statusFilter = state.tlStatusFilter || "";

  return state.timelineItems.filter((item) => {
    const plat = (item.platform || "").toLowerCase();
    if (plat !== "facebook" && plat !== "instagram") return false;
    if (statusFilter === "PUBLISHED") {
      if (item.isFuture) return false;
    } else if (statusFilter === "FUTURE") {
      if (!item.isFuture) return false;
    } else if (statusFilter) {
      if (item.flowStatus !== statusFilter) return false;
    }
    if (search) {
      const hay = `${item.text || ""} ${item.projectName || ""} ${item.channelName || ""} ${item.platform || ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
}

function renderTimeline() {
  const container = $("#timelineFlowContainer");
  const toolbar = $("#timelineToolbar");
  if (!container) return;

  if (!state.pubblieStatus?.configured) {
    if (toolbar) toolbar.hidden = true;
    container.innerHTML = `
      <div class="empty-box">
        <span class="badge-pill">TIMELINE POST PROGRAMMATI</span>
        <h3>Collega Pubblie.io per vedere i post in uscita</h3>
        <p>Incolla la tua Personal API Key di Pubblie per visualizzare il calendario editoriale e decidere con un click quali post sponsorizzare alle 18:00 e quali saltare.</p>
        <div class="copy-input-group" style="max-width: 460px; margin: 0 auto;">
          <input id="inlineTimelinePubblieKey" type="password" placeholder="pb_live_xxxxxxxxxxxxxxxx...">
          <button class="btn btn-primary btn-sm" id="inlineTimelineSaveKeyBtn" type="button">Connetti Pubblie</button>
        </div>
      </div>
    `;
    $("#inlineTimelineSaveKeyBtn")?.addEventListener("click", () => {
      savePubblieApiKeyFromInput("#inlineTimelinePubblieKey", "#inlineTimelineSaveKeyBtn");
    });
    return;
  }

  if (toolbar) toolbar.hidden = false;
  const filtered = getVisibleTimelineItems();

  if (!filtered.length) {
    container.innerHTML = `
      <div class="empty-box">
        <h3>Nessun post o Reel in programma per i filtri attuali</h3>
        <p>Le Storie 24h (foto e video) e i canali non-Meta vengono esclusi in automatico. Prova a cambiare filtro (es. "Tutti" o "Prossimi 60 giorni").</p>
      </div>
    `;
    return;
  }

  const groups = new Map();
  filtered.forEach((item) => {
    const dayKey = getLocalDayKey(item.effectiveDate);
    if (!groups.has(dayKey)) groups.set(dayKey, []);
    groups.get(dayKey).push(item);
  });

  const now = new Date();
  const todayKey = getLocalDayKey(now);
  const tomorrowKey = getLocalDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));

  container.innerHTML = Array.from(groups.entries()).map(([dayKey, dayItems]) => {
    const parsedDay = parseLocalDayKey(dayKey);
    const isToday = dayKey === todayKey;
    let dayLabel = dayKey;

    if (isToday && parsedDay) {
      dayLabel = "Oggi — " + parsedDay.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" });
    } else if (dayKey === tomorrowKey && parsedDay) {
      dayLabel = "Domani — " + parsedDay.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" });
    } else if (parsedDay) {
      dayLabel = parsedDay.toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    }

    const hasEditable = dayItems.some((i) => i.flowStatus !== "SPONSORED");
    const dayIncluded = dayItems.filter((i) => i.flowStatus === "INCLUDED").length;

    return `
      <div class="timeline-day-group" data-day="${escapeHtml(dayKey)}">
        <div class="timeline-day-header">
          <div class="timeline-day-left">
            <span class="timeline-day-badge ${isToday ? "is-today" : ""}">${escapeHtml(dayLabel)}</span>
            <span class="timeline-day-count">${dayItems.length} post &middot; ${dayIncluded} da sponsorizzare</span>
          </div>
          ${hasEditable ? `
            <div class="timeline-day-actions">
              <button type="button" class="btn btn-ghost btn-xs js-day-bulk" data-day="${escapeHtml(dayKey)}" data-status="INCLUDED">Includi giorno</button>
              <button type="button" class="btn btn-ghost btn-xs js-day-bulk" data-day="${escapeHtml(dayKey)}" data-status="EXCLUDED">Escludi giorno</button>
            </div>
          ` : ""}
        </div>
        <div class="timeline-day-list">
          ${dayItems.map((item) => renderTimelineRow(item)).join("")}
        </div>
      </div>
    `;
  }).join("");

  container.querySelectorAll(".js-day-bulk").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dayKey = btn.dataset.day;
      const nextStatus = btn.dataset.status;
      const dayItems = filtered.filter((i) => getLocalDayKey(i.effectiveDate) === dayKey);
      bulkUpdateTimelineItems(dayItems, nextStatus);
    });
  });

  container.querySelectorAll(".js-tl-toggle").forEach((btn) => {
    btn.addEventListener("click", () => toggleTimelineItemStatus(btn.dataset.id));
  });

  container.querySelectorAll(".js-tl-custom-target").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = state.timelineItems.find((i) => i.id === btn.dataset.id);
      if (item) openPostTargetModal(item);
    });
  });

  container.querySelectorAll(".js-tl-open-mapping").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = state.timelineItems.find((i) => i.id === btn.dataset.id);
      openPubblieModal({ projectId: item?.projectId, channelId: item?.channelId });
    });
  });

  container.querySelectorAll(".js-tl-sponsor-now").forEach((btn) => {
    btn.addEventListener("click", () => sponsorTimelinePostNow(btn.dataset.id, btn));
  });
}

function renderTimelineRow(item) {
  const isIg = item.platform === "Instagram";
  const isSponsored = item.flowStatus === "SPONSORED";
  const isExcluded = item.flowStatus === "EXCLUDED";

  const statusClass = isSponsored
    ? "status-sponsored"
    : isExcluded
      ? "status-excluded"
      : "status-included";

  const target = item.customTarget || item.mapping;
  const imgUrl = item.images?.[0] || "";
  const thumbUrl = getThumbUrl(imgUrl);
  const cleanCopy = stripAnyEmoji(item.text || "") || "(Post con solo immagine)";

  let targetHtml = "";
  if (target) {
    const isCustom = Boolean(item.customTarget);
    targetHtml = `
      <button type="button" class="tl-target-chip ${isCustom ? "is-custom" : ""} js-tl-custom-target" data-id="${escapeHtml(item.id)}" title="Clicca per cambiare campagna a questo singolo post">
        <strong>${escapeHtml(target.campaign_name || target.campaign_id)}</strong>
        <small>${isCustom ? "Target post: " : ""}${escapeHtml(target.adset_name || target.adset_id)} &middot; Modifica</small>
      </button>
    `;
  } else {
    targetHtml = `
      <button type="button" class="unmapped-chip-btn js-tl-open-mapping" data-id="${escapeHtml(item.id)}">
        + Collega Canale a Meta Ads
      </button>
    `;
  }

  return `
    <article class="tl-card ${statusClass}" data-id="${escapeHtml(item.id)}">
      <div class="tl-card-time">
        <div class="tl-time-row">
          <span class="tl-time-val">${escapeHtml(formatTimeShort(item.effectiveDate))}</span>
          <span class="platform-tag ${isIg ? "ig" : "fb"}">${isIg ? "IG" : "FB"}</span>
          <span class="tl-live-dot ${item.isFuture ? "" : "is-live"}">${item.isFuture ? "PROGR." : "USCITO"}</span>
        </div>
        <div class="tl-channel-title" title="${escapeHtml(item.channelName)}">${escapeHtml(item.channelName)}</div>
        <div class="tl-project-sub" title="${escapeHtml(item.projectName)}">
          ${escapeHtml(item.projectName)}
          ${item.link ? ` &middot; <a href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer" class="tl-ext-link">Vedi</a>` : ""}
        </div>
      </div>

      <div class="tl-card-body">
        <div class="tl-thumb">
          ${imgUrl
            ? `<img src="${escapeHtml(thumbUrl)}" data-orig="${escapeHtml(imgUrl)}" width="50" height="50" alt="Anteprima" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="if(this.dataset.orig && this.src !== this.dataset.orig){this.src = this.dataset.orig;}else{this.style.display='none';}">`
            : `<span class="tl-thumb-placeholder">${item.isReel ? "REEL" : "POST"}</span>`}
        </div>
        <div class="tl-text-wrap">
          <p class="tl-post-copy" title="${escapeHtml(cleanCopy)}">
            ${escapeHtml(cleanCopy)}
          </p>
        </div>
      </div>

      <div class="tl-card-target">
        ${targetHtml}
      </div>

      <div class="tl-card-control">
        ${isSponsored ? `
          <span class="flow-sponsored-badge" title="Ad ID: ${escapeHtml(item.adId || "Attiva")}">
            ✓ Sponsorizzato
          </span>
        ` : `
          ${!item.isFuture && target ? `
            <button type="button" class="btn btn-secondary btn-xs js-tl-sponsor-now" data-id="${escapeHtml(item.id)}" title="Il post e gia uscito: crea subito l'inserzione su Meta">
              Sponsorizza Ora
            </button>
          ` : ""}
          <button type="button" class="flow-toggle-btn ${isExcluded ? "is-excluded" : "is-included"} js-tl-toggle" data-id="${escapeHtml(item.id)}" title="Clicca per includere o escludere dalla sponsorizzazione automatica">
            ${isExcluded ? "✕ Escluso" : "✓ Sponsorizza"}
          </button>
        `}
      </div>
    </article>
  `;
}

async function toggleTimelineItemStatus(itemId) {
  const item = state.timelineItems.find((i) => i.id === itemId);
  if (!item || item.flowStatus === "SPONSORED") return;

  const prevStatus = item.flowStatus;
  const nextStatus = prevStatus === "INCLUDED" ? "EXCLUDED" : "INCLUDED";

  item.flowStatus = nextStatus;
  renderTimelineStats();
  renderTimeline();

  try {
    await api("/api/timeline/decision", {
      method: "POST",
      body: JSON.stringify({
        postId: item.id,
        status: nextStatus,
        source: item.primaryProvider || "pubblie",
        projectId: item.projectId || "",
        channelId: item.channelId || "",
        postText: item.text || "",
        postPermalink: item.link || ""
      })
    });
  } catch (err) {
    item.flowStatus = prevStatus;
    renderTimelineStats();
    renderTimeline();
    showBanner(err.message, "error");
  }
}

async function bulkUpdateTimelineItems(targetList, status) {
  const eligible = (targetList || []).filter((i) => i.flowStatus !== "SPONSORED" && i.flowStatus !== status);
  if (!eligible.length) {
    showBanner("Tutti i post selezionati sono gia in questo stato.", "info");
    return;
  }

  const prevMap = new Map(eligible.map((i) => [i.id, i.flowStatus]));
  eligible.forEach((i) => { i.flowStatus = status; });
  renderTimelineStats();
  renderTimeline();

  try {
    await api("/api/timeline/bulk-decision", {
      method: "POST",
      body: JSON.stringify({
        status,
        items: eligible.map((i) => ({
          postId: i.id,
          source: i.primaryProvider || "pubblie",
          projectId: i.projectId || "",
          channelId: i.channelId || "",
          postText: i.text || "",
          postPermalink: i.link || ""
        }))
      })
    });
    showBanner(
      `${eligible.length} post impostati come ${status === "INCLUDED" ? "Da Sponsorizzare" : "Esclusi"}.`,
      "success"
    );
  } catch (err) {
    eligible.forEach((i) => { i.flowStatus = prevMap.get(i.id) || "INCLUDED"; });
    renderTimelineStats();
    renderTimeline();
    showBanner(err.message, "error");
  }
}

async function openPostTargetModal(item) {
  const modal = $("#postTargetModal");
  if (!modal) return;
  populateAdAccountSelectors(item.customTarget?.ad_account_id || item.mapping?.ad_account_id || null);
  modal.hidden = false;

  $("#ptPostId").value = item.id;
  const target = item.customTarget || item.mapping || {};
  const accId = target.ad_account_id || state.adAccounts[0]?.id || "";
  if ($("#ptAdAccount")) $("#ptAdAccount").value = accId;
  $("#ptCtaLink").value = target.cta_link || "";
  $("#ptCtaType").value = target.cta_type || "LEARN_MORE";

  await onPtAccountChange(accId, target.campaign_id, target.adset_id);
}

function closePostTargetModal() {
  const modal = $("#postTargetModal");
  if (modal) modal.hidden = true;
}

async function onPtAccountChange(accountId, selectedCampaignId = null, selectedAdsetId = null) {
  const campSel = $("#ptCampaign");
  if (!campSel || !accountId) return;
  campSel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const campaigns = await fetchCampaignsForAccount(accountId);
    campSel.innerHTML = campaigns.length
      ? campaigns.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("")
      : `<option value="">Nessuna campagna</option>`;
    const targetCamp = (selectedCampaignId && campaigns.some((c) => c.id === selectedCampaignId))
      ? selectedCampaignId
      : campaigns[0]?.id;
    if (targetCamp) {
      campSel.value = targetCamp;
      await onPtCampaignChange(accountId, targetCamp, selectedAdsetId);
    }
  } catch {
    campSel.innerHTML = `<option value="">Errore campagne</option>`;
  }
}

async function onPtCampaignChange(accountId, campaignId, selectedAdsetId = null) {
  const adsetSel = $("#ptAdset");
  if (!adsetSel || !accountId || !campaignId) return;
  adsetSel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const adsets = await fetchAdsetsForCampaign(accountId, campaignId);
    adsetSel.innerHTML = adsets.length
      ? adsets.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join("")
      : `<option value="">Nessun gruppo inserzioni</option>`;
    if (selectedAdsetId && adsets.some((a) => a.id === selectedAdsetId)) {
      adsetSel.value = selectedAdsetId;
    }
  } catch {
    adsetSel.innerHTML = `<option value="">Errore AdSet</option>`;
  }
}

async function sponsorTimelinePostNow(itemId, btnEl) {
  const item = state.timelineItems.find((i) => i.id === itemId);
  if (!item) return;

  const target = item.customTarget || item.mapping;
  if (!target || !target.ad_account_id || !target.adset_id) {
    showBanner("Collega prima una Campagna Meta Ads per questo post.", "error");
    openPostTargetModal(item);
    return;
  }

  const orig = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Invio...";

  try {
    const res = await api("/api/timeline/sponsor-now", {
      method: "POST",
      body: JSON.stringify({
        postId: item.id,
        sourcePostId: item.rawId,
        platform: item.platform,
        adAccountId: target.ad_account_id,
        adsetId: target.adset_id,
        automationId: target.automation_id || "",
        projectId: item.projectId || "",
        channelId: item.channelId || "",
        channelName: item.channelName || "",
        permalink: item.link || "",
        postText: item.text || "",
        effectiveDate: item.effectiveDate || "",
        scheduledAt: item.scheduledAt || "",
        publishedAt: item.publishedAt || "",
        ctaLink: target.cta_link || "",
        ctaType: target.cta_type || "LEARN_MORE",
        adStatus: "ACTIVE"
      })
    });
    item.flowStatus = "SPONSORED";
    item.adId = res.adId;
    renderTimelineStats();
    renderTimeline();
    showBanner(`Inserzione creata con successo su Meta Ads (ID: ${res.adId})!`, "success");
  } catch (err) {
    showBanner(err.message, "error");
    btnEl.disabled = false;
    btnEl.textContent = orig;
  }
}

// ============================================================================
// VIEW 3: Sponsorizza Ora (Manual Bulk Sponsor)
// ============================================================================
function bindManualSponsorEvents() {
  $("#manualAdAccount")?.addEventListener("change", (e) => onManualAccountChange(e.target.value));
  $("#manualCampaign")?.addEventListener("change", (e) => onManualCampaignChange($("#manualAdAccount")?.value, e.target.value));
  $("#manualPlatform")?.addEventListener("change", () => populateManualSources($("#manualAdAccount")?.value));
  $("#manualLoadPostsBtn")?.addEventListener("click", loadManualSourcePosts);

  $("#manualSelectAllBtn")?.addEventListener("click", () => {
    state.manualPosts.forEach((p) => state.manualSelectedPostIds.add(p.id));
    renderManualPostsList();
  });

  $("#manualDeselectAllBtn")?.addEventListener("click", () => {
    state.manualSelectedPostIds.clear();
    renderManualPostsList();
  });

  $("#manualSponsorBtn")?.addEventListener("click", executeManualBulkSponsor);
}

async function onManualAccountChange(accountId) {
  if (!accountId) return;
  await Promise.all([
    populateManualSources(accountId),
    populateManualCampaigns(accountId),
    populateManualRules(accountId)
  ]);
}

async function populateManualSources(accountId) {
  const sel = $("#manualSource");
  if (!sel || !accountId) return;
  sel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const sources = await fetchSourcesForAccount(accountId);
    const platform = $("#manualPlatform")?.value || "Facebook";
    const list = platform === "Facebook" ? (sources.facebookPages || []) : (sources.instagramAccounts || []);
    sel.innerHTML = list.length
      ? list.map((s) => `<option value="${escapeHtml(s.id)}" data-page-id="${escapeHtml(s.pageId || "")}">${escapeHtml(s.label || s.name || s.id)}</option>`).join("")
      : `<option value="">Nessun profilo ${platform}</option>`;
  } catch {
    sel.innerHTML = `<option value="">Errore lettura profili</option>`;
  }
}

async function populateManualCampaigns(accountId) {
  const sel = $("#manualCampaign");
  if (!sel || !accountId) return;
  sel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const campaigns = await fetchCampaignsForAccount(accountId);
    sel.innerHTML = campaigns.length
      ? campaigns.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join("")
      : `<option value="">Nessuna campagna</option>`;
    if (campaigns[0]?.id) {
      await onManualCampaignChange(accountId, campaigns[0].id);
    }
  } catch {
    sel.innerHTML = `<option value="">Errore campagne</option>`;
  }
}

async function onManualCampaignChange(accountId, campaignId) {
  const sel = $("#manualAdset");
  if (!sel || !accountId || !campaignId) return;
  sel.innerHTML = `<option value="">Caricamento...</option>`;
  try {
    const adsets = await fetchAdsetsForCampaign(accountId, campaignId);
    sel.innerHTML = adsets.length
      ? adsets.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join("")
      : `<option value="">Nessun gruppo inserzioni</option>`;
  } catch {
    sel.innerHTML = `<option value="">Errore AdSet</option>`;
  }
}

async function populateManualRules(accountId) {
  const sel = $("#manualRule");
  if (!sel || !accountId) return;
  try {
    const rules = await fetchRulesForAccount(accountId);
    sel.innerHTML = `<option value="">Nessuna regola</option>` +
      rules.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`).join("");
  } catch {
    sel.innerHTML = `<option value="">Nessuna regola</option>`;
  }
}

async function loadManualSourcePosts() {
  const platform = $("#manualPlatform")?.value || "Facebook";
  const sourceId = $("#manualSource")?.value || "";
  const pageId = $("#manualSource")?.selectedOptions?.[0]?.dataset?.pageId || "";
  const kw = ($("#manualKeywordFilter")?.value || "").toLowerCase().trim();
  const listEl = $("#manualPostsList");

  if (!sourceId) {
    showBanner("Seleziona una Pagina Facebook o un Profilo Instagram.", "error");
    return;
  }

  if (listEl) listEl.innerHTML = `<div class="empty-box"><p>Caricamento ultimi post pubblicati...</p></div>`;

  try {
    let raw = [];
    if (platform === "Facebook") {
      const res = await api(`/api/meta/facebook-posts?pageId=${encodeURIComponent(sourceId)}&limit=25`);
      raw = (res.data || []).map((p) => ({
        id: p.id,
        text: p.message || p.attachments?.data?.[0]?.title || "(Post senza testo)",
        date: p.created_time,
        permalink: p.permalink_url || ""
      }));
    } else {
      const res = await api(`/api/meta/instagram-media?instagramId=${encodeURIComponent(sourceId)}&pageId=${encodeURIComponent(pageId)}&limit=25`);
      raw = (res.data || []).map((m) => ({
        id: m.id,
        text: m.caption || "(Post Instagram senza didascalia)",
        date: m.timestamp,
        permalink: m.permalink || ""
      }));
    }

    if (kw) raw = raw.filter((p) => p.text.toLowerCase().includes(kw));

    state.manualPosts = raw;
    state.manualSelectedPostIds.clear();
    renderManualPostsList();
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="empty-box"><p style="color: var(--danger);">${escapeHtml(err.message)}</p></div>`;
  }
}

function renderManualPostsList() {
  const listEl = $("#manualPostsList");
  const countEl = $("#manualSelectedCount");
  const sponsorBtn = $("#manualSponsorBtn");
  if (!listEl) return;

  if (countEl) countEl.textContent = String(state.manualSelectedPostIds.size);
  if (sponsorBtn) sponsorBtn.disabled = state.manualSelectedPostIds.size === 0;

  if (!state.manualPosts.length) {
    listEl.innerHTML = `<div class="empty-box"><p>Nessun post trovato per il profilo selezionato.</p></div>`;
    return;
  }

  listEl.innerHTML = state.manualPosts.map((p) => {
    const checked = state.manualSelectedPostIds.has(p.id);
    return `
      <label class="manual-post-item">
        <input type="checkbox" class="js-manual-post-chk" data-id="${escapeHtml(p.id)}" ${checked ? "checked" : ""}>
        <div class="manual-post-content">
          <p class="manual-post-text">${escapeHtml(p.text.slice(0, 220))}</p>
          <div class="manual-post-meta">
            <span>Pubblicato: ${escapeHtml(formatDateTime(p.date))}</span>
            <span>ID: ${escapeHtml(p.id)}</span>
          </div>
        </div>
      </label>
    `;
  }).join("");

  listEl.querySelectorAll(".js-manual-post-chk").forEach((chk) => {
    chk.addEventListener("change", () => {
      const id = chk.dataset.id;
      if (chk.checked) state.manualSelectedPostIds.add(id);
      else state.manualSelectedPostIds.delete(id);
      if (countEl) countEl.textContent = String(state.manualSelectedPostIds.size);
      if (sponsorBtn) sponsorBtn.disabled = state.manualSelectedPostIds.size === 0;
    });
  });
}

async function executeManualBulkSponsor() {
  const adAccountId = $("#manualAdAccount")?.value || "";
  const adAccountObj = state.allAdAccounts.find((a) => a.id === adAccountId);
  const adsetId = $("#manualAdset")?.value || "";
  const platform = $("#manualPlatform")?.value || "Facebook";
  const sourceId = $("#manualSource")?.value || "";
  const sourceName = $("#manualSource")?.selectedOptions?.[0]?.textContent || "";
  const pageId = $("#manualSource")?.selectedOptions?.[0]?.dataset?.pageId || (platform === "Facebook" ? sourceId : "");
  const adStatus = $("#manualAdStatus")?.value || "PAUSED";
  const ruleId = $("#manualRule")?.value || "";
  const ctaLink = ($("#manualCtaLink")?.value || "").trim();
  const ctaType = $("#manualCtaType")?.value || "LEARN_MORE";

  if (!adAccountId || !adsetId || !state.manualSelectedPostIds.size) {
    showBanner("Seleziona Account, Gruppo Inserzioni e almeno un post.", "error");
    return;
  }

  const btn = $("#manualSponsorBtn");
  const spinner = $("#manualSponsorSpinner");
  if (btn) btn.disabled = true;
  if (spinner) spinner.hidden = false;

  try {
    const selectedPosts = state.manualPosts.filter((p) => state.manualSelectedPostIds.has(p.id));
    const adsPayload = selectedPosts.map((p) => ({
      id: p.id,
      sourcePostId: p.id,
      sourceName,
      permalink: p.permalink || "",
      platform,
      pageId,
      instagramAccountId: platform === "Instagram" ? sourceId : null,
      adsetId,
      ruleId: ruleId || null,
      ctaLink,
      ctaType,
      adName: `ADV - ${platform === "Facebook" ? "FB" : "IG"} - ${p.text.slice(0, 30).replace(/[\r\n]+/g, " ")}`
    }));

    const res = await api("/api/meta/create-ads", {
      method: "POST",
      body: JSON.stringify({
        adAccountId,
        adAccountName: adAccountObj?.name || adAccountId,
        status: adStatus,
        ads: adsPayload
      })
    });

    const results = res.data || [];
    const okCount = results.filter((r) => r.ok).length;
    const errCount = results.length - okCount;
    const firstError = results.find((r) => !r.ok)?.error || "";

    showBanner(
      errCount > 0
        ? `Create ${okCount} inserzioni, ${errCount} errori: ${firstError}`
        : `Sponsorizzazione completata: ${okCount} inserzioni create su Meta Ads!`,
      errCount > 0 ? "error" : "success"
    );
    state.manualSelectedPostIds.clear();
    renderManualPostsList();
    await loadLogsAndHistory();
  } catch (err) {
    showBanner(err.message, "error");
  } finally {
    if (btn) btn.disabled = false;
    if (spinner) spinner.hidden = true;
  }
}

// ============================================================================
// VIEW 4: Storico e Registro Attivita
// ============================================================================
function bindLogsEvents() {
  $("#refreshLogsBtn")?.addEventListener("click", loadLogsAndHistory);
}

async function loadLogsAndHistory() {
  try {
    const [postsRes, logsRes] = await Promise.all([
      api("/api/processed-posts?limit=100"),
      api("/api/logs?limit=50")
    ]);

    const posts = postsRes.data || [];
    const logs = logsRes.data || [];

    const kpiProc = $("#kpiProcessedPosts");
    if (kpiProc) kpiProc.textContent = String(posts.filter((p) => p.status === "SUCCESS").length);

    renderProcessedPostsTable(posts);
    renderExecutionLogsTable(logs);
  } catch (err) {
    console.warn("Logs load error:", err.message);
  }
}

function renderProcessedPostsTable(posts) {
  const tbody = $("#processedPostsTableBody");
  if (!tbody) return;

  if (!posts.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color: var(--text-muted);">Nessun post sponsorizzato in archivio.</td></tr>`;
    return;
  }

  tbody.innerHTML = posts.map((p) => `
    <tr>
      <td>${escapeHtml(formatDateTime(p.created_at))}</td>
      <td>
        <strong style="color: var(--text-primary);">${escapeHtml(p.platform || "-")}</strong><br>
        <small>${escapeHtml(p.source_name || p.source_id || "")}</small>
      </td>
      <td title="${escapeHtml(p.post_message || "")}">
        ${escapeHtml((p.post_message || p.post_id || "").slice(0, 65))}
      </td>
      <td>
        <strong style="color: var(--text-primary);">${escapeHtml(p.ad_name || "-")}</strong><br>
        <code style="font-size: 0.72rem;">${escapeHtml(p.ad_id || p.error_message || "")}</code>
      </td>
      <td>
        <span class="status-pill ${escapeHtml(p.status || "SUCCESS")}">${escapeHtml(p.status || "SUCCESS")}</span>
      </td>
      <td>
        <button class="btn btn-ghost btn-xs js-del-proc" data-id="${escapeHtml(p.post_id)}" type="button" title="Rimuove il blocco anti-duplicato per consentire una nuova sponsorizzazione">
          Sblocca
        </button>
      </td>
    </tr>
  `).join("");

  tbody.querySelectorAll(".js-del-proc").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await api(`/api/processed-posts/${encodeURIComponent(btn.dataset.id)}`, { method: "DELETE" });
        showBanner("Post sbloccato: potra essere nuovamente sponsorizzato.", "info");
        await loadLogsAndHistory();
        await loadTimelineFeed();
      } catch (err) {
        showBanner(err.message, "error");
      }
    });
  });
}

function extractLogErrorSummary(logRow) {
  if (!logRow || !logRow.details) return "";
  let details = logRow.details;
  if (typeof details === "string") {
    try {
      details = JSON.parse(details);
    } catch {
      return details.slice(0, 140);
    }
  }
  if (!details || typeof details !== "object") return "";
  if (Array.isArray(details.errors) && details.errors.length > 0) {
    const first = details.errors[0];
    const meta = first?.meta || {};
    const codeTag = meta.code ? `(#${meta.code}${meta.error_subcode ? `/${meta.error_subcode}` : ""})` : "";
    const detailText = [meta.error_user_title, meta.error_user_msg, first.error].filter(Boolean).join(" — ");
    return [codeTag, detailText].filter(Boolean).join(" ").trim();
  }
  if (details.error) {
    return String(details.error);
  }
  return "";
}

function renderExecutionLogsTable(logs) {
  const tbody = $("#executionLogsTableBody");
  if (!tbody) return;

  if (!logs.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color: var(--text-muted);">Nessun controllo ancora registrato.</td></tr>`;
    return;
  }

  tbody.innerHTML = logs.map((l) => {
    const hasErr = Number(l.errors_count) > 0;
    const errSummary = hasErr ? extractLogErrorSummary(l) : "";
    return `
      <tr>
        <td>${escapeHtml(formatDateTime(l.executed_at))}</td>
        <td><strong style="color: var(--text-primary);">${escapeHtml(l.automation_name || "Controllo Globale")}</strong></td>
        <td><code>${escapeHtml(l.trigger_type || "CRON")}</code></td>
        <td>${escapeHtml(l.posts_found ?? 0)}</td>
        <td><strong style="color: var(--neon);">${escapeHtml(l.ads_created ?? 0)}</strong></td>
        <td>
          <span class="status-pill ${hasErr ? "ERROR" : "SUCCESS"}" ${errSummary ? `title="${escapeHtml(errSummary)}"` : ""}>
            ${hasErr ? `${l.errors_count} ERRORI` : "OK"}
          </span>
          ${errSummary ? `<div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 4px; max-width: 280px;">${escapeHtml(errSummary.slice(0, 160))}</div>` : ""}
        </td>
      </tr>
    `;
  }).join("");
}

// ============================================================================
// Initialization
// ============================================================================
document.addEventListener("DOMContentLoaded", async () => {
  bindAuthEvents();
  bindNavigation();
  bindAutomationModal();
  bindTimelineEvents();
  bindManualSponsorEvents();
  bindLogsEvents();

  await checkAuthStatus();
  updateAuthUI();

  if (state.authenticated) {
    await bootDashboardData();
  }
});
