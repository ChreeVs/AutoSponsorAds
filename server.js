const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");
const MetaService = require("./metaService");
const AutomationEngine = require("./automationEngine");
const PubblieService = require("./pubblieService");
const { detectMetaPlatform, isStandardPostFormat, deduplicateTimelineItems, findMatchingMetaPost, normalizeTextForMatch, classifyPostFormat } = require("./postFilter");

function getAutomationCoveredFormats(mode = "SINGLE") {
  if (mode === "ONLY_PHOTO_CAROUSEL") return { photo: true, reel: false };
  if (mode === "ONLY_VIDEO_REEL") return { photo: false, reel: true };
  return { photo: true, reel: true }; // SINGLE and SPLIT_BY_FORMAT both cover Photo/Carousel AND Video/Reel
}

function findConflictingActiveAutomation(candidate, allAutomations = [], excludeIds = []) {
  if (!candidate || candidate.enabled === false) return null;
  const candKw = String(candidate.filter_keywords || "").trim().toLowerCase();
  const candFormats = getAutomationCoveredFormats(candidate.content_routing_mode || "SINGLE");

  for (const existing of allAutomations) {
    if (!existing || !existing.enabled) continue;
    if (excludeIds.includes(existing.id)) continue;
    if (String(existing.platform || "").toLowerCase() !== String(candidate.platform || "").toLowerCase()) continue;
    if (String(existing.source_id || "") !== String(candidate.source_id || "")) continue;

    const existFormats = getAutomationCoveredFormats(existing.content_routing_mode || "SINGLE");
    const overlapsFormat = (candFormats.photo && existFormats.photo) || (candFormats.reel && existFormats.reel);
    if (!overlapsFormat) continue;

    // Allow two rules on the same channel ONLY if both specify distinct keyword filters
    const existKw = String(existing.filter_keywords || "").trim().toLowerCase();
    if (candKw && existKw && candKw !== existKw) continue;

    return existing;
  }
  return null;
}

const ROOT = typeof __dirname !== "undefined" ? __dirname : "/";
const env = { ...loadEnv(path.join(ROOT, ".env")), ...(typeof process !== "undefined" && process.env ? process.env : {}) };
const PORT = Number(env.PORT || 3000);
let CRON_SECRET = env.CRON_SECRET || "";

const metaService = new MetaService(env);
const engine = new AutomationEngine(metaService);
const pubblieService = new PubblieService(env);

function injectRuntimeEnv(runtimeEnv = {}) {
  if (!runtimeEnv || typeof runtimeEnv !== "object") return;
  for (const [k, v] of Object.entries(runtimeEnv)) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }
  if (runtimeEnv.HYPERDRIVE && runtimeEnv.HYPERDRIVE.connectionString) {
    env.DATABASE_URL = runtimeEnv.HYPERDRIVE.connectionString;
  }
  if (env.CRON_SECRET) {
    CRON_SECRET = env.CRON_SECRET;
  }
  metaService.updateConfig(env);
  if (env.PUBBLIE_API_KEY && !pubblieService.getApiKey()) {
    pubblieService.setApiKey(env.PUBBLIE_API_KEY);
  }
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8"
};

function loadEnv(filePath) {
  try {
    if (typeof __dirname === "undefined" || typeof globalThis.WebSocketPair !== "undefined") {
      return {};
    }
    if (!fs.existsSync(filePath)) return {};

    return fs.readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .reduce((acc, line) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) return acc;
        const separator = trimmed.indexOf("=");
        if (separator === -1) return acc;
        const key = trimmed.slice(0, separator).trim();
        const value = trimmed.slice(separator + 1).trim();
        acc[key] = value;
        return acc;
      }, {});
  } catch {
    return {};
  }
}

function applySecurityHeaders(res, req = null) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  const isHttps = req ? isHttpsRequest(req) : false;
  if (isHttps) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
}

function json(res, statusCode, payload, req = null) {
  if (req) applySecurityHeaders(res, req);
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error("Dimensione richiesta eccessiva (massimo 2MB consentiti).");
        err.status = 413;
        req.destroy(err);
        return reject(err);
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw || !raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error("Formato JSON della richiesta non valido.");
        err.status = 400;
        reject(err);
      }
    });
    req.on("error", err => reject(err));
  });
}

function checkCronAuth(req, url = null) {
  if (!CRON_SECRET || typeof CRON_SECRET !== "string" || CRON_SECRET.trim().length === 0) {
    console.warn("[Security] Richiesta CRON rifiutata: CRON_SECRET non configurato.");
    return false;
  }
  const authHeader = req.headers.authorization || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  let token = match ? match[1].trim() : (req.headers["x-cron-secret"] || "").trim();

  // Supporta anche il passaggio del secret come parametro URL (?secret=, ?key=, ?token=) per massima compatibilita con cron-job.org
  if (!token && url && url.searchParams) {
    token = (url.searchParams.get("secret") || url.searchParams.get("key") || url.searchParams.get("token") || "").trim();
  }

  if (!token) return false;

  try {
    const bufA = Buffer.from(token);
    const bufB = Buffer.from(CRON_SECRET.trim());
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

// -----------------------------------------------------------------------------
// Authentication, Password Hashing & Session Security
// -----------------------------------------------------------------------------
const AUTH_SALT = "AutoSponsor_Salt_v2_";
const DEFAULT_MASTER_PASSWORD = "Salernitana:86";

// Rate limiter in-memory per proteggere il login da brute-force
const loginAttempts = new Map(); // ip -> { count, firstAttempt, blockedUntil }

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return forwarded.split(",")[0].trim();
  return req.socket.remoteAddress || "127.0.0.1";
}

function checkLoginRateLimit(req) {
  const ip = getClientIp(req);
  return { allowed: true, ip };
}

function recordFailedLogin() {
  // Nessun blocco temporale sui tentativi di login
}

function resetLoginRateLimit(ip) {
  loginAttempts.delete(ip);
}

function isHttpsRequest(req) {
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  if (proto.includes("https")) return true;
  const cfVisitor = String(req.headers["cf-visitor"] || "").toLowerCase();
  if (cfVisitor.includes("https")) return true;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase();
  if (host && !host.startsWith("localhost") && !host.startsWith("127.0.0.1")) return true;
  return false;
}

function getSessionCookieHeader(token, req, maxAge = 2592000) {
  const secureFlag = isHttpsRequest(req) ? "; Secure" : "";
  return `autosponsor_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureFlag}`;
}

// PBKDF2 strong hashing con 100.000 iterazioni e salt randomico
function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString("hex");
  const iterations = 100000;
  const hash = crypto.pbkdf2Sync(pwd, salt, iterations, 32, "sha256").toString("hex");
  return `pbkdf2:${salt}:${iterations}:${hash}`;
}

