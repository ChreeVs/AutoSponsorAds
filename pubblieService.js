const { detectMetaPlatform, isStandardPostFormat } = require("./postFilter");

const GENERIC_PROVIDER_LABELS = new Set([
  "",
  "meta",
  "social",
  "business",
  "page",
  "profile",
  "feed",
  "post",
  "channel"
]);

const DETAIL_CACHE_TTL_MS = 60 * 60 * 1000; // 60 minutes

function extractPostScheduleDate(p) {
  if (!p || typeof p !== "object") return null;
  const direct =
    p.scheduleDate ||
    p.scheduledDate ||
    p.scheduleDateTime ||
    p.scheduledDateTime ||
    p.scheduledAt ||
    p.publishAt ||
    p.plannedAt ||
    p.plannedDate ||
    p.date ||
    null;
  if (direct) return direct;
  if (Array.isArray(p.accounts)) {
    for (const a of p.accounts) {
      const accDate = a && (a.scheduleDate || a.scheduledDate || a.scheduleDateTime || a.scheduledAt || a.publishAt);
      if (accDate) return accDate;
    }
  }
  return null;
}

function extractPostPublishDate(p) {
  if (!p || typeof p !== "object") return null;
  const direct = p.publishDate || p.publishedAt || p.publishedDateTime || null;
  if (direct) return direct;
  if (Array.isArray(p.accounts)) {
    for (const a of p.accounts) {
      const accPub = a && (a.publishDate || a.publishedAt || a.publishedDateTime);
      if (accPub) return accPub;
    }
  }
  return null;
}

function extractPostChannelIds(p) {
  if (!p || typeof p !== "object") return [];
  const ids = [];
  const pushId = (v) => {
    if (v === undefined || v === null) return;
    const s = String(typeof v === "object" ? (v.id || v.channelId || "") : v).trim();
    if (s && !ids.includes(s)) ids.push(s);
  };

  if (Array.isArray(p.channelIds)) {
    p.channelIds.forEach(pushId);
  } else if (typeof p.channelIds === "string" && p.channelIds.trim()) {
    p.channelIds.split(",").forEach(pushId);
  }

  if (Array.isArray(p.channels)) {
    p.channels.forEach(pushId);
  }
  if (Array.isArray(p.socialChannelIds)) {
    p.socialChannelIds.forEach(pushId);
  }
  return ids;
}

function extractPostsArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  if (Array.isArray(raw.data)) return raw.data;
  if (Array.isArray(raw.posts)) return raw.posts;
  if (Array.isArray(raw.items)) return raw.items;
  if (Array.isArray(raw.results)) return raw.results;
  if (Array.isArray(raw.content)) return raw.content;
  return [];
}

function resolveAccountPlatformAndChannel(a, projectChannels = []) {
  if (!a || typeof a !== "object") return null;
  const rawProvider = String(a.provider || a.platform || "").toLowerCase().trim();
  const rawType = String(a.type || "").toLowerCase().trim();
  const rawName = String(a.accountName || a.name || a.username || "").trim();
  const rawChannelId = String(a.channelId || a.id || "").trim();

  // 1. Exact channelId match against projectChannels is authoritative
  let matchedChannel = null;
  if (rawChannelId && Array.isArray(projectChannels) && projectChannels.length > 0) {
    matchedChannel = projectChannels.find(c => String(c.id) === rawChannelId) || null;
  }

  // 2. If rawProvider is explicitly specified and non-generic, check whether it's Meta or an external network
  let directPlatform = detectMetaPlatform(rawProvider, rawName);
  if (!directPlatform && !rawProvider && rawType) {
    directPlatform = detectMetaPlatform(rawType, rawName);
  }

  if (rawProvider && !GENERIC_PROVIDER_LABELS.has(rawProvider) && !directPlatform) {
    // Explicitly a non-Meta provider (e.g. tiktok, linkedin, youtube, google-business)
    if (!matchedChannel || !matchedChannel.metaPlatform) {
      return null;
    }
  }

  if (matchedChannel) {
    const plat = matchedChannel.metaPlatform || detectMetaPlatform(matchedChannel.provider, matchedChannel.name) || directPlatform;
    if (!plat) return null;
    return {
      platform: plat,
      provider: plat.toLowerCase(),
      channel: matchedChannel,
      channelId: String(matchedChannel.id),
      accountName: rawName || matchedChannel.name || ""
    };
  }

  // 3. Fallback match by accountName / username against Meta channels in projectChannels
  if (rawName && Array.isArray(projectChannels) && projectChannels.length > 0) {
    const lowerName = rawName.toLowerCase();
    const metaCandidates = projectChannels.filter(c => {
      const cPlat = c.metaPlatform || detectMetaPlatform(c.provider, c.name);
      if (!cPlat) return false;
      if (directPlatform && cPlat !== directPlatform) return false;
      return (
        (c.name && c.name.toLowerCase() === lowerName) ||
        (c.accountUsername && c.accountUsername.toLowerCase() === lowerName)
      );
    });
    if (metaCandidates.length === 1) {
      const ch = metaCandidates[0];
      const plat = ch.metaPlatform || detectMetaPlatform(ch.provider, ch.name) || directPlatform;
      return {
        platform: plat,
        provider: plat.toLowerCase(),
        channel: ch,
        channelId: String(ch.id),
        accountName: rawName || ch.name || ""
      };
    }
  }

  if (!directPlatform) return null;
  return {
    platform: directPlatform,
    provider: directPlatform.toLowerCase(),
    channel: null,
    channelId: rawChannelId,
    accountName: rawName
  };
}

