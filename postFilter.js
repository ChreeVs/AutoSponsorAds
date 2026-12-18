/**
 * Pure filtering, text normalization, post matching, and deduplication utilities for AutoSponsorAds.
 * Ensures:
 * 1. Only Facebook and Instagram channels are treated as Meta-compatible.
 * 2. Standard "POST" and "REEL" / Feed Video items are included/sponsored, while strictly excluding ALL Stories (including Video Stories), YouTube Shorts, Live streams, and Events.
 * 3. Duplicate posts across channels or repeated API entries are deduplicated in Timeline Flow.
 * 4. Published posts on Facebook and Instagram are reliably matched by permalink, normalized text, or scheduled timestamp proximity.
 */

const NON_META_PROVIDERS = [
  "tiktok",
  "linkedin",
  "youtube",
  "google-business",
  "google_business",
  "googlebusiness",
  "mybusiness",
  "my-business",
  "google",
  "gmb",
  "twitter",
  "x.com",
  "pinterest",
  "threads",
  "telegram",
  "whatsapp",
  "snapchat"
];

const NON_POST_FORMAT_KEYWORDS = [
  "story",
  "stories",
  "storia",
  "storie",
  "short",
  "shorts",
  "live",
  "event",
  "evento",
  "poll",
  "sondaggio",
  "note"
];

const SOCIAL_HOST_PATTERNS = [
  "facebook.com",
  "fb.com",
  "fb.watch",
  "instagram.com",
  "instagr.am",
  "youtube.com",
  "youtu.be",
  "tiktok.com"
];

/**
 * Strictly determines whether a provider/channel descriptor belongs to Facebook or Instagram.
 * Returns "Instagram", "Facebook", or null for any other social network.
 */
function detectMetaPlatform(providerStr = "", channelNameStr = "") {
  const p = String(providerStr || "").toLowerCase().trim();
  const name = String(channelNameStr || "").toLowerCase().trim();
  const combined = `${p} ${name}`;

  for (const nonMeta of NON_META_PROVIDERS) {
    if (p.includes(nonMeta)) {
      return null;
    }
  }

  if (p.includes("insta") || p === "ig" || p.startsWith("ig_") || p.startsWith("ig-")) {
    return "Instagram";
  }
  if (p.includes("face") || p === "fb" || p.startsWith("fb_") || p.startsWith("fb-")) {
    return "Facebook";
  }

  // Fallback check on channel name only if provider is empty or generic
  if (!p || ["meta", "social", "business", "page", "profile", "feed", "post", "channel"].includes(p)) {
    for (const nonMeta of NON_META_PROVIDERS) {
      if (combined.includes(nonMeta)) return null;
    }
    if (name.includes("instagram") || name.startsWith("ig ") || name.endsWith(" ig") || name.includes("(ig)") || name.includes("[instagram]")) {
      return "Instagram";
    }
    if (name.includes("facebook") || name.startsWith("fb ") || name.endsWith(" fb") || name.includes("(fb)") || name.includes("[facebook]")) {
      return "Facebook";
    }
  }

  return null;
}

/**
 * Checks whether a post object (from Pubblie or Meta Graph API) is a sponsorable Meta Feed Post or Video/Reel,
 * and strictly NOT a Story (photo or video story), YouTube Short, Live stream, or Event.
 */
