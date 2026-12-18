const API_DEFAULT_VERSION = "v21.0";

function buildMetaApiError(payload, status) {
  const errObj = payload?.error || {};
  const parts = [];
  if (errObj.message) parts.push(String(errObj.message).trim());
  if (errObj.error_user_title) {
    const t = String(errObj.error_user_title).trim();
    if (t && !parts.join(" ").toLowerCase().includes(t.toLowerCase())) parts.push(t);
  }
  if (errObj.error_user_msg) {
    const m = String(errObj.error_user_msg).trim();
    if (m && !parts.join(" ").toLowerCase().includes(m.toLowerCase())) parts.push(m);
  }
  const codeTag = errObj.code
    ? `(#${errObj.code}${errObj.error_subcode ? `/${errObj.error_subcode}` : ""})`
    : "";
  const fullMessage = [codeTag, parts.join(" — ")].filter(Boolean).join(" ").trim() || `Errore Meta API ${status}`;
  const error = new Error(fullMessage);
  error.status = status;
  error.code = errObj.code || null;
  error.subcode = errObj.error_subcode || null;
  error.meta = payload?.error || payload;
  return error;
}

function extractFirstHttpUrl(text = "") {
  const match = String(text || "").match(/https?:\/\/[^\s<>"')]+/i);
  if (!match) return "";
  return match[0].replace(/[.,;:!?]+$/, "");
}

function extractCardHeadline(postMessage = "", fallbackTitle = "") {
  const firstLine = String(postMessage || "")
    .split(/\r?\n/)
    .map(l => l.replace(/#[^\s#]+/g, "").trim())
    .find(l => l.length >= 3) || "";
  const cleaned = (firstLine || fallbackTitle || "Scopri di più")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 45);
  return cleaned || "Scopri di più";
}

class MetaService {
  constructor(config = {}) {
    this.config = config;
    this.apiVersion = config.META_API_VERSION || API_DEFAULT_VERSION;
    this.graphBase = `https://graph.facebook.com/${this.apiVersion}`;
    this.pageTokenCache = new Map();
    this.pageInfoCache = new Map();
    this.imageHashCache = new Map();
    this.igToPageCache = new Map();
    this.adsetInfoCache = new Map();
    this.campaignAdsetsCache = new Map();
  }

  updateConfig(newConfig) {
    this.config = { ...this.config, ...newConfig };
    this.apiVersion = this.config.META_API_VERSION || API_DEFAULT_VERSION;
    this.graphBase = `https://graph.facebook.com/${this.apiVersion}`;
    if (this.pageTokenCache) this.pageTokenCache.clear();
  }

  isValidToken(val) {
    if (!val || typeof val !== "string") return false;
    const t = val.trim();
    if (t.length < 20) return false;
    if (t.toLowerCase().includes("your_")) return false;
    return true;
  }

  token() {
    const t = this.config.META_ACCESS_TOKEN;
    return this.isValidToken(t) ? t.trim() : null;
  }

  parseNamedIds(value) {
    if (!value) return [];
    return value.split(",").map((item) => {
      const [label, id] = item.split(":");
      return { label: label?.trim(), id: id?.trim() };
    }).filter((item) => item.label && item.id);
  }

  async graph(pathname, params = {}, accessToken = this.token()) {
    if (!accessToken) {
      const error = new Error("META_ACCESS_TOKEN mancante nel file .env o nelle variabili d'ambiente");
      error.status = 400;
      throw error;
    }

    const url = new URL(`${this.graphBase}/${pathname.replace(/^\//, "")}`);
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, value);
    });
    url.searchParams.set("access_token", accessToken);

    const response = await fetch(url);
    const payload = await response.json();

    if (!response.ok || payload.error) {
      throw buildMetaApiError(payload, response.status);
    }

    return payload;
  }

  async graphPost(pathname, params = {}, accessToken = this.token()) {
    if (!accessToken) {
      const error = new Error("META_ACCESS_TOKEN mancante nel file .env o nelle variabili d'ambiente");
      error.status = 400;
      throw error;
    }

    const url = new URL(`${this.graphBase}/${pathname.replace(/^\//, "")}`);
    const body = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        body.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
      }
    });
    body.set("access_token", accessToken);

    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body
    });
    const payload = await response.json();

    if (!response.ok || payload.error) {
      throw buildMetaApiError(payload, response.status);
    }

    return payload;
  }

  /**
   * Executes up to 50 Graph API operations inside a SINGLE HTTP `fetch()` subrequest
   * (`POST https://graph.facebook.com/{version}` with `batch=[...]`), preventing Cloudflare Workers'
   * 50-subrequest limit when checking 15-30+ active profiles at 18:00.
   */
  async graphBatch(batchItems = [], accessToken = this.token()) {
    if (!Array.isArray(batchItems) || batchItems.length === 0) return [];
    if (!accessToken) {
      const error = new Error("META_ACCESS_TOKEN mancante nel file .env o nelle variabili d'ambiente");
      error.status = 400;
      throw error;
    }

    const url = new URL(this.graphBase);
    const body = new URLSearchParams();
    body.set("access_token", accessToken);
    body.set("include_headers", "false");
    body.set("batch", JSON.stringify(batchItems));

    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body
    });
    const payload = await response.json();
    if (!response.ok || (payload && !Array.isArray(payload) && payload.error)) {
      throw buildMetaApiError(payload, response.status);
    }
    return Array.isArray(payload) ? payload : [];
  }

  /**
   * Preloads page access tokens and recent Facebook/Instagram posts for all due automations
   * in 1-2 Graph Batch HTTP requests instead of 30-50 individual `fetch()` subrequests.
   */
  async preloadForAutomations(automations = []) {
    const preloadedFeeds = new Map();
    if (!Array.isArray(automations) || automations.length < 2 || !this.token()) {
      return preloadedFeeds;
    }

    const { isStandardPostFormat, extractCanonicalPostKeys } = require("./postFilter");
    const now = Date.now();

    // 1. Batch-fetch missing page access tokens in 1 HTTP subrequest
    const uncachedPageIds = [];
    for (const auto of automations) {
      const pId = auto.platform === "Facebook" ? String(auto.source_id || "") : String(auto.page_id || "");
      if (!pId || uncachedPageIds.includes(pId)) continue;
      if (this.pageTokenForId(pId)) continue;
      const cached = this.pageTokenCache.get(pId);
      if (cached && now - cached.fetchedAt < 5 * 60 * 1000) continue;
      uncachedPageIds.push(pId);
    }

    if (uncachedPageIds.length > 0) {
      for (let i = 0; i < uncachedPageIds.length; i += 45) {
        const chunk = uncachedPageIds.slice(i, i + 45);
        try {
          const tokBatch = chunk.map(pId => ({
            method: "GET",
            relative_url: `${encodeURIComponent(pId)}?fields=access_token`
          }));
          const responses = await this.graphBatch(tokBatch);
          for (let idx = 0; idx < chunk.length; idx++) {
            const pId = chunk[idx];
            const item = responses[idx];
            let tok = null;
            if (item && item.code === 200 && item.body) {
              try {
                tok = JSON.parse(item.body)?.access_token || null;
              } catch {}
            }
            this.pageTokenCache.set(pId, { token: tok, fetchedAt: Date.now() });
          }
        } catch (err) {
          console.warn("[Meta Batch] Fallback su token pagine individuali:", err.message);
          break;
        }
      }
    }

    // 2. Batch-fetch Facebook posts + reels and Instagram media across all automations
    const fbFields = "id,message,permalink_url,created_time,attachments{media_type,type,title,description,unshimmed_url}";
    const fbReelFields = "id,description,permalink_url,created_time";
    const igFields = "id,caption,media_type,media_product_type,media_url,permalink,timestamp,thumbnail_url";

    const descriptors = [];
    for (const auto of automations) {
      if (auto.platform === "Facebook") {
        const pageId = String(auto.source_id || "").trim();
        if (!pageId) continue;
        const pageTok = this.pageTokenForId(pageId) || this.pageTokenCache.get(pageId)?.token || "";
        const tokQs = pageTok ? `&access_token=${encodeURIComponent(pageTok)}` : "";
        descriptors.push({
          autoId: auto.id,
          kind: "FB_POSTS",
          pageId,
          req: {
            method: "GET",
            relative_url: `${encodeURIComponent(pageId)}/posts?fields=${encodeURIComponent(fbFields)}&limit=25${tokQs}`
          }
        });
        descriptors.push({
          autoId: auto.id,
          kind: "FB_REELS",
          pageId,
          req: {
            method: "GET",
            relative_url: `${encodeURIComponent(pageId)}/video_reels?fields=${encodeURIComponent(fbReelFields)}&limit=15${tokQs}`
          }
        });
      } else {
        const igId = String(auto.source_id || "").trim();
        if (!igId) continue;
        const pageId = String(auto.page_id || "").trim();
        const igTok =
          this.pageTokenForInstagramId(igId) ||
          (pageId ? this.pageTokenCache.get(pageId)?.token : "") ||
          "";
        const tokQs = igTok ? `&access_token=${encodeURIComponent(igTok)}` : "";
        descriptors.push({
          autoId: auto.id,
          kind: "IG_MEDIA",
          igId,
          req: {
            method: "GET",
            relative_url: `${encodeURIComponent(igId)}/media?fields=${encodeURIComponent(igFields)}&limit=25${tokQs}`
          }
        });
      }
    }

    const partialByAuto = new Map();
    for (let i = 0; i < descriptors.length; i += 45) {
      const slice = descriptors.slice(i, i + 45);
      try {
        const responses = await this.graphBatch(slice.map(d => d.req));
        for (let idx = 0; idx < slice.length; idx++) {
          const desc = slice[idx];
          const resItem = responses[idx];
          if (!resItem || resItem.code !== 200 || !resItem.body) continue;
          let parsed = null;
          try {
            parsed = JSON.parse(resItem.body);
          } catch {
            continue;
          }
          if (!Array.isArray(parsed?.data)) continue;
          const entry = partialByAuto.get(desc.autoId) || { pageId: desc.pageId || "" };
          if (desc.kind === "FB_POSTS") entry.fbPosts = parsed.data;
          if (desc.kind === "FB_REELS") entry.fbReels = parsed.data;
          if (desc.kind === "IG_MEDIA") entry.igMedia = parsed.data;
          partialByAuto.set(desc.autoId, entry);
        }
      } catch (err) {
        console.warn("[Meta Batch] Fallback su lettura feed individuale:", err.message);
        return preloadedFeeds;
      }
    }

    for (const auto of automations) {
      const entry = partialByAuto.get(auto.id);
      if (!entry) continue;
      if (auto.platform === "Instagram" && Array.isArray(entry.igMedia)) {
        preloadedFeeds.set(auto.id, {
          data: entry.igMedia.filter(p => isStandardPostFormat(p))
        });
      } else if (auto.platform === "Facebook" && Array.isArray(entry.fbPosts)) {
        const pageId = entry.pageId || String(auto.source_id);
        const combined = entry.fbPosts.filter(p => isStandardPostFormat(p));
        const seenKeys = new Set();
        for (const p of combined) {
          for (const k of extractCanonicalPostKeys(p)) seenKeys.add(k);
        }
        if (Array.isArray(entry.fbReels)) {
          for (const r of entry.fbReels) {
            const rawId = String(r?.id || "").trim();
            if (!rawId || !r.created_time) continue;
            const perm = r.permalink_url
              ? (r.permalink_url.startsWith("http") ? r.permalink_url : `https://www.facebook.com${r.permalink_url}`)
              : "";
            const normReel = {
              id: rawId.includes("_") ? rawId : `${pageId}_${rawId}`,
              message: r.description || "",
              permalink_url: perm,
              created_time: r.created_time,
              isReel: true
            };
            if (!isStandardPostFormat(normReel)) continue;
            const reelKeys = extractCanonicalPostKeys(normReel);
            if (reelKeys.some(k => seenKeys.has(k))) continue;
            reelKeys.forEach(k => seenKeys.add(k));
            combined.push(normReel);
          }
        }
        if (combined.length > 0) {
          combined.sort((a, b) => new Date(b.created_time || 0).getTime() - new Date(a.created_time || 0).getTime());
          preloadedFeeds.set(auto.id, { data: combined.slice(0, 25) });
        }
      }
    }

    return preloadedFeeds;
  }

  pageTokenForId(pageId) {
    const page = this.parseNamedIds(this.config.META_FACEBOOK_PAGES).find((item) => item.id === pageId);
    if (!page) return null;
    const candidate = this.config[`META_PAGE_ACCESS_TOKEN_${page.label}`];
    return this.isValidToken(candidate) ? candidate.trim() : null;
  }

  pageTokenForInstagramId(instagramId) {
    const instagram = this.parseNamedIds(this.config.META_INSTAGRAM_ACCOUNTS).find((item) => item.id === instagramId);
    if (!instagram) return null;
    const candidate = this.config[`META_PAGE_ACCESS_TOKEN_${instagram.label}`];
    return this.isValidToken(candidate) ? candidate.trim() : null;
  }

  pageForInstagramId(instagramId) {
    const instagram = this.parseNamedIds(this.config.META_INSTAGRAM_ACCOUNTS).find((item) => item.id === instagramId);
    if (!instagram) return null;
    return this.parseNamedIds(this.config.META_FACEBOOK_PAGES).find((item) => item.label === instagram.label) || null;
  }

  async dynamicPageTokenForId(pageId) {
    if (!pageId) return null;
    const cached = this.pageTokenCache?.get(pageId);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return cached.token;
    }
    try {
      const page = await this.graph(`/${pageId}`, { fields: "access_token" });
      const token = page.access_token || null;
      if (this.pageTokenCache) {
        this.pageTokenCache.set(pageId, { token, fetchedAt: Date.now() });
      }
      return token;
    } catch {
      return null;
    }
  }

  configuredSources() {
    return {
      facebookPages: this.parseNamedIds(this.config.META_FACEBOOK_PAGES),
      instagramAccounts: this.parseNamedIds(this.config.META_INSTAGRAM_ACCOUNTS)
    };
  }

  dedupeById(items) {
    return Array.from(new Map(items.filter((item) => item.id).map((item) => [item.id, item])).values());
  }

  async listBusinessPages(businessId, edge, sourceType) {
    const payload = await this.graph(`/${businessId}/${edge}`, {
      fields: "id,name,username,instagram_business_account{id,username,name}",
      limit: "100"
    });
    const pages = payload.data || [];
    return {
      facebookPages: pages.map((page) => ({
        id: page.id,
        label: page.name || page.username || page.id,
        name: page.name || page.username || "",
        sourceType
      })),
      instagramAccounts: pages.map((page) => {
        const instagram = page.instagram_business_account;
        if (!instagram?.id) return null;
        return {
          id: instagram.id,
          label: instagram.username || instagram.name || page.name || instagram.id,
          name: instagram.name || instagram.username || "",
          pageId: page.id,
          pageName: page.name || "",
          sourceType
        };
      }).filter(Boolean)
    };
  }

  async listUserPages() {
    try {
      const payload = await this.graph("/me/accounts", {
        fields: "id,name,username,instagram_business_account{id,username,name}",
        limit: "100"
      });
      const pages = payload.data || [];
      return {
        facebookPages: pages.map((page) => ({
          id: page.id,
          label: page.name || page.username || page.id,
          name: page.name || page.username || "",
          sourceType: "user_account"
        })),
        instagramAccounts: pages.map((page) => {
          const instagram = page.instagram_business_account;
          if (!instagram?.id) return null;
          return {
            id: instagram.id,
            label: instagram.username || instagram.name || page.name || instagram.id,
            name: instagram.name || instagram.username || "",
            pageId: page.id,
            pageName: page.name || "",
            sourceType: "user_account"
          };
        }).filter(Boolean)
      };
    } catch {
      return { facebookPages: [], instagramAccounts: [] };
    }
  }

  async listSourcesForAdAccount(accountId) {
    const fallback = this.configuredSources();
    const userPages = await this.listUserPages();

    if (!accountId) {
      return {
        facebookPages: this.dedupeById([...fallback.facebookPages, ...userPages.facebookPages]),
        instagramAccounts: this.dedupeById([...fallback.instagramAccounts, ...userPages.instagramAccounts]),
        mode: "user_or_configured",
        note: "Account pubblicitario non specificato."
      };
    }

    try {
      const account = await this.graph(`/${accountId}`, { fields: "id,name,business{id,name}" });
      const businessId = account.business?.id;

      const collected = {
        facebookPages: [...userPages.facebookPages],
        instagramAccounts: [...userPages.instagramAccounts]
      };

      if (businessId) {
        for (const [edge, sourceType] of [["owned_pages", "business_owned"], ["client_pages", "business_client"]]) {
          try {
            const sources = await this.listBusinessPages(businessId, edge, sourceType);
            collected.facebookPages.push(...sources.facebookPages);
            collected.instagramAccounts.push(...sources.instagramAccounts);
          } catch {}
        }
      }

      const facebookPages = this.dedupeById([...fallback.facebookPages, ...collected.facebookPages]);
      const instagramAccounts = this.dedupeById([...fallback.instagramAccounts, ...collected.instagramAccounts]);

      return {
        facebookPages,
        instagramAccounts,
        mode: businessId ? "business" : "user_or_configured",
        business: account.business || null,
        note: businessId ? `Fonti dal Business Manager ${account.business.name || businessId}.` : "Fonti dirette dell'utente collegato."
      };
    } catch (error) {
      return {
        facebookPages: this.dedupeById([...fallback.facebookPages, ...userPages.facebookPages]),
        instagramAccounts: this.dedupeById([...fallback.instagramAccounts, ...userPages.instagramAccounts]),
        mode: "configured",
        note: `Lettura account Meta: ${error.message}`
      };
    }
  }

  async listAdAccounts() {
    const collected = [];
    // 1. Personal / direct accounts
    try {
      const payload = await this.graph("/me/adaccounts", {
        fields: "id,account_id,name,account_status,currency,timezone_name",
        limit: "100"
      });
      if (Array.isArray(payload.data)) collected.push(...payload.data);
    } catch (err) {
      console.warn("[Meta] Impossibile leggere /me/adaccounts:", err.message);
    }

    // 2. Business Manager owned and client accounts
    try {
      const bizPayload = await this.graph("/me/businesses", { fields: "id,name", limit: "50" });
      const businesses = bizPayload.data || [];
      for (const biz of businesses) {
        for (const edge of ["owned_ad_accounts", "client_ad_accounts"]) {
          try {
            const bizAccounts = await this.graph(`/${biz.id}/${edge}`, {
              fields: "id,account_id,name,account_status,currency,timezone_name",
              limit: "100"
            });
            if (Array.isArray(bizAccounts.data)) collected.push(...bizAccounts.data);
          } catch {}
        }
      }
    } catch (err) {
      console.warn("[Meta] Impossibile leggere /me/businesses:", err.message);
    }

    return this.dedupeById(collected);
  }

  async getAdsetAds(adsetId) {
    if (!adsetId) return [];
    try {
      const payload = await this.graph(`/${adsetId}/ads`, {
        fields: "id,name,status,effective_status,created_time,creative{id,object_story_id,effective_object_story_id,source_instagram_media_id}",
        limit: "100"
      });
      return payload.data || [];
    } catch {
      try {
        const fallback = await this.graph(`/${adsetId}/ads`, {
          fields: "id,name,status,effective_status,created_time",
          limit: "100"
        });
        return fallback.data || [];
      } catch (err) {
        console.warn(`[Meta] Errore conteggio ads per adset ${adsetId}:`, err.message);
        return [];
      }
    }
  }

  async archiveAd(adId) {
    if (!adId) return;
    return await this.graphPost(`/${adId}`, { status: "ARCHIVED" });
  }

  formatDuplicateAdsetName(originalName) {
    const d = new Date();
    const day = String(d.getDate()).padStart(2, "0");
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const year = d.getFullYear();
    const dateFormatted = `${day}/${month}/${year}`;
    return `${originalName} - ${dateFormatted} - Copia`;
  }

  async cloneAdset(adAccountId, originalAdsetId, newName) {
    const original = await this.graph(`/${originalAdsetId}`, {
      fields: "name,campaign_id,daily_budget,lifetime_budget,optimization_goal,billing_event,targeting,bid_amount,bid_strategy,destination_type,promoted_object,attribution_spec,tune_for_category,end_time"
    });

    const targetName = (newName && newName.trim()) || this.formatDuplicateAdsetName(original.name);

    const params = {
      name: targetName,
      campaign_id: original.campaign_id,
      optimization_goal: original.optimization_goal,
      billing_event: original.billing_event,
      targeting: original.targeting,
      status: "ACTIVE"
    };

    if (original.daily_budget) params.daily_budget = original.daily_budget;
    if (original.lifetime_budget) {
      params.lifetime_budget = original.lifetime_budget;
      if (original.end_time && new Date(original.end_time).getTime() > Date.now()) {
        params.end_time = original.end_time;
      } else {
        // Meta richiede end_time futura se impostato lifetime_budget (default +30gg)
        params.end_time = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
      }
    }
    if (original.bid_amount) params.bid_amount = original.bid_amount;
    if (original.bid_strategy) params.bid_strategy = original.bid_strategy;
    if (original.destination_type) params.destination_type = original.destination_type;
    if (original.promoted_object) params.promoted_object = original.promoted_object;
    if (original.attribution_spec) params.attribution_spec = original.attribution_spec;
    if (original.tune_for_category && original.tune_for_category !== "NONE") {
      params.tune_for_category = original.tune_for_category;
    }

    const created = await this.graphPost(`/${adAccountId}/adsets`, params);
    console.log(`[META] Creato nuovo AdSet ${created.id} ("${targetName}") con stato ATTIVO (ACTIVE)`);
    return {
      id: created.id,
      name: targetName,
      campaign_id: original.campaign_id,
      status: "ACTIVE"
    };
  }

  async listCampaigns(accountId) {
    return await this.graph(`/${accountId}/campaigns`, {
      fields: "id,name,status,effective_status,objective,created_time,updated_time",
      limit: "100"
    });
  }

  async listAdsets(accountId, campaignId = null) {
    const filtering = campaignId ? JSON.stringify([{ field: "campaign.id", operator: "EQUAL", value: campaignId }]) : "";
    return await this.graph(`/${accountId}/adsets`, {
      fields: "id,name,status,effective_status,campaign_id,daily_budget,lifetime_budget,billing_event,optimization_goal",
      filtering,
      limit: "100"
    });
  }

  async listRules(accountId) {
    return await this.graph(`/${accountId}/adrules_library`, {
      fields: "id,name,evaluation_spec,execution_spec,schedule_spec,status,created_time,updated_time",
      limit: "100"
    });
  }

  async findRule(accountId, ruleId) {
    if (!accountId || !ruleId) return null;
    const payload = await this.listRules(accountId);
    return (payload.data || []).find((rule) => rule.id === ruleId) || null;
  }

  parseMetaJson(value, fallback) {
    if (!value) return fallback;
    if (typeof value === "object") return structuredClone(value);
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }

  mergeAdIdsIntoEvaluationSpec(evaluationSpec, adIds) {
    const spec = this.parseMetaJson(evaluationSpec, {});
    const filters = Array.isArray(spec.filters) ? spec.filters : [];
    const adIdFilter = filters.find((filter) => filter.field === "ad.id" && filter.operator === "IN" && Array.isArray(filter.value));

    if (!adIdFilter) {
      return {
        updatedSpec: spec,
        changed: false,
        message: "Regola non aggiornata: questa regola non contiene una lista di ID inserzione modificabile."
      };
    }

    const existing = new Set(adIdFilter.value.map(String));
    adIds.map(String).forEach((id) => existing.add(id));
    const nextValue = Array.from(existing);
    const changed = nextValue.length !== adIdFilter.value.length;
    adIdFilter.value = nextValue;

    return {
      updatedSpec: spec,
      changed,
      message: changed
        ? "Regola applicata: ho aggiunto questa inserzione alla lista della regola."
        : "Regola gia applicata: questa inserzione era gia nella lista della regola."
    };
  }

  async applyRuleToCreatedAds(accountId, ruleId, adIds) {
    if (!ruleId || !adIds?.length) {
      return { applied: false, message: "Nessuna regola selezionata." };
    }

    const rule = await this.findRule(accountId, ruleId);
    if (!rule) {
      return { applied: false, message: "Regola non trovata nell'account pubblicitario selezionato." };
    }

    const merge = this.mergeAdIdsIntoEvaluationSpec(rule.evaluation_spec, adIds);
    if (!merge.changed) {
      return { applied: false, message: merge.message };
    }

    await this.graphPost(`/${ruleId}`, { evaluation_spec: merge.updatedSpec });
    return { applied: true, message: merge.message };
  }

  async getFacebookPosts(pageId, limit = 25) {
    const { isStandardPostFormat, extractCanonicalPostKeys } = require("./postFilter");
    const pageAccessToken = this.pageTokenForId(pageId) || await this.dynamicPageTokenForId(pageId) || this.token();
    const edgesToTry = [`/${pageId}/posts`, `/${pageId}/published_posts`];
    const fieldSetsToTry = [
      "id,message,permalink_url,created_time,attachments{media_type,type,title,description,unshimmed_url}",
      "id,message,permalink_url,created_time"
    ];

    let feedPayload = null;
    let lastError = null;
    for (const edge of edgesToTry) {
      for (const fields of fieldSetsToTry) {
        try {
          const payload = await this.graph(edge, {
            fields,
            limit: String(limit)
          }, pageAccessToken);
          if (Array.isArray(payload?.data)) {
            payload.data = payload.data.filter(p => isStandardPostFormat(p));
            if (payload.data.length > 0 || edge === edgesToTry[edgesToTry.length - 1]) {
              feedPayload = payload;
              break;
            }
          }
          break;
        } catch (err) {
          lastError = err;
        }
      }
      if (feedPayload) break;
    }

    // Also include published Facebook Page Reels (`/{pageId}/video_reels`).
    // Note: Facebook Stories (`video_stories` / `photo_stories`) NEVER appear in `posts`, `published_posts`, or `video_reels`.
    let reelsItems = [];
    try {
      const reelsPayload = await this.graph(`/${pageId}/video_reels`, {
        fields: "id,description,permalink_url,created_time",
        limit: String(Math.min(limit, 25))
      }, pageAccessToken);
      if (Array.isArray(reelsPayload?.data)) {
        reelsItems = reelsPayload.data
          .map(r => {
            const rawId = String(r.id || "").trim();
            if (!rawId || !r.created_time) return null;
            const perm = r.permalink_url
              ? (r.permalink_url.startsWith("http") ? r.permalink_url : `https://www.facebook.com${r.permalink_url}`)
              : "";
            return {
              id: rawId.includes("_") ? rawId : `${pageId}_${rawId}`,
              message: r.description || "",
              permalink_url: perm,
              created_time: r.created_time,
              isReel: true
            };
          })
          .filter(r => r && isStandardPostFormat(r));
      }
    } catch {
      // Optional edge: ignore if page has no Reels or token does not expose video_reels
    }

    if (!feedPayload && reelsItems.length === 0) {
      if (lastError) throw lastError;
      return { data: [] };
    }

    const combined = Array.isArray(feedPayload?.data) ? [...feedPayload.data] : [];
    const seenKeys = new Set();
    for (const p of combined) {
      for (const k of extractCanonicalPostKeys(p)) seenKeys.add(k);
    }
    for (const reel of reelsItems) {
      const reelKeys = extractCanonicalPostKeys(reel);
      if (reelKeys.some(k => seenKeys.has(k))) continue;
      reelKeys.forEach(k => seenKeys.add(k));
      combined.push(reel);
    }

    combined.sort((a, b) => new Date(b.created_time || 0).getTime() - new Date(a.created_time || 0).getTime());
    return { ...(feedPayload || {}), data: combined.slice(0, limit) };
  }

  async getInstagramMedia(instagramId, pageId = null, limit = 25) {
    const { isStandardPostFormat } = require("./postFilter");
    const pageAccessToken = this.pageTokenForInstagramId(instagramId) || (pageId ? await this.dynamicPageTokenForId(pageId) : null);
    const payload = await this.graph(`/${instagramId}/media`, {
      fields: "id,caption,media_type,media_product_type,media_url,permalink,timestamp,thumbnail_url",
      limit: String(limit)
    }, pageAccessToken || this.token());
    if (Array.isArray(payload?.data)) {
      payload.data = payload.data.filter(p => isStandardPostFormat(p));
    }
    return payload;
  }

  async checkTokenHealth() {
    try {
      const me = await this.graph("/me", { fields: "id,name" });
      const debugToken = await this.graph("/debug_token", { input_token: this.token() }).catch(() => null);
      return {
        ok: true,
        user: me,
        tokenInfo: debugToken?.data || null,
        message: "Token valido e connesso a Meta Graph API"
      };
    } catch (err) {
      return {
        ok: false,
        error: err.message,
        meta: err.meta || null
      };
    }
  }

  /**
   * Dynamically resolves the linked Facebook Page ID (and optional IG user ID) for an Instagram account or Page.
   */
  async resolveLinkedIdentities({ adAccountId, pageId, instagramUserId }) {
    let resolvedPageId = pageId ? String(pageId).trim() : "";
    let resolvedIgId = instagramUserId ? String(instagramUserId).trim() : "";

    if (!resolvedPageId && resolvedIgId) {
      const staticPage = this.pageForInstagramId(resolvedIgId);
      if (staticPage?.id) resolvedPageId = String(staticPage.id);
      if (!resolvedPageId && this.igToPageCache.has(resolvedIgId)) {
        resolvedPageId = this.igToPageCache.get(resolvedIgId);
      }
    }

    if ((!resolvedPageId && resolvedIgId) || (resolvedPageId && !resolvedIgId)) {
      try {
        const sources = await this.listSourcesForAdAccount(adAccountId);
        const igList = sources?.instagramAccounts || [];
        const fbList = sources?.facebookPages || [];

        if (!resolvedPageId && resolvedIgId) {
          const matchIg = igList.find(ig => String(ig.id) === resolvedIgId);
          if (matchIg?.pageId) {
            resolvedPageId = String(matchIg.pageId);
            this.igToPageCache.set(resolvedIgId, resolvedPageId);
          } else if (fbList.length === 1 && fbList[0]?.id) {
            resolvedPageId = String(fbList[0].id);
          }
        }

        if (resolvedPageId && !resolvedIgId) {
          const matchByPage = igList.find(ig => String(ig.pageId) === resolvedPageId);
          if (matchByPage?.id) {
            resolvedIgId = String(matchByPage.id);
            this.igToPageCache.set(resolvedIgId, resolvedPageId);
          }
        }
      } catch {}
    }

    return { pageId: resolvedPageId, instagramUserId: resolvedIgId };
  }

  /**
   * Resolves a valid external destination URL when an AdSet or native Carousel `link_data` requires a link
   * and no explicit CTA URL was configured on the automation profile.
   */
  async resolveFallbackDestinationUrl({ pageId, instagramUserId, postMessage, postPermalink }) {
    const urlInText = extractFirstHttpUrl(postMessage);
    if (urlInText) return urlInText;

    if (pageId) {
      let pageInfo = this.pageInfoCache.get(pageId);
      if (!pageInfo || Date.now() - pageInfo.fetchedAt > 15 * 60 * 1000) {
        try {
          const accessToken = this.pageTokenForId(pageId) || await this.dynamicPageTokenForId(pageId) || this.token();
          const data = await this.graph(`/${pageId}`, { fields: "id,name,website,link" }, accessToken);
          pageInfo = { data, fetchedAt: Date.now() };
          this.pageInfoCache.set(pageId, pageInfo);
        } catch {
          pageInfo = { data: null, fetchedAt: Date.now() };
        }
      }
      const rawWebsite = String(pageInfo?.data?.website || "").trim().split(/\s+/)[0];
      if (rawWebsite) {
        if (/^https?:\/\//i.test(rawWebsite)) return rawWebsite;
        if (/^[a-z0-9.-]+\.[a-z]{2,}(\/.*)?$/i.test(rawWebsite)) return `https://${rawWebsite}`;
      }
      if (postPermalink && /^https?:\/\//i.test(postPermalink)) return postPermalink;
      if (pageInfo?.data?.link && /^https?:\/\//i.test(pageInfo.data.link)) return pageInfo.data.link;
    }

    if (postPermalink && /^https?:\/\//i.test(postPermalink)) return postPermalink;
    if (pageId) return `https://www.facebook.com/${pageId}`;
    if (instagramUserId) return "https://www.instagram.com/";
    return "";
  }

  /**
   * Downloads an image URL and uploads it as base64 bytes to `/act_{id}/adimages` to obtain a reliable `image_hash`.
   */
  async uploadAdImageFromUrl(adAccountId, imageUrl) {
    if (!adAccountId || !imageUrl || !/^https?:\/\//i.test(imageUrl)) return null;
    const cacheKey = `${adAccountId}::${imageUrl}`;
    if (this.imageHashCache.has(cacheKey)) {
      return this.imageHashCache.get(cacheKey);
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      let res;
      try {
        res = await fetch(imageUrl, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return null;

      const ab = await res.arrayBuffer();
      if (!ab || ab.byteLength === 0 || ab.byteLength > 8 * 1024 * 1024) return null;
      const base64Bytes = Buffer.from(ab).toString("base64");

      const uploaded = await this.graphPost(`/${adAccountId}/adimages`, {
        bytes: base64Bytes
      });

      const imagesMap = uploaded?.images || {};
      const firstEntry = Object.values(imagesMap)[0];
      const hash = firstEntry?.hash || null;
      if (hash) {
        if (this.imageHashCache.size > 400) {
          const oldest = this.imageHashCache.keys().next().value;
          if (oldest) this.imageHashCache.delete(oldest);
        }
        this.imageHashCache.set(cacheKey, hash);
      }
      return hash;
    } catch {
      return null;
    }
  }

  /**
   * Extracts individual slide images (2..10 cards) from an organic Instagram Carousel (`CAROUSEL_ALBUM`)
   * or an organic Facebook Multi-Photo (`album`) post so it can be promoted as a native `child_attachments` Carousel Ad
   * whenever Meta rejects direct organic boosting (`source_instagram_media_id` / `object_story_id`).
   */
  async extractCarouselSlides({ platform, postId, pageId, instagramUserId }) {
    const slides = [];
    let caption = "";
    let permalink = "";

    try {
      if (platform === "Instagram") {
        const accessToken =
          this.pageTokenForInstagramId(instagramUserId) ||
          (pageId ? await this.dynamicPageTokenForId(pageId) : null) ||
          this.token();
        const media = await this.graph(`/${postId}`, {
          fields: "id,caption,media_type,media_url,thumbnail_url,permalink,children{id,media_type,media_url,thumbnail_url}"
        }, accessToken);

        caption = media?.caption || "";
        permalink = media?.permalink || "";
        const children = media?.children?.data;
        if (Array.isArray(children) && children.length >= 2) {
          for (const child of children.slice(0, 10)) {
            const imgUrl = child.media_type === "VIDEO"
              ? (child.thumbnail_url || child.media_url || "")
              : (child.media_url || child.thumbnail_url || "");
            if (imgUrl) {
              slides.push({ imageUrl: imgUrl, mediaType: child.media_type || "IMAGE" });
            }
          }
        } else if (media?.media_url || media?.thumbnail_url) {
          slides.push({
            imageUrl: media.media_type === "VIDEO" ? (media.thumbnail_url || media.media_url) : (media.media_url || media.thumbnail_url),
            mediaType: media.media_type || "IMAGE"
          });
        }
      } else {
        const qualifiedPostId = String(postId).includes("_") || !pageId ? String(postId) : `${pageId}_${postId}`;
        const accessToken = this.pageTokenForId(pageId) || await this.dynamicPageTokenForId(pageId) || this.token();
        const fbPost = await this.graph(`/${qualifiedPostId}`, {
          fields: "id,message,permalink_url,attachments{media_type,type,title,description,url,unshimmed_url,media{image{src}},subattachments{media_type,type,title,description,url,media{image{src}}}}"
        }, accessToken);

        caption = fbPost?.message || "";
        permalink = fbPost?.permalink_url || "";
        const rootAtt = fbPost?.attachments?.data?.[0];
        const subList = rootAtt?.subattachments?.data;
        if (Array.isArray(subList) && subList.length >= 2) {
          for (const sub of subList.slice(0, 10)) {
            const src = sub?.media?.image?.src || "";
            if (src) {
              slides.push({
                imageUrl: src,
                title: sub?.title || "",
                mediaType: sub?.media_type || sub?.type || "IMAGE"
              });
            }
          }
        } else if (rootAtt?.media?.image?.src) {
          slides.push({
            imageUrl: rootAtt.media.image.src,
            title: rootAtt.title || "",
            mediaType: rootAtt.media_type || rootAtt.type || "IMAGE"
          });
        }
      }
    } catch (err) {
      console.warn(`[Meta] Impossibile estrarre slide carosello per post ${postId} (${platform}):`, err.message);
    }

    return { slides, caption, permalink };
  }

  /**
   * Resilient multi-stage AdCreative + Ad creation that guarantees Carousels (`CAROUSEL_ALBUM` on Instagram
   * and Multi-Photo `album` posts on Facebook), Feed Posts, and Video/Reels are sponsored without `Invalid parameter` errors:
   *
   * Stage 1: Boost organic post directly (`object_story_id` / `source_instagram_media_id`), omitting conflicting
   *          top-level `call_to_action` first on Carousels/Multi-Photo posts.
   * Stage 2: Automatic CTA toggle fallback (retry WITHOUT `call_to_action` if CTA caused Error #100 on an organic post,
   *          or retry WITH a resolved destination link if the AdSet requires a CTA URL e.g. #1443128).
   * Stage 3: Native `object_story_spec.link_data.child_attachments` Carousel Ad reconstruction (uploading slide images
   *          to `/adimages` for `image_hash`) whenever Meta rejects direct organic boosting of a multi-photo/carousel post.
   */
  async createPostCreativeAndAd({
    adAccountId,
    adsetId,
    adName,
    adStatus = "PAUSED",
    platform = "Instagram",
    postId,
    pageId = "",
    instagramUserId = "",
    ctaLink = "",
    ctaType = "LEARN_MORE",
    postMessage = "",
    postPermalink = "",
    sourceName = "",
    mediaType = "",
    attachmentType = ""
  }) {
    const cleanCtaLink = String(ctaLink || "").trim();
    const cleanCtaType = String(ctaType || "LEARN_MORE").trim() || "LEARN_MORE";
    const isFb = platform === "Facebook";
    let targetAdsetId = adsetId;
    let switchedFromVideoOnlyAdset = false;

    const identities = await this.resolveLinkedIdentities({
      adAccountId,
      pageId,
      instagramUserId: isFb ? "" : instagramUserId
    });
    const resolvedPageId = identities.pageId || String(pageId || "").trim();
    const resolvedIgId = isFb ? (identities.instagramUserId || "") : String(instagramUserId || "").trim();

    const VIDEO_ONLY_GOALS = new Set(["THRUPLAY", "TWO_SECOND_CONTINUOUS_VIDEO_VIEWS", "VIDEO_VIEWS"]);

    const checkVideoOnlyAdsetAndFindSibling = async (err) => {
      const sub = Number(err?.subcode || err?.meta?.error_subcode || 0);
      const msgLower = String(err?.message || "").toLowerCase();
      const looksLikeObjectiveMismatch =
        sub === 1815503 ||
        sub === 1815408 ||
        sub === 1815159 ||
        msgLower.includes("visualizzazioni del video") ||
        msgLower.includes("video views") ||
        msgLower.includes("post senza video");

      if (!looksLikeObjectiveMismatch || !targetAdsetId) {
        return { isVideoOnly: false, siblingAdset: null, adsetName: "" };
      }

      let adsetInfo = this.adsetInfoCache.get(targetAdsetId);
      if (!adsetInfo) {
        try {
          adsetInfo = await this.graph(`/${targetAdsetId}`, {
            fields: "id,name,campaign_id,optimization_goal"
          });
          this.adsetInfoCache.set(targetAdsetId, adsetInfo);
        } catch {
          adsetInfo = null;
        }
      }

      const goal = String(adsetInfo?.optimization_goal || "").toUpperCase();
      const isVideoOnly =
        sub === 1815503 ||
        sub === 1815408 ||
        VIDEO_ONLY_GOALS.has(goal) ||
        msgLower.includes("visualizzazioni del video") ||
        msgLower.includes("video views");

      if (!isVideoOnly) {
        return { isVideoOnly: false, siblingAdset: null, adsetName: adsetInfo?.name || "" };
      }

      const campId = adsetInfo?.campaign_id;
      if (campId && adAccountId) {
        let campAdsets = this.campaignAdsetsCache.get(campId);
        if (!campAdsets) {
          try {
            const listRes = await this.listAdsets(adAccountId, campId);
            campAdsets = listRes?.data || [];
            this.campaignAdsetsCache.set(campId, campAdsets);
          } catch {
            campAdsets = [];
          }
        }
        const sibling = campAdsets.find(s => {
          if (!s || String(s.id) === String(targetAdsetId)) return false;
          const st = String(s.effective_status || s.status || "").toUpperCase();
          if (st !== "ACTIVE") return false;
          const sGoal = String(s.optimization_goal || "").toUpperCase();
          return sGoal && !VIDEO_ONLY_GOALS.has(sGoal);
        });
        if (sibling) {
          return { isVideoOnly: true, siblingAdset: sibling, adsetName: adsetInfo?.name || targetAdsetId };
        }
      }

      return { isVideoOnly: true, siblingAdset: null, adsetName: adsetInfo?.name || targetAdsetId };
    };

    const tryCreateCreativeAndAd = async (creativePayload) => {
      const creative = await this.graphPost(`/${adAccountId}/adcreatives`, creativePayload);
      const ad = await this.graphPost(`/${adAccountId}/ads`, {
        name: adName,
        adset_id: targetAdsetId,
        creative: { creative_id: creative.id },
        status: adStatus || "PAUSED"
      });
      return { creative, ad, adsetIdUsed: targetAdsetId };
    };

    const buildOrganicPayload = (linkToUse = "") => {
      const payload = { name: adName };
      if (isFb) {
        const rawFbId = String(postId || "");
        payload.object_story_id = (rawFbId.includes("_") || !resolvedPageId) ? rawFbId : `${resolvedPageId}_${rawFbId}`;
      } else {
        if (resolvedPageId) payload.object_id = resolvedPageId;
        payload.instagram_user_id = resolvedIgId;
        payload.source_instagram_media_id = String(postId);
      }
      if (linkToUse) {
        payload.call_to_action = {
          type: cleanCtaType,
          value: { link: linkToUse }
        };
      }
      return payload;
    };

    const isKnownCarousel =
      String(mediaType || "").toUpperCase() === "CAROUSEL_ALBUM" ||
      /album|multi|carousel/i.test(String(attachmentType || ""));

    let primaryError = null;

    // -------------------------------------------------------------------------
    // STAGE 1 & STAGE 2: Organic Post Reference (with smart CTA ordering)
    // -------------------------------------------------------------------------
    const organicCtaAttempts = [];
    if (isKnownCarousel) {
      organicCtaAttempts.push("");
      if (cleanCtaLink) organicCtaAttempts.push(cleanCtaLink);
    } else if (cleanCtaLink) {
      organicCtaAttempts.push(cleanCtaLink);
      organicCtaAttempts.push("");
    } else {
      organicCtaAttempts.push("");
    }

    for (let idx = 0; idx < organicCtaAttempts.length; idx++) {
      const attemptLink = organicCtaAttempts[idx];
      try {
        return await tryCreateCreativeAndAd(buildOrganicPayload(attemptLink));
      } catch (err) {
        primaryError = err;
        const mismatchCheck = await checkVideoOnlyAdsetAndFindSibling(err);
        if (mismatchCheck.isVideoOnly) {
          if (mismatchCheck.siblingAdset && !switchedFromVideoOnlyAdset) {
            switchedFromVideoOnlyAdset = true;
            console.log(`[META] AdSet "${mismatchCheck.adsetName}" e impostato su Visualizzazioni del video: reindirizzo foto/carosello al secondo AdSet attivo "${mismatchCheck.siblingAdset.name}" (${mismatchCheck.siblingAdset.id}) della stessa campagna.`);
            targetAdsetId = mismatchCheck.siblingAdset.id;
            idx--; // retry the exact same organic payload on the compatible sibling AdSet!
            continue;
          }
          const actionable = new Error(
            `Obiettivo AdSet incompatibile (#1815503): Il Gruppo di Inserzioni "${mismatchCheck.adsetName}" su Meta e impostato su "Visualizzazioni del video / ThruPlay" (che accetta solo Video/Reel e rifiuta foto e caroselli). Su Meta Ads cambia l'obiettivo di prestazioni dell'AdSet in "Massimizza le interazioni con i post" (compatibile sia con Foto/Caroselli sia con Video/Reel), oppure crea nella stessa campagna un secondo AdSet attivo con obiettivo "Interazioni con i post".`
          );
          actionable.code = err.code || 100;
          actionable.subcode = err.subcode || 1815503;
          actionable.meta = err.meta || null;
          throw actionable;
        }
      }
    }

    // Stage 2B: If no CTA link was configured and Meta failed because the AdSet requires a destination URL (e.g. Traffic / #1443128),
    // resolve a fallback destination URL (URL in caption -> Page website -> post permalink) and retry organic boost once.
    let resolvedFallbackLink = cleanCtaLink;
    if (!resolvedFallbackLink) {
      resolvedFallbackLink = await this.resolveFallbackDestinationUrl({
        pageId: resolvedPageId,
        instagramUserId: resolvedIgId,
        postMessage,
        postPermalink
      });
      if (resolvedFallbackLink) {
        try {
          return await tryCreateCreativeAndAd(buildOrganicPayload(resolvedFallbackLink));
        } catch (err) {
          primaryError = err;
        }
      }
    }

    // -------------------------------------------------------------------------
    // STAGE 3: Native Carousel (`object_story_spec.link_data.child_attachments`)
    // Reconstructs multi-card Carousel Ads directly from the post's slides!
    // -------------------------------------------------------------------------
    const extracted = await this.extractCarouselSlides({
      platform,
      postId,
      pageId: resolvedPageId,
      instagramUserId: resolvedIgId
    });

    if (extracted.slides.length >= 2 && resolvedPageId) {
      const effectiveText = postMessage || extracted.caption || "";
      const effectiveLink =
        cleanCtaLink ||
        resolvedFallbackLink ||
        await this.resolveFallbackDestinationUrl({
          pageId: resolvedPageId,
          instagramUserId: resolvedIgId,
          postMessage: effectiveText,
          postPermalink: postPermalink || extracted.permalink
        });

      if (effectiveLink) {
        // Upload slide images in parallel (up to 10 cards) to obtain Ad Account `image_hash`
        const uploadedSlides = await Promise.all(
          extracted.slides.slice(0, 10).map(async (slide) => {
            const imageHash = await this.uploadAdImageFromUrl(adAccountId, slide.imageUrl);
            return { ...slide, imageHash };
          })
        );

        const validSlides = uploadedSlides.filter(s => s.imageHash || s.imageUrl);
        if (validSlides.length >= 2) {
          const defaultHeadline = extractCardHeadline(effectiveText, sourceName);

          const buildCarouselSpec = ({ slidesSubset, includeCardCta, includeIgUser }) => {
            const cards = slidesSubset.map((s) => {
              const card = {
                link: effectiveLink,
                name: extractCardHeadline(s.title || "", defaultHeadline)
              };
              if (s.imageHash) card.image_hash = s.imageHash;
              else card.picture = s.imageUrl;
              if (includeCardCta) {
                card.call_to_action = {
                  type: cleanCtaType,
                  value: { link: effectiveLink }
                };
              }
              return card;
            });

            const linkData = {
              message: effectiveText,
              link: effectiveLink,
              multi_share_end_card: false,
              multi_share_optimized: cards.length > 5,
              child_attachments: cards
            };
            if (includeCardCta) {
              linkData.call_to_action = {
                type: cleanCtaType,
                value: { link: effectiveLink }
              };
            }

            const spec = {
              page_id: resolvedPageId,
              link_data: linkData
            };
            if (includeIgUser && resolvedIgId) {
              spec.instagram_user_id = resolvedIgId;
            }
            return {
              name: adName,
              object_story_spec: spec
            };
          };

          const carouselVariants = [
            { slidesSubset: validSlides, includeCardCta: true, includeIgUser: Boolean(resolvedIgId) },
            { slidesSubset: validSlides, includeCardCta: false, includeIgUser: Boolean(resolvedIgId) }
          ];
          if (isFb && resolvedIgId) {
            carouselVariants.push({ slidesSubset: validSlides, includeCardCta: true, includeIgUser: false });
          }
          if (validSlides.length > 5) {
            carouselVariants.push({ slidesSubset: validSlides.slice(0, 5), includeCardCta: true, includeIgUser: Boolean(resolvedIgId) });
            carouselVariants.push({ slidesSubset: validSlides.slice(0, 5), includeCardCta: false, includeIgUser: Boolean(resolvedIgId) });
          }

          for (const variant of carouselVariants) {
            try {
              const result = await tryCreateCreativeAndAd(buildCarouselSpec(variant));
              console.log(`[META] Carosello sponsorizzato con successo tramite ricostruzione nativa child_attachments (${variant.slidesSubset.length} slide) per post ${postId}`);
              return result;
            } catch (carErr) {
              primaryError = carErr;
            }
          }
        }
      }
    }

    throw primaryError || new Error("Impossibile creare l'inserzione su Meta Ads per questo contenuto.");
  }
}

module.exports = MetaService;