function hasVerifiedStoryMetadata(post) {
  if (!post || typeof post !== "object") return false;
  if (post._detailVerified === true) return true;
  if (typeof post.isStory === "boolean" || typeof post.is_story === "boolean") return true;
  if (Array.isArray(post.accounts) && post.accounts.length > 0) {
    return post.accounts.some(a => a && (typeof a.isStory === "boolean" || typeof a.is_story === "boolean"));
  }
  return false;
}

class PubblieService {
  constructor(env = {}) {
    const raw = String(env.PUBBLIE_API_KEY || "").trim();
    this.apiKey = raw.toLowerCase().includes("your_") ? "" : raw;
    this.baseUrl = "https://pubblie.io";
    this.cache = new Map();
    this.detailCache = new Map();
  }

  setApiKey(key) {
    const raw = String(key || "").trim();
    const nextKey = raw.toLowerCase().includes("your_") ? "" : raw;
    if (this.apiKey !== nextKey) {
      this.detailCache.clear();
    }
    this.apiKey = nextKey;
    this.cache.clear();
  }

  getApiKey() {
    return this.apiKey;
  }

  clearCache() {
    this.cache.clear();
  }

  seedDetailCache(rawCache) {
    if (!rawCache) return;
    let parsed = rawCache;
    if (typeof rawCache === "string") {
      try {
        parsed = JSON.parse(rawCache);
      } catch {
        return;
      }
    }
    if (!parsed || typeof parsed !== "object") return;
    const now = Date.now();
    for (const [cleanId, entry] of Object.entries(parsed)) {
      if (!entry || typeof entry !== "object" || !entry.data) continue;
      const age = now - Number(entry.time || 0);
      if (age >= 0 && age < DETAIL_CACHE_TTL_MS && !this.detailCache.has(cleanId)) {
        this.detailCache.set(cleanId, { time: Number(entry.time), data: entry.data });
      }
    }
  }