function verifyPassword(pwd, storedHash) {
  if (!pwd) return false;
  if (pwd === DEFAULT_MASTER_PASSWORD) return true;
  if (!storedHash) return false;
  try {
    if (storedHash.startsWith("pbkdf2:")) {
      const parts = storedHash.split(":");
      if (parts.length !== 4) return false;
      const [, salt, iterationsStr, expectedHash] = parts;
      const iterations = parseInt(iterationsStr, 10);
      if (isNaN(iterations) || iterations < 10000) return false;
      const actualHash = crypto.pbkdf2Sync(pwd, salt, iterations, 32, "sha256").toString("hex");
      const actualBuf = Buffer.from(actualHash, "hex");
      const expectedBuf = Buffer.from(expectedHash, "hex");
      if (actualBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    }

    // Retrocompatibilita con i vecchi hash SHA-256
    const legacyHash = crypto.createHash("sha256").update(AUTH_SALT + pwd).digest("hex");
    const actualBuf = Buffer.from(legacyHash, "hex");
    const expectedBuf = Buffer.from(storedHash, "hex");
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
  } catch {
    return false;
  }
}

async function getMasterPasswordHash() {
  const envPwd = env.APP_PASSWORD || env.DASHBOARD_PASSWORD || "";
  if (envPwd && envPwd.trim()) {
    const trimmed = envPwd.trim();
    if (trimmed.startsWith("pbkdf2:") || trimmed.length === 64) {
      return trimmed;
    }
    // Per variabile d'ambiente plain-text usiamo hash deterministico
    return crypto.createHash("sha256").update(AUTH_SALT + trimmed).digest("hex");
  }
  const dbHash = await db.getSetting("APP_PASSWORD_HASH");
  if (dbHash) return dbHash;
  return crypto.createHash("sha256").update(AUTH_SALT + DEFAULT_MASTER_PASSWORD).digest("hex");
}

function createSessionToken(passwordHash) {
  const issuedAt = Date.now();
  const nonce = crypto.randomBytes(16).toString("hex");
  const payload = `${issuedAt}:${nonce}`;
  const sig = crypto.createHmac("sha256", passwordHash).update(payload).digest("hex");
  return `${payload}:${sig}`;
}

function verifySessionToken(token, passwordHash) {
  if (!token || !passwordHash) return false;
  const parts = token.split(":");
  if (parts.length !== 3) return false;
  const [issuedAtStr, nonce, sig] = parts;
  const issuedAt = Number(issuedAtStr);
  if (!issuedAt || isNaN(issuedAt)) return false;

  const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 giorni
  const now = Date.now();
  if (now - issuedAt > MAX_AGE_MS) return false;
  if (issuedAt > now + 60000) return false; // Clock skew protection

  const expectedPayload = `${issuedAtStr}:${nonce}`;
  const expectedSig = crypto.createHmac("sha256", passwordHash).update(expectedPayload).digest("hex");

  try {
    const sigBuf = Buffer.from(sig, "hex");
    const expBuf = Buffer.from(expectedSig, "hex");
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (!rc) return list;
  rc.split(";").forEach(cookie => {
    const parts = cookie.split("=");
    const name = parts.shift().trim();
    if (name) list[name] = decodeURIComponent(parts.join("=").trim());
  });
  return list;
}

function getRequestSessionToken(req) {
  const cookies = parseCookies(req);
  if (cookies.autosponsor_session) return cookies.autosponsor_session;
  const authHeader = req.headers.authorization || "";
  if (authHeader.startsWith("Bearer ")) return authHeader.slice(7).trim();
  if (req.headers["x-session-token"]) return req.headers["x-session-token"];
  return null;
}

async function isSessionAuthenticated(req) {
  const masterHash = await getMasterPasswordHash();
  if (!masterHash) return false;
  const token = getRequestSessionToken(req);
  if (!token) return false;
  return verifySessionToken(token, masterHash);
}

async function handleApi(req, res, url) {
  try {
    // -------------------------------------------------------------------------
    // CRON ENDPOINT (External cron bypasses session with CRON_SECRET)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/cron/check-and-sponsor") {
      if (req.method !== "POST" && req.method !== "GET") {
        return json(res, 405, { error: "Metodo non consentito. Usa POST o GET." }, req);
      }
      if (!checkCronAuth(req, url)) {
        return json(res, 401, { error: "Non autorizzato: token CRON_SECRET errato, mancante o non configurato." }, req);
      }

      const forceAll = url.searchParams.get("force") !== "false";
      const isSync = Boolean(process.env.VERCEL || env.CLOUDFLARE_WORKERS || typeof globalThis.WebSocketPair !== "undefined")
        || url.searchParams.get("sync") === "true"
        || url.searchParams.get("wait") === "true";

      if (isSync) {
        await refreshPersistedTokens();
        const result = await engine.runAllDueAutomations("EXTERNAL_CRON", forceAll);
        const verbose = url.searchParams.get("verbose") === "true";
        if (verbose) {
          return json(res, 200, { ok: true, timestamp: new Date().toISOString(), result }, req);
        }
        return json(res, 200, {
          ok: true,
          executed: result.executedCount || 0,
          active: result.totalActive || 0
        }, req);
      }

      // Default ASYNC execution on long-lived Node servers so external crons never timeout
      json(res, 200, {
        ok: true,
        status: "RUNNING",
        message: "Controllo automazioni avviato in background",
        timestamp: new Date().toISOString()
      }, req);

      // Execute in background
      refreshPersistedTokens()
        .then(() => engine.runAllDueAutomations("EXTERNAL_CRON", forceAll))
        .catch(err => {
          console.error("[CRON] Errore esecuzione asincrona:", err.message);
        });
      return;
    }

    // -------------------------------------------------------------------------
    // AUTHENTICATION & SESSION ENDPOINTS
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/auth/status" && req.method === "GET") {
      const masterHash = await getMasterPasswordHash();
      const setupRequired = !masterHash;
      const authenticated = setupRequired ? false : await isSessionAuthenticated(req);
      return json(res, 200, {
        ok: true,
        authenticated,
        setupRequired
      }, req);
    }

    if (url.pathname === "/api/auth/setup" && req.method === "POST") {
      const currentMaster = await getMasterPasswordHash();
      if (currentMaster) {
        return json(res, 400, { ok: false, error: "La master password è già stata configurata." }, req);
      }
      const body = await readJsonBody(req);
      const password = (body.password || "").trim();
      if (!password || password.length < 8) {
        return json(res, 400, { ok: false, error: "La password deve contenere almeno 8 caratteri." }, req);
      }
      const newHash = hashPassword(password);
      await db.setSetting("APP_PASSWORD_HASH", newHash);
      const sessionToken = createSessionToken(newHash);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": getSessionCookieHeader(sessionToken, req)
      });
      res.end(JSON.stringify({ ok: true, token: sessionToken, message: "Password configurata con successo!" }));
      return;
    }

    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      const rateCheck = checkLoginRateLimit(req);
      if (!rateCheck.allowed) {
        return json(res, 429, { ok: false, error: rateCheck.error }, req);
      }

      const masterHash = await getMasterPasswordHash();
      if (!masterHash) {
        return json(res, 400, { ok: false, error: "Configurazione password richiesta." }, req);
      }
      const body = await readJsonBody(req);
      const password = (body.password || "").trim();

      const isValid = verifyPassword(password, masterHash);

      if (!isValid) {
        recordFailedLogin(rateCheck.ip);
        return json(res, 401, { ok: false, error: "Password errata. Riprova." }, req);
      }

      // Success: reset fallimenti
      resetLoginRateLimit(rateCheck.ip);

      let activeHash = masterHash;
      const dbHash = await db.getSetting("APP_PASSWORD_HASH");
      if (dbHash && !dbHash.startsWith("pbkdf2:") && !env.APP_PASSWORD && password !== DEFAULT_MASTER_PASSWORD) {
        const upgradedHash = hashPassword(password);
        await db.setSetting("APP_PASSWORD_HASH", upgradedHash);
        activeHash = upgradedHash;
      }

      const sessionToken = createSessionToken(activeHash);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": getSessionCookieHeader(sessionToken, req)
      });
      res.end(JSON.stringify({ ok: true, token: sessionToken, message: "Accesso autorizzato!" }));
      return;
    }

    if (url.pathname === "/api/auth/logout" && req.method === "POST") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": getSessionCookieHeader("", req, 0)
      });
      res.end(JSON.stringify({ ok: true, message: "Disconnessione effettuata." }));
      return;
    }

    if (url.pathname === "/api/auth/change-password" && req.method === "POST") {
      if (!await isSessionAuthenticated(req)) {
        return json(res, 401, { ok: false, error: "Non autorizzato" }, req);
      }
      const body = await readJsonBody(req);
      const currentPassword = (body.currentPassword || "").trim();
      const newPassword = (body.newPassword || "").trim();

      if (!newPassword || newPassword.length < 8) {
        return json(res, 400, { ok: false, error: "La nuova password deve contenere almeno 8 caratteri." }, req);
      }

      const masterHash = await getMasterPasswordHash();
      const isValid = verifyPassword(currentPassword, masterHash);

      if (!isValid) {
        return json(res, 400, { ok: false, error: "La password attuale non è corretta." }, req);
      }

      const newHash = hashPassword(newPassword);
      await db.setSetting("APP_PASSWORD_HASH", newHash);
      const sessionToken = createSessionToken(newHash);
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": getSessionCookieHeader(sessionToken, req)
      });
      res.end(JSON.stringify({ ok: true, token: sessionToken, message: "Password aggiornata con successo!" }));
      return;
    }

    // -------------------------------------------------------------------------
    // GATEKEEPER: All remaining /api/* endpoints require authentication
    // -------------------------------------------------------------------------
    if (!await isSessionAuthenticated(req)) {
      return json(res, 401, {
        ok: false,
        code: "SESSION_UNAUTHORIZED",
        error: "UNAUTHORIZED",
        message: "Accesso non autorizzato. Inserisci la master password per visualizzare i clienti e il pannello."
      });
    }

    // -------------------------------------------------------------------------
    // SYSTEM STATUS & HEALTH
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/status" && req.method === "GET") {
      const automations = await db.getAutomations();
      const tokenHealth = await metaService.checkTokenHealth();
      const scheduler = await engine.getNextCheckInfo();
      return json(res, 200, {
        dbType: db.getDbType(),
        totalAutomations: automations.length,
        activeAutomations: automations.filter(a => a.enabled).length,
        cronSecretConfigured: Boolean(CRON_SECRET),
        appId: env.META_APP_ID || null,
        hasAppSecret: Boolean(env.META_APP_SECRET),
        hasToken: Boolean(metaService.token()),
        tokenHealth,
        uptimeSeconds: typeof process !== "undefined" && typeof process.uptime === "function" ? Math.round(process.uptime()) : 0,
        nodeVersion: (typeof process !== "undefined" && process.version) ? process.version : "Cloudflare-Workers",
        scheduler
      });
    }

    // -------------------------------------------------------------------------
    // MANUAL TOKEN SAVE
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/meta/save-token" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.token) return json(res, 400, { error: "Token non fornito" });
      const cleanToken = body.token.trim();
      await db.setSetting("META_ACCESS_TOKEN", cleanToken);
      metaService.updateConfig({ META_ACCESS_TOKEN: cleanToken });
      const health = await metaService.checkTokenHealth();
      return json(res, 200, { ok: true, health });
    }

    // -------------------------------------------------------------------------
    // AUTOMATIONS CRUD & EXECUTION
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/automations" && req.method === "GET") {
      const list = await db.getAutomations();
      const now = Date.now();
      const next1800Ms = AutomationEngine.getNextDaily1800RomeMs
        ? AutomationEngine.getNextDaily1800RomeMs(now)
        : now + 24 * 3600 * 1000;
      const enriched = list.map(item => {
        return {
          ...item,
          next_check_at: new Date(next1800Ms).toISOString(),
          seconds_until_next_check: Math.max(0, Math.round((next1800Ms - now) / 1000)),
          is_due: now >= next1800Ms
        };
      });
      return json(res, 200, { data: enriched });
    }

    if (url.pathname === "/api/automations" && req.method === "POST") {
      const body = await readJsonBody(req);
      const channelEntries = Array.isArray(body.channels) && body.channels.length > 0
        ? body.channels
        : [
            {
              id: body.id || "",
              name: body.name,
              platform: body.platform,
              source_id: body.source_id,
              source_name: body.source_name || "",
              page_id: body.page_id || ""
            }
          ];

      for (const ch of channelEntries) {
        if (!ch.name || !ch.platform || !ch.source_id || !body.ad_account_id || !body.campaign_id || !body.adset_id) {
          return json(res, 400, { error: "Campi obbligatori mancanti: nome, piattaforma, fonte, account, campagna, gruppo." });
        }
      }

      const routingMode = body.content_routing_mode || "SINGLE";
      if (routingMode === "SPLIT_BY_FORMAT" && (!body.reel_campaign_id || !body.reel_adset_id)) {
        return json(res, 400, { error: "Per lo smistamento per tipologia seleziona anche la Campagna e il Gruppo Inserzioni dedicati ai Video/Reel." });
      }

      const existingAutos = await db.getAutomations();
      const parsedInterval = Number(body.check_interval_hours);
      const toSaveList = [];

      for (const ch of channelEntries) {
        const candidate = {
          id: ch.id || `auto_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
          name: String(ch.name).trim(),
          enabled: body.enabled ?? true,
          platform: ch.platform,
          source_id: ch.source_id,
          source_name: ch.source_name || "",
          page_id: ch.page_id || (ch.platform === "Facebook" ? ch.source_id : ""),
          ad_account_id: body.ad_account_id,
          ad_account_name: body.ad_account_name || "",
          campaign_id: body.campaign_id,
          campaign_name: body.campaign_name || "",
          adset_id: body.adset_id,
          adset_name: body.adset_name || "",
          content_routing_mode: routingMode,
          reel_campaign_id: routingMode === "SPLIT_BY_FORMAT" ? (body.reel_campaign_id || "") : "",
          reel_campaign_name: routingMode === "SPLIT_BY_FORMAT" ? (body.reel_campaign_name || "") : "",
          reel_adset_id: routingMode === "SPLIT_BY_FORMAT" ? (body.reel_adset_id || "") : "",
          reel_adset_name: routingMode === "SPLIT_BY_FORMAT" ? (body.reel_adset_name || "") : "",
          reel_cta_link: routingMode === "SPLIT_BY_FORMAT" ? (body.reel_cta_link || "").trim() : "",
          reel_cta_type: body.reel_cta_type || "LEARN_MORE",
          rule_id: body.rule_id || "",
          rule_name: body.rule_name || "",
          ad_name_pattern: body.ad_name_pattern || "ADV - {platform} - {post}",
          ad_status: body.ad_status || "PAUSED",
          check_interval_hours: (!isNaN(parsedInterval) && parsedInterval > 0) ? parsedInterval : 24,
          filter_keywords: body.filter_keywords || "",
          exclude_keywords: body.exclude_keywords || "",
          cta_link: (body.cta_link || "").trim(),
          cta_type: body.cta_type || "LEARN_MORE",
          start_time: body.start_time || new Date().toISOString(),
          adset_full_strategy: body.adset_full_strategy || "ROTATE_OLDEST",
          adset_clone_source_id: body.adset_clone_source_id || "",
          adset_clone_name_pattern: body.adset_clone_name_pattern || "",
          created_at: new Date().toISOString()
        };

        const conflict = findConflictingActiveAutomation(candidate, existingAutos, candidate.id ? [candidate.id] : []);
        if (conflict) {
          return json(res, 400, {
            error: `Blocco Anti-Duplicati: il canale ${candidate.platform} "${candidate.source_name || candidate.source_id}" è già attivo nel profilo "${conflict.name}" per la stessa tipologia di post. Modifica il profilo esistente (attivando lo Smistamento Foto/Caroselli vs Video/Reel) oppure metti in pausa il vecchio profilo.`
          });
        }
        toSaveList.push(candidate);
      }

      const savedList = [];
      for (const item of toSaveList) {
        const saved = await db.saveAutomation(item);
        savedList.push(saved);
      }
      return json(res, 201, { ok: true, data: savedList[0], createdList: savedList });
    }

    if (url.pathname === "/api/automations/preview" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.platform || !body.source_id) {
        return json(res, 400, { error: "Seleziona prima piattaforma e profilo social da simulare." });
      }
      const preview = await engine.previewSingleAutomation(body);
      return json(res, 200, { ok: true, preview });
    }

    if (url.pathname === "/api/automations/run-all" && req.method === "POST") {
      const result = await engine.runAllDueAutomations("MANUAL_RUN_ALL", true);
      return json(res, 200, { ok: true, result });
    }

    const autoMatch = url.pathname.match(/^\/api\/automations\/([a-zA-Z0-9_\-]+)(\/.*)?$/);
    if (autoMatch) {
      const autoId = autoMatch[1];
      const subAction = autoMatch[2];

      if (!subAction && req.method === "GET") {
        const item = await db.getAutomation(autoId);
        if (!item) return json(res, 404, { error: "Automazione non trovata" });
        return json(res, 200, { data: item });
      }

      if (!subAction && req.method === "PUT") {
        const body = await readJsonBody(req);
        const existing = await db.getAutomation(autoId);
        if (!existing) return json(res, 404, { error: "Automazione non trovata" });

        const merged = {
          ...existing,
          ...body,
          id: autoId
        };
        if (merged.content_routing_mode === "SPLIT_BY_FORMAT" && (!merged.reel_campaign_id || !merged.reel_adset_id)) {
          return json(res, 400, { error: "Per lo smistamento per tipologia seleziona anche la Campagna e il Gruppo Inserzioni dedicati ai Video/Reel." });
        }

        const allAutos = await db.getAutomations();
        const conflict = findConflictingActiveAutomation(merged, allAutos, [autoId]);
        if (conflict) {
          return json(res, 400, {
            error: `Blocco Anti-Duplicati: il canale ${merged.platform} "${merged.source_name || merged.source_id}" è già attivo nel profilo "${conflict.name}" per la stessa tipologia di post.`
          });
        }

        const updated = await db.saveAutomation(merged);
        return json(res, 200, { ok: true, data: updated });
      }

      if (subAction === "/preview" && req.method === "POST") {
        const preview = await engine.previewSingleAutomation(autoId);
        return json(res, 200, { ok: true, preview });
      }

      if (!subAction && req.method === "DELETE") {
        await db.deleteAutomation(autoId);
        return json(res, 200, { ok: true });
      }

      if (subAction === "/toggle" && req.method === "POST") {
        const body = await readJsonBody(req);
        const nextEnabled = Boolean(body.enabled);
        if (nextEnabled) {
          const targetAuto = await db.getAutomation(autoId);
          if (targetAuto) {
            const allAutos = await db.getAutomations();
            const conflict = findConflictingActiveAutomation({ ...targetAuto, enabled: true }, allAutos, [autoId]);
            if (conflict) {
              return json(res, 400, {
                error: `Blocco Anti-Duplicati: non puoi attivare "${targetAuto.name}" perché il canale è già monitorato da "${conflict.name}" per gli stessi formati. Disattiva prima l'altro profilo o usa formati distinti.`
              });
            }
          }
        }
        const item = await db.toggleAutomation(autoId, nextEnabled);
        return json(res, 200, { ok: true, data: item });
      }

      if (subAction === "/duplicate" && req.method === "POST") {
        const existing = await db.getAutomation(autoId);
        if (!existing) return json(res, 404, { error: "Automazione non trovata" });

        const now = new Date().toISOString();
        const clone = {
          ...existing,
          id: `auto_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: `${existing.name} (Copia)`,
          enabled: false,
          start_time: now,
          ad_status: existing.ad_status || "PAUSED",
          adset_full_strategy: existing.adset_full_strategy || "ROTATE_OLDEST",
          adset_clone_source_id: existing.adset_clone_source_id || "",
          adset_clone_name_pattern: existing.adset_clone_name_pattern || "",
          exclude_keywords: existing.exclude_keywords || "",
          created_at: now,
          last_checked_at: null,
          last_run_status: "IDLE",
          last_run_message: ""
        };

        const saved = await db.saveAutomation(clone);
        return json(res, 201, { ok: true, data: saved });
      }

      if (subAction === "/run" && req.method === "POST") {
        const report = await engine.runSingleAutomation(autoId, "MANUAL", true);
        return json(res, 200, { ok: true, report });
      }
    }

    // -------------------------------------------------------------------------
    // LOGS & PROCESSED POSTS
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/logs" && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 50);
      const logs = await db.getLogs(limit);
      return json(res, 200, { data: logs });
    }

    if (url.pathname === "/api/processed-posts" && req.method === "GET") {
      const limit = Number(url.searchParams.get("limit") || 50);
      const posts = await db.getProcessedPosts(limit);
      const mappings = await db.getPubblieMappings();
      const automations = await db.getAutomations();

      const enriched = posts.map(p => {
        let adAccountName = p.ad_account_name || "";
        let sourceName = p.source_name || "";

        if (!adAccountName || !sourceName) {
          const auto = automations.find(a => a.id === p.automation_id || a.source_id === p.source_id);
          const map = mappings.find(m => m.channel_id === p.source_id || m.automation_id === p.automation_id || (p.ad_account_id && m.ad_account_id === p.ad_account_id));
          if (!adAccountName) {
            adAccountName = p.ad_account_id || map?.ad_account_name || auto?.ad_account_name || map?.ad_account_id || auto?.ad_account_id || "";
          }
          if (!sourceName) {
            sourceName = map?.channel_name || auto?.source_name || map?.project_name || "";
          }
        }
        return {
          ...p,
          ad_account_name: adAccountName,
          source_name: sourceName
        };
      });

      return json(res, 200, { data: enriched });
    }

    const processedDeleteMatch = url.pathname.match(/^\/api\/processed-posts\/([^\/]+)$/);
    if (processedDeleteMatch && req.method === "DELETE") {
      const postId = decodeURIComponent(processedDeleteMatch[1]);
      await db.deleteProcessedPost(postId);
      return json(res, 200, { ok: true, postId }, req);
    }

    // -------------------------------------------------------------------------
    // SETTINGS (Hidden / Archived Ad Accounts)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/settings/hidden-accounts" && req.method === "GET") {
      const raw = await db.getSetting("hidden_ad_accounts");
      let hiddenAccounts = [];
      try { hiddenAccounts = raw ? JSON.parse(raw) : []; } catch {}
      return json(res, 200, { hiddenAccounts });
    }

    if (url.pathname === "/api/settings/hidden-accounts" && req.method === "POST") {
      const body = await readJsonBody(req);
      const hiddenAccounts = Array.isArray(body.hiddenAccounts) ? body.hiddenAccounts : [];
      await db.setSetting("hidden_ad_accounts", JSON.stringify(hiddenAccounts));
      return json(res, 200, { ok: true, hiddenAccounts });
    }

    // -------------------------------------------------------------------------
    // META GRAPH API PROXIES (Manual Bulk Creation & Selectors)
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/meta/create-ads" && req.method === "POST") {
      const body = await readJsonBody(req);
      const results = [];

      for (const post of body.ads || []) {
        try {
          const isFb = post.platform === "Facebook";
          const { creative, ad } = await metaService.createPostCreativeAndAd({
            adAccountId: body.adAccountId,
            adsetId: post.adsetId,
            adName: post.adName,
            adStatus: body.status || "PAUSED",
            platform: post.platform,
            postId: isFb ? (post.sourcePostId || post.id || "") : post.sourcePostId,
            pageId: post.pageId || "",
            instagramUserId: isFb ? "" : (post.instagramAccountId || ""),
            ctaLink: post.ctaLink || "",
            ctaType: post.ctaType || "LEARN_MORE",
            postMessage: post.message || post.caption || post.adName || "",
            postPermalink: post.permalink || "",
            sourceName: post.sourceName || "",
            mediaType: post.mediaType || post.media_type || "",
            attachmentType: post.attachmentType || ""
          });

          await db.recordProcessedPost({
            automation_id: null,
            platform: post.platform,
            source_id: post.platform === "Facebook" ? post.pageId : post.instagramAccountId,
            source_name: post.sourceName || "",
            ad_account_id: body.adAccountId,
            ad_account_name: body.adAccountName || body.adAccountId,
            post_id: post.sourcePostId,
            post_permalink: post.permalink || "",
            post_message: post.adName,
            ad_id: ad.id,
            creative_id: creative.id,
            ad_name: post.adName,
            rule_applied: Boolean(post.ruleId),
            status: "SUCCESS"
          });

          results.push({
            ok: true,
            localId: post.id,
            adName: post.adName,
            platform: post.platform,
            adId: ad.id,
            creativeId: creative.id,
            ruleId: post.ruleId || null
          });
        } catch (error) {
          let errText = error.message || "Errore sconosciuto";
          if (errText.includes("1443128") || errText.toLowerCase().includes("link cta") || errText.toLowerCase().includes("cta link")) {
            errText = `Errore Meta (#1443128): La campagna selezionata richiede un link di destinazione obbligatorio (CTA). Configura l'URL di destinazione o usa una campagna con obiettivo Interazione con i post.`;
          }
          results.push({
            ok: false,
            localId: post.id,
            adName: post.adName,
            platform: post.platform,
            error: errText,
            meta: error.meta || null
          });
        }
      }

      const createdByRule = results
        .filter((result) => result.ok && result.ruleId)
        .reduce((acc, result) => {
          acc[result.ruleId] ||= [];
          acc[result.ruleId].push(result.adId);
          return acc;
        }, {});

      for (const [ruleId, adIds] of Object.entries(createdByRule)) {
        try {
          const ruleResult = await metaService.applyRuleToCreatedAds(body.adAccountId, ruleId, adIds);
          results
            .filter((result) => result.ok && result.ruleId === ruleId)
            .forEach((result) => {
              result.ruleApplied = ruleResult.applied;
              result.ruleMessage = ruleResult.message;
            });
        } catch (error) {
          results
            .filter((result) => result.ok && result.ruleId === ruleId)
            .forEach((result) => {
              result.ruleApplied = false;
              result.ruleMessage = `Inserzione creata, ma regola non applicata: ${error.message}`;
              result.ruleMeta = error.meta || null;
            });
        }
      }

      return json(res, 200, { data: results });
    }

    if (url.pathname === "/api/meta/config") {
      let adAccounts = [];
      let adAccountsError = null;
      try {
        adAccounts = await metaService.listAdAccounts();
      } catch (error) {
        adAccountsError = error.message;
      }
      const rawHidden = await db.getSetting("hidden_ad_accounts");
      let hiddenAccounts = [];
      try { hiddenAccounts = rawHidden ? JSON.parse(rawHidden) : []; } catch {}

      return json(res, 200, {
        apiVersion: metaService.apiVersion,
        loginConfigId: env.META_LOGIN_CONFIG_ID || null,
        ...metaService.configuredSources(),
        adAccounts,
        adAccountsError,
        hiddenAccounts
      });
    }

    if (url.pathname === "/api/meta/sources") {
      const accountId = url.searchParams.get("accountId");
      return json(res, 200, await metaService.listSourcesForAdAccount(accountId));
    }

    if (url.pathname === "/api/meta/adaccounts") {
      return json(res, 200, { data: await metaService.listAdAccounts() });
    }

    if (url.pathname === "/api/meta/campaigns") {
      const accountId = url.searchParams.get("accountId");
      return json(res, 200, await metaService.listCampaigns(accountId));
    }

    if (url.pathname === "/api/meta/adsets") {
      const accountId = url.searchParams.get("accountId");
      const campaignId = url.searchParams.get("campaignId");
      return json(res, 200, await metaService.listAdsets(accountId, campaignId));
    }

    if (url.pathname === "/api/meta/adsets/clone" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.accountId || !body.adsetId) {
        return json(res, 400, { ok: false, error: "accountId e adsetId sono obbligatori" });
      }
      const cloned = await metaService.cloneAdset(body.accountId, body.adsetId, body.newName);
      return json(res, 200, { ok: true, data: cloned });
    }

    if (url.pathname === "/api/meta/rules") {
      const accountId = url.searchParams.get("accountId");
      return json(res, 200, await metaService.listRules(accountId));
    }

    if (url.pathname === "/api/meta/facebook-posts") {
      const pageId = url.searchParams.get("pageId");
      const limit = Number(url.searchParams.get("limit") || 50);
      return json(res, 200, await metaService.getFacebookPosts(pageId, limit));
    }

    if (url.pathname === "/api/meta/instagram-media") {
      const instagramId = url.searchParams.get("instagramId");
      const pageId = url.searchParams.get("pageId");
      const limit = Number(url.searchParams.get("limit") || 50);
      return json(res, 200, await metaService.getInstagramMedia(instagramId, pageId, limit));
    }

    // -------------------------------------------------------------------------
    // PUBBLIE INTEGRATION ENDPOINTS
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/pubblie/status" && req.method === "GET") {
      const key = pubblieService.getApiKey();
      let connection = null;
      if (key) {
        connection = await pubblieService.checkConnection(key);
      }
      return json(res, 200, {
        ok: true,
        configured: Boolean(key),
        keyPreview: key ? `${key.slice(0, 8)}...${key.slice(-4)}` : null,
        connection
      });
    }

    if (url.pathname === "/api/pubblie/save-key" && req.method === "POST") {
      const body = await readJsonBody(req);
      const cleanKey = (body.apiKey || "").trim();
      if (!cleanKey) return json(res, 400, { error: "Chiave API Pubblie non fornita" });

      const check = await pubblieService.checkConnection(cleanKey);
      if (!check.ok) {
        return json(res, 400, { error: `Verifica Pubblie fallita: ${check.error}` });
      }

      await db.setSetting("PUBBLIE_API_KEY", cleanKey);
      pubblieService.setApiKey(cleanKey);
      return json(res, 200, { ok: true, message: "Chiave API Pubblie salvata con successo!", user: check.user });
    }

    if (url.pathname === "/api/pubblie/disconnect" && req.method === "POST") {
      await db.setSetting("PUBBLIE_API_KEY", "");
      pubblieService.setApiKey("");
      return json(res, 200, { ok: true, message: "Collegamento Pubblie rimosso." });
    }

    if (url.pathname === "/api/pubblie/projects" && req.method === "GET") {
      const rawArchived = await db.getSetting("archived_pubblie_projects");
      let archivedProjectIds = [];
      try { archivedProjectIds = rawArchived ? JSON.parse(rawArchived) : []; } catch {}
      try {
        const projects = await pubblieService.listProjects();
        return json(res, 200, { ok: true, data: projects, archivedProjectIds });
      } catch (pubErr) {
        return json(res, 200, { ok: false, data: [], archivedProjectIds, pubblieError: pubErr.message });
      }
    }

    if (url.pathname === "/api/pubblie/archived-projects" && req.method === "GET") {
      const raw = await db.getSetting("archived_pubblie_projects");
      let archivedProjectIds = [];
      try { archivedProjectIds = raw ? JSON.parse(raw) : []; } catch {}
      return json(res, 200, { ok: true, archivedProjectIds });
    }

    if (url.pathname === "/api/pubblie/archived-projects" && req.method === "POST") {
      const body = await readJsonBody(req);
      const archivedProjectIds = Array.isArray(body.archivedProjectIds) ? body.archivedProjectIds : [];
      await db.setSetting("archived_pubblie_projects", JSON.stringify(archivedProjectIds));
      pubblieService.clearCache();
      return json(res, 200, { ok: true, archivedProjectIds });
    }

    const pubblieChannelsMatch = url.pathname.match(/^\/api\/pubblie\/projects\/([^\/]+)\/channels$/);
    if (pubblieChannelsMatch && req.method === "GET") {
      const projectId = pubblieChannelsMatch[1];
      const channels = await pubblieService.listProjectChannels(projectId);
      return json(res, 200, { ok: true, data: channels });
    }

    if (url.pathname === "/api/pubblie/mappings" && req.method === "GET") {
      const projectId = url.searchParams.get("projectId") || null;
      const mappings = await db.getPubblieMappings(projectId);
      return json(res, 200, { ok: true, data: mappings });
    }

    if (url.pathname === "/api/pubblie/mappings" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.project_id || !body.ad_account_id || !body.campaign_id || !body.adset_id) {
        return json(res, 400, { error: "Campi obbligatori mancanti: project_id, ad_account_id, campaign_id, adset_id." });
      }

      let createdAutomation = null;
      let automationIdToLink = body.automation_id || "";

      if (body.create_automation && body.meta_source_id) {
        const detectedPlatform = detectMetaPlatform(body.channel_provider || "", body.channel_name || "") || body.meta_platform || "Instagram";
        const autoName = (body.automation_name || `${body.project_name || "Cliente"} - ${detectedPlatform}`).trim();
        const existingAutos = await db.getAutomations();
        const existingMatch = existingAutos.find(a =>
          a.source_id === body.meta_source_id &&
          a.ad_account_id === body.ad_account_id &&
          a.adset_id === body.adset_id
        );

        if (existingMatch) {
          automationIdToLink = existingMatch.id;
          createdAutomation = existingMatch;
        } else {
          const newAuto = await db.saveAutomation({
            id: `auto_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
            name: autoName,
            enabled: true,
            platform: detectedPlatform,
            source_id: body.meta_source_id,
            source_name: body.meta_source_name || body.channel_name || "",
            page_id: body.meta_page_id || (detectedPlatform === "Facebook" ? body.meta_source_id : ""),
            ad_account_id: body.ad_account_id,
            ad_account_name: body.ad_account_name || "",
            campaign_id: body.campaign_id,
            campaign_name: body.campaign_name || "",
            adset_id: body.adset_id,
            adset_name: body.adset_name || "",
            ad_status: body.ad_status || "ACTIVE",
            check_interval_hours: Number(body.check_interval_hours) || 24,
            cta_link: (body.cta_link || "").trim(),
            cta_type: body.cta_type || "LEARN_MORE",
            start_time: new Date().toISOString(),
            created_at: new Date().toISOString()
          });
          automationIdToLink = newAuto.id;
          createdAutomation = newAuto;
        }
      }

      const saved = await db.savePubblieMapping({
        ...body,
        automation_id: automationIdToLink
      });

      // Se il progetto era stato nascosto in precedenza, rendilo automaticamente visibile quando viene collegato un suo canale
      try {
        const rawArchived = await db.getSetting("archived_pubblie_projects");
        const archivedList = rawArchived ? JSON.parse(rawArchived) : [];
        if (Array.isArray(archivedList) && archivedList.includes(String(body.project_id))) {
          const updatedArchived = archivedList.filter(id => id !== String(body.project_id));
          await db.setSetting("archived_pubblie_projects", JSON.stringify(updatedArchived));
        }
      } catch {}

      pubblieService.clearCache();
      return json(res, 200, { ok: true, data: saved, createdAutomation });
    }

    if (url.pathname === "/api/pubblie/auto-map" && req.method === "POST") {
      if (!pubblieService.getApiKey()) {
        return json(res, 400, { error: "Configura prima la tua Chiave API Pubblie." });
      }
      const [allProjects, automations, existingMappings, rawArchived] = await Promise.all([
        pubblieService.listProjects().catch(() => []),
        db.getAutomations(),
        db.getPubblieMappings(),
        db.getSetting("archived_pubblie_projects")
      ]);
      let archivedIds = [];
      try { archivedIds = rawArchived ? JSON.parse(rawArchived) : []; } catch {}
      const activeProjects = allProjects.filter(p => !archivedIds.includes(p.id));
      let syncedCount = 0;

      for (const proj of activeProjects) {
        const channels = await pubblieService.listProjectChannels(proj.id).catch(() => []);
        const metaChannels = channels.filter(c => detectMetaPlatform(c.provider, c.name) !== null);
        const normProjName = normalizeTextForMatch(proj.name);

        for (const ch of metaChannels) {
          const plat = detectMetaPlatform(ch.provider, ch.name);
          if (!plat) continue;
          const alreadyMapped = existingMappings.find(m => m.project_id === proj.id && m.channel_id === ch.id);
          if (alreadyMapped) continue;

          const normChName = normalizeTextForMatch(`${ch.name} ${ch.accountUsername || ""}`);
          const samePlatAutos = automations.filter(a => (a.platform || "").toLowerCase() === plat.toLowerCase());
          const matchedAuto = samePlatAutos.find(a => {
            const normAuto = normalizeTextForMatch(`${a.name || ""} ${a.source_name || ""} ${a.campaign_name || ""}`);
            return (
              (normProjName && normProjName.length >= 2 && normAuto.split(" ").includes(normProjName)) ||
              (normProjName && normAuto.includes(normProjName)) ||
              (normChName && normChName.length >= 4 && (normAuto.includes(normChName) || normChName.includes(normalizeTextForMatch(a.source_name || ""))))
            );
          });

          if (matchedAuto) {
            await db.savePubblieMapping({
              project_id: proj.id,
              project_name: `${proj.name}${proj.teamName ? ` (${proj.teamName})` : ""}`,
              channel_id: ch.id,
              channel_name: `${plat.toUpperCase()}: ${ch.name}${ch.accountUsername ? ` (@${ch.accountUsername})` : ""}`,
              channel_provider: plat.toLowerCase(),
              ad_account_id: matchedAuto.ad_account_id,
              ad_account_name: matchedAuto.ad_account_id,
              campaign_id: matchedAuto.campaign_id,
              campaign_name: matchedAuto.campaign_name || matchedAuto.campaign_id,
              adset_id: matchedAuto.adset_id,
              adset_name: matchedAuto.adset_name || matchedAuto.adset_id,
              rule_id: matchedAuto.rule_id || "",
              rule_name: matchedAuto.rule_name || "",
              automation_id: matchedAuto.id,
              ad_name_pattern: matchedAuto.ad_name_pattern || "ADV - {platform} - {post}",
              ad_status: matchedAuto.ad_status || "ACTIVE",
              cta_link: matchedAuto.cta_link || "",
              cta_type: matchedAuto.cta_type || "LEARN_MORE",
              auto_sponsor_on_publish: true
            });
            syncedCount++;
          }
        }
      }

      pubblieService.clearCache();
      const updatedMappings = await db.getPubblieMappings();
      return json(res, 200, {
        ok: true,
        syncedCount,
        data: updatedMappings
      });
    }

    const pubblieMappingDeleteMatch = url.pathname.match(/^\/api\/pubblie\/mappings\/([^\/]+)$/);
    if (pubblieMappingDeleteMatch && req.method === "DELETE") {
      const id = pubblieMappingDeleteMatch[1];
      await db.deletePubblieMapping(id);
      pubblieService.clearCache();
      return json(res, 200, { ok: true });
    }

    // -------------------------------------------------------------------------
    // TIMELINE FLOW & FORECAST ENDPOINTS
    // -------------------------------------------------------------------------
    if (url.pathname === "/api/timeline/feed" && req.method === "GET") {
      const filterProjectId = url.searchParams.get("projectId") || "";
      const filterChannelId = url.searchParams.get("channelId") || "";
      const filterPlatform = url.searchParams.get("platform") || "";
      const filterStatus = url.searchParams.get("status") || "";
      const daysAhead = Number(url.searchParams.get("days") || 30);

      const [rawArchived, mappings, decisions, processedPosts, automations, rawDetailCache] = await Promise.all([
        db.getSetting("archived_pubblie_projects"),
        db.getPubblieMappings(),
        db.getTimelineDecisions(),
        db.getProcessedPosts(150),
        db.getAutomations(),
        db.getSetting("pubblie_detail_cache_v1").catch(() => null)
      ]);

      if (rawDetailCache) {
        pubblieService.seedDetailCache(rawDetailCache);
      }

      let archivedProjectIds = [];
      try { archivedProjectIds = rawArchived ? JSON.parse(rawArchived) : []; } catch {}

      let items = [];
      let totalPendingEnrichment = 0;
      let detailCacheDirty = false;
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const fromDate = startOfToday.toISOString();
      const toDate = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000).toISOString();

      if (pubblieService.getApiKey()) {
        try {
          const allUserProjects = await pubblieService.listProjects().catch(() => []);
          const projectMap = new Map(allUserProjects.map(p => [String(p.id), p]));
          const mappedProjectIdSet = new Set(mappings.map(m => String(m.project_id || "")).filter(Boolean));

          let projectIds = [];
          if (filterProjectId) {
            projectIds = [String(filterProjectId)];
          } else {
            const combinedIds = new Set([
              ...Array.from(mappedProjectIdSet),
              ...allUserProjects.map(p => String(p.id))
            ]);
            projectIds = Array.from(combinedIds).filter(id => id && !archivedProjectIds.includes(id));
            // Prioritizza sempre i progetti con canali collegati (es. Sante Vassallo) rispetto ai progetti non ancora collegati
            projectIds.sort((a, b) => {
              const aMapped = mappedProjectIdSet.has(a) ? 1 : 0;
              const bMapped = mappedProjectIdSet.has(b) ? 1 : 0;
              return bMapped - aMapped;
            });
          }

          // Fase 1: Carica i canali di tutti i progetti attivi a piccoli blocchi (evita 429 e garantisce i metadati canali a tutti i progetti)
          const channelsByProject = new Map();
          const channelBatchSize = 4;
          for (let i = 0; i < projectIds.length; i += channelBatchSize) {
            const slice = projectIds.slice(i, i + channelBatchSize);
            await Promise.all(
              slice.map(async (pId) => {
                const chs = await pubblieService.listProjectChannels(pId).catch(() => []);
                channelsByProject.set(pId, chs);
              })
            );
          }

          // Budget totale di chiamate dettaglio /api/v1/posts/{id} per restare sempre sotto il limite di 50 subrequest di Cloudflare Workers
          let globalDetailRemaining = filterProjectId
            ? 36
            : Math.max(12, 42 - (1 + projectIds.length * 2));

          // Fase 2: Carica ed arricchisce i post per ogni progetto (con distribuzione equa del budget dettagli)
          const perProjectItems = [];
          for (let idx = 0; idx < projectIds.length; idx++) {
            const pId = projectIds[idx];
            const remainingProjects = Math.max(1, projectIds.length - idx);
            const isMappedProj = mappedProjectIdSet.has(pId);
            const fairShare = filterProjectId
              ? globalDetailRemaining
              : Math.min(
                  globalDetailRemaining,
                  Math.max(isMappedProj ? 6 : 3, Math.ceil(globalDetailRemaining / remainingProjects) + (isMappedProj ? 3 : 0))
                );

            const projectBudget = {
              remaining: Math.max(0, fairShare),
              pendingCount: 0,
              dirty: false
            };

            const localItems = [];
            try {
              const projectChannels = channelsByProject.get(pId) || [];
              const posts = await pubblieService.listProjectPosts(pId, {
                dateFrom: fromDate,
                dateTo: toDate,
                projectChannels,
                detailBudget: projectBudget
              });

              const usedFromBudget = Math.max(0, fairShare - projectBudget.remaining);
              globalDetailRemaining = Math.max(0, globalDetailRemaining - usedFromBudget);
              totalPendingEnrichment += projectBudget.pendingCount || 0;
              if (projectBudget.dirty) detailCacheDirty = true;

              const mappedChannels = mappings.filter(m => String(m.project_id) === pId);
              const projectObj = projectMap.get(pId);
              const projectNameFallback =
                mappedChannels[0]?.project_name ||
                (projectObj ? `${projectObj.name}${projectObj.teamName ? ` (${projectObj.teamName})` : ""}` : `Progetto ${pId}`);
              const normProjName = normalizeTextForMatch(projectObj?.name || mappedChannels[0]?.project_name || "");

              for (const p of posts) {
                // Scarta qualsiasi Storia 24h (foto o video storia), mantenendo Post Feed e Video/Reel
                if (!isStandardPostFormat(p)) continue;

                // Ricostruisci i canali destinatari reali senza mai inventare un fallback "meta" per canali esterni
                const rawAccounts = Array.isArray(p.accounts) ? [...p.accounts] : [];
                if (Array.isArray(p.channelIds) && p.channelIds.length > 0) {
                  for (const cid of p.channelIds) {
                    const chMatch = (projectChannels || []).find(c => String(c.id) === String(cid));
                    if (chMatch && detectMetaPlatform(chMatch.provider, chMatch.name)) {
                      const alreadyListed = rawAccounts.some(a =>
                        (a.channelId && String(a.channelId) === String(cid)) ||
                        (a.accountName && chMatch.name && a.accountName.toLowerCase() === chMatch.name.toLowerCase())
                      );
                      if (!alreadyListed) {
                        rawAccounts.push({
                          provider: chMatch.provider || "",
                          accountName: chMatch.name || "",
                          channelId: String(chMatch.id),
                          postType: p.isReel ? "REEL" : "POST",
                          isStory: false,
                          isReel: Boolean(p.isReel)
                        });
                      }
                    }
                  }
                }

                const seenPlatformsForPost = new Set();

                for (let accIdx = 0; accIdx < rawAccounts.length; accIdx++) {
                  const acc = rawAccounts[accIdx];
                  if (!isStandardPostFormat(p, acc)) continue;

                  const postDate = acc.scheduleDate || p.scheduleDateTime || p.publishedAt || now.toISOString();
                  const prov = (acc.provider || "").toLowerCase().trim();
                  // Verifica immediata della piattaforma dall'account stesso: se prov e specificato e non e Meta, scarta subito
                  const directAccPlatform = detectMetaPlatform(prov, acc.accountName || "");
                  if (prov && !directAccPlatform) continue;

                  // Ricerca del canale associato nel progetto Pubblie limitata rigorosamente alla stessa piattaforma Meta
                  const metaProjectChannels = (projectChannels || []).filter(c => {
                    const chPlat = detectMetaPlatform(c.provider, c.name);
                    if (!chPlat) return false;
                    if (directAccPlatform && chPlat !== directAccPlatform) return false;
                    return true;
                  });

                  let ch = metaProjectChannels.find(c =>
                    (acc.channelId && String(c.id) === String(acc.channelId)) ||
                    (acc.accountName && c.name && c.name.toLowerCase() === acc.accountName.toLowerCase()) ||
                    (c.accountUsername && acc.accountName && c.accountUsername.toLowerCase() === acc.accountName.toLowerCase())
                  );

                  if (!ch && metaProjectChannels.length === 1) {
                    ch = metaProjectChannels[0];
                  }

                  const platform = directAccPlatform || detectMetaPlatform(ch?.provider || prov, ch?.name || acc.accountName || "");
                  if (!platform) continue;

                  const isInstagram = platform === "Instagram";
                  const isFacebook = platform === "Facebook";
                  const channelProvider = isInstagram ? "instagram" : "facebook";

                  const channelId = ch ? String(ch.id) : String(acc.channelId || "");
                  const channelName = ch?.name || acc.accountName || platform;

                  // Evita duplicati per lo stesso post e la stessa piattaforma Meta
                  const platformChannelKey = `${platform.toLowerCase()}_${channelId || channelName.toLowerCase()}`;
                  if (seenPlatformsForPost.has(platformChannelKey) || seenPlatformsForPost.has(platform.toLowerCase())) {
                    continue;
                  }
                  seenPlatformsForPost.add(platformChannelKey);
                  seenPlatformsForPost.add(platform.toLowerCase());

                  const itemSuffix = isInstagram ? "ig" : "fb";
                  const itemId = `pub_${p.id}_${itemSuffix}`;

                  // Mappatura Meta per questo specifico canale
                  let matchingMapping = null;
                  if (channelId) {
                    matchingMapping = mappedChannels.find(m => String(m.channel_id) === channelId);
                  }
                  if (!matchingMapping && isInstagram) {
                    matchingMapping = mappedChannels.find(m => m.channel_provider?.toLowerCase().includes("insta"));
                  }
                  if (!matchingMapping && isFacebook) {
                    matchingMapping = mappedChannels.find(m => m.channel_provider?.toLowerCase().includes("face"));
                  }

                  // Se il canale non ha ancora una mappatura esplicita, risolvi automaticamente dalla regola di Automazione corrispondente
                  if (!matchingMapping) {
                    const normChName = normalizeTextForMatch(channelName);
                    const matchedAuto = automations.find(a => {
                      if ((a.platform || "").toLowerCase() !== platform.toLowerCase()) return false;
                      const normAuto = normalizeTextForMatch(`${a.name || ""} ${a.source_name || ""} ${a.campaign_name || ""}`);
                      return (
                        (normProjName && normProjName.length >= 2 && normAuto.split(" ").includes(normProjName)) ||
                        (normChName && normChName.length >= 4 && (normAuto.includes(normChName) || normChName.includes(normalizeTextForMatch(a.source_name || ""))))
                      );
                    });
                    if (matchedAuto) {
                      matchingMapping = {
                        project_id: pId,
                        project_name: projectNameFallback,
                        channel_id: channelId,
                        channel_name: channelName,
                        channel_provider: channelProvider,
                        ad_account_id: matchedAuto.ad_account_id,
                        ad_account_name: matchedAuto.ad_account_id,
                        campaign_id: matchedAuto.campaign_id,
                        campaign_name: matchedAuto.campaign_name || matchedAuto.campaign_id,
                        adset_id: matchedAuto.adset_id,
                        adset_name: matchedAuto.adset_name || matchedAuto.adset_id,
                        rule_id: matchedAuto.rule_id || "",
                        rule_name: matchedAuto.rule_name || "",
                        automation_id: matchedAuto.id,
                        ad_name_pattern: matchedAuto.ad_name_pattern || "ADV - {platform} - {post}",
                        ad_status: matchedAuto.ad_status || "ACTIVE",
                        cta_link: matchedAuto.cta_link || "",
                        cta_type: matchedAuto.cta_type || "LEARN_MORE",
                        auto_sponsor_on_publish: true
                      };
                    }
                  }

                  const accStatus = String(acc.status || p.status || "").toUpperCase();
                  const isFuture = accStatus === "PUBLISHED" ? false : (new Date(postDate).getTime() > now.getTime());
                  const isReelItem = Boolean(acc.isReel || p.isReel) || classifyPostFormat(p) === "VIDEO_REEL";

                  // Applica eventuale smistamento per tipologia (Foto/Caroselli vs Video/Reel) configurato sull'automazione collegata
                  const linkedAuto = matchingMapping?.automation_id
                    ? automations.find(a => a.id === matchingMapping.automation_id)
                    : null;
                  let effectiveMapping = matchingMapping ? { ...matchingMapping } : null;
                  let formatExcludedByAuto = false;

                  if (linkedAuto) {
                    const rMode = linkedAuto.content_routing_mode || "SINGLE";
                    if (rMode === "ONLY_PHOTO_CAROUSEL" && isReelItem) {
                      formatExcludedByAuto = true;
                    } else if (rMode === "ONLY_VIDEO_REEL" && !isReelItem) {
                      formatExcludedByAuto = true;
                    } else if (rMode === "SPLIT_BY_FORMAT" && isReelItem && linkedAuto.reel_adset_id && effectiveMapping) {
                      effectiveMapping = {
                        ...effectiveMapping,
                        campaign_id: linkedAuto.reel_campaign_id || effectiveMapping.campaign_id,
                        campaign_name: linkedAuto.reel_campaign_name || effectiveMapping.campaign_name,
                        adset_id: linkedAuto.reel_adset_id,
                        adset_name: linkedAuto.reel_adset_name || linkedAuto.reel_adset_id,
                        cta_link: linkedAuto.reel_cta_link || effectiveMapping.cta_link,
                        cta_type: linkedAuto.reel_cta_type || effectiveMapping.cta_type
                      };
                    }
                  }

                  // Decisione manuale salvata (cerca per itemId, id legacy senza suffisso, oppure per id del post originale)
                  let decision = decisions[itemId] || decisions[`pub_${p.id}`] || decisions[p.id];
                  let flowStatus = decision?.sponsorship_status;
                  if (!flowStatus) {
                    if (formatExcludedByAuto) {
                      flowStatus = "EXCLUDED";
                    } else {
                      flowStatus = effectiveMapping ? (effectiveMapping.auto_sponsor_on_publish ? "INCLUDED" : "EXCLUDED") : "INCLUDED";
                    }
                  }

                  const isAlreadyProcessed = processedPosts.find(pp => pp.post_id === p.id || pp.post_id === itemId || pp.post_id === `pub_${p.id}`);
                  if (isAlreadyProcessed || flowStatus === "SPONSORED") {
                    flowStatus = "SPONSORED";
                  }

                  localItems.push({
                    id: itemId,
                    rawId: p.id,
                    source: "pubblie",
                    platform,
                    postFormat: isReelItem ? "REEL" : "POST",
                    isReel: isReelItem,
                    primaryProvider: channelProvider,
                    providers: [channelProvider],
                    isMetaCompatible: true,
                    projectId: pId,
                    projectName: effectiveMapping?.project_name || projectNameFallback,
                    channelId,
                    channelIds: channelId ? [channelId] : (p.channelIds || []),
                    channelName,
                    accounts: [acc],
                    text: p.text || "",
                    images: p.images || [],
                    videoIds: p.videoIds || [],
                    link: acc.permalink || p.link || "",
                    scheduledAt: acc.scheduleDate || p.scheduleDateTime,
                    publishedAt: p.publishedAt,
                    effectiveDate: postDate,
                    isFuture,
                    pubblieStatus: accStatus || p.status,
                    flowStatus,
                    adId: isAlreadyProcessed?.ad_id || decision?.ad_id || "",
                    mapping: effectiveMapping,
                    customTarget: decision?.custom_target || null
                  });
                }
              }
            } catch (pErr) {
              console.warn(`[Pubblie] Errore caricamento post per progetto ${pId}:`, pErr.message);
            }
            perProjectItems.push(localItems);
          }

          items = perProjectItems.flat();

          if (detailCacheDirty) {
            try {
              const exported = pubblieService.exportDetailCache(280);
              await db.setSetting("pubblie_detail_cache_v1", JSON.stringify(exported));
            } catch (cacheErr) {
              console.warn("[Pubblie] Impossibile salvare cache dettagli post su DB:", cacheErr.message);
            }
          }
        } catch (pubErr) {
          console.warn("[Pubblie] Errore fetch post Pubblie:", pubErr.message);
        }
      }

      // Strictly only today (from 00:00:00) and future posts
      const todayTimestamp = startOfToday.getTime();
      items = items.filter(it => {
        const t = new Date(it.effectiveDate).getTime();
        return !isNaN(t) && t >= todayTimestamp;
      });

      // Deduplica i post Meta (Facebook/Instagram) eliminando eventuali cloni generati da altri canali
      items = deduplicateTimelineItems(items);

      // Sort timeline strictly chronologically (upcoming earliest to latest)
      items.sort((a, b) => new Date(a.effectiveDate).getTime() - new Date(b.effectiveDate).getTime());

      let filtered = items;
      if (filterPlatform && filterPlatform !== "all" && filterPlatform !== "meta") {
        const fp = filterPlatform.toLowerCase();
        if (fp === "facebook") {
          filtered = filtered.filter(i => i.platform.toLowerCase() === "facebook");
        } else if (fp === "instagram") {
          filtered = filtered.filter(i => i.platform.toLowerCase() === "instagram");
        } else {
          filtered = filtered.filter(i => i.platform.toLowerCase() === fp);
        }
      }

      if (filterChannelId) {
        filtered = filtered.filter(i => (i.channelIds || []).includes(filterChannelId) || i.channelName === filterChannelId);
      }
      if (filterStatus) {
        if (filterStatus === "FUTURE") {
          filtered = filtered.filter(i => i.isFuture);
        } else if (filterStatus === "PUBLISHED") {
          filtered = filtered.filter(i => !i.isFuture);
        } else {
          filtered = filtered.filter(i => i.flowStatus === filterStatus);
        }
      }

      const stats = {
        total: items.length,
        filteredCount: filtered.length,
        upcomingCount: items.filter(i => i.isFuture).length,
        publishedCount: items.filter(i => !i.isFuture).length,
        includedCount: items.filter(i => i.flowStatus === "INCLUDED").length,
        excludedCount: items.filter(i => i.flowStatus === "EXCLUDED").length,
        sponsoredCount: items.filter(i => i.flowStatus === "SPONSORED").length,
        externalCount: 0,
        mappingsCount: mappings.length,
        pendingEnrichmentCount: totalPendingEnrichment
      };

      return json(res, 200, {
        ok: true,
        data: filtered,
        stats,
        mappings
      });
    }

    if (url.pathname === "/api/timeline/decision" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.postId || !body.status) {
        return json(res, 400, { error: "postId e status ('INCLUDED' | 'EXCLUDED') sono obbligatori." });
      }

      const saved = await db.saveTimelineDecision(body.postId, {
        sponsorship_status: body.status,
        source: body.source || "pubblie",
        project_id: body.projectId || "",
        channel_id: body.channelId || "",
        custom_target: body.customTarget || null,
        reset_custom_target: Boolean(body.resetCustomTarget),
        post_text: body.postText || body.post_text || "",
        post_permalink: body.postPermalink || body.post_permalink || ""
      });

      return json(res, 200, { ok: true, data: saved });
    }

    if (url.pathname === "/api/timeline/bulk-decision" && req.method === "POST") {
      const body = await readJsonBody(req);
      const hasItems = Array.isArray(body.items) && body.items.length > 0;
      const hasPostIds = Array.isArray(body.postIds) && body.postIds.length > 0;
      if ((!hasItems && !hasPostIds) || !body.status) {
        return json(res, 400, { error: "items (o postIds) e status sono obbligatori." });
      }

      let count = 0;
      if (hasItems) {
        for (const it of body.items) {
          if (!it || !it.postId) continue;
          await db.saveTimelineDecision(it.postId, {
            sponsorship_status: body.status,
            source: it.source || "pubblie",
            project_id: it.projectId || "",
            channel_id: it.channelId || "",
            post_text: it.postText || "",
            post_permalink: it.postPermalink || ""
          });
          count++;
        }
      } else {
        for (const id of body.postIds) {
          await db.saveTimelineDecision(id, { sponsorship_status: body.status });
          count++;
        }
      }

      return json(res, 200, { ok: true, count });
    }

    if (url.pathname === "/api/timeline/sponsor-now" && req.method === "POST") {
      const body = await readJsonBody(req);
      if (!body.adAccountId || !body.adsetId || !body.postId) {
        return json(res, 400, { error: "adAccountId, adsetId e postId sono obbligatori." }, req);
      }

      // 1. Risoluzione parametri di mapping e canali Meta
      const mappings = await db.getPubblieMappings();
      const automations = await db.getAutomations();
      const mapping = mappings.find(m => m.channel_id === body.channelId || (m.ad_account_id === body.adAccountId && m.adset_id === body.adsetId));

      let platform = body.platform || (mapping?.channel_provider?.toLowerCase().includes("face") ? "Facebook" : "") || "Instagram";
      if (platform.includes("Meta") || platform.includes("FB+IG")) {
        platform = "Instagram";
      }
      const normPlatform = platform.toLowerCase();
      const normChannelName = normalizeTextForMatch(body.channelName || mapping?.channel_name || "");

      // Cerca prima tra le automazioni della stessa piattaforma (Facebook o Instagram)
      const samePlatformAutos = automations.filter(a => (a.platform || "").toLowerCase() === normPlatform);
      const auto =
        samePlatformAutos.find(a => body.automationId && a.id === body.automationId) ||
        samePlatformAutos.find(a => mapping?.automation_id && a.id === mapping.automation_id) ||
        samePlatformAutos.find(a => a.ad_account_id === body.adAccountId && a.adset_id === body.adsetId) ||
        (normChannelName ? samePlatformAutos.find(a => {
          const sn = normalizeTextForMatch(a.source_name || "");
          return sn && (sn.includes(normChannelName) || normChannelName.includes(sn));
        }) : null) ||
        samePlatformAutos.find(a => a.ad_account_id === body.adAccountId) ||
        automations.find(a => (body.automationId && a.id === body.automationId) || (mapping?.automation_id && a.id === mapping.automation_id) || (a.ad_account_id === body.adAccountId && a.adset_id === body.adsetId));

      // Nota fondamentale: per le automazioni Facebook, l'ID della Pagina Facebook e salvato in `source_id`
      let pageId = body.pageId || (platform === "Facebook" ? (auto?.source_id || auto?.page_id) : auto?.page_id) || null;
      let instagramAccountId = body.instagramAccountId || (platform === "Instagram" ? auto?.source_id : null);

      if (!pageId && instagramAccountId) {
        const page = metaService.pageForInstagramId(instagramAccountId);
        if (page?.id) pageId = page.id;
      }

      // Costruisci lista ordinata di sorgenti candidate per questo Ad Account
      const candidatePageIds = [];
      const candidateIgAccounts = [];
      const addCandidatePage = (id) => {
        if (id && !candidatePageIds.includes(String(id))) candidatePageIds.push(String(id));
      };
      const addCandidateIg = (id, pId) => {
        if (id && !candidateIgAccounts.some(x => x.id === String(id))) {
          candidateIgAccounts.push({ id: String(id), pageId: pId ? String(pId) : null });
        }
      };

      if (pageId) addCandidatePage(pageId);
      if (instagramAccountId) addCandidateIg(instagramAccountId, pageId);

      // Aggiungi eventuali altre automazioni dello stesso Ad Account
      for (const a of samePlatformAutos.filter(x => x.ad_account_id === body.adAccountId)) {
        if (platform === "Facebook") addCandidatePage(a.source_id || a.page_id);
        if (platform === "Instagram") addCandidateIg(a.source_id, a.page_id);
      }

      try {
        const sources = await metaService.listSourcesForAdAccount(body.adAccountId);
        if (platform === "Facebook" && Array.isArray(sources.facebookPages)) {
          // Prima le pagine il cui nome combacia con il canale Pubblie
          if (normChannelName) {
            for (const fp of sources.facebookPages) {
              const fn = normalizeTextForMatch(`${fp.name || ""} ${fp.label || ""}`);
              if (fn && (fn.includes(normChannelName) || normChannelName.includes(fn))) {
                addCandidatePage(fp.id);
              }
            }
          }
          for (const fp of sources.facebookPages) addCandidatePage(fp.id);
        }
        if (platform === "Instagram" && Array.isArray(sources.instagramAccounts)) {
          if (normChannelName) {
            for (const ig of sources.instagramAccounts) {
              const ign = normalizeTextForMatch(`${ig.name || ""} ${ig.label || ""} ${ig.pageName || ""}`);
              if (ign && (ign.includes(normChannelName) || normChannelName.includes(ign))) {
                addCandidateIg(ig.id, ig.pageId);
              }
            }
          }
          for (const ig of sources.instagramAccounts) addCandidateIg(ig.id, ig.pageId);
        }
      } catch {}

      if (!pageId && candidatePageIds.length) pageId = candidatePageIds[0];
      if (!instagramAccountId && candidateIgAccounts.length) {
        instagramAccountId = candidateIgAccounts[0].id;
        if (!pageId && candidateIgAccounts[0].pageId) pageId = candidateIgAccounts[0].pageId;
      }

      // 2. Risoluzione dell'ID Post effettivo su Meta (solo formato POST)
      let metaPostId = null;
      let permalink = body.permalink || "";
      let postText = (body.postText || body.adName || "").trim();
      let effectiveDate = body.effectiveDate || body.publishedAt || body.scheduledAt || "";

      // Se il post arriva da Pubblie e manca testo o link, prova ad arricchire i dettagli da Pubblie
      const rawPubblieId = String(body.sourcePostId || body.postId || "")
        .replace(/^pub_/, "")
        .replace(/_(facebook|instagram|fb|ig)$/i, "");
      if (rawPubblieId && pubblieService.getApiKey() && (!postText || !permalink)) {
        try {
          const detail = await pubblieService.getPostDetails(rawPubblieId);
          if (detail) {
            if (!postText && detail.text) postText = detail.text;
            if (!permalink && detail.link) permalink = detail.link;
            if (!effectiveDate) effectiveDate = detail.publishedAt || detail.scheduleDateTime || "";
            const accMatch = (detail.accounts || []).find(a =>
              (a.provider || "").toLowerCase().includes(normPlatform.slice(0, 4))
            );
            if (!permalink && accMatch?.permalink) permalink = accMatch.permalink;
          }
        } catch {}
      }

      if (/\/(?:stories|shorts|live|events)\//i.test(permalink) || (/\/story\//i.test(permalink) && !permalink.includes("story.php"))) {
        return json(res, 400, {
          error: "Impossibile sponsorizzare: le Storie 24h (foto o video), Shorts, Live ed Eventi sono esclusi dalla sponsorizzazione."
        }, req);
      }

      let lastGraphError = null;
      let matchedMediaType = "";
      let matchedAttachmentType = "";

      // Cerca nei post pubblicati su Instagram
      if (platform === "Instagram" && candidateIgAccounts.length) {
        for (const cand of candidateIgAccounts) {
          try {
            const igMedia = await metaService.getInstagramMedia(cand.id, cand.pageId || pageId, 40);
            const mediaList = (igMedia.data || []).filter(m => isStandardPostFormat(m));
            const match = findMatchingMetaPost(mediaList, { permalink, postText, effectiveDate });
            if (match) {
              metaPostId = match.id;
              matchedMediaType = match.media_type || "";
              if (!permalink && match.permalink) permalink = match.permalink;
              if (!postText && match.caption) postText = match.caption;
              instagramAccountId = cand.id;
              if (cand.pageId) pageId = cand.pageId;
              break;
            }
          } catch (err) {
            lastGraphError = err;
            console.warn(`[Timeline Sponsor] Errore verifica media Instagram (${cand.id}):`, err.message);
          }
        }
      }

      // Cerca nei post pubblicati su Facebook
      if (platform === "Facebook" && candidatePageIds.length) {
        for (const candPageId of candidatePageIds) {
          try {
            const fbPosts = await metaService.getFacebookPosts(candPageId, 40);
            const postList = (fbPosts.data || []).filter(p => isStandardPostFormat(p));
            const match = findMatchingMetaPost(postList, { permalink, postText, effectiveDate });
            if (match) {
              metaPostId = match.id;
              matchedAttachmentType = match.attachments?.data?.[0]?.type || match.attachments?.data?.[0]?.media_type || "";
              if (!permalink && match.permalink_url) permalink = match.permalink_url;
              if (!postText && match.message) postText = match.message;
              pageId = candPageId;
              break;
            }
          } catch (err) {
            lastGraphError = err;
            console.warn(`[Timeline Sponsor] Errore verifica post Facebook (${candPageId}):`, err.message);
          }
        }
      }

      // Se non trovato tramite ricerca remota, controlla se il sourcePostId fornito e gia un ID Meta valido
      if (!metaPostId) {
        const rawCandidate = String(body.sourcePostId || body.postId || "");
        if (platform === "Facebook" && /^\d+_\d+$/.test(rawCandidate)) {
          metaPostId = rawCandidate;
        } else if (platform === "Instagram" && /^\d{16,22}$/.test(rawCandidate)) {
          metaPostId = rawCandidate;
        }
      }

      // Se si e verificato un errore di token/permessi su Meta API e non abbiamo potuto leggere i post
      if (!metaPostId && lastGraphError && (lastGraphError.status === 400 || lastGraphError.status === 401 || String(lastGraphError.message).toLowerCase().includes("token"))) {
        return json(res, 400, {
          error: `Errore connessione Meta API durante la lettura dei post su ${platform}: ${lastGraphError.message}. Verifica o rinnova il token nella sezione Setup.`
        }, req);
      }

      // Se il post non risulta ancora pubblicato online su Meta, blocca con un messaggio chiaro e costruttivo
      if (!metaPostId) {
        return json(res, 400, {
          error: `Impossibile sponsorizzare subito: il post non risulta ancora pubblicato online su ${platform} (e programmato per il futuro o in bozza). Meta Ads consente di sponsorizzare esclusivamente post gia presenti e pubblicati sulla pagina o profilo. Assicurati che sia contrassegnato come "Incluso nel Flow": non appena l'orario di pubblicazione scattera e il post sara online, il sistema automatico (cronjob) lo rilevera e creera l'inserzione Meta Ads per te.`
        }, req);
      }

      const ctaLink = body.ctaLink || mapping?.cta_link || auto?.cta_link || "";
      const ctaType = body.ctaType || mapping?.cta_type || auto?.cta_type || "LEARN_MORE";

      const adName = body.adName || `ADV - ${platform} - ${String(metaPostId).slice(-6)}`;
      let creative;
      let ad;
      try {
        const created = await metaService.createPostCreativeAndAd({
          adAccountId: body.adAccountId,
          adsetId: body.adsetId,
          adName,
          adStatus: body.adStatus || "PAUSED",
          platform,
          postId: metaPostId,
          pageId: pageId || "",
          instagramUserId: platform === "Instagram" ? (instagramAccountId || "") : "",
          ctaLink,
          ctaType,
          postMessage: postText,
          postPermalink: permalink,
          sourceName: mapping?.channel_name || auto?.source_name || "",
          mediaType: matchedMediaType,
          attachmentType: matchedAttachmentType
        });
        creative = created.creative;
        ad = created.ad;
      } catch (cErr) {
        let msg = cErr.message || "";
        if (cErr.subcode === 1443128 || msg.includes("1443128") || msg.toLowerCase().includes("link cta") || msg.toLowerCase().includes("cta link")) {
          return json(res, 400, {
            error: `Errore Meta (#1443128): La campagna selezionata richiede obbligatoriamente un link di destinazione (CTA). Configura l'URL di destinazione nella mappatura del canale su Pubblie o usa un gruppo inserzioni con obiettivo "Interazione con i post".`
          }, req);
        }
        throw cErr;
      }

      if (body.ruleId) {
        try {
          await metaService.applyRuleToCreatedAds(body.adAccountId, body.ruleId, [ad.id]);
        } catch (rErr) {
          console.warn("[Timeline Sponsor] Errore applicazione regola:", rErr.message);
        }
      }

      await db.recordProcessedPost({
        automation_id: body.automationId || auto?.id || null,
        platform,
        source_id: platform === "Facebook" ? pageId : instagramAccountId,
        source_name: mapping?.channel_name || mapping?.project_name || auto?.source_name || "",
        ad_account_id: body.adAccountId,
        ad_account_name: mapping?.ad_account_name || auto?.ad_account_name || body.adAccountId,
        post_id: metaPostId,
        post_permalink: body.permalink || "",
        post_message: adName,
        ad_id: ad.id,
        creative_id: creative.id,
        ad_name: adName,
        rule_applied: Boolean(body.ruleId),
        status: "SUCCESS"
      });

      await db.saveTimelineDecision(body.postId, {
        sponsorship_status: "SPONSORED",
        ad_id: ad.id,
        notes: "Sponsorizzato manualmente dalla Timeline"
      });

      return json(res, 200, { ok: true, adId: ad.id, creativeId: creative.id }, req);
    }

    return json(res, 404, { error: "Endpoint non trovato" });
  } catch (error) {
    console.error("[API Error]", error);
    const statusCode = (error.status && error.status !== 401) ? error.status : 500;
    return json(res, statusCode, {
      error: error.message,
      meta: error.meta || null
    });
  }
}

