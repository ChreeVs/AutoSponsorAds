const path = require("path");
const fs = require("fs");

let pgPool = null;
let sqliteDb = null;
let dbType = "none";

const ROOT = typeof __dirname !== "undefined" ? __dirname : "/";
const DATA_DIR = path.join(ROOT, "data");
const JSON_STORE_PATH = path.join(DATA_DIR, "autosponsor_store.json");

let jsonState = {
  automations: [],
  processed_posts: [],
  execution_logs: [],
  app_settings: {},
  pubblie_mappings: [],
  timeline_decisions: {}
};

function isServerlessEdge() {
  return Boolean(
    typeof __dirname === "undefined" ||
    process.env.CLOUDFLARE_WORKERS ||
    typeof globalThis.WebSocketPair !== "undefined"
  );
}

function loadJsonStore() {
  if (isServerlessEdge()) return;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(JSON_STORE_PATH)) {
      const raw = fs.readFileSync(JSON_STORE_PATH, "utf8");
      jsonState = { ...jsonState, ...JSON.parse(raw) };
    } else {
      saveJsonStore();
    }
  } catch (err) {
    console.warn("[DB] Errore caricamento store JSON:", err.message);
  }
}

function saveJsonStore() {
  if (isServerlessEdge()) return;
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(JSON_STORE_PATH, JSON.stringify(jsonState, null, 2), "utf8");
  } catch (err) {
    console.error("[DB] Errore salvataggio store JSON:", err.message);
  }
}

let AsyncLocalStorageCtor = null;
try {
  AsyncLocalStorageCtor = require("node:async_hooks").AsyncLocalStorage;
} catch {
  try {
    AsyncLocalStorageCtor = require("async_hooks").AsyncLocalStorage;
  } catch {
    AsyncLocalStorageCtor = null;
  }
}
const pgSessionStorage = AsyncLocalStorageCtor ? new AsyncLocalStorageCtor() : null;

function createCloudflarePgPool(connectionString, sslConfig) {
  const { Client } = require("pg");
  const openClient = async () => {
    const client = new Client({
      connectionString,
      ssl: sslConfig,
      connectionTimeoutMillis: 10000
    });
    await client.connect();
    return client;
  };

  return {
    isCloudflareScoped: true,
    async query(text, params) {
      const store = pgSessionStorage ? pgSessionStorage.getStore() : null;
      if (store && store.connectionString === connectionString) {
        if (!store.clientPromise) {
          store.clientPromise = openClient();
        }
        try {
          const client = await store.clientPromise;
          return await client.query(text, params);
        } catch (err) {
          // If the scoped connection dropped, reset it so subsequent queries can reconnect
          const broken = store.clientPromise;
          store.clientPromise = null;
          if (broken) {
            broken.then(c => c.end().catch(() => {})).catch(() => {});
          }
          throw err;
        }
      }

      const client = await openClient();
      try {
        return await client.query(text, params);
      } finally {
        try {
          await client.end();
        } catch {}
      }
    },
    connectionString
  };
}

async function withConnection(fn) {
  if (!pgSessionStorage || dbType !== "postgres" || !pgPool || !pgPool.isCloudflareScoped) {
    return fn();
  }
  const existing = pgSessionStorage.getStore();
  if (existing && existing.connectionString === pgPool.connectionString) {
    return fn();
  }
  const store = {
    connectionString: pgPool.connectionString,
    clientPromise: null
  };
  return pgSessionStorage.run(store, async () => {
    try {
      return await fn();
    } finally {
      if (store.clientPromise) {
        const pending = store.clientPromise;
        store.clientPromise = null;
        try {
          const client = await pending;
          await client.end();
        } catch {}
      }
    }
  });
}

async function initDb(databaseUrl) {
  const isCloudflareWorkers = Boolean(
    process.env.CLOUDFLARE_WORKERS ||
    typeof globalThis.WebSocketPair !== "undefined"
  );

  // 1. Try PostgreSQL cloud (Neon / Supabase / Cloudflare Hyperdrive / Postgres)
  if (databaseUrl && (databaseUrl.startsWith("postgres://") || databaseUrl.startsWith("postgresql://"))) {
    const { Pool } = require("pg");
    const isInternalOrLocal =
      databaseUrl.includes("localhost") ||
      databaseUrl.includes("127.0.0.1") ||
      databaseUrl.includes(".railway.internal") ||
      databaseUrl.includes("sslmode=disable");

    const sslConfigsToTry = isInternalOrLocal
      ? [false, { rejectUnauthorized: false }]
      : [{ rejectUnauthorized: false }, false];

    for (const sslConfig of sslConfigsToTry) {
      try {
        const candidatePool = isCloudflareWorkers
          ? createCloudflarePgPool(databaseUrl, sslConfig)
          : new Pool({
              connectionString: databaseUrl,
              ssl: sslConfig
            });
        pgPool = candidatePool;
        dbType = "postgres";
        await withConnection(async () => {
          await pgPool.query("SELECT 1");
          console.log(`[DB] Connesso con successo a PostgreSQL cloud (SSL: ${sslConfig ? "attivo" : "disattivato"})`);
          await setupPostgresSchema();
        });
        return;
      } catch (err) {
        pgPool = null;
        dbType = "none";
        console.warn(`[DB] Tentativo PostgreSQL (SSL: ${sslConfig ? "attivo" : "disattivato"}) non riuscito:`, err.message);
      }
    }
    console.error("[DB] Connessione PostgreSQL fallita su tutti i profili SSL, passo a storage locale.");
  }

  // 2. Try native node:sqlite (Node 22+, skipped on Cloudflare Workers)
  if (!isCloudflareWorkers) {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const sqliteModuleId = ["node", "sqlite"].join(":");
      const { DatabaseSync } = eval("require")(sqliteModuleId);
      const dbPath = path.join(DATA_DIR, "autosponsor.db");
      sqliteDb = new DatabaseSync(dbPath);
      sqliteDb.exec("PRAGMA journal_mode = WAL;");
      dbType = "sqlite";
      console.log(`[DB] Connesso a SQLite locale (${dbPath})`);
      setupSqliteSchema();
      return;
    } catch (err) {
      console.log(`[DB] node:sqlite non disponibile in questo ambiente (${err.message}). Attivazione JSON Storage universale.`);
    }
  }

  // 3. Universal JSON / In-memory storage
  dbType = "json";
  loadJsonStore();
  console.log(`[DB] Connesso a JSON Storage locale (${JSON_STORE_PATH})`);
}