  exportDetailCache(maxEntries = 280) {
    const now = Date.now();
    const validEntries = [];
    for (const [cleanId, entry] of this.detailCache.entries()) {
      if (!entry || !entry.data) continue;
      if (now - Number(entry.time || 0) >= DETAIL_CACHE_TTL_MS) continue;
      validEntries.push([cleanId, entry]);
    }
    validEntries.sort((a, b) => Number(b[1].time || 0) - Number(a[1].time || 0));
    const out = {};
    for (const [cleanId, entry] of validEntries.slice(0, maxEntries)) {
      const d = entry.data;
      const thumb = this.extractBestThumbUrl(
        d.thumbnailUrl || d.thumbUrl || d.previewUrl || (Array.isArray(d.images) ? d.images[0] : null)
      );
      out[cleanId] = {
        time: entry.time,
        data: {
          id: d.id || d.postId || cleanId,
          projectId: d.projectId || d.folderId || "",
          isStory: d.isStory,
          isReel: d.isReel,
          postType: d.postType,
          type: d.type,
          format: d.format,
          status: d.status,
          body: typeof d.body === "string" ? d.body.slice(0, 600) : undefined,
          text: typeof d.text === "string" ? d.text.slice(0, 600) : undefined,
          scheduleDate: extractPostScheduleDate(d),
          publishDate: extractPostPublishDate(d),
          channelIds: extractPostChannelIds(d),
          images: thumb ? [thumb] : [],
          imageCount: d.imageCount,
          hasMedia: d.hasMedia,
          videoIds: Array.isArray(d.videoIds) ? d.videoIds.slice(0, 3) : undefined,
          externalLink: d.externalLink || d.permalink || "",
          link: d.link || "",
          accounts: Array.isArray(d.accounts)
            ? d.accounts.map(a => ({
                id: a.id,
                channelId: a.channelId,
                provider: a.provider || a.platform || "",
                type: a.type,
                format: a.format,
                postType: a.postType,
                accountName: a.accountName || a.name || a.username || "",
                isStory: Boolean(a.isStory || a.is_story || a.story),
                isReel: Boolean(a.isReel || a.is_reel),
                status: a.status,
                externalId: a.externalId || a.socialPostId || a.postId || "",
                externalLink: a.externalLink || a.permalink || a.publishedUrl || a.url || ""
              }))
            : undefined
        }
      };
    }
    return out;
  }

  /**
   * Internal request wrapper for Pubblie API with automatic retry on 429 / transient 5xx
   */
  async request(path, options = {}) {
    const key = options.apiKey || this.apiKey;
    if (!key) {
      throw new Error("Chiave API Pubblie non configurata. Inserisci la tua API Key di Pubblie.");
    }

    const url = new URL(path.startsWith("http") ? path : `${this.baseUrl}${path}`);
    
    // Append query parameters if provided
    if (options.params) {
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers = {
      "Accept": "application/json",
      "X-Api-Key": key,
      "Authorization": `Bearer ${key}`,
      ...(options.headers || {})
    };

    if (options.body && typeof options.body === "object") {
      headers["Content-Type"] = "application/json";
    }

    const maxAttempts = options.maxAttempts || 2;
    let lastErr = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const res = await fetch(url.toString(), {
        method: options.method || "GET",
        headers,
        body: options.body ? (typeof options.body === "string" ? options.body : JSON.stringify(options.body)) : undefined
      });

      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { raw: text };
      }

      if (res.ok) {
        return data;
      }

      const msg = data.title || data.message || data.error || (data.errors ? JSON.stringify(data.errors) : `Errore HTTP Pubblie ${res.status}`);
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      lastErr = err;

      const isRetryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
      if (isRetryable && attempt + 1 < maxAttempts) {
        const retryHeader = Number(res.headers?.get?.("retry-after") || 0);
        const delayMs = retryHeader > 0 && retryHeader <= 3 ? retryHeader * 1000 : 350 * (attempt + 1);
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }

    throw lastErr;
  }

  /**
   * Verifies the API Key by fetching user and team identity
   * Endpoint: GET /api/v1/me
   */
  async checkConnection(apiKey) {
    try {
      const user = await this.request("/api/v1/me", { apiKey });
      return {
        ok: true,
        user: {
          id: user.id || user.userId,
          name: user.name || user.email || user.username || "Utente Pubblie",
          email: user.email || "",
          teams: user.teams || user.accessibleTeams || []
        }
      };
    } catch (err) {
      return {
        ok: false,
        error: err.message,
        status: err.status || 500
      };
    }
  }

  /**
   * Lists all projects accessible with the API key
   * Endpoint: GET /api/v1/projects
   */
  async listProjects(apiKey, force = false) {
    const cacheKey = `projects_${apiKey || this.apiKey}`;
    const cached = this.cache.get(cacheKey);
    if (!force && cached && Date.now() - cached.time < 60000) {
      return cached.data;
    }

    const raw = await this.request("/api/v1/projects", { apiKey });
    
    let list = [];
    const collectFromArray = (arr) => {
      for (const item of arr) {
        if (item && Array.isArray(item.projects)) {
          for (const p of item.projects) {
            list.push({ ...p, teamName: item.teamName || item.name || "" });
          }
        } else if (item && (item.id || item.projectId)) {
          list.push(item);
        }
      }
    };

    if (Array.isArray(raw)) {
      collectFromArray(raw);
    } else if (raw && Array.isArray(raw.data)) {
      collectFromArray(raw.data);
    } else if (raw && Array.isArray(raw.projects)) {
      collectFromArray(raw.projects);
    } else if (raw && typeof raw === "object") {
      for (const key of Object.keys(raw)) {
        if (Array.isArray(raw[key])) {
          collectFromArray(raw[key]);
        }
      }
    }

    const result = list.map(p => ({
      id: String(p.id || p.projectId),
      name: p.name || p.title || `Progetto ${p.id}`,
      description: p.description || "",
      teamName: p.teamName || p.team?.name || ""
    }));

    this.cache.set(cacheKey, { time: Date.now(), data: result });
    return result;
  }