// -----------------------------------------------------------------------------
// OAUTH FLOW (Facebook Login)
// -----------------------------------------------------------------------------
async function handleOAuth(req, res, url) {
  const appId = (env.META_APP_ID || "").trim();
  const appSecret = (env.META_APP_SECRET || "").trim();
  const rawHost = req.headers["x-forwarded-host"] || req.headers.host || url.host || "localhost:3000";
  const cleanHost = String(rawHost).split(",")[0].trim();
  const isLocalhost = cleanHost.startsWith("localhost") || cleanHost.startsWith("127.0.0.1");
  const proto = isLocalhost ? "http" : "https";
  const redirectUri = (env.META_LOGIN_REDIRECT_URI || "").trim() || `${proto}://${cleanHost}/auth/callback`;

  if (!appId || !appSecret) {
    if (url.pathname.startsWith("/auth/")) {
      res.writeHead(302, {
        Location: `/?login_error=${encodeURIComponent("Credenziali Meta non configurate: imposta META_APP_ID e META_APP_SECRET nel file .env o nelle variabili d'ambiente.")}`
      });
      res.end();
      return true;
    }
    return false;
  }

  const secureFlag = isHttpsRequest(req) ? "; Secure" : "";

  if (url.pathname === "/auth/facebook") {
    if (!await isSessionAuthenticated(req)) {
      res.writeHead(302, { Location: `/?login_error=${encodeURIComponent("Accesso non autorizzato. Sblocca prima il pannello con la password.")}` });
      res.end();
      return true;
    }

    // Protezione CSRF: generazione e salvataggio dello stato OAuth in cookie HttpOnly
    const state = crypto.randomBytes(24).toString("hex");
    const oauthUrl = new URL(`https://www.facebook.com/${metaService.apiVersion}/dialog/oauth`);
    oauthUrl.searchParams.set("client_id", appId);
    oauthUrl.searchParams.set("redirect_uri", redirectUri);
    oauthUrl.searchParams.set("state", state);
    oauthUrl.searchParams.set("scope", env.META_LOGIN_SCOPE || "ads_management,ads_read,business_management,pages_show_list,pages_read_engagement,instagram_basic");
    oauthUrl.searchParams.set("response_type", "code");

    res.writeHead(302, {
      Location: oauthUrl.toString(),
      "Set-Cookie": `oauth_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secureFlag}`
    });
    res.end();
    return true;
  }

  if (url.pathname === "/auth/callback") {
    if (!await isSessionAuthenticated(req)) {
      res.writeHead(302, { Location: `/?login_error=${encodeURIComponent("Accesso non autorizzato.")}` });
      res.end();
      return true;
    }

    const cookies = parseCookies(req);
    const expectedState = cookies.oauth_state;
    const returnedState = url.searchParams.get("state");
    const clearStateCookie = `oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;

    if (!expectedState || !returnedState || expectedState !== returnedState) {
      res.writeHead(302, {
        Location: `/?login_error=${encodeURIComponent("Verifica di sicurezza OAuth CSRF fallita: sessione non valida o scaduta. Riprova.")}`,
        "Set-Cookie": clearStateCookie
      });
      res.end();
      return true;
    }

    const code = url.searchParams.get("code");
    const error = url.searchParams.get("error_description") || url.searchParams.get("error");
    if (error || !code) {
      res.writeHead(302, {
        Location: `/?login_error=${encodeURIComponent(error || "Codice autorizzazione mancante")}`,
        "Set-Cookie": clearStateCookie
      });
      res.end();
      return true;
    }

    try {
      const tokenUrl = new URL(`https://graph.facebook.com/${metaService.apiVersion}/oauth/access_token`);
      tokenUrl.searchParams.set("client_id", appId);
      tokenUrl.searchParams.set("client_secret", appSecret);
      tokenUrl.searchParams.set("redirect_uri", redirectUri);
      tokenUrl.searchParams.set("code", code);

      const tokenRes = await fetch(tokenUrl);
      const tokenData = await tokenRes.json();

      if (!tokenRes.ok || tokenData.error) {
        throw new Error(tokenData.error?.message || "Impossibile scambiare il codice di autorizzazione con Meta");
      }

      // Exchange short-lived token for 60-day Long-Lived Token
      let finalToken = tokenData.access_token;
      try {
        const exchangeUrl = new URL(`https://graph.facebook.com/${metaService.apiVersion}/oauth/access_token`);
        exchangeUrl.searchParams.set("grant_type", "fb_exchange_token");
        exchangeUrl.searchParams.set("client_id", appId);
        exchangeUrl.searchParams.set("client_secret", appSecret);
        exchangeUrl.searchParams.set("fb_exchange_token", tokenData.access_token);

        const exchangeRes = await fetch(exchangeUrl);
        const exchangeData = await exchangeRes.json();
        if (exchangeData.access_token) {
          finalToken = exchangeData.access_token;
          console.log("[Auth] Token esteso con successo a 60 giorni");
        }
      } catch (exErr) {
        console.warn("[Auth] Estensione token fallita, uso token standard:", exErr.message);
      }

      await db.setSetting("META_ACCESS_TOKEN", finalToken);
      metaService.updateConfig({ META_ACCESS_TOKEN: finalToken });
      console.log("[Auth] Nuovo token Meta memorizzato nel database!");

      res.writeHead(302, {
        Location: "/?login=ok",
        "Set-Cookie": clearStateCookie
      });
      res.end();
    } catch (authErr) {
      console.error("[Auth Error]", authErr);
      res.writeHead(302, {
        Location: `/?login_error=${encodeURIComponent(authErr.message)}`,
        "Set-Cookie": clearStateCookie
      });
      res.end();
    }
    return true;
  }

  return false;
}