async function setupPostgresSchema() {
  await pgPool.query(`
    CREATE TABLE IF NOT EXISTS automations (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      enabled BOOLEAN DEFAULT true,
      platform VARCHAR(32) NOT NULL,
      source_id VARCHAR(128) NOT NULL,
      source_name VARCHAR(255) DEFAULT '',
      page_id VARCHAR(128) DEFAULT '',
      ad_account_id VARCHAR(128) NOT NULL,
      ad_account_name VARCHAR(255) DEFAULT '',
      campaign_id VARCHAR(128) NOT NULL,
      campaign_name VARCHAR(255) DEFAULT '',
      adset_id VARCHAR(128) NOT NULL,
      adset_name VARCHAR(255) DEFAULT '',
      rule_id VARCHAR(128) DEFAULT '',
      rule_name VARCHAR(255) DEFAULT '',
      ad_name_pattern VARCHAR(255) DEFAULT 'ADV - {platform} - {post}',
      ad_status VARCHAR(32) DEFAULT 'PAUSED',
      check_interval_hours DOUBLE PRECISION DEFAULT 12,
      filter_keywords VARCHAR(255) DEFAULT '',
      exclude_keywords VARCHAR(255) DEFAULT '',
      start_time TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      adset_full_strategy VARCHAR(64) DEFAULT 'ROTATE_OLDEST',
      adset_clone_source_id VARCHAR(128) DEFAULT '',
      adset_clone_name_pattern VARCHAR(255) DEFAULT '',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      last_checked_at TIMESTAMP WITH TIME ZONE,
      last_run_status VARCHAR(32) DEFAULT 'IDLE',
      last_run_message TEXT DEFAULT ''
    );

    ALTER TABLE automations ADD COLUMN IF NOT EXISTS start_time TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS adset_full_strategy VARCHAR(64) DEFAULT 'ROTATE_OLDEST';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS adset_clone_source_id VARCHAR(128) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS adset_clone_name_pattern VARCHAR(255) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS exclude_keywords VARCHAR(255) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS ad_account_name VARCHAR(255) DEFAULT '';

    CREATE TABLE IF NOT EXISTS processed_posts (
      id SERIAL PRIMARY KEY,
      automation_id VARCHAR(64) REFERENCES automations(id) ON DELETE CASCADE,
      platform VARCHAR(32) NOT NULL,
      source_id VARCHAR(128) NOT NULL,
      source_name VARCHAR(255) DEFAULT '',
      ad_account_id VARCHAR(128) DEFAULT '',
      ad_account_name VARCHAR(255) DEFAULT '',
      post_id VARCHAR(128) NOT NULL UNIQUE,
      post_permalink TEXT DEFAULT '',
      post_message TEXT DEFAULT '',
      ad_id VARCHAR(128) DEFAULT '',
      creative_id VARCHAR(128) DEFAULT '',
      ad_name VARCHAR(255) DEFAULT '',
      rule_applied BOOLEAN DEFAULT false,
      status VARCHAR(32) DEFAULT 'SUCCESS',
      error_message TEXT DEFAULT '',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE processed_posts ADD COLUMN IF NOT EXISTS source_name VARCHAR(255) DEFAULT '';
    ALTER TABLE processed_posts ADD COLUMN IF NOT EXISTS ad_account_id VARCHAR(128) DEFAULT '';
    ALTER TABLE processed_posts ADD COLUMN IF NOT EXISTS ad_account_name VARCHAR(255) DEFAULT '';

    CREATE TABLE IF NOT EXISTS execution_logs (
      id SERIAL PRIMARY KEY,
      automation_id VARCHAR(64) DEFAULT '',
      automation_name VARCHAR(255) DEFAULT '',
      trigger_type VARCHAR(32) DEFAULT 'CRON',
      posts_found INTEGER DEFAULT 0,
      ads_created INTEGER DEFAULT 0,
      errors_count INTEGER DEFAULT 0,
      details TEXT DEFAULT '',
      executed_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key VARCHAR(128) PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS pubblie_mappings (
      id VARCHAR(128) PRIMARY KEY,
      project_id VARCHAR(128) NOT NULL,
      project_name VARCHAR(255) DEFAULT '',
      channel_id VARCHAR(128) NOT NULL,
      channel_name VARCHAR(255) DEFAULT '',
      channel_provider VARCHAR(64) DEFAULT '',
      ad_account_id VARCHAR(128) NOT NULL,
      ad_account_name VARCHAR(255) DEFAULT '',
      campaign_id VARCHAR(128) NOT NULL,
      campaign_name VARCHAR(255) DEFAULT '',
      adset_id VARCHAR(128) NOT NULL,
      adset_name VARCHAR(255) DEFAULT '',
      rule_id VARCHAR(128) DEFAULT '',
      rule_name VARCHAR(255) DEFAULT '',
      automation_id VARCHAR(64) DEFAULT '',
      ad_name_pattern VARCHAR(255) DEFAULT 'ADV - {platform} - {post}',
      ad_status VARCHAR(32) DEFAULT 'PAUSED',
      auto_sponsor_on_publish BOOLEAN DEFAULT true,
      cta_link TEXT DEFAULT '',
      cta_type VARCHAR(64) DEFAULT 'LEARN_MORE',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE pubblie_mappings ADD COLUMN IF NOT EXISTS cta_link TEXT DEFAULT '';
    ALTER TABLE pubblie_mappings ADD COLUMN IF NOT EXISTS cta_type VARCHAR(64) DEFAULT 'LEARN_MORE';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS cta_link TEXT DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS cta_type VARCHAR(64) DEFAULT 'LEARN_MORE';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS content_routing_mode VARCHAR(32) DEFAULT 'SINGLE';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS reel_campaign_id VARCHAR(128) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS reel_campaign_name VARCHAR(255) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS reel_adset_id VARCHAR(128) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS reel_adset_name VARCHAR(255) DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS reel_cta_link TEXT DEFAULT '';
    ALTER TABLE automations ADD COLUMN IF NOT EXISTS reel_cta_type VARCHAR(64) DEFAULT 'LEARN_MORE';

    CREATE TABLE IF NOT EXISTS timeline_decisions (
      post_id VARCHAR(128) PRIMARY KEY,
      source VARCHAR(32) DEFAULT 'pubblie',
      project_id VARCHAR(128) DEFAULT '',
      channel_id VARCHAR(128) DEFAULT '',
      sponsorship_status VARCHAR(32) DEFAULT 'INCLUDED',
      custom_target TEXT DEFAULT '',
      ad_id VARCHAR(128) DEFAULT '',
      notes TEXT DEFAULT '',
      post_text TEXT DEFAULT '',
      post_permalink TEXT DEFAULT '',
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE timeline_decisions ADD COLUMN IF NOT EXISTS post_text TEXT DEFAULT '';
    ALTER TABLE timeline_decisions ADD COLUMN IF NOT EXISTS post_permalink TEXT DEFAULT '';
  `);

  try {
    await pgPool.query("ALTER TABLE automations ALTER COLUMN check_interval_hours TYPE DOUBLE PRECISION USING check_interval_hours::double precision;");
  } catch {}
}