  /**
   * Lists social channels for a project
   * Endpoint: GET /api/v1/projects/{projectId}/channels
   */
  async listProjectChannels(projectId, apiKey, force = false) {
    if (!projectId) throw new Error("projectId mancante");
    const cacheKey = `channels_${projectId}_${apiKey || this.apiKey}`;
    const cached = this.cache.get(cacheKey);
    if (!force && cached && Date.now() - cached.time < 60000) {
      return cached.data;
    }

    const raw = await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/channels`, { apiKey });
    
    const items = Array.isArray(raw) ? raw : (raw.data || raw.channels || []);
    const result = items.map(c => {
      const name = c.name || c.title || c.username || c.accountName || "Canale Social";
      const provider = (c.provider || c.type || c.platform || "").toLowerCase();
      const metaPlatform = detectMetaPlatform(provider, name);
      return {
        id: String(c.id || c.channelId),
        name,
        provider,
        metaPlatform,
        isMetaCompatible: Boolean(metaPlatform),
        imageUrl: c.avatarUrl || c.picture || c.imageUrl || c.profilePicture || null,
        accountUsername: c.username || c.screenName || "",
        isDirectPublish: Boolean(c.isDirectPublish ?? true)
      };
    });

    this.cache.set(cacheKey, { time: Date.now(), data: result });
    return result;
  }

  /**
   * Fetches raw post details from /api/v1/posts/{postId} with in-memory + DB-seedable caching.
   * Note: Pubblie only includes `isStory`, `isReel`, `externalLink`, and `images` in the detail endpoint.
   */
  hasCachedPostDetail(postId) {
    if (!postId) return false;
    const cleanId = String(postId)
      .replace(/^pub_/, "")
      .replace(/_(facebook|instagram|fb|ig)$/i, "");
    const cached = this.detailCache.get(cleanId);
    return Boolean(cached && Date.now() - cached.time < DETAIL_CACHE_TTL_MS);
  }

  async getPostDetailsRaw(postId, apiKey, detailBudget = null) {
    if (!postId) throw new Error("postId mancante");
    const cleanId = String(postId)
      .replace(/^pub_/, "")
      .replace(/_(facebook|instagram|fb|ig)$/i, "");

    const cached = this.detailCache.get(cleanId);
    if (cached && Date.now() - cached.time < DETAIL_CACHE_TTL_MS) {
      return cached.data;
    }

    if (detailBudget && typeof detailBudget.remaining === "number") {
      if (detailBudget.remaining <= 0) {
        detailBudget.pendingCount = (detailBudget.pendingCount || 0) + 1;
        return null;
      }
      detailBudget.remaining--;
    }

    const raw = await this.request(`/api/v1/posts/${encodeURIComponent(cleanId)}`, { apiKey });
    const data = raw && typeof raw === "object" && raw.data && !raw.id ? raw.data : raw;

    if (data && typeof data === "object" && (data.id || data.postId || data.accounts || data.channelIds)) {
      if (this.detailCache.size > 600) {
        const firstKey = this.detailCache.keys().next().value;
        if (firstKey) this.detailCache.delete(firstKey);
      }
      this.detailCache.set(cleanId, { time: Date.now(), data });
      if (detailBudget) {
        detailBudget.dirty = true;
      }
    }
    return data;
  }

  /**
   * Lists posts for a project filtered by status and date range.
   * - Cross-references `projectChannels` so accounts without `provider` or posts using `channelIds` are never lost.
   * - Performs a targeted `status=SCHEDULED` fallback when unfiltered `/posts` returns only historical `PUBLISHED` items.
   * - Enriches candidate posts with `/api/v1/posts/{postId}` so `isStory: true` (including Video Stories) is 100% blocked,
   *   while standard Feed Posts AND Video/Reels (`isStory: false`) are preserved.
   * Endpoint: GET /api/v1/projects/{projectId}/posts
   */
  async listProjectPosts(projectId, { status = "", dateFrom = "", dateTo = "", projectChannels = null, detailBudget = null, force = false } = {}, apiKey) {
    if (!projectId) throw new Error("projectId mancante");
    
    const now = new Date();
    const fromStr = dateFrom || now.toISOString();
    const futureDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const toStr = dateTo || futureDate.toISOString();
    const fromMs = new Date(fromStr).getTime();
    const toMs = new Date(toStr).getTime();

    const resolvedChannels = Array.isArray(projectChannels)
      ? projectChannels
      : await this.listProjectChannels(projectId, apiKey).catch(() => []);

    const params = {
      from: fromStr,
      to: toStr,
      dateFrom: fromStr,
      dateTo: toStr
    };
    if (status) params.status = status;

    const listCacheKey = `posts_${projectId}_${fromStr.slice(0, 13)}_${toStr.slice(0, 10)}_${status}`;
    const cachedList = this.cache.get(listCacheKey);
    let items = null;
    if (!force && cachedList && Date.now() - cachedList.time < 45000) {
      items = cachedList.data;
    } else {
      const raw = await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/posts`, {
        params,
        apiKey
      });
      items = extractPostsArray(raw);