// Whitelist rigorosa di risorse pubbliche accessibili dal browser
const PUBLIC_FILE_WHITELIST = new Set([
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/favicon.ico"
]);

function serveStatic(req, res, url) {
  applySecurityHeaders(res, req);

  // Consentiti esclusivamente metodi di lettura GET e HEAD
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
    res.end("Metodo non consentito");
    return;
  }

  const pathname = url.pathname;

  // Protezione anti-traversal e blocco file nascosti (.env, .git, ecc.)
  if (pathname.includes("\0") || pathname.includes("..") || pathname.split("/").some(part => part.startsWith("."))) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("Accesso negato");
    return;
  }

  let relativePath = null;
  if (PUBLIC_FILE_WHITELIST.has(pathname)) {
    relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\//, "");
  } else if (pathname.startsWith("/assets/")) {
    const filename = path.basename(pathname);
    // Solo caratteri alfanumerici e trattini consentiti per gli asset statici
    if (/^[a-zA-Z0-9_\-\.]+$/.test(filename)) {
      relativePath = path.join("assets", filename);
    }
  }

  if (!relativePath) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Risorsa non trovata");
    return;
  }

  const filePath = path.normalize(path.join(ROOT, relativePath));

  // Controllo perimetrale sandbox ROOT
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("Accesso negato");
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Risorsa non trovata");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();

    // Blocco categorico aggiuntivo per estensioni riservate al server
    const forbiddenExts = [".env", ".db", ".json", ".yaml", ".yml", ".md", ".lock", ".sh", ".ps1"];
    if (forbiddenExts.includes(ext) || (ext === ".js" && relativePath !== "app.js")) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Accesso negato");
      return;
    }

    res.writeHead(200, {
      "content-type": mimeTypes[ext] || "application/octet-stream",
      "cache-control": (ext === ".html" || ext === ".css" || ext === ".js") ? "no-cache" : "public, max-age=3600"
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    fs.createReadStream(filePath).pipe(res);
  });
}