function setupSqliteSchema() {
  sqliteDb.exec(`
    CREATE TABLE IF NOT EXISTS automations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      platform TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT DEFAULT '',
      page_id TEXT DEFAULT '',
      ad_account_id TEXT NOT NULL,
      ad_account_name TEXT DEFAULT '',
      campaign_id TEXT NOT NULL,
      campaign_name TEXT DEFAULT '',
      adset_id TEXT NOT NULL,
      adset_name TEXT DEFAULT '',
      rule_id TEXT DEFAULT '',
      rule_name TEXT DEFAULT '',
      ad_name_pattern TEXT DEFAULT 'ADV - {platform} - {post}',
      ad_status TEXT DEFAULT 'PAUSED',
      check_interval_hours REAL DEFAULT 12,
      filter_keywords TEXT DEFAULT '',
      exclude_keywords TEXT DEFAULT '',
      start_time TEXT,
      adset_full_strategy TEXT DEFAULT 'ROTATE_OLDEST',
      adset_clone_source_id TEXT DEFAULT '',
      adset_clone_name_pattern TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      last_checked_at TEXT,
      last_run_status TEXT DEFAULT 'IDLE',
      last_run_message TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS processed_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      automation_id TEXT,
      platform TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT DEFAULT '',
      ad_account_id TEXT DEFAULT '',
      ad_account_name TEXT DEFAULT '',
      post_id TEXT NOT NULL UNIQUE,
      post_permalink TEXT DEFAULT '',
      post_message TEXT DEFAULT '',
      ad_id TEXT DEFAULT '',
      creative_id TEXT DEFAULT '',
      ad_name TEXT DEFAULT '',
      rule_applied INTEGER DEFAULT 0,
      status TEXT DEFAULT 'SUCCESS',
      error_message TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY(automation_id) REFERENCES automations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS execution_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      automation_id TEXT DEFAULT '',
      automation_name TEXT DEFAULT '',
      trigger_type TEXT DEFAULT 'CRON',
      posts_found INTEGER DEFAULT 0,
      ads_created INTEGER DEFAULT 0,
      errors_count INTEGER DEFAULT 0,
      details TEXT DEFAULT '',
      executed_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS pubblie_mappings (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      project_name TEXT DEFAULT '',
      channel_id TEXT NOT NULL,
      channel_name TEXT DEFAULT '',
      channel_provider TEXT DEFAULT '',
      ad_account_id TEXT NOT NULL,
      ad_account_name TEXT DEFAULT '',
      campaign_id TEXT NOT NULL,
      campaign_name TEXT DEFAULT '',
      adset_id TEXT NOT NULL,
      adset_name TEXT DEFAULT '',
      rule_id TEXT DEFAULT '',
      rule_name TEXT DEFAULT '',
      automation_id TEXT DEFAULT '',
      ad_name_pattern TEXT DEFAULT 'ADV - {platform} - {post}',
      ad_status TEXT DEFAULT 'PAUSED',
      auto_sponsor_on_publish INTEGER DEFAULT 1,
      cta_link TEXT DEFAULT '',
      cta_type TEXT DEFAULT 'LEARN_MORE',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS timeline_decisions (
      post_id TEXT PRIMARY KEY,
      source TEXT DEFAULT 'pubblie',
      project_id TEXT DEFAULT '',
      channel_id TEXT DEFAULT '',
      sponsorship_status TEXT DEFAULT 'INCLUDED',
      custom_target TEXT DEFAULT '',
      ad_id TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      post_text TEXT DEFAULT '',
      post_permalink TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN start_time TEXT;"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN adset_full_strategy TEXT DEFAULT 'ROTATE_OLDEST';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN adset_clone_source_id TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN adset_clone_name_pattern TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN exclude_keywords TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN ad_account_name TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN cta_link TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN cta_type TEXT DEFAULT 'LEARN_MORE';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN content_routing_mode TEXT DEFAULT 'SINGLE';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN reel_campaign_id TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN reel_campaign_name TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN reel_adset_id TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN reel_adset_name TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN reel_cta_link TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE automations ADD COLUMN reel_cta_type TEXT DEFAULT 'LEARN_MORE';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE pubblie_mappings ADD COLUMN cta_link TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE pubblie_mappings ADD COLUMN cta_type TEXT DEFAULT 'LEARN_MORE';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE processed_posts ADD COLUMN source_name TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE processed_posts ADD COLUMN ad_account_id TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE processed_posts ADD COLUMN ad_account_name TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE timeline_decisions ADD COLUMN post_text TEXT DEFAULT '';"); } catch {}
  try { sqliteDb.exec("ALTER TABLE timeline_decisions ADD COLUMN post_permalink TEXT DEFAULT '';"); } catch {}
}

// -----------------------------------------------------------------------------
// Unified CRUD API
// -----------------------------------------------------------------------------

async function getAutomations() {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM automations ORDER BY created_at DESC");
    return res.rows.map(row => ({ ...row, enabled: Boolean(row.enabled) }));
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM automations ORDER BY created_at DESC");
    return stmt.all().map(row => ({ ...row, enabled: Boolean(row.enabled) }));
  }
  return [...jsonState.automations].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

async function getAutomation(id) {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM automations WHERE id = $1", [id]);
    if (!res.rows.length) return null;
    return { ...res.rows[0], enabled: Boolean(res.rows[0].enabled) };
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM automations WHERE id = ?");
    const row = stmt.get(id);
    if (!row) return null;
    return { ...row, enabled: Boolean(row.enabled) };
  }
  return jsonState.automations.find(a => a.id === id) || null;
}

async function saveAutomation(item) {
  const now = new Date().toISOString();
  const parsedInterval = Number(item.check_interval_hours);
  const validRoutingModes = ["SINGLE", "SPLIT_BY_FORMAT", "ONLY_PHOTO_CAROUSEL", "ONLY_VIDEO_REEL"];
  const routingMode = validRoutingModes.includes(item.content_routing_mode) ? item.content_routing_mode : "SINGLE";
  const normalized = {
    ...item,
    enabled: item.enabled ?? true,
    ad_account_name: item.ad_account_name || "",
    check_interval_hours: (!isNaN(parsedInterval) && parsedInterval > 0) ? parsedInterval : 24,
    start_time: item.start_time || item.created_at || now,
    adset_full_strategy: item.adset_full_strategy || "ROTATE_OLDEST",
    adset_clone_source_id: item.adset_clone_source_id || "",
    adset_clone_name_pattern: item.adset_clone_name_pattern || "",
    exclude_keywords: item.exclude_keywords || "",
    cta_link: item.cta_link || "",
    cta_type: item.cta_type || "LEARN_MORE",
    content_routing_mode: routingMode,
    reel_campaign_id: item.reel_campaign_id || "",
    reel_campaign_name: item.reel_campaign_name || "",
    reel_adset_id: item.reel_adset_id || "",
    reel_adset_name: item.reel_adset_name || "",
    reel_cta_link: item.reel_cta_link || "",
    reel_cta_type: item.reel_cta_type || "LEARN_MORE",
    created_at: item.created_at || now,
    last_run_status: item.last_run_status || "IDLE",
    last_run_message: item.last_run_message || ""
  };

  if (dbType === "postgres") {
    await pgPool.query(`
      INSERT INTO automations (
        id, name, enabled, platform, source_id, source_name, page_id,
        ad_account_id, ad_account_name, campaign_id, campaign_name, adset_id, adset_name,
        rule_id, rule_name, ad_name_pattern, ad_status, check_interval_hours,
        filter_keywords, exclude_keywords, start_time, adset_full_strategy, adset_clone_source_id, adset_clone_name_pattern,
        cta_link, cta_type, content_routing_mode, reel_campaign_id, reel_campaign_name, reel_adset_id, reel_adset_name, reel_cta_link, reel_cta_type,
        created_at, last_checked_at, last_run_status, last_run_message
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        enabled = EXCLUDED.enabled,
        platform = EXCLUDED.platform,
        source_id = EXCLUDED.source_id,
        source_name = EXCLUDED.source_name,
        page_id = EXCLUDED.page_id,
        ad_account_id = EXCLUDED.ad_account_id,
        ad_account_name = EXCLUDED.ad_account_name,
        campaign_id = EXCLUDED.campaign_id,
        campaign_name = EXCLUDED.campaign_name,
        adset_id = EXCLUDED.adset_id,
        adset_name = EXCLUDED.adset_name,
        rule_id = EXCLUDED.rule_id,
        rule_name = EXCLUDED.rule_name,
        ad_name_pattern = EXCLUDED.ad_name_pattern,
        ad_status = EXCLUDED.ad_status,
        check_interval_hours = EXCLUDED.check_interval_hours,
        filter_keywords = EXCLUDED.filter_keywords,
        exclude_keywords = EXCLUDED.exclude_keywords,
        start_time = EXCLUDED.start_time,
        adset_full_strategy = EXCLUDED.adset_full_strategy,
        adset_clone_source_id = EXCLUDED.adset_clone_source_id,
        adset_clone_name_pattern = EXCLUDED.adset_clone_name_pattern,
        cta_link = EXCLUDED.cta_link,
        cta_type = EXCLUDED.cta_type,
        content_routing_mode = EXCLUDED.content_routing_mode,
        reel_campaign_id = EXCLUDED.reel_campaign_id,
        reel_campaign_name = EXCLUDED.reel_campaign_name,
        reel_adset_id = EXCLUDED.reel_adset_id,
        reel_adset_name = EXCLUDED.reel_adset_name,
        reel_cta_link = EXCLUDED.reel_cta_link,
        reel_cta_type = EXCLUDED.reel_cta_type
    `, [
      normalized.id, normalized.name, normalized.enabled, normalized.platform, normalized.source_id,
      normalized.source_name || "", normalized.page_id || "", normalized.ad_account_id, normalized.ad_account_name || "",
      normalized.campaign_id, normalized.campaign_name || "", normalized.adset_id, normalized.adset_name || "",
      normalized.rule_id || "", normalized.rule_name || "", normalized.ad_name_pattern || "ADV - {platform} - {post}",
      normalized.ad_status || "PAUSED", normalized.check_interval_hours, normalized.filter_keywords || "",
      normalized.exclude_keywords,
      normalized.start_time, normalized.adset_full_strategy, normalized.adset_clone_source_id, normalized.adset_clone_name_pattern,
      normalized.cta_link, normalized.cta_type,
      normalized.content_routing_mode, normalized.reel_campaign_id, normalized.reel_campaign_name,
      normalized.reel_adset_id, normalized.reel_adset_name, normalized.reel_cta_link, normalized.reel_cta_type,
      normalized.created_at, normalized.last_checked_at || null,
      normalized.last_run_status, normalized.last_run_message
    ]);
    return getAutomation(normalized.id);
  }

  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(`
      INSERT INTO automations (
        id, name, enabled, platform, source_id, source_name, page_id,
        ad_account_id, ad_account_name, campaign_id, campaign_name, adset_id, adset_name,
        rule_id, rule_name, ad_name_pattern, ad_status, check_interval_hours,
        filter_keywords, exclude_keywords, start_time, adset_full_strategy, adset_clone_source_id, adset_clone_name_pattern,
        cta_link, cta_type, content_routing_mode, reel_campaign_id, reel_campaign_name, reel_adset_id, reel_adset_name, reel_cta_link, reel_cta_type,
        created_at, last_checked_at, last_run_status, last_run_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        name = excluded.name,
        enabled = excluded.enabled,
        platform = excluded.platform,
        source_id = excluded.source_id,
        source_name = excluded.source_name,
        page_id = excluded.page_id,
        ad_account_id = excluded.ad_account_id,
        ad_account_name = excluded.ad_account_name,
        campaign_id = excluded.campaign_id,
        campaign_name = excluded.campaign_name,
        adset_id = excluded.adset_id,
        adset_name = excluded.adset_name,
        rule_id = excluded.rule_id,
        rule_name = excluded.rule_name,
        ad_name_pattern = excluded.ad_name_pattern,
        ad_status = excluded.ad_status,
        check_interval_hours = excluded.check_interval_hours,
        filter_keywords = excluded.filter_keywords,
        exclude_keywords = excluded.exclude_keywords,
        start_time = excluded.start_time,
        adset_full_strategy = excluded.adset_full_strategy,
        adset_clone_source_id = excluded.adset_clone_source_id,
        adset_clone_name_pattern = excluded.adset_clone_name_pattern,
        cta_link = excluded.cta_link,
        cta_type = excluded.cta_type,
        content_routing_mode = excluded.content_routing_mode,
        reel_campaign_id = excluded.reel_campaign_id,
        reel_campaign_name = excluded.reel_campaign_name,
        reel_adset_id = excluded.reel_adset_id,
        reel_adset_name = excluded.reel_adset_name,
        reel_cta_link = excluded.reel_cta_link,
        reel_cta_type = excluded.reel_cta_type
    `);

    stmt.run(
      normalized.id, normalized.name, normalized.enabled ? 1 : 0, normalized.platform, normalized.source_id,
      normalized.source_name || "", normalized.page_id || "", normalized.ad_account_id, normalized.ad_account_name || "",
      normalized.campaign_id, normalized.campaign_name || "", normalized.adset_id, normalized.adset_name || "",
      normalized.rule_id || "", normalized.rule_name || "", normalized.ad_name_pattern || "ADV - {platform} - {post}",
      normalized.ad_status || "PAUSED", normalized.check_interval_hours, normalized.filter_keywords || "",
      normalized.exclude_keywords,
      normalized.start_time, normalized.adset_full_strategy, normalized.adset_clone_source_id, normalized.adset_clone_name_pattern,
      normalized.cta_link, normalized.cta_type,
      normalized.content_routing_mode, normalized.reel_campaign_id, normalized.reel_campaign_name,
      normalized.reel_adset_id, normalized.reel_adset_name, normalized.reel_cta_link, normalized.reel_cta_type,
      normalized.created_at, normalized.last_checked_at || null,
      normalized.last_run_status, normalized.last_run_message
    );

    return getAutomation(normalized.id);
  }

  // JSON store
  const existingIdx = jsonState.automations.findIndex(a => a.id === normalized.id);
  if (existingIdx >= 0) {
    jsonState.automations[existingIdx] = { ...jsonState.automations[existingIdx], ...normalized };
  } else {
    jsonState.automations.push(normalized);
  }
  saveJsonStore();
  return normalized;
}

async function deleteAutomation(id) {
  if (dbType === "postgres") {
    await pgPool.query("DELETE FROM automations WHERE id = $1", [id]);
    return true;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("DELETE FROM automations WHERE id = ?");
    stmt.run(id);
    return true;
  }
  jsonState.automations = jsonState.automations.filter(a => a.id !== id);
  saveJsonStore();
  return true;
}

async function toggleAutomation(id, enabled) {
  if (dbType === "postgres") {
    await pgPool.query("UPDATE automations SET enabled = $1 WHERE id = $2", [enabled, id]);
    return getAutomation(id);
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("UPDATE automations SET enabled = ? WHERE id = ?");
    stmt.run(enabled ? 1 : 0, id);
    return getAutomation(id);
  }
  const item = jsonState.automations.find(a => a.id === id);
  if (item) {
    item.enabled = Boolean(enabled);
    saveJsonStore();
  }
  return item;
}

async function updateAutomationCheckResult(id, status, message) {
  const now = new Date().toISOString();
  if (dbType === "postgres") {
    await pgPool.query(
      "UPDATE automations SET last_checked_at = $1, last_run_status = $2, last_run_message = $3 WHERE id = $4",
      [now, status, message, id]
    );
    return;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(
      "UPDATE automations SET last_checked_at = ?, last_run_status = ?, last_run_message = ? WHERE id = ?"
    );
    stmt.run(now, status, message, id);
    return;
  }
  const item = jsonState.automations.find(a => a.id === id);
  if (item) {
    item.last_checked_at = now;
    item.last_run_status = status;
    item.last_run_message = message;
    saveJsonStore();
  }
}

async function isPostProcessed(postId, options = {}) {
  const onlySuccess = Boolean(options?.onlySuccess);
  if (dbType === "postgres") {
    const query = onlySuccess
      ? "SELECT 1 FROM processed_posts WHERE post_id = $1 AND status = 'SUCCESS'"
      : "SELECT 1 FROM processed_posts WHERE post_id = $1 AND NOT (status = 'FAILED' AND error_message = 'Invalid parameter')";
    const res = await pgPool.query(query, [postId]);
    return res.rows.length > 0;
  }
  if (dbType === "sqlite") {
    const query = onlySuccess
      ? "SELECT 1 FROM processed_posts WHERE post_id = ? AND status = 'SUCCESS'"
      : "SELECT 1 FROM processed_posts WHERE post_id = ? AND NOT (status = 'FAILED' AND error_message = 'Invalid parameter')";
    const stmt = sqliteDb.prepare(query);
    return Boolean(stmt.get(postId));
  }
  return jsonState.processed_posts.some(p => {
    if (p.post_id !== postId) return false;
    if (onlySuccess) return p.status === "SUCCESS";
    if (p.status === "FAILED" && p.error_message === "Invalid parameter") return false;
    return true;
  });
}

async function getProcessedPostIds(options = {}) {
  const { extractCanonicalPostKeys } = require("./postFilter");
  const onlySuccess = Boolean(options?.onlySuccess);
  let rows = [];
  if (dbType === "postgres") {
    const query = onlySuccess
      ? "SELECT post_id, post_permalink FROM processed_posts WHERE status = 'SUCCESS'"
      : "SELECT post_id, post_permalink FROM processed_posts WHERE NOT (status = 'FAILED' AND error_message = 'Invalid parameter')";
    const res = await pgPool.query(query);
    rows = res.rows;
  } else if (dbType === "sqlite") {
    const query = onlySuccess
      ? "SELECT post_id, post_permalink FROM processed_posts WHERE status = 'SUCCESS'"
      : "SELECT post_id, post_permalink FROM processed_posts WHERE NOT (status = 'FAILED' AND error_message = 'Invalid parameter')";
    const stmt = sqliteDb.prepare(query);
    rows = stmt.all();
  } else {
    rows = jsonState.processed_posts.filter(p => {
      if (onlySuccess) return p.status === "SUCCESS";
      if (p.status === "FAILED" && p.error_message === "Invalid parameter") return false;
      return true;
    });
  }

  const keySet = new Set();
  for (const r of rows) {
    if (r?.post_id) keySet.add(String(r.post_id));
    for (const ck of extractCanonicalPostKeys({ post_id: r?.post_id, post_permalink: r?.post_permalink })) {
      keySet.add(ck);
    }
  }
  return keySet;
}

async function recordProcessedPost(data) {
  const now = new Date().toISOString();
  if (dbType === "postgres") {
    await pgPool.query(`
      INSERT INTO processed_posts (
        automation_id, platform, source_id, source_name, ad_account_id, ad_account_name,
        post_id, post_permalink, post_message, ad_id, creative_id, ad_name, rule_applied, status, error_message, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
      ON CONFLICT (post_id) DO UPDATE SET
        automation_id = COALESCE(EXCLUDED.automation_id, processed_posts.automation_id),
        ad_account_id = CASE WHEN EXCLUDED.ad_account_id <> '' THEN EXCLUDED.ad_account_id ELSE processed_posts.ad_account_id END,
        ad_account_name = CASE WHEN EXCLUDED.ad_account_name <> '' THEN EXCLUDED.ad_account_name ELSE processed_posts.ad_account_name END,
        ad_id = CASE WHEN EXCLUDED.ad_id <> '' THEN EXCLUDED.ad_id ELSE processed_posts.ad_id END,
        creative_id = CASE WHEN EXCLUDED.creative_id <> '' THEN EXCLUDED.creative_id ELSE processed_posts.creative_id END,
        ad_name = CASE WHEN EXCLUDED.ad_name <> '' THEN EXCLUDED.ad_name ELSE processed_posts.ad_name END,
        rule_applied = EXCLUDED.rule_applied,
        status = EXCLUDED.status,
        error_message = EXCLUDED.error_message,
        created_at = EXCLUDED.created_at
      WHERE processed_posts.status <> 'SUCCESS'
    `, [
      data.automation_id, data.platform, data.source_id, data.source_name || "",
      data.ad_account_id || "", data.ad_account_name || "", data.post_id,
      data.post_permalink || "", data.post_message || "", data.ad_id || "",
      data.creative_id || "", data.ad_name || "", Boolean(data.rule_applied),
      data.status || "SUCCESS", data.error_message || "", now
    ]);
    return;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(`
      INSERT INTO processed_posts (
        automation_id, platform, source_id, source_name, ad_account_id, ad_account_name,
        post_id, post_permalink, post_message, ad_id, creative_id, ad_name, rule_applied, status, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (post_id) DO UPDATE SET
        automation_id = COALESCE(excluded.automation_id, processed_posts.automation_id),
        ad_account_id = CASE WHEN excluded.ad_account_id <> '' THEN excluded.ad_account_id ELSE processed_posts.ad_account_id END,
        ad_account_name = CASE WHEN excluded.ad_account_name <> '' THEN excluded.ad_account_name ELSE processed_posts.ad_account_name END,
        ad_id = CASE WHEN excluded.ad_id <> '' THEN excluded.ad_id ELSE processed_posts.ad_id END,
        creative_id = CASE WHEN excluded.creative_id <> '' THEN excluded.creative_id ELSE processed_posts.creative_id END,
        ad_name = CASE WHEN excluded.ad_name <> '' THEN excluded.ad_name ELSE processed_posts.ad_name END,
        rule_applied = excluded.rule_applied,
        status = excluded.status,
        error_message = excluded.error_message,
        created_at = excluded.created_at
      WHERE processed_posts.status <> 'SUCCESS'
    `);
    stmt.run(
      data.automation_id, data.platform, data.source_id, data.source_name || "",
      data.ad_account_id || "", data.ad_account_name || "", data.post_id,
      data.post_permalink || "", data.post_message || "", data.ad_id || "",
      data.creative_id || "", data.ad_name || "", data.rule_applied ? 1 : 0,
      data.status || "SUCCESS", data.error_message || "", now
    );
    return;
  }
  const existingIdx = jsonState.processed_posts.findIndex(p => p.post_id === data.post_id);
  if (existingIdx === -1) {
    jsonState.processed_posts.push({ ...data, created_at: now });
    saveJsonStore();
  } else if (jsonState.processed_posts[existingIdx].status !== "SUCCESS") {
    jsonState.processed_posts[existingIdx] = { ...jsonState.processed_posts[existingIdx], ...data, created_at: now };
    saveJsonStore();
  }
}

async function getProcessedPosts(limit = 100) {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM processed_posts ORDER BY created_at DESC LIMIT $1", [limit]);
    return res.rows;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM processed_posts ORDER BY created_at DESC LIMIT ?");
    return stmt.all(limit);
  }
  return [...jsonState.processed_posts].sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, limit);
}

async function deleteProcessedPost(postId) {
  if (!postId) return false;
  if (dbType === "postgres") {
    const existing = await pgPool.query("SELECT ad_id FROM processed_posts WHERE post_id = $1", [postId]);
    const adId = existing.rows[0]?.ad_id || "";
    await pgPool.query("DELETE FROM processed_posts WHERE post_id = $1", [postId]);
    if (adId) {
      await pgPool.query(
        "UPDATE timeline_decisions SET sponsorship_status = 'INCLUDED', ad_id = '' WHERE (post_id = $1 OR ad_id = $2) AND sponsorship_status = 'SPONSORED'",
        [postId, adId]
      );
    } else {
      await pgPool.query(
        "UPDATE timeline_decisions SET sponsorship_status = 'INCLUDED', ad_id = '' WHERE post_id = $1 AND sponsorship_status = 'SPONSORED'",
        [postId]
      );
    }
    return true;
  }
  if (dbType === "sqlite") {
    const row = sqliteDb.prepare("SELECT ad_id FROM processed_posts WHERE post_id = ?").get(postId);
    const adId = row?.ad_id || "";
    sqliteDb.prepare("DELETE FROM processed_posts WHERE post_id = ?").run(postId);
    if (adId) {
      sqliteDb.prepare(
        "UPDATE timeline_decisions SET sponsorship_status = 'INCLUDED', ad_id = '' WHERE (post_id = ? OR ad_id = ?) AND sponsorship_status = 'SPONSORED'"
      ).run(postId, adId);
    } else {
      sqliteDb.prepare(
        "UPDATE timeline_decisions SET sponsorship_status = 'INCLUDED', ad_id = '' WHERE post_id = ? AND sponsorship_status = 'SPONSORED'"
      ).run(postId);
    }
    return true;
  }
  const found = jsonState.processed_posts.find(p => p.post_id === postId);
  const adId = found?.ad_id || "";
  jsonState.processed_posts = jsonState.processed_posts.filter(p => p.post_id !== postId);
  if (jsonState.timeline_decisions) {
    for (const dec of Object.values(jsonState.timeline_decisions)) {
      if ((dec.post_id === postId || (adId && dec.ad_id === adId)) && dec.sponsorship_status === "SPONSORED") {
        dec.sponsorship_status = "INCLUDED";
        dec.ad_id = "";
      }
    }
  }
  saveJsonStore();
  return true;
}

async function updateProcessedPostsRuleApplied(adIds, applied = true) {
  if (!Array.isArray(adIds) || !adIds.length) return;
  if (dbType === "postgres") {
    await pgPool.query("UPDATE processed_posts SET rule_applied = $1 WHERE ad_id = ANY($2::text[])", [Boolean(applied), adIds]);
    return;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("UPDATE processed_posts SET rule_applied = ? WHERE ad_id = ?");
    for (const id of adIds) {
      stmt.run(applied ? 1 : 0, String(id));
    }
    return;
  }
  for (const p of jsonState.processed_posts) {
    if (adIds.includes(p.ad_id)) {
      p.rule_applied = Boolean(applied);
    }
  }
  saveJsonStore();
}

async function recordLog(data) {
  const now = new Date().toISOString();
  const details = typeof data.details === "object" ? JSON.stringify(data.details) : String(data.details || "");
  if (dbType === "postgres") {
    await pgPool.query(`
      INSERT INTO execution_logs (
        automation_id, automation_name, trigger_type, posts_found, ads_created, errors_count, details, executed_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      data.automation_id || "", data.automation_name || "", data.trigger_type || "CRON",
      data.posts_found || 0, data.ads_created || 0, data.errors_count || 0, details, now
    ]);
    return;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(`
      INSERT INTO execution_logs (
        automation_id, automation_name, trigger_type, posts_found, ads_created, errors_count, details, executed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      data.automation_id || "", data.automation_name || "", data.trigger_type || "CRON",
      data.posts_found || 0, data.ads_created || 0, data.errors_count || 0, details, now
    );
    return;
  }
  jsonState.execution_logs.push({ ...data, details, executed_at: now });
  if (jsonState.execution_logs.length > 200) jsonState.execution_logs = jsonState.execution_logs.slice(-200);
  saveJsonStore();
}

async function getLogs(limit = 100) {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM execution_logs ORDER BY executed_at DESC LIMIT $1", [limit]);
    return res.rows;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM execution_logs ORDER BY executed_at DESC LIMIT ?");
    return stmt.all(limit);
  }
  return [...jsonState.execution_logs].sort((a, b) => new Date(b.executed_at) - new Date(a.executed_at)).slice(0, limit);
}

async function getSetting(key) {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT value FROM app_settings WHERE key = $1", [key]);
    return res.rows[0]?.value || null;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT value FROM app_settings WHERE key = ?");
    const row = stmt.get(key);
    return row?.value || null;
  }
  return jsonState.app_settings[key] || null;
}

async function getSettings(keys = []) {
  const result = {};
  if (!Array.isArray(keys) || !keys.length) return result;
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT key, value FROM app_settings WHERE key = ANY($1::text[])", [keys]);
    for (const row of res.rows) {
      result[row.key] = row.value || null;
    }
    return result;
  }
  if (dbType === "sqlite") {
    const placeholders = keys.map(() => "?").join(",");
    const stmt = sqliteDb.prepare(`SELECT key, value FROM app_settings WHERE key IN (${placeholders})`);
    for (const row of stmt.all(...keys)) {
      result[row.key] = row.value || null;
    }
    return result;
  }
  for (const k of keys) {
    if (jsonState.app_settings[k]) result[k] = jsonState.app_settings[k];
  }
  return result;
}

async function setSetting(key, value) {
  if (dbType === "postgres") {
    await pgPool.query(`
      INSERT INTO app_settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `, [key, value]);
    return;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(`
      INSERT INTO app_settings (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `);
    stmt.run(key, value);
    return;
  }
  jsonState.app_settings[key] = value;
  saveJsonStore();
}

// -----------------------------------------------------------------------------
// Pubblie & Meta Mappings CRUD
// -----------------------------------------------------------------------------

async function getPubblieMappings(projectId = null) {
  if (dbType === "postgres") {
    let query = "SELECT * FROM pubblie_mappings";
    const params = [];
    if (projectId) {
      query += " WHERE project_id = $1";
      params.push(projectId);
    }
    query += " ORDER BY created_at DESC";
    const res = await pgPool.query(query, params);
    return res.rows.map(r => ({ ...r, auto_sponsor_on_publish: Boolean(r.auto_sponsor_on_publish) }));
  }
  if (dbType === "sqlite") {
    let query = "SELECT * FROM pubblie_mappings";
    const params = [];
    if (projectId) {
      query += " WHERE project_id = ?";
      params.push(projectId);
    }
    query += " ORDER BY created_at DESC";
    const stmt = sqliteDb.prepare(query);
    const rows = params.length ? stmt.all(...params) : stmt.all();
    return rows.map(r => ({ ...r, auto_sponsor_on_publish: Boolean(r.auto_sponsor_on_publish) }));
  }
  let list = Array.isArray(jsonState.pubblie_mappings) ? jsonState.pubblie_mappings : [];
  if (projectId) {
    list = list.filter(m => m.project_id === projectId);
  }
  return [...list].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
}

async function getPubblieMapping(id) {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM pubblie_mappings WHERE id = $1", [id]);
    const r = res.rows[0];
    return r ? { ...r, auto_sponsor_on_publish: Boolean(r.auto_sponsor_on_publish) } : null;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM pubblie_mappings WHERE id = ?");
    const r = stmt.get(id);
    return r ? { ...r, auto_sponsor_on_publish: Boolean(r.auto_sponsor_on_publish) } : null;
  }
  const list = Array.isArray(jsonState.pubblie_mappings) ? jsonState.pubblie_mappings : [];
  return list.find(m => m.id === id) || null;
}

async function findPubblieMapping(channelId, projectId = null) {
  if (dbType === "postgres") {
    if (channelId) {
      const res = await pgPool.query("SELECT * FROM pubblie_mappings WHERE channel_id = $1 LIMIT 1", [channelId]);
      if (res.rows[0]) return { ...res.rows[0], auto_sponsor_on_publish: Boolean(res.rows[0].auto_sponsor_on_publish) };
    }
    if (projectId) {
      const res = await pgPool.query("SELECT * FROM pubblie_mappings WHERE project_id = $1 LIMIT 1", [projectId]);
      if (res.rows[0]) return { ...res.rows[0], auto_sponsor_on_publish: Boolean(res.rows[0].auto_sponsor_on_publish) };
    }
    return null;
  }
  if (dbType === "sqlite") {
    if (channelId) {
      const stmt = sqliteDb.prepare("SELECT * FROM pubblie_mappings WHERE channel_id = ? LIMIT 1");
      const r = stmt.get(channelId);
      if (r) return { ...r, auto_sponsor_on_publish: Boolean(r.auto_sponsor_on_publish) };
    }
    if (projectId) {
      const stmt = sqliteDb.prepare("SELECT * FROM pubblie_mappings WHERE project_id = ? LIMIT 1");
      const r = stmt.get(projectId);
      if (r) return { ...r, auto_sponsor_on_publish: Boolean(r.auto_sponsor_on_publish) };
    }
    return null;
  }
  const list = Array.isArray(jsonState.pubblie_mappings) ? jsonState.pubblie_mappings : [];
  if (channelId) {
    const found = list.find(m => m.channel_id === channelId);
    if (found) return found;
  }
  if (projectId) {
    return list.find(m => m.project_id === projectId) || null;
  }
  return null;
}

async function savePubblieMapping(item) {
  const now = new Date().toISOString();
  const id = item.id || `pubmap_${item.project_id}_${item.channel_id || "all"}`;
  const record = {
    id,
    project_id: item.project_id,
    project_name: item.project_name || "",
    channel_id: item.channel_id || "",
    channel_name: item.channel_name || "",
    channel_provider: item.channel_provider || "",
    ad_account_id: item.ad_account_id,
    ad_account_name: item.ad_account_name || "",
    campaign_id: item.campaign_id,
    campaign_name: item.campaign_name || "",
    adset_id: item.adset_id,
    adset_name: item.adset_name || "",
    rule_id: item.rule_id || "",
    rule_name: item.rule_name || "",
    automation_id: item.automation_id || "",
    ad_name_pattern: item.ad_name_pattern || "ADV - {platform} - {post}",
    ad_status: item.ad_status || "PAUSED",
    auto_sponsor_on_publish: item.auto_sponsor_on_publish ?? true,
    cta_link: item.cta_link || "",
    cta_type: item.cta_type || "LEARN_MORE",
    created_at: item.created_at || now,
    updated_at: now
  };

  if (dbType === "postgres") {
    await pgPool.query(`
      INSERT INTO pubblie_mappings (
        id, project_id, project_name, channel_id, channel_name, channel_provider,
        ad_account_id, ad_account_name, campaign_id, campaign_name, adset_id, adset_name,
        rule_id, rule_name, automation_id, ad_name_pattern, ad_status, auto_sponsor_on_publish,
        cta_link, cta_type, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
      ON CONFLICT (id) DO UPDATE SET
        project_name = EXCLUDED.project_name,
        channel_name = EXCLUDED.channel_name,
        channel_provider = EXCLUDED.channel_provider,
        ad_account_id = EXCLUDED.ad_account_id,
        ad_account_name = EXCLUDED.ad_account_name,
        campaign_id = EXCLUDED.campaign_id,
        campaign_name = EXCLUDED.campaign_name,
        adset_id = EXCLUDED.adset_id,
        adset_name = EXCLUDED.adset_name,
        rule_id = EXCLUDED.rule_id,
        rule_name = EXCLUDED.rule_name,
        automation_id = EXCLUDED.automation_id,
        ad_name_pattern = EXCLUDED.ad_name_pattern,
        ad_status = EXCLUDED.ad_status,
        auto_sponsor_on_publish = EXCLUDED.auto_sponsor_on_publish,
        cta_link = EXCLUDED.cta_link,
        cta_type = EXCLUDED.cta_type,
        updated_at = EXCLUDED.updated_at
    `, [
      record.id, record.project_id, record.project_name, record.channel_id, record.channel_name, record.channel_provider,
      record.ad_account_id, record.ad_account_name, record.campaign_id, record.campaign_name, record.adset_id, record.adset_name,
      record.rule_id, record.rule_name, record.automation_id, record.ad_name_pattern, record.ad_status, record.auto_sponsor_on_publish,
      record.cta_link, record.cta_type, record.created_at, record.updated_at
    ]);
    return record;
  }

  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(`
      INSERT INTO pubblie_mappings (
        id, project_id, project_name, channel_id, channel_name, channel_provider,
        ad_account_id, ad_account_name, campaign_id, campaign_name, adset_id, adset_name,
        rule_id, rule_name, automation_id, ad_name_pattern, ad_status, auto_sponsor_on_publish,
        cta_link, cta_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        project_name = excluded.project_name,
        channel_name = excluded.channel_name,
        channel_provider = excluded.channel_provider,
        ad_account_id = excluded.ad_account_id,
        ad_account_name = excluded.ad_account_name,
        campaign_id = excluded.campaign_id,
        campaign_name = excluded.campaign_name,
        adset_id = excluded.adset_id,
        adset_name = excluded.adset_name,
        rule_id = excluded.rule_id,
        rule_name = excluded.rule_name,
        automation_id = excluded.automation_id,
        ad_name_pattern = excluded.ad_name_pattern,
        ad_status = excluded.ad_status,
        auto_sponsor_on_publish = excluded.auto_sponsor_on_publish,
        cta_link = excluded.cta_link,
        cta_type = excluded.cta_type,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.id, record.project_id, record.project_name, record.channel_id, record.channel_name, record.channel_provider,
      record.ad_account_id, record.ad_account_name, record.campaign_id, record.campaign_name, record.adset_id, record.adset_name,
      record.rule_id, record.rule_name, record.automation_id, record.ad_name_pattern, record.ad_status, record.auto_sponsor_on_publish ? 1 : 0,
      record.cta_link, record.cta_type, record.created_at, record.updated_at
    );
    return record;
  }

  if (!Array.isArray(jsonState.pubblie_mappings)) jsonState.pubblie_mappings = [];
  const idx = jsonState.pubblie_mappings.findIndex(m => m.id === record.id);
  if (idx >= 0) {
    jsonState.pubblie_mappings[idx] = record;
  } else {
    jsonState.pubblie_mappings.push(record);
  }
  saveJsonStore();
  return record;
}

async function deletePubblieMapping(id) {
  if (dbType === "postgres") {
    await pgPool.query("DELETE FROM pubblie_mappings WHERE id = $1", [id]);
    return;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("DELETE FROM pubblie_mappings WHERE id = ?");
    stmt.run(id);
    return;
  }
  if (Array.isArray(jsonState.pubblie_mappings)) {
    jsonState.pubblie_mappings = jsonState.pubblie_mappings.filter(m => m.id !== id);
    saveJsonStore();
  }
}

// -----------------------------------------------------------------------------
// Timeline Decisions CRUD (Included vs Excluded from Sponsorship Flow)
// -----------------------------------------------------------------------------

function parseCustomTarget(raw) {
  if (!raw) return null;
  if (typeof raw === "object") {
    return (raw.ad_account_id || raw.campaign_id || raw.adset_id) ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "null" || trimmed === "{}") return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && (parsed.ad_account_id || parsed.campaign_id || parsed.adset_id)) {
        return parsed;
      }
    } catch {}
  }
  return null;
}

async function getTimelineDecisions() {
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM timeline_decisions");
    const map = {};
    for (const r of res.rows) {
      map[r.post_id] = { ...r, custom_target: parseCustomTarget(r.custom_target) };
    }
    return map;
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM timeline_decisions");
    const rows = stmt.all();
    const map = {};
    for (const r of rows) {
      map[r.post_id] = { ...r, custom_target: parseCustomTarget(r.custom_target) };
    }
    return map;
  }
  const rawMap = jsonState.timeline_decisions || {};
  const map = {};
  for (const [k, v] of Object.entries(rawMap)) {
    map[k] = { ...v, custom_target: parseCustomTarget(v.custom_target) };
  }
  return map;
}

async function getTimelineDecision(postId) {
  if (!postId) return null;
  if (dbType === "postgres") {
    const res = await pgPool.query("SELECT * FROM timeline_decisions WHERE post_id = $1", [postId]);
    const r = res.rows[0];
    if (!r) return null;
    return { ...r, custom_target: parseCustomTarget(r.custom_target) };
  }
  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare("SELECT * FROM timeline_decisions WHERE post_id = ?");
    const r = stmt.get(postId);
    if (!r) return null;
    return { ...r, custom_target: parseCustomTarget(r.custom_target) };
  }
  const r = jsonState.timeline_decisions?.[postId];
  return r ? { ...r, custom_target: parseCustomTarget(r.custom_target) } : null;
}

async function saveTimelineDecision(postId, data = {}) {
  const now = new Date().toISOString();
  const status = data.sponsorship_status || data.status || "INCLUDED";
  const source = data.source || "pubblie";
  const projectId = data.project_id || "";
  const channelId = data.channel_id || "";
  const resetCustomTarget = Boolean(data.reset_custom_target);
  const parsedCt = resetCustomTarget ? null : parseCustomTarget(data.custom_target);
  const customTargetStr = resetCustomTarget ? "__CLEAR__" : (parsedCt ? JSON.stringify(parsedCt) : "");
  const insertCustomTargetStr = parsedCt ? JSON.stringify(parsedCt) : "";
  const adId = data.ad_id || "";
  const notes = data.notes || "";

  const postText = data.post_text || data.postText || "";
  const postPermalink = data.post_permalink || data.postPermalink || "";

  if (dbType === "postgres") {
    const runPgUpsert = async () => {
      await pgPool.query(`
        INSERT INTO timeline_decisions (
          post_id, source, project_id, channel_id, sponsorship_status, custom_target, ad_id, notes, post_text, post_permalink, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (post_id) DO UPDATE SET
          source = CASE WHEN EXCLUDED.source <> '' AND EXCLUDED.source <> 'pubblie' THEN EXCLUDED.source ELSE timeline_decisions.source END,
          project_id = CASE WHEN EXCLUDED.project_id <> '' THEN EXCLUDED.project_id ELSE timeline_decisions.project_id END,
          channel_id = CASE WHEN EXCLUDED.channel_id <> '' THEN EXCLUDED.channel_id ELSE timeline_decisions.channel_id END,
          sponsorship_status = EXCLUDED.sponsorship_status,
          custom_target = CASE
            WHEN $12 = '__CLEAR__' THEN ''
            WHEN EXCLUDED.custom_target <> '' THEN EXCLUDED.custom_target
            ELSE timeline_decisions.custom_target
          END,
          ad_id = CASE WHEN EXCLUDED.ad_id <> '' THEN EXCLUDED.ad_id ELSE timeline_decisions.ad_id END,
          notes = CASE WHEN EXCLUDED.notes <> '' THEN EXCLUDED.notes ELSE timeline_decisions.notes END,
          post_text = CASE WHEN EXCLUDED.post_text <> '' THEN EXCLUDED.post_text ELSE timeline_decisions.post_text END,
          post_permalink = CASE WHEN EXCLUDED.post_permalink <> '' THEN EXCLUDED.post_permalink ELSE timeline_decisions.post_permalink END,
          updated_at = EXCLUDED.updated_at
      `, [postId, source, projectId, channelId, status, insertCustomTargetStr, adId, notes, postText, postPermalink, now, customTargetStr]);
    };
    try {
      await runPgUpsert();
    } catch (err) {
      if (err.message && (err.message.includes("post_text") || err.message.includes("post_permalink") || err.code === "42703")) {
        console.warn("[DB] Migrazione 'timeline_decisions' eseguita a caldo per PostgreSQL...");
        await pgPool.query("ALTER TABLE timeline_decisions ADD COLUMN IF NOT EXISTS post_text TEXT DEFAULT '';");
        await pgPool.query("ALTER TABLE timeline_decisions ADD COLUMN IF NOT EXISTS post_permalink TEXT DEFAULT '';");
        await runPgUpsert();
      } else {
        throw err;
      }
    }
    return { post_id: postId, sponsorship_status: status, custom_target: parsedCt, updated_at: now };
  }

  if (dbType === "sqlite") {
    const stmt = sqliteDb.prepare(`
      INSERT INTO timeline_decisions (
        post_id, source, project_id, channel_id, sponsorship_status, custom_target, ad_id, notes, post_text, post_permalink, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (post_id) DO UPDATE SET
        source = CASE WHEN excluded.source <> '' AND excluded.source <> 'pubblie' THEN excluded.source ELSE timeline_decisions.source END,
        project_id = CASE WHEN excluded.project_id <> '' THEN excluded.project_id ELSE timeline_decisions.project_id END,
        channel_id = CASE WHEN excluded.channel_id <> '' THEN excluded.channel_id ELSE timeline_decisions.channel_id END,
        sponsorship_status = excluded.sponsorship_status,
        custom_target = CASE
          WHEN ? = '__CLEAR__' THEN ''
          WHEN excluded.custom_target <> '' THEN excluded.custom_target
          ELSE timeline_decisions.custom_target
        END,
        ad_id = CASE WHEN excluded.ad_id <> '' THEN excluded.ad_id ELSE timeline_decisions.ad_id END,
        notes = CASE WHEN excluded.notes <> '' THEN excluded.notes ELSE timeline_decisions.notes END,
        post_text = CASE WHEN excluded.post_text <> '' THEN excluded.post_text ELSE timeline_decisions.post_text END,
        post_permalink = CASE WHEN excluded.post_permalink <> '' THEN excluded.post_permalink ELSE timeline_decisions.post_permalink END,
        updated_at = excluded.updated_at
    `);
    stmt.run(postId, source, projectId, channelId, status, insertCustomTargetStr, adId, notes, postText, postPermalink, now, customTargetStr);
    return { post_id: postId, sponsorship_status: status, custom_target: parsedCt, updated_at: now };
  }

  if (!jsonState.timeline_decisions) jsonState.timeline_decisions = {};
  const prev = jsonState.timeline_decisions[postId] || {};
  const nextCustomTarget = resetCustomTarget ? null : (parsedCt || parseCustomTarget(prev.custom_target));
  jsonState.timeline_decisions[postId] = {
    post_id: postId,
    source: (source && source !== "pubblie") ? source : (prev.source || source || "pubblie"),
    project_id: projectId || prev.project_id || "",
    channel_id: channelId || prev.channel_id || "",
    sponsorship_status: status,
    custom_target: nextCustomTarget,
    ad_id: adId || prev.ad_id || "",
    notes: notes || prev.notes || "",
    post_text: postText || prev.post_text || "",
    post_permalink: postPermalink || prev.post_permalink || "",
    updated_at: now
  };
  saveJsonStore();
  return jsonState.timeline_decisions[postId];
}

async function deleteTimelineDecision(postId) {
  if (!postId) return;
  if (dbType === "postgres") {
    await pgPool.query("DELETE FROM timeline_decisions WHERE post_id = $1", [postId]);
    return;
  }
  if (dbType === "sqlite") {
    sqliteDb.prepare("DELETE FROM timeline_decisions WHERE post_id = ?").run(postId);
    return;
  }
  if (jsonState.timeline_decisions) {
    delete jsonState.timeline_decisions[postId];
    saveJsonStore();
  }
}

function getDbType() {
  return dbType;
}

module.exports = {
  initDb,
  withConnection,
  getDbType,
  getAutomations,
  getAutomation,
  saveAutomation,
  deleteAutomation,
  toggleAutomation,
  updateAutomationCheckResult,
  isPostProcessed,
  getProcessedPostIds,
  recordProcessedPost,
  getProcessedPosts,
  deleteProcessedPost,
  updateProcessedPostsRuleApplied,
  recordLog,
  getLogs,
  getSetting,
  getSettings,
  setSetting,
  getPubblieMappings,
  getPubblieMapping,
  findPubblieMapping,
  savePubblieMapping,
  deletePubblieMapping,
  getTimelineDecisions,
  getTimelineDecision,
  saveTimelineDecision,
  deleteTimelineDecision
};