function isStandardPostFormat(post = {}, accountEntry = null) {
  if (!post || typeof post !== "object") return false;

  // 1. Explicit Story / Short boolean flags on accountEntry or post
  if (
    accountEntry?.isStory === true ||
    accountEntry?.is_story === true ||
    accountEntry?.story === true ||
    accountEntry?.isShort === true
  ) {
    return false;
  }

  const accHasExplicitStoryFlag =
    accountEntry &&
    (typeof accountEntry.isStory === "boolean" ||
      typeof accountEntry.is_story === "boolean" ||
      typeof accountEntry.story === "boolean");

  // 1b. If checking at post level and post.accounts is populated,
  // inspect per-account flags so a post where ALL Meta accounts are Stories is rejected,
  // while a post with at least one non-Story Meta account is allowed through for per-account filtering.
  if (!accountEntry && Array.isArray(post.accounts) && post.accounts.length > 0) {
    const metaAccounts = post.accounts.filter(a =>
      detectMetaPlatform(a?.provider || a?.platform || a?.type || "", a?.accountName || a?.name || "") !== null
    );
    const accountsToCheck = metaAccounts.length > 0 ? metaAccounts : post.accounts;
    const anyExplicitAccountFlag = accountsToCheck.some(
      a => a && (typeof a.isStory === "boolean" || typeof a.is_story === "boolean" || typeof a.story === "boolean")
    );

    if (anyExplicitAccountFlag) {
      const hasAtLeastOneNonStoryAccount = accountsToCheck.some(a =>
        isStandardPostFormat({ ...post, isStory: false, is_story: false, story: false, accounts: null }, a)
      );
      if (!hasAtLeastOneNonStoryAccount) {
        return false;
      }
    } else if (
      post.isStory === true ||
      post.is_story === true ||
      post.story === true ||
      post.isShort === true
    ) {
      return false;
    }
  } else if (
    !accHasExplicitStoryFlag &&
    (post.isStory === true ||
      post.is_story === true ||
      post.story === true ||
      post.isShort === true)
  ) {
    return false;
  }

  // 2. Instagram Graph API media_product_type check
  // In Instagram Graph API, media_product_type is "FEED", "REELS", "STORY", or "AD".
  // Allow FEED and REELS; strictly reject STORY (including video stories) and AD.
  if (post.media_product_type) {
    const mpt = String(post.media_product_type).toUpperCase().trim();
    if (mpt !== "FEED" && mpt !== "REELS") {
      return false;
    }
  }

  // 3. Check type/format/placement fields on post and accountEntry
  // Note: Facebook Graph API `status_type` uses values like `shared_story`, `added_photos`, `mobile_status_update`
  // for standard feed posts, so `status_type` must NOT be rejected for containing the word "story".
  const formatCandidates = [
    post.postType,
    post.post_type,
    post.type,
    post.format,
    post.contentType,
    post.content_type,
    post.placement,
    post.instagramPostType,
    post.facebookPostType,
    accountEntry?.postType,
    accountEntry?.post_type,
    accountEntry?.type,
    accountEntry?.format,
    accountEntry?.contentType,
    accountEntry?.placement
  ].filter(Boolean);

  for (const rawFmt of formatCandidates) {
    const fmt = String(rawFmt).toLowerCase().trim();
    for (const banned of NON_POST_FORMAT_KEYWORDS) {
      const regex = new RegExp(`(^|[^a-z])${banned}([^a-z]|$)`, "i");
      if (regex.test(fmt)) {
        return false;
      }
    }
  }

  // 4. Check Facebook attachments media_type / type if present (reject stories, shorts, live, events; allow photos, videos, reels)
  const attachments = post.attachments?.data;
  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      const attType = `${att.type || ""} ${att.media_type || ""}`.toLowerCase();
      for (const banned of ["story", "stories", "short", "shorts", "live", "event"]) {
        const regex = new RegExp(`(^|[^a-z])${banned}([^a-z]|$)`, "i");
        if (regex.test(attType)) {
          return false;
        }
      }
    }
  }

  // 5. Check social permalink / externalLink / URL patterns (/stories/, /shorts/, /live/, /events/)
  // Note:
  // - Facebook feed permalinks often look like `https://www.facebook.com/story.php?story_fbid=...` (standard feed post, NOT `/stories/`).
  // - Instagram & Facebook Reels (`/reel/` or `/reels/`) ARE allowed, while `/stories/` is strictly rejected.
  // - External non-social CTA links (e.g. client website `/events/...`) are not treated as social format indicators.
  const socialUrlCandidates = [
    post.permalink,
    post.permalink_url,
    post.externalLink,
    accountEntry?.permalink,
    accountEntry?.externalLink,
    accountEntry?.publishedUrl
  ].filter(Boolean);

  const genericUrlCandidates = [
    post.link,
    post.url,
    accountEntry?.url
  ]
    .filter(Boolean)
    .filter(rawUrl => {
      const lower = String(rawUrl).toLowerCase();
      return SOCIAL_HOST_PATTERNS.some(h => lower.includes(h));
    });

  for (const rawUrl of [...socialUrlCandidates, ...genericUrlCandidates]) {
    const u = String(rawUrl).toLowerCase();
    if (
      u.includes("/stories/") ||
      (u.includes("/story/") && !u.includes("story.php")) ||
      u.includes("/shorts/") ||
      u.includes("/live/") ||
      u.includes("/events/")
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Normalizes post text for fuzzy matching between Pubblie and Meta Graph API.
 */
function normalizeTextForMatch(str = "") {
  return String(str || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts all candidate text from a Meta Graph API post (Facebook or Instagram).
 */
function extractMetaPostText(metaPost = {}) {
  const parts = [
    metaPost.message,
    metaPost.caption,
    metaPost.attachments?.data?.[0]?.description,
    metaPost.attachments?.data?.[0]?.title
  ].filter(Boolean);
  return parts.join(" ").trim();
}

/**
 * Finds the best matching published Meta post from a list of Facebook/Instagram posts.
 * Matches by:
 * 1. Exact permalink, Instagram shortcode, or Facebook post/story_fbid numeric ID
 * 2. Normalized text prefix/substring or significant word overlap (>= 60%)
 * 3. Scheduled/effective publication timestamp proximity (within +-90 minutes on the same page/account)
 */
function findMatchingMetaPost(metaPosts = [], target = {}) {
  if (!Array.isArray(metaPosts) || !metaPosts.length) return null;

  const targetPermalink = String(target.permalink || "").trim();
  const igShortcode = targetPermalink.match(/\/(?:p|reel|reels)\/([^\/\?]+)/)?.[1];
  const fbStoryFbid =
    targetPermalink.match(/story_fbid=([^&]+)/)?.[1] ||
    targetPermalink.match(/\/(?:posts|videos|photos|reel|reels)\/(\d+)/)?.[1];

  // 1. Permalink / shortcode / Facebook post ID match
  if (targetPermalink) {
    const byUrl = metaPosts.find(p => {
      const pUrl = String(p.permalink || p.permalink_url || "").trim();
      const pId = String(p.id || "").trim();
      if (fbStoryFbid && (pId === fbStoryFbid || pId.endsWith(`_${fbStoryFbid}`) || pUrl.includes(fbStoryFbid))) {
        return true;
      }
      if (!pUrl) return false;
      if (pUrl === targetPermalink) return true;
      if (igShortcode && pUrl.includes(igShortcode)) return true;
      return false;
    });
    if (byUrl) return byUrl;
  }

  // 2. Normalized text match
  const normTarget = normalizeTextForMatch(target.postText || target.text || "");
  if (normTarget.length >= 6) {
    const targetPrefix = normTarget.slice(0, 35);
    const targetWords = normTarget.split(" ").filter(w => w.length >= 4);

    let bestTextMatch = null;
    let bestScore = 0;

    for (const p of metaPosts) {
      const normCandidate = normalizeTextForMatch(extractMetaPostText(p));
      if (!normCandidate) continue;

      const candPrefix = normCandidate.slice(0, 35);
      if (
        normCandidate === normTarget ||
        (targetPrefix.length >= 10 && normCandidate.includes(targetPrefix)) ||
        (candPrefix.length >= 10 && normTarget.includes(candPrefix))
      ) {
        return p;
      }

      if (targetWords.length >= 2) {
        const candWordSet = new Set(normCandidate.split(" ").filter(w => w.length >= 4));
        const shared = targetWords.filter(w => candWordSet.has(w)).length;
        const ratio = shared / targetWords.length;
        if (ratio >= 0.6 && ratio > bestScore) {
          bestScore = ratio;
          bestTextMatch = p;
        }
      }
    }

    if (bestTextMatch) return bestTextMatch;
  }

  // 3. Publication timestamp proximity match (within +-90 minutes of scheduled/effectiveDate)
  const rawDate = target.effectiveDate || target.publishedAt || target.scheduledAt;
  if (rawDate) {
    const targetMs = new Date(rawDate).getTime();
    // Only match by time if the scheduled time is in the past or within the next 5 minutes
    if (!isNaN(targetMs) && targetMs <= Date.now() + 5 * 60 * 1000) {
      const maxWindowMs = 90 * 60 * 1000; // 90 minutes
      let closestPost = null;
      let minDiff = Infinity;

      for (const p of metaPosts) {
        const pDateStr = p.created_time || p.timestamp || p.createdTime;
        if (!pDateStr) continue;
        const pMs = new Date(pDateStr).getTime();
        if (isNaN(pMs)) continue;

        const diff = Math.abs(pMs - targetMs);
        if (diff <= maxWindowMs && diff < minDiff) {
          minDiff = diff;
          closestPost = p;
        }
      }

      if (closestPost) return closestPost;
    }
  }

  return null;
}

/**
 * Filters and deduplicates Timeline Flow items so that:
 * - Only Facebook and Instagram items are kept
 * - Only standard "POST" format items are kept
 * - Duplicate cards for the same post on the same platform are eliminated
 */
function deduplicateTimelineItems(items = []) {
  const seenByRawPlatform = new Set();
  const seenByContentSignature = new Set();
  const result = [];

  for (const item of items) {
    if (!item || !item.isMetaCompatible) continue;
    if (item.platform !== "Facebook" && item.platform !== "Instagram") continue;
    const fmtUpper = item.postFormat ? String(item.postFormat).toUpperCase() : "POST";
    if (fmtUpper !== "POST" && fmtUpper !== "REEL") continue;

    const rawIdKey = `${item.projectId || ""}::${item.platform}::${item.rawId || item.id}`;
    if (seenByRawPlatform.has(rawIdKey)) {
      continue;
    }

    const dateMinute = item.effectiveDate ? new Date(item.effectiveDate).toISOString().slice(0, 16) : "";
    const normalizedText = String(item.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
      .slice(0, 100);
    const channelKey = item.channelId || item.channelName || "";
    const contentSig = `${item.projectId || ""}::${item.platform}::${channelKey}::${dateMinute}::${normalizedText}`;

    if (normalizedText && seenByContentSignature.has(contentSig)) {
      continue;
    }

    seenByRawPlatform.add(rawIdKey);
    if (normalizedText) {
      seenByContentSignature.add(contentSig);
    }
    result.push(item);
  }

  return result;
}

/**
 * Classifies a post into one of two Meta Ads routing buckets:
 * - "VIDEO_REEL": Single video posts and Reels (compatible with Video Views / ThruPlay AND Engagement AdSets).
 * - "PHOTO_CAROUSEL": Single image posts, Carousels (`CAROUSEL_ALBUM`, multi-photo `album`), links, and text posts
 *   (Note: even a mixed carousel with a video slide is classified as "PHOTO_CAROUSEL" because Meta Video-Views AdSets
 *   reject all multi-card carousels with #1815408).
 */
function classifyPostFormat(post = {}) {
  if (!post || typeof post !== "object") return "PHOTO_CAROUSEL";

  const mediaType = String(post.mediaType || post.media_type || "").toUpperCase().trim();
  const mediaProductType = String(post.mediaProductType || post.media_product_type || "").toUpperCase().trim();
  const rootAtt = post.attachments?.data?.[0];
  const attachmentType = String(
    post.attachmentType || rootAtt?.type || rootAtt?.media_type || ""
  ).toLowerCase().trim();
  const subCount = Array.isArray(rootAtt?.subattachments?.data) ? rootAtt.subattachments.data.length : 0;

  // 1. Multi-card Carousels / Multi-photo albums ALWAYS belong to PHOTO_CAROUSEL
  if (
    mediaType === "CAROUSEL_ALBUM" ||
    subCount >= 2 ||
    Number(post.imageCount || 0) > 1 ||
    /album|multi|carousel/.test(attachmentType)
  ) {
    return "PHOTO_CAROUSEL";
  }

  // 2. Reels and Single Videos belong to VIDEO_REEL
  const postFmt = String(post.postFormat || post.postType || post.format || "").toUpperCase().trim();
  const urlStr = String(post.permalink || post.permalink_url || post.link || "").toLowerCase();

  if (
    post.isReel === true ||
    post.is_reel === true ||
    postFmt === "REEL" ||
    postFmt === "REELS" ||
    postFmt === "VIDEO" ||
    mediaProductType === "REELS" ||
    mediaType === "VIDEO" ||
    /video|reel/.test(attachmentType) ||
    /\/(?:reel|reels|videos)\//.test(urlStr) ||
    (Array.isArray(post.videoIds) && post.videoIds.length > 0)
  ) {
    return "VIDEO_REEL";
  }

  return "PHOTO_CAROUSEL";
}

/**
 * Extracts all canonical anti-duplicate identifiers for a post (raw ID, Facebook numeric post/video suffix,
 * Instagram shortcode, and clean permalink) so the same post can NEVER be sponsored twice across formats or rules.
 */
function extractCanonicalPostKeys(post = {}) {
  if (!post || typeof post !== "object") return [];
  const keys = new Set();

  const rawId = String(post.id || post.post_id || post.postId || "").trim();
  if (rawId) {
    keys.add(rawId);
    if (/^\d+_\d+$/.test(rawId)) {
      const suffix = rawId.split("_")[1];
      if (suffix && suffix.length >= 8) keys.add(`fbid:${suffix}`);
    } else if (/^\d{10,}$/.test(rawId)) {
      keys.add(`numid:${rawId}`);
    }
  }

  const rawUrl = String(post.permalink || post.permalink_url || post.post_permalink || post.link || "").trim();
  if (rawUrl) {
    const igCode = rawUrl.match(/instagram\.com\/(?:[^\/]+\/)?(?:p|reel|reels)\/([^\/\?#&]+)/i)?.[1];
    if (igCode) {
      keys.add(`igcode:${igCode}`);
    }
    const fbNum =
      rawUrl.match(/story_fbid=(\d{8,})/i)?.[1] ||
      rawUrl.match(/facebook\.com\/(?:[^\/]+\/)?(?:posts|videos|photos|reel|reels)\/(\d{8,})/i)?.[1];
    if (fbNum) {
      keys.add(`fbid:${fbNum}`);
    }
    const cleanUrl = rawUrl.split("?")[0].split("#")[0].replace(/\/+$/, "").toLowerCase();
    if (cleanUrl.startsWith("http")) {
      keys.add(`url:${cleanUrl}`);
    }
  }

  return Array.from(keys);
}

module.exports = {
  detectMetaPlatform,
  isStandardPostFormat,
  normalizeTextForMatch,
  extractMetaPostText,
  findMatchingMetaPost,
  deduplicateTimelineItems,
  classifyPostFormat,
  extractCanonicalPostKeys
};