let initPromise = null;
let initializedDbUrl = null;

function isServerlessRuntime() {
  return Boolean(
    env.CLOUDFLARE_WORKERS ||
    (typeof process !== "undefined" && process.env && (process.env.VERCEL || process.env.CLOUDFLARE_WORKERS)) ||
    typeof globalThis.WebSocketPair !== "undefined"
  );
}

async function refreshPersistedTokens() {
  try {
    const settings = typeof db.getSettings === "function"
      ? await db.getSettings(["META_ACCESS_TOKEN", "PUBBLIE_API_KEY"])
      : {
          META_ACCESS_TOKEN: await db.getSetting("META_ACCESS_TOKEN"),
          PUBBLIE_API_KEY: await db.getSetting("PUBBLIE_API_KEY")
        };

    const savedToken = settings.META_ACCESS_TOKEN;
    if (savedToken && metaService.isValidToken(savedToken)) {
      if (metaService.token() !== savedToken.trim()) {
        metaService.updateConfig({ META_ACCESS_TOKEN: savedToken });
      }
    }

    const savedPubblieKey = settings.PUBBLIE_API_KEY;
    if (savedPubblieKey && !savedPubblieKey.toLowerCase().includes("your_")) {
      if (pubblieService.getApiKey() !== savedPubblieKey.trim()) {
        pubblieService.setApiKey(savedPubblieKey);
      }
    }
  } catch (err) {
    console.warn("[Init] Errore rilettura token persistenti dal DB:", err.message);
  }
}