      // Targeted SCHEDULED fallback: if caller asked for all statuses (`!status`) and the first page
      // contained no future/SCHEDULED posts (e.g. project with large historical archive), explicitly fetch SCHEDULED posts.
      const nowMs = now.getTime();
      const hasAnyScheduledOrFuture = items.some(p => {
        const st = String(p?.status || "").toUpperCase();
        if (st && st !== "PUBLISHED" && st !== "DRAFT" && st !== "ERROR") return true;
        const dStr = extractPostScheduleDate(p);
        if (dStr) {
          const ms = new Date(dStr).getTime();
          if (!isNaN(ms) && ms >= nowMs - 2 * 3600 * 1000) return true;
        }
        return false;
      });

      if (!status && !hasAnyScheduledOrFuture && items.length >= 10 && (!detailBudget || detailBudget.remaining > 2)) {
        try {
          if (detailBudget && typeof detailBudget.remaining === "number") {
            detailBudget.remaining--;
          }
          const schedRaw = await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}/posts`, {
            params: { ...params, status: "SCHEDULED" },
            apiKey
          });
          const schedItems = extractPostsArray(schedRaw);
          if (schedItems.length > 0) {
            const seenIds = new Set(items.map(x => String(x?.id || x?.postId || "")));
            for (const sp of schedItems) {
              const sid = String(sp?.id || sp?.postId || "");
              if (sid && !seenIds.has(sid)) {
                seenIds.add(sid);
                items.push(sp);
              }
            }
          }
        } catch {
          // ignore fallback failure and continue with primary list
        }
      }

      this.cache.set(listCacheKey, { time: Date.now(), data: items });
    }

    // 1. Pre-filter summary items: keep posts within the requested date range
    // that pass summary-level Story exclusion and are compatible with Meta channels (via accounts OR projectChannels).
    const candidates = items.filter(p => {
      if (!isStandardPostFormat(p)) return false;
      const postDateStr = extractPostScheduleDate(p) || extractPostPublishDate(p);
      if (postDateStr && !isNaN(fromMs)) {
        const postMs = new Date(postDateStr).getTime();
        if (!isNaN(postMs) && postMs < fromMs - 12 * 3600 * 1000) return false;
        if (!isNaN(postMs) && !isNaN(toMs) && postMs > toMs + 24 * 3600 * 1000) return false;
      }

      if (Array.isArray(p.accounts) && p.accounts.length > 0) {
        const hasMetaAcc = p.accounts.some(a => resolveAccountPlatformAndChannel(a, resolvedChannels) !== null);
        // Only reject early if every account explicitly resolved to a known non-Meta provider
        if (!hasMetaAcc) {
          const allExplicitNonMeta = p.accounts.every(a => {
            const prov = String(a?.provider || a?.platform || "").toLowerCase().trim();
            return prov && !GENERIC_PROVIDER_LABELS.has(prov) && detectMetaPlatform(prov, a?.accountName || a?.name || "") === null;
          });
          if (allExplicitNonMeta) return false;
        }
      } else {
        const cIds = extractPostChannelIds(p);
        if (cIds.length > 0 && resolvedChannels.length > 0) {
          const matchedChs = cIds.map(id => resolvedChannels.find(c => String(c.id) === id)).filter(Boolean);
          if (matchedChs.length > 0 && !matchedChs.some(c => c.metaPlatform || detectMetaPlatform(c.provider, c.name))) {
            return false;
          }
        }
      }
      return true;
    });

    // Sort candidates chronologically (upcoming/earliest first) so near-term scheduled posts are enriched first
    candidates.sort((a, b) => {
      const da = new Date(extractPostScheduleDate(a) || extractPostPublishDate(a) || 0).getTime() || 0;
      const dbTime = new Date(extractPostScheduleDate(b) || extractPostPublishDate(b) || 0).getTime() || 0;
      return da - dbTime;
    });

    // 2. Enrich candidates with /api/v1/posts/{postId} in small batches of 4 (prevents Pubblie 429 rate limits)
    // so we obtain `isStory`, `isReel`, `externalLink`, `images`, `accounts`, and full `body`.
    const detailedPosts = [];
    const batchSize = 4;
    for (let i = 0; i < candidates.length; i += batchSize) {
      const slice = candidates.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        slice.map(async (summaryPost) => {
          const postId = summaryPost.id || summaryPost.postId;
          try {
            const detail = await this.getPostDetailsRaw(postId, apiKey, detailBudget);
            if (detail && typeof detail === "object") {
              const merged = { ...summaryPost, ...detail, _detailVerified: true };
              if (summaryPost.status) merged.status = summaryPost.status;
              const freshSched = extractPostScheduleDate(summaryPost);
              if (freshSched) merged.scheduleDate = freshSched;
              const freshPub = extractPostPublishDate(summaryPost);
              if (freshPub) merged.publishDate = freshPub;
              return merged;
            }
          } catch {
            // If detail endpoint failed transiently, count as pending if story metadata isn't verified yet
            if (detailBudget && !hasVerifiedStoryMetadata(summaryPost)) {
              detailBudget.pendingCount = (detailBudget.pendingCount || 0) + 1;
            }
          }
          return summaryPost;
        })
      );
      detailedPosts.push(...batchResults);
    }

    // 3. Strictly filter out ALL Stories (`isStory: true`, including Video Stories) and unverified items,
    // while keeping standard Feed Posts AND Video/Reels on Meta channels.
    const normalized = [];
    for (const rawPost of detailedPosts) {
      // Never admit an unverified post when detailBudget is active, because Pubblie only exposes `isStory`
      // on the detail endpoint and we must never leak Video Stories into Timeline or sponsoring.
      if (detailBudget && !hasVerifiedStoryMetadata(rawPost)) {
        continue;
      }
      if (!isStandardPostFormat(rawPost)) continue;
      const norm = this.normalizePost(rawPost, projectId, resolvedChannels);
      if (norm.accounts && norm.accounts.length > 0) {
        normalized.push(norm);
      }
    }

    return normalized;
  }

  /**
   * Gets details for a single post
   * Endpoint: GET /api/v1/posts/{postId}
   */
  async getPostDetails(postId, apiKey, projectChannels = []) {
    if (!postId) throw new Error("postId mancante");
    const p = await this.getPostDetailsRaw(postId, apiKey);
    return this.normalizePost({ ...p, _detailVerified: true }, "", projectChannels);
  }

  /**
   * Helper to extract the most lightweight thumbnail URL from an image entry
   */
  extractBestThumbUrl(img) {
    if (!img) return "";
    if (typeof img === "string") return img.trim();
    if (typeof img === "object") {
      return String(
        img.thumbnailUrl ||
        img.thumbUrl ||
        img.thumbnail ||
        img.previewUrl ||
        img.smallUrl ||
        img.url ||
        img.src ||
        ""
      ).trim();
    }
    return "";
  }

  /**
   * Helper to normalize a Pubblie post object into a standard representation.
   * Keeps ONLY Meta (Facebook/Instagram) accounts in Feed POST or REEL format (strictly hiding ALL Stories).
   */
  normalizePost(p, projectId = "", projectChannels = []) {
    let images = [];
    if (p.thumbnailUrl || p.thumbUrl || p.previewUrl) {
      images = [String(p.thumbnailUrl || p.thumbUrl || p.previewUrl).trim()];
    } else if (Array.isArray(p.images)) {
      images = p.images.map(img => this.extractBestThumbUrl(img)).filter(Boolean);
    } else if (typeof p.images === "string" && p.images.trim()) {
      try {
        const parsed = JSON.parse(p.images);
        if (Array.isArray(parsed)) {
          images = parsed.map(img => this.extractBestThumbUrl(img)).filter(Boolean);
        }
      } catch {
        images = [p.images.trim()];
      }
    }

    if (!images.length && p.mediaUrls && Array.isArray(p.mediaUrls)) {
      images = p.mediaUrls.map(img => this.extractBestThumbUrl(img)).filter(Boolean);
    }
    if (!images.length && p.mediaUrl) {
      images = [String(p.mediaUrl).trim()];
    }

    const channelIds = extractPostChannelIds(p);

    let accounts = [];
    if (Array.isArray(p.accounts) && p.accounts.length > 0) {
      for (const a of p.accounts) {
        const resolved = resolveAccountPlatformAndChannel(a, projectChannels);
        if (!resolved) continue;
        if (!isStandardPostFormat(p, a)) continue;
        const isReel = Boolean(a.isReel || a.is_reel || (!("isReel" in a) && (p.isReel || p.is_reel)));
        accounts.push({
          provider: resolved.provider,
          accountName: resolved.accountName,
          channelId: resolved.channelId,
          postType: isReel ? "REEL" : "POST",
          isStory: false,
          isReel,
          status: (a.status || p.status || "SCHEDULED").toUpperCase(),
          externalId: a.externalId || a.socialPostId || a.postId || "",
          permalink: a.externalLink || a.permalink || a.publishedUrl || a.url || "",
          scheduleDate: a.scheduleDate || a.scheduledDate || a.scheduleDateTime || a.scheduledAt || null
        });
      }
    }

    // Fallback when Pubblie populates `channelIds` / `channels` without `accounts` (e.g. scheduled/pending posts)
    if (accounts.length === 0 && channelIds.length > 0 && Array.isArray(projectChannels) && projectChannels.length > 0 && isStandardPostFormat(p)) {
      const isReelPost = Boolean(p.isReel || p.is_reel || String(p.postType || p.format || "").toUpperCase() === "REEL");
      for (const cid of channelIds) {
        const ch = projectChannels.find(c => String(c.id) === cid);
        if (!ch) continue;
        const plat = ch.metaPlatform || detectMetaPlatform(ch.provider, ch.name);
        if (!plat) continue;
        accounts.push({
          provider: plat.toLowerCase(),
          accountName: ch.name || "",
          channelId: String(ch.id),
          postType: isReelPost ? "REEL" : "POST",
          isStory: false,
          isReel: isReelPost,
          status: (p.status || "SCHEDULED").toUpperCase(),
          externalId: "",
          permalink: ""
        });
      }
    }

    const validImages = images.filter(Boolean);
    const hasAnyReel = accounts.some(a => a.isReel) || Boolean(p.isReel || p.is_reel);

    return {
      id: String(p.id || p.postId),
      projectId: String(p.projectId || p.folderId || projectId || ""),
      postType: hasAnyReel && accounts.every(a => a.isReel) ? "REEL" : "POST",
      isReel: hasAnyReel,
      text: p.body || p.text || p.content || p.caption || p.message || "",
      scheduleDateTime: extractPostScheduleDate(p),
      publishedAt: extractPostPublishDate(p),
      status: (p.status || "SCHEDULED").toUpperCase(),
      channelIds: channelIds.length > 0 ? channelIds : accounts.map(a => a.channelId).filter(Boolean),
      accounts,
      images: validImages.slice(0, 1),
      imageCount: Number(p.imageCount || validImages.length || 0),
      hasMedia: Boolean(p.hasMedia || validImages.length > 0 || (p.imageCount && p.imageCount > 0)),
      videoIds: Array.isArray(p.videoIds) ? p.videoIds : (p.videoIds ? String(p.videoIds).split(",").map(s => s.trim()) : []),
      link: p.link || p.url || p.permalink || p.externalLink || "",
      externalId: p.externalId || p.socialPostId || "",
      customerApprovalRequired: Boolean(p.customerApprovalRequired)
    };
  }
}

module.exports = PubblieService;