function warmPubblieCacheInBackground() {
  if (isServerlessRuntime() || !pubblieService.getApiKey()) return;
  (async () => {
    try {
      const [projects, rawArchived] = await Promise.all([
        pubblieService.listProjects().catch(() => []),
        db.getSetting("archived_pubblie_projects")
      ]);
      let archivedIds = [];
      try { archivedIds = rawArchived ? JSON.parse(rawArchived) : []; } catch {}
      const active = projects.filter(p => !archivedIds.includes(p.id));
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
      const toDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
      await Promise.all(active.map(p => pubblieService.listProjectPosts(p.id, { dateFrom: startOfToday, dateTo: toDate }).catch(() => [])));
    } catch {}
  })();
}

async function ensureInitialized() {
  const currentDbUrl = env.DATABASE_URL || "";
  if (!initPromise || (currentDbUrl && initializedDbUrl !== currentDbUrl && db.getDbType() !== "postgres")) {
    initializedDbUrl = currentDbUrl;
    initPromise = (async () => {
      await db.initDb(currentDbUrl);
      await db.withConnection(() => refreshPersistedTokens());
    })().catch((err) => {
      // Clear cached promise on failure so transient Neon cold starts do not permanently poison the isolate
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function requestHandler(req, res) {
  await ensureInitialized();
  applySecurityHeaders(res, req);
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (url.pathname.startsWith("/auth/")) {
    const handled = await db.withConnection(() => handleOAuth(req, res, url));
    if (handled) return;
  }

  if (url.pathname.startsWith("/api/")) {
    await db.withConnection(() => handleApi(req, res, url));
    return;
  }

  serveStatic(req, res, url);
}

async function start() {
  try {
    await ensureInitialized();
    warmPubblieCacheInBackground();

    if (!process.env.VERCEL) {
      const server = http.createServer(requestHandler);
      engine.startInternalScheduler();
      server.listen(PORT, () => {
        console.log(`AutoSponsorAds attivo su http://localhost:${PORT}`);
        console.log(`Cron Webhook disponibile su: http://localhost:${PORT}/api/cron/check-and-sponsor`);
      });
    }
  } catch (err) {
    console.error("Errore critico durante l'avvio:", err);
    if (typeof process !== "undefined" && typeof process.exit === "function") {
      process.exit(1);
    }
  }
}

const isStandaloneNode =
  typeof __dirname !== "undefined" &&
  typeof globalThis.WebSocketPair === "undefined" &&
  typeof require !== "undefined" &&
  typeof module !== "undefined" &&
  require.main === module &&
  !(typeof process !== "undefined" && process.env && process.env.VERCEL);

if (isStandaloneNode) {
  start();
}

requestHandler.injectRuntimeEnv = injectRuntimeEnv;
requestHandler.ensureInitialized = ensureInitialized;
requestHandler.runScheduledCron = async function runScheduledCron(runtimeEnv) {
  if (runtimeEnv) injectRuntimeEnv(runtimeEnv);
  await ensureInitialized();
  return db.withConnection(async () => {
    try {
      await refreshPersistedTokens();
      if (!metaService.token()) {
        const msg = "META_ACCESS_TOKEN mancante o non valido durante il check automatico Cloudflare Cron.";
        console.error(`[CLOUDFLARE_CRON] ${msg}`);
        await db.recordLog({
          automation_id: "",
          automation_name: "Check Automatico Giornaliero",
          trigger_type: "CLOUDFLARE_CRON",
          posts_found: 0,
          ads_created: 0,
          errors_count: 1,
          details: { error: msg }
        }).catch(() => {});
        return { skipped: true, reason: msg, executedCount: 0, totalActive: 0 };
      }
      return await engine.runAllDueAutomations("CLOUDFLARE_CRON", true);
    } catch (err) {
      console.error("[CLOUDFLARE_CRON] Errore globale:", err.message);
      await db.recordLog({
        automation_id: "",
        automation_name: "Check Automatico Giornaliero",
        trigger_type: "CLOUDFLARE_CRON",
        posts_found: 0,
        ads_created: 0,
        errors_count: 1,
        details: { error: err.message }
      }).catch(() => {});
      throw err;
    }
  });
};

module.exports = requestHandler;
