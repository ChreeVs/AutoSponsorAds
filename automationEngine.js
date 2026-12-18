const db = require("./db");
const { isStandardPostFormat, classifyPostFormat, extractCanonicalPostKeys } = require("./postFilter");
const { getRomeDateParts, getNextDaily1800RomeMs } = require("./cronSchedule");

function normalizeContentText(str) {
  if (!str) return "";
  return String(str)
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF\u00A0\u2060]/g, " ")
    .replace(/[＃﹟]/g, "#")
    .trim();
}

function parseFilterKeywords(filterKeywords) {
  if (!filterKeywords || !filterKeywords.trim()) return [];
  const cleaned = normalizeContentText(filterKeywords);
  // Split by commas, semicolons, newlines first
  const parts = cleaned.split(/[,;\r\n]+/);
  const keywords = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // If the part contains multiple space-separated hashtags like '#sponsor #adv', split them
    if (trimmed.includes("#")) {
      const tags = trimmed.match(/#[^\s#]+/g);
      if (tags && tags.length > 1) {
        tags.forEach(t => keywords.push(t.toLowerCase().trim()));
        const rest = trimmed.replace(/#[^\s#]+/g, " ").trim();
        if (rest) keywords.push(rest.toLowerCase());
        continue;
      }
    }
    keywords.push(trimmed.toLowerCase());
  }
  return keywords.filter(Boolean);
}

function escapeRegexPattern(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

class AutomationEngine {
  constructor(metaService) {
    this.meta = metaService;
    this.schedulerTimer = null;
    this.isRunning = false;
  }

  formatAdName(pattern, { platform, postText, postId, postDate, contentFormat }) {
    const dateStr = postDate ? new Date(postDate).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    const cleanText = (postText || "Post")
      .replace(/[\r\n]+/g, " ")
      .replace(/[^\p{L}\p{N}\s\-_]/gu, "")
      .trim()
      .slice(0, 35);

    const typeLabel = contentFormat === "VIDEO_REEL" ? "REEL" : "POST";
    const safePattern = pattern || "ADV - {platform} - {post}";
    return safePattern
      .replace(/\{platform\}/gi, platform === "Facebook" ? "FB" : "IG")
      .replace(/\{type\}/gi, typeLabel)
      .replace(/\{post\}/gi, cleanText || "Post")
      .replace(/\{date\}/gi, dateStr)
      .replace(/\{id\}/gi, String(postId).slice(-6))
      .trim();
  }

  /**
   * Resolves destination Campaign, AdSet, and CTA for a post according to `content_routing_mode`:
   * - SINGLE: all posts go to `campaign_id` / `adset_id`
   * - SPLIT_BY_FORMAT: PHOTO_CAROUSEL -> `campaign_id` / `adset_id`; VIDEO_REEL -> `reel_campaign_id` / `reel_adset_id`
   * - ONLY_PHOTO_CAROUSEL: skips VIDEO_REEL
   * - ONLY_VIDEO_REEL: skips PHOTO_CAROUSEL
   */
  resolveTargetRouteForPost(automation, post, customTarget = null, stateAdsets = null) {
    const contentFormat = classifyPostFormat(post);
    const mode = automation.content_routing_mode || "SINGLE";

    if (customTarget?.adset_id) {
      return {
        allowed: true,
        contentFormat,
        isReelRoute: false,
        adAccountId: customTarget.ad_account_id || automation.ad_account_id,
        campaignId: customTarget.campaign_id || automation.campaign_id,
        campaignName: customTarget.campaign_name || automation.campaign_name || "",
        adsetId: customTarget.adset_id,
        adsetName: customTarget.adset_name || customTarget.adset_id,
        ctaLink: customTarget.cta_link || automation.cta_link || "",
        ctaType: customTarget.cta_type || automation.cta_type || "LEARN_MORE"
      };
    }

    if (mode === "ONLY_PHOTO_CAROUSEL" && contentFormat === "VIDEO_REEL") {
      return {
        allowed: false,
        contentFormat,
        skipReason: "Saltato: automazione configurata solo per Foto e Caroselli"
      };
    }

    if (mode === "ONLY_VIDEO_REEL" && contentFormat === "PHOTO_CAROUSEL") {
      return {
        allowed: false,
        contentFormat,
        skipReason: "Saltato: automazione configurata solo per Video e Reel"
      };
    }

    if (mode === "SPLIT_BY_FORMAT" && contentFormat === "VIDEO_REEL" && (stateAdsets?.reelAdsetId || automation.reel_adset_id)) {
      return {
        allowed: true,
        contentFormat,
        isReelRoute: true,
        adAccountId: automation.ad_account_id,
        campaignId: automation.reel_campaign_id || automation.campaign_id,
        campaignName: automation.reel_campaign_name || automation.campaign_name || "",
        adsetId: stateAdsets?.reelAdsetId || automation.reel_adset_id,
        adsetName: automation.reel_adset_name || automation.reel_adset_id,
        ctaLink: automation.reel_cta_link || automation.cta_link || "",
        ctaType: automation.reel_cta_type || automation.cta_type || "LEARN_MORE"
      };
    }

    return {
      allowed: true,
      contentFormat,
      isReelRoute: false,
      adAccountId: automation.ad_account_id,
      campaignId: automation.campaign_id,
      campaignName: automation.campaign_name || "",
      adsetId: stateAdsets?.photoAdsetId || automation.adset_id,
      adsetName: automation.adset_name || automation.adset_id,
      ctaLink: automation.cta_link || "",
      ctaType: automation.cta_type || "LEARN_MORE"
    };
  }

  /**
   * Checks live Ads inside the target Meta AdSet to ensure an Ad for this exact post does NOT already exist.
   */
  findDuplicateAdInAdset(existingAds = [], post = {}, adName = "") {
    if (!Array.isArray(existingAds) || !existingAds.length) return null;
    const rawPostId = String(post.id || "").trim();
    const fbSuffix = rawPostId.includes("_") ? rawPostId.split("_").pop() : rawPostId;

    for (const ad of existingAds) {
      if (!ad || ad.status === "ARCHIVED") continue;
      const cre = ad.creative || {};
      if (cre.source_instagram_media_id && String(cre.source_instagram_media_id) === rawPostId) {
        return ad;
      }
      for (const storyField of [cre.object_story_id, cre.effective_object_story_id]) {
        if (!storyField) continue;
        const sf = String(storyField);
        if (sf === rawPostId || (fbSuffix && fbSuffix.length >= 8 && sf.endsWith(`_${fbSuffix}`))) {
          return ad;
        }
      }
      if (adName && ad.name && String(ad.name).trim() === String(adName).trim()) {
        return ad;
      }
    }
    return null;
  }

  matchesKeywords(text, filterKeywords) {
    const keywords = parseFilterKeywords(filterKeywords);
    if (!keywords.length) return true;
    const target = normalizeContentText(text).toLowerCase();
    if (!target) return false;

    return keywords.some(k => {
      if (k.startsWith("#")) {
        const tagBody = escapeRegexPattern(k.slice(1));
        const regex = new RegExp("#" + tagBody + "(?![\\p{L}\\p{N}_])", "iu");
        return regex.test(target);
      }
      const wordBody = escapeRegexPattern(k);
      const regex = new RegExp("(?:#|\\b)" + wordBody + "(?![\\p{L}\\p{N}_])", "iu");
      return regex.test(target);
    });
  }

  shouldExclude(text, excludeKeywords) {
    if (!excludeKeywords || !excludeKeywords.trim()) return false;
    return this.matchesKeywords(text, excludeKeywords);
  }

  async findMatchingTimelineDecision(post, preloadedDecisions = null, platform = "") {
    try {
      const allDecisions = preloadedDecisions || await db.getTimelineDecisions();
      if (!allDecisions || typeof allDecisions !== "object") return null;

      if (allDecisions[post.id]) {
        return allDecisions[post.id];
      }

      const rawEntries = Object.values(allDecisions);
      if (!rawEntries.length) return null;

      const isFb = platform === "Facebook";
      const isIg = platform === "Instagram";
      const expectedSuffix = isFb ? "_fb" : (isIg ? "_ig" : "");
      const oppositeSuffix = isFb ? "_ig" : (isIg ? "_fb" : "");
      const oppositeSource = isFb ? "instagram" : (isIg ? "facebook" : "");

      const entries = rawEntries.filter(d => {
        const pid = String(d.post_id || "").toLowerCase();
        const src = String(d.source || "").toLowerCase();
        if (oppositeSuffix && pid.endsWith(oppositeSuffix)) return false;
        if (oppositeSource && src === oppositeSource) return false;
        return true;
      });

      if (expectedSuffix) {
        entries.sort((a, b) => {
          const aExact = String(a.post_id || "").toLowerCase().endsWith(expectedSuffix) ? 1 : 0;
          const bExact = String(b.post_id || "").toLowerCase().endsWith(expectedSuffix) ? 1 : 0;
          return bExact - aExact;
        });
      }

      // 1. Match by permalink or Instagram Post/Reel shortcode
      if (post.permalink) {
        const shortcode = post.permalink.match(/\/(?:p|reel|reels)\/([^\/\?]+)/)?.[1];
        const match = entries.find(d => {
          if (d.post_permalink && d.post_permalink === post.permalink) return true;
          if (shortcode && d.post_permalink && d.post_permalink.includes(shortcode)) return true;
          return false;
        });
        if (match) return match;
      }

      // 2. Match by normalized post caption / text
      if (post.message && post.message.trim()) {
        const normPost = normalizeContentText(post.message).replace(/\s+/g, " ").toLowerCase();
        if (normPost.length >= 4) {
          const cleanPost = normPost.slice(0, 50);
          const match = entries.find(d => {
            const rawDec = normalizeContentText(d.post_text || "").replace(/\s+/g, " ").toLowerCase();
            if (!rawDec) return false;
            if (normPost.length < 15 || rawDec.length < 15) {
              return rawDec === normPost;
            }
            const decSlice = rawDec.slice(0, 50);
            return decSlice === cleanPost || decSlice.includes(cleanPost.slice(0, 30)) || cleanPost.includes(decSlice.slice(0, 30));
          });
          if (match) return match;
        }
      }
    } catch {
      // Ignore lookup errors
    }
    return null;
  }

  async runSingleAutomation(automationId, triggerType = "MANUAL", force = false, sharedContext = null) {
    const automation = (automationId && typeof automationId === "object")
      ? automationId
      : (sharedContext?.automation || await db.getAutomation(automationId));
    if (!automation) throw new Error("Automazione non trovata");
    if (!automation.enabled && !force) {
      return { skipped: true, reason: "Automazione disattivata" };
    }

    const report = {
      automationId: automation.id,
      automationName: automation.name,
      triggerType,
      platform: automation.platform,
      postsFound: 0,
      adsCreated: 0,
      skippedCount: 0,
      errorsCount: 0,
      createdAds: [],
      errors: []
    };

    console.log(`[ENGINE] Avvio controllo automazione "${automation.name}" (${automation.platform} - ${automation.source_name || automation.source_id})`);

    try {
      let rawPosts = [];
      const preloadedPayload = sharedContext?.preloadedFeeds?.get(automation.id);
      if (automation.platform === "Facebook") {
        const payload = preloadedPayload || await this.meta.getFacebookPosts(automation.source_id, 25);
        const list = Array.isArray(payload) ? payload : (payload?.data || []);
        rawPosts = list
          .filter(p => isStandardPostFormat(p))
          .map(p => ({
            id: p.id,
            message: p.message || p.attachments?.data?.[0]?.title || "",
            permalink: p.permalink_url || p.permalink || "",
            createdTime: p.created_time || p.createdTime,
            isReel: Boolean(p.isReel),
            attachments: p.attachments,
            attachmentType: p.attachmentType || p.attachments?.data?.[0]?.type || p.attachments?.data?.[0]?.media_type || ""
          }));
      } else {
        const payload = preloadedPayload || await this.meta.getInstagramMedia(automation.source_id, automation.page_id, 25);
        const list = Array.isArray(payload) ? payload : (payload?.data || []);
        rawPosts = list
          .filter(p => isStandardPostFormat(p))
          .map(p => ({
            id: p.id,
            message: normalizeContentText(p.caption ?? p.message ?? ""),
            permalink: p.permalink || "",
            createdTime: p.timestamp || p.createdTime,
            isReel: Boolean(p.isReel),
            mediaType: p.media_type || p.mediaType || "",
            mediaProductType: p.media_product_type || p.mediaProductType || ""
          }));
      }

      report.postsFound = rawPosts.length;

      // STRICT NON-RETROACTIVE FILTER:
      // Only posts published strictly AFTER the automation's start_time / created_at date!
      const rawStartTime = automation.start_time || automation.created_at;
      const startTimeMs = rawStartTime ? new Date(rawStartTime).getTime() : Date.now();

      const createdAdIdsForRule = [];
      const stateAdsets = {
        photoAdsetId: automation.adset_id,
        reelAdsetId: automation.reel_adset_id || ""
      };

      const isManualTrigger = triggerType === "MANUAL" || triggerType === "MANUAL_RUN_ALL";
      const processedPostIds =
        sharedContext?.processedPostIds ||
        (typeof db.getProcessedPostIds === "function" ? await db.getProcessedPostIds({ onlySuccess: isManualTrigger }) : null);
      const timelineDecisions = sharedContext?.timelineDecisions || await db.getTimelineDecisions().catch(() => ({}));
      const pubblieMappings = sharedContext?.pubblieMappings || await db.getPubblieMappings().catch(() => []);

      for (const post of rawPosts) {
        // 1. Check publication date - STRICT! Post must be newer than start time!
        const postTime = post.createdTime ? new Date(post.createdTime).getTime() : 0;
        if (!postTime || postTime < startTimeMs) {
          report.skippedCount++;
          // Post is older than the automation start time - NEVER sponsor retroactively!
          continue;
        }

        // 2. Check if already processed by raw ID OR any canonical post key (shortcode, numeric suffix, clean permalink)
        const postKeys = extractCanonicalPostKeys(post);
        const alreadyDone = processedPostIds
          ? (processedPostIds.has(String(post.id)) || postKeys.some(k => processedPostIds.has(k)))
          : await db.isPostProcessed(post.id, { onlySuccess: isManualTrigger });
        if (alreadyDone) {
          report.skippedCount++;
          continue;
        }

        // 2b. Check Timeline Flow Decision (in-memory lookup avoids N+1 DB queries)
        const timelineDecision = await this.findMatchingTimelineDecision(post, timelineDecisions, automation.platform);

        if (timelineDecision && timelineDecision.sponsorship_status === "EXCLUDED") {
          console.log(`[ENGINE] Post ${post.id} escluso dalla sponsorizzazione per decisione nella Linea Temporale (Flow).`);
          report.skippedCount++;
          continue;
        }

        // 2c. Content Format Routing Check (PHOTO_CAROUSEL vs VIDEO_REEL)
        const customTarget = timelineDecision?.custom_target;
        const route = this.resolveTargetRouteForPost(automation, post, customTarget, stateAdsets);
        if (!route.allowed) {
          console.log(`[ENGINE] Post ${post.id} (${route.contentFormat}) ${route.skipReason}`);
          report.skippedCount++;
          continue;
        }

        // 3. Check keywords/hashtags filter (inclusion)
        if (!this.matchesKeywords(post.message, automation.filter_keywords)) {
          console.log(`[ENGINE] Post ${post.id} (${automation.platform}) saltato: non contiene gli hashtag/keyword richiesti ("${automation.filter_keywords}")`);
          report.skippedCount++;
          continue;
        }

        // 3b. Check exclusion filter (hashtags or keywords that prevent sponsoring)
        if (this.shouldExclude(post.message, automation.exclude_keywords)) {
          console.log(`[ENGINE] Post ${post.id} (${automation.platform}) escluso da sponsorizzazione per filtro esclusione: "${automation.exclude_keywords}"`);
          report.skippedCount++;
          continue;
        }

        const targetAdAccountId = route.adAccountId;
        let targetAdsetId = route.adsetId;

        const adName = this.formatAdName(automation.ad_name_pattern, {
          platform: automation.platform,
          postText: post.message,
          postId: post.id,
          postDate: post.createdTime,
          contentFormat: route.contentFormat
        });

        // 4. Live Meta AdSet Anti-Duplicate Check & 50-Ads Capacity Auto-Management
        let liveDuplicateAd = null;
        try {
          const existingAds = await this.meta.getAdsetAds(targetAdsetId);
          liveDuplicateAd = this.findDuplicateAdInAdset(existingAds, post, adName);

          if (!liveDuplicateAd) {
            const activeOrPausedAds = existingAds.filter(a => a.status !== "ARCHIVED");
            if (activeOrPausedAds.length >= 49) {
              const strategy = automation.adset_full_strategy || "ROTATE_OLDEST";
              console.log(`[ENGINE] Gruppo inserzioni ${targetAdsetId} ha ${activeOrPausedAds.length}/50 inserzioni. Applico strategia: ${strategy}`);

              if (strategy === "ROTATE_OLDEST") {
                const sorted = [...activeOrPausedAds].sort((a, b) => new Date(a.created_time || 0) - new Date(b.created_time || 0));
                const oldest = sorted[0];
                if (oldest) {
                  await this.meta.archiveAd(oldest.id);
                  console.log(`[ENGINE] Archiviata inserzione più vecchia: ${oldest.name} (${oldest.id}) per liberare slot.`);
                }
              } else if ((strategy === "CREATE_NEW_ADSET" || strategy === "CLONE_EXISTING_ADSET") && !customTarget?.adset_id) {
                const sourceAdsetId = route.isReelRoute
                  ? targetAdsetId
                  : (automation.adset_clone_source_id || targetAdsetId);
                let customName = null;
                if (automation.adset_clone_name_pattern && automation.adset_clone_name_pattern.trim()) {
                  const dateFormatted = new Date().toLocaleDateString("it-IT");
                  customName = automation.adset_clone_name_pattern
                    .replace(/\{date\}/gi, dateFormatted)
                    .replace(/\{adset\}/gi, route.adsetName || "AdSet")
                    .trim();
                }

                const newAdset = await this.meta.cloneAdset(automation.ad_account_id, sourceAdsetId, customName);
                targetAdsetId = newAdset.id;
                if (route.isReelRoute) {
                  stateAdsets.reelAdsetId = newAdset.id;
                  automation.reel_adset_id = newAdset.id;
                  automation.reel_adset_name = newAdset.name || automation.reel_adset_name;
                } else {
                  stateAdsets.photoAdsetId = newAdset.id;
                  automation.adset_id = newAdset.id;
                  automation.adset_name = newAdset.name || automation.adset_name;
                }
                await db.saveAutomation(automation);
                console.log(`[ENGINE] Creato nuovo AdSet ${newAdset.id} ("${newAdset.name}") [STATO: ATTIVO] duplicando da ${sourceAdsetId} per proseguire l'automazione.`);
              } else if (strategy === "STOP_AND_ALERT") {
                report.errorsCount++;
                report.errors.push({
                  postId: post.id,
                  error: `Gruppo inserzioni ${targetAdsetId} pieno (50/50 inserzioni raggiunte). Automazione in attesa.`
                });
                continue;
              }
            }
          }
        } catch (capErr) {
          console.warn("[ENGINE] Errore verifica capacità/duplicati AdSet:", capErr.message);
        }

        if (liveDuplicateAd) {
          console.log(`[ENGINE] Anti-duplicato Meta attivo: il post ${post.id} ha già l'inserzione ${liveDuplicateAd.id} nell'AdSet ${targetAdsetId}. Registro e salto duplicazione.`);
          await db.recordProcessedPost({
            automation_id: automation.id,
            platform: automation.platform,
            source_id: automation.source_id,
            source_name: automation.source_name || "",
            ad_account_id: targetAdAccountId,
            ad_account_name: customTarget?.ad_account_name || automation.ad_account_name || targetAdAccountId,
            post_id: post.id,
            post_permalink: post.permalink,
            post_message: post.message.slice(0, 200),
            ad_id: liveDuplicateAd.id,
            creative_id: liveDuplicateAd.creative?.id || "",
            ad_name: liveDuplicateAd.name || adName,
            rule_applied: false,
            status: "SUCCESS"
          });
          if (processedPostIds) {
            processedPostIds.add(String(post.id));
            postKeys.forEach(k => processedPostIds.add(k));
          }
          report.skippedCount++;
          continue;
        }

        // 5. Eligible for sponsoring!
        try {
          let ctaLink = route.ctaLink || "";
          let ctaType = route.ctaType || "LEARN_MORE";
          if (!ctaLink && Array.isArray(pubblieMappings)) {
            const m = pubblieMappings.find(map => map.channel_id === automation.source_id || map.automation_id === automation.id);
            if (m?.cta_link) {
              ctaLink = m.cta_link;
              ctaType = m.cta_type || ctaType;
            }
          }

          let creative;
          let ad;
          if (typeof this.meta.createPostCreativeAndAd === "function") {
            const created = await this.meta.createPostCreativeAndAd({
              adAccountId: targetAdAccountId,
              adsetId: targetAdsetId,
              adName,
              adStatus: automation.ad_status || "PAUSED",
              platform: automation.platform,
              postId: post.id,
              pageId: automation.platform === "Facebook"
                ? automation.source_id
                : (automation.page_id || this.meta.pageForInstagramId?.(automation.source_id)?.id || ""),
              instagramUserId: automation.platform === "Instagram" ? automation.source_id : "",
              ctaLink,
              ctaType,
              postMessage: post.message || "",
              postPermalink: post.permalink || "",
              sourceName: automation.source_name || automation.name || "",
              mediaType: post.mediaType || "",
              attachmentType: post.attachmentType || ""
            });
            creative = created.creative;
            ad = created.ad;
          } else {
            const creativeParams = { name: adName };
            if (automation.platform === "Facebook") {
              const fbPostId = String(post.id);
              creativeParams.object_story_id = fbPostId.includes("_") ? fbPostId : `${automation.source_id}_${fbPostId}`;
            } else {
              const pageId = automation.page_id || this.meta.pageForInstagramId?.(automation.source_id)?.id;
              if (pageId) creativeParams.object_id = pageId;
              creativeParams.instagram_user_id = automation.source_id;
              creativeParams.source_instagram_media_id = post.id;
            }
            if (ctaLink) {
              creativeParams.call_to_action = { type: ctaType, value: { link: ctaLink } };
            }
            creative = await this.meta.graphPost(`/${targetAdAccountId}/adcreatives`, creativeParams);
            ad = await this.meta.graphPost(`/${targetAdAccountId}/ads`, {
              name: adName,
              adset_id: targetAdsetId,
              creative: { creative_id: creative.id },
              status: automation.ad_status || "PAUSED"
            });
          }

          if (automation.rule_id && targetAdAccountId === automation.ad_account_id) {
            createdAdIdsForRule.push(ad.id);
          }

          await db.recordProcessedPost({
            automation_id: automation.id,
            platform: automation.platform,
            source_id: automation.source_id,
            source_name: automation.source_name || "",
            ad_account_id: targetAdAccountId,
            ad_account_name: customTarget?.ad_account_name || automation.ad_account_name || targetAdAccountId,
            post_id: post.id,
            post_permalink: post.permalink,
            post_message: post.message.slice(0, 200),
            ad_id: ad.id,
            creative_id: creative.id,
            ad_name: adName,
            rule_applied: false,
            status: "SUCCESS"
          });
          if (processedPostIds) {
            processedPostIds.add(String(post.id));
            postKeys.forEach(k => processedPostIds.add(k));
          }

          // Sync timeline decision state
          try {
            if (timelineDecision && timelineDecision.post_id) {
              await db.saveTimelineDecision(timelineDecision.post_id, {
                sponsorship_status: "SPONSORED",
                ad_id: ad.id,
                notes: `Sponsorizzato con successo da automazione "${automation.name}"`
              });
            }
            await db.saveTimelineDecision(post.id, {
              source: automation.platform === "Facebook" ? "facebook" : "instagram",
              channel_id: automation.source_id,
              sponsorship_status: "SPONSORED",
              ad_id: ad.id,
              notes: `Sponsorizzato con successo da automazione "${automation.name}"`
            });
          } catch (syncErr) {
            console.warn("[ENGINE] Sync timeline decision error:", syncErr.message);
          }

          report.adsCreated++;
          report.createdAds.push({
            postId: post.id,
            adId: ad.id,
            adName,
            permalink: post.permalink
          });
        } catch (adError) {
          let friendlyError = adError.message || "Errore creazione inserzione";
          if (adError.subcode === 1443128 || friendlyError.includes("1443128") || friendlyError.toLowerCase().includes("link cta") || friendlyError.toLowerCase().includes("cta link")) {
            friendlyError = "Errore Meta (#1443128): La campagna richiede un URL di destinazione obbligatorio (CTA). Modifica il profilo e inserisci il link del sito web.";
          }
          console.error(`[ENGINE] Errore creazione inserzione per post ${post.id}:`, friendlyError);
          report.errorsCount++;
          report.errors.push({
            postId: post.id,
            error: friendlyError,
            meta: adError.meta || null
          });

          // Record as FAILED so we don't retry endlessly if the media isn't eligible
          // (skip recording if the failure was a transient Cloudflare subrequest limit)
          if (!/too many subrequests/i.test(friendlyError)) {
            await db.recordProcessedPost({
              automation_id: automation.id,
              platform: automation.platform,
              source_id: automation.source_id,
              source_name: automation.source_name || "",
              ad_account_id: targetAdAccountId,
              ad_account_name: customTarget?.ad_account_name || automation.ad_account_name || targetAdAccountId,
              post_id: post.id,
              post_permalink: post.permalink,
              post_message: post.message.slice(0, 200),
              status: "FAILED",
              error_message: friendlyError
            });
            if (processedPostIds) {
            processedPostIds.add(String(post.id));
            postKeys.forEach(k => processedPostIds.add(k));
          }
          }
        }
      }

      // If any ads were created and a rule is specified, apply rule
      if (automation.rule_id && createdAdIdsForRule.length > 0) {
        try {
          const ruleResult = await this.meta.applyRuleToCreatedAds(
            automation.ad_account_id,
            automation.rule_id,
            createdAdIdsForRule
          );
          if (ruleResult.applied && typeof db.updateProcessedPostsRuleApplied === "function") {
            await db.updateProcessedPostsRuleApplied(createdAdIdsForRule, true);
          }
          console.log(`[ENGINE] Regola applicata per ${createdAdIdsForRule.length} inserzioni:`, ruleResult.message);
        } catch (ruleError) {
          console.error(`[ENGINE] Errore aggiornamento regola Meta:`, ruleError.message);
          report.errors.push({
            type: "RULE_UPDATE_ERROR",
            error: ruleError.message
          });
        }
      }

      const status = report.errorsCount > 0 ? (report.adsCreated > 0 ? "WARNING" : "ERROR") : "SUCCESS";
      const message = `Post trovati: ${report.postsFound}, Inserzioni create: ${report.adsCreated}, Saltati: ${report.skippedCount}, Errori: ${report.errorsCount}`;

      await db.updateAutomationCheckResult(automation.id, status, message);
      await db.recordLog({
        automation_id: automation.id,
        automation_name: automation.name,
        trigger_type: triggerType,
        posts_found: report.postsFound,
        ads_created: report.adsCreated,
        errors_count: report.errorsCount,
        details: report
      });

      return report;
    } catch (globalError) {
      console.error(`[ENGINE] Errore esecuzione automazione "${automation.name}":`, globalError.message);
      await db.updateAutomationCheckResult(automation.id, "ERROR", globalError.message);
      await db.recordLog({
        automation_id: automation.id,
        automation_name: automation.name,
        trigger_type: triggerType,
        posts_found: 0,
        ads_created: 0,
        errors_count: 1,
        details: { error: globalError.message, meta: globalError.meta || null }
      });
      throw globalError;
    }
  }

  /**
   * Dry-Run Simulation: inspects recent posts for an automation (saved or draft) WITHOUT creating any Ads,
   * returning exact format classification (`PHOTO_CAROUSEL` vs `VIDEO_REEL`), anti-duplicate status, and target AdSet.
   */
  async previewSingleAutomation(automationInput) {
    const automation = typeof automationInput === "string"
      ? await db.getAutomation(automationInput)
      : automationInput;
    if (!automation) throw new Error("Automazione non trovata");

    let rawPosts = [];
    if (automation.platform === "Facebook") {
      const payload = await this.meta.getFacebookPosts(automation.source_id, 15);
      const list = Array.isArray(payload) ? payload : (payload?.data || []);
      rawPosts = list
        .filter(p => isStandardPostFormat(p))
        .map(p => ({
          id: p.id,
          message: p.message || p.attachments?.data?.[0]?.title || "",
          permalink: p.permalink_url || p.permalink || "",
          createdTime: p.created_time || p.createdTime,
          isReel: Boolean(p.isReel),
          attachments: p.attachments,
          attachmentType: p.attachmentType || p.attachments?.data?.[0]?.type || p.attachments?.data?.[0]?.media_type || ""
        }));
    } else {
      const payload = await this.meta.getInstagramMedia(automation.source_id, automation.page_id, 15);
      const list = Array.isArray(payload) ? payload : (payload?.data || []);
      rawPosts = list
        .filter(p => isStandardPostFormat(p))
        .map(p => ({
          id: p.id,
          message: normalizeContentText(p.caption ?? p.message ?? ""),
          permalink: p.permalink || "",
          createdTime: p.timestamp || p.createdTime,
          isReel: Boolean(p.isReel),
          mediaType: p.media_type || p.mediaType || "",
          mediaProductType: p.media_product_type || p.mediaProductType || ""
        }));
    }

    const rawStartTime = automation.start_time || automation.created_at;
    const startTimeMs = rawStartTime ? new Date(rawStartTime).getTime() : Date.now();
    const [processedPostIds, timelineDecisions] = await Promise.all([
      typeof db.getProcessedPostIds === "function" ? db.getProcessedPostIds({ onlySuccess: true }) : Promise.resolve(new Set()),
      db.getTimelineDecisions().catch(() => ({}))
    ]);

    const adsetAdsCache = new Map();
    const getCachedAdsForAdset = async (adsetId) => {
      if (!adsetId || typeof this.meta?.getAdsetAds !== "function") return [];
      if (adsetAdsCache.has(adsetId)) return adsetAdsCache.get(adsetId);
      try {
        const ads = await this.meta.getAdsetAds(adsetId);
        const list = Array.isArray(ads) ? ads : [];
        adsetAdsCache.set(adsetId, list);
        return list;
      } catch {
        adsetAdsCache.set(adsetId, []);
        return [];
      }
    };

    const items = [];
    for (const post of rawPosts) {
      const postTime = post.createdTime ? new Date(post.createdTime).getTime() : 0;
      const postKeys = extractCanonicalPostKeys(post);
      const isAlreadyInDb = processedPostIds.has(String(post.id)) || postKeys.some(k => processedPostIds.has(k));
      const timelineDecision = await this.findMatchingTimelineDecision(post, timelineDecisions, automation.platform);
      const route = this.resolveTargetRouteForPost(automation, post, timelineDecision?.custom_target || null);

      let liveDupAd = null;
      if (!isAlreadyInDb && route.allowed && route.adsetId) {
        const existingAds = await getCachedAdsForAdset(route.adsetId);
        const adName = this.formatAdName(automation.ad_name_pattern, {
          platform: automation.platform,
          sourceName: automation.source_name,
          postText: post.message,
          postId: post.id,
          postDate: post.createdTime,
          contentFormat: route.contentFormat
        });
        liveDupAd = this.findDuplicateAdInAdset(existingAds, post, adName);
      }

      let decision = "WILL_SPONSOR";
      let reason = `Verra sponsorizzato in ${route.campaignName || route.campaignId} -> ${route.adsetName || route.adsetId}`;

      if (isAlreadyInDb) {
        decision = "ALREADY_SPONSORED";
        reason = "Bloccato (anti-duplicato: gia sponsorizzato nel registro DB)";
      } else if (liveDupAd) {
        decision = "ALREADY_SPONSORED";
        reason = `Bloccato (anti-duplicato: gia presente nell'AdSet Meta come #${liveDupAd.id})`;
      } else if (!postTime || postTime < startTimeMs) {
        decision = "OLDER_THAN_START";
        reason = "Ignorato (pubblicato prima della data di inizio monitoraggio)";
      } else if (timelineDecision && timelineDecision.sponsorship_status === "EXCLUDED") {
        decision = "TIMELINE_EXCLUDED";
        reason = "Escluso manualmente nella Timeline Post";
      } else if (!route.allowed) {
        decision = "FORMAT_EXCLUDED";
        reason = route.skipReason;
      } else if (!this.matchesKeywords(post.message, automation.filter_keywords)) {
        decision = "KEYWORD_SKIPPED";
        reason = `Senza hashtag richiesto (${automation.filter_keywords})`;
      } else if (this.shouldExclude(post.message, automation.exclude_keywords)) {
        decision = "KEYWORD_EXCLUDED";
        reason = `Contiene parola esclusa (${automation.exclude_keywords})`;
      }

      const formatLabel = route.contentFormat === "VIDEO_REEL" ? "VIDEO / REEL" : "FOTO / CAROSELLO";
      const wouldSponsor = decision === "WILL_SPONSOR";

      items.push({
        id: post.id,
        postId: post.id,
        createdTime: post.createdTime,
        permalink: post.permalink,
        message: (post.message || "").slice(0, 140),
        contentFormat: route.contentFormat,
        postFormat: route.contentFormat,
        formatLabel,
        postFormatLabel: formatLabel,
        decision,
        willSponsor: wouldSponsor,
        wouldSponsor,
        reason,
        targetCampaignId: route.allowed ? route.campaignId : "",
        targetCampaignName: route.allowed ? (route.campaignName || route.campaignId) : "",
        targetAdsetId: route.allowed ? route.adsetId : "",
        targetAdsetName: route.allowed ? (route.adsetName || route.adsetId) : ""
      });
    }

    const wouldSponsorCount = items.filter(i => i.wouldSponsor).length;
    const alreadySponsoredCount = items.filter(i => i.decision === "ALREADY_SPONSORED").length;
    const skippedCount = items.length - wouldSponsorCount - alreadySponsoredCount;

    return {
      postsFetched: items.length,
      totalInspected: items.length,
      wouldSponsorCount,
      willSponsorCount: wouldSponsorCount,
      alreadySponsoredCount,
      skippedCount,
      items
    };
  }

  async runAllDueAutomations(triggerType = "CRON", forceAll = false) {
    if (this.isRunning) {
      return { skipped: true, reason: "Un ciclo di automazione e gia in corso" };
    }

    this.isRunning = true;
    try {
      const automations = await db.getAutomations();
      const activeAutomations = automations.filter(a => a.enabled);

      console.log(`[ENGINE] Controllo schedulato avviato (${triggerType}). Regole attive totali: ${activeAutomations.length}`);

      if (!activeAutomations.length) {
        if (triggerType === "CLOUDFLARE_CRON" || triggerType === "EXTERNAL_CRON" || triggerType === "DAILY_1800_SCHEDULER") {
          await db.recordLog({
            automation_id: "",
            automation_name: "Check Automatico Giornaliero",
            trigger_type: triggerType,
            posts_found: 0,
            ads_created: 0,
            errors_count: 0,
            details: { message: "Nessuna automazione attiva configurata al momento del check." }
          }).catch(() => {});
        }
        return {
          triggerType,
          executedCount: 0,
          totalActive: 0,
          results: []
        };
      }

      // Preload shared datasets ONCE for the entire cycle to eliminate N+1 PostgreSQL connections
      const isManualBatch = triggerType === "MANUAL" || triggerType === "MANUAL_RUN_ALL";
      const [processedPostIds, timelineDecisions, pubblieMappings] = await Promise.all([
        typeof db.getProcessedPostIds === "function" ? db.getProcessedPostIds({ onlySuccess: isManualBatch }) : Promise.resolve(null),
        db.getTimelineDecisions().catch(() => ({})),
        db.getPubblieMappings().catch(() => [])
      ]);

      const results = [];
      const now = Date.now();

      // Determine due automations and rotate order so oldest-checked / previously errored profiles (e.g. Cesena Sub) run FIRST
      const dueAutomations = [];
      for (const automation of activeAutomations) {
        const intervalMs = (automation.check_interval_hours || 12) * 3600 * 1000;
        const lastCheckTime = automation.last_checked_at ? new Date(automation.last_checked_at).getTime() : 0;
        const isDue = forceAll || (now - lastCheckTime >= intervalMs);
        if (isDue) {
          dueAutomations.push(automation);
        } else {
          const nextDueInMinutes = Math.round((intervalMs - (now - lastCheckTime)) / 60000);
          console.log(`[ENGINE] Automazione "${automation.name}" non ancora dovuta (prossimo controllo tra ~${nextDueInMinutes} min)`);
        }
      }

      dueAutomations.sort((a, b) => {
        const aErr = a.last_run_status === "ERROR" ? 0 : 1;
        const bErr = b.last_run_status === "ERROR" ? 0 : 1;
        if (aErr !== bErr) return aErr - bErr;
        const aTime = a.last_checked_at ? new Date(a.last_checked_at).getTime() : 0;
        const bTime = b.last_checked_at ? new Date(b.last_checked_at).getTime() : 0;
        return aTime - bTime;
      });

      // Batch-preload page tokens & feeds across all due automations in 1-2 Meta Graph Batch HTTP calls
      const preloadedFeeds =
        dueAutomations.length >= 2 && typeof this.meta.preloadForAutomations === "function"
          ? await this.meta.preloadForAutomations(dueAutomations).catch(() => new Map())
          : new Map();

      for (const automation of dueAutomations) {
        try {
          const report = await this.runSingleAutomation(automation.id, triggerType, forceAll, {
            automation,
            processedPostIds,
            timelineDecisions,
            pubblieMappings,
            preloadedFeeds
          });
          results.push(report);
        } catch (err) {
          results.push({
            automationId: automation.id,
            automationName: automation.name,
            error: err.message
          });
          if (/too many subrequests/i.test(err.message || "")) {
            console.warn("[ENGINE] Raggiunto limite subrequest Cloudflare: i restanti profili verranno processati con priorita al ciclo successivo.");
            break;
          }
        }
      }

      return {
        triggerType,
        executedCount: results.length,
        totalActive: activeAutomations.length,
        results
      };
    } finally {
      this.isRunning = false;
    }
  }

  startInternalScheduler() {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.lastDailyRunDateKey = null;

    // Verifica ogni 30 secondi se in Italia (Europe/Rome) sono scoccate le 18:00
    const CHECK_TICK_MS = 30 * 1000;
    this.schedulerTimer = setInterval(() => {
      const parts = getRomeDateParts(Date.now());
      const dateKey = `${parts.year}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
      if (parts.hour === 18 && parts.minute === 0 && this.lastDailyRunDateKey !== dateKey) {
        this.lastDailyRunDateKey = dateKey;
        this.runAllDueAutomations("DAILY_1800_SCHEDULER", true).catch(err => {
          console.error("[ENGINE] Errore nello scheduler giornaliero ore 18:00:", err.message);
        });
      }
    }, CHECK_TICK_MS);

    console.log("[ENGINE] Schedulatore giornaliero avviato (esecuzione automatica ogni giorno alle 18:00 ora italiana)");
  }

  stopInternalScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  async getNextCheckInfo() {
    try {
      const automations = await db.getAutomations();
      const active = automations.filter(a => a.enabled);
      const now = Date.now();
      const next1800Ms = getNextDaily1800RomeMs(now);
      const remainingMs = Math.max(0, next1800Ms - now);

      if (!active.length) {
        return {
          hasActive: false,
          isRunning: this.isRunning,
          nextDueMs: remainingMs,
          nextCheckDate: new Date(next1800Ms).toISOString(),
          scheduleLabel: "Ogni giorno alle 18:00",
          targetAutomation: null,
          activeCount: 0,
          totalCount: automations.length
        };
      }

      const firstAuto = active[0];
      return {
        hasActive: true,
        isRunning: this.isRunning,
        nextDueMs: remainingMs,
        nextCheckDate: new Date(next1800Ms).toISOString(),
        scheduleLabel: "Ogni giorno alle 18:00",
        targetAutomation: firstAuto ? {
          id: firstAuto.id,
          name: firstAuto.name,
          platform: firstAuto.platform
        } : null,
        activeCount: active.length,
        totalCount: automations.length
      };
    } catch (err) {
      console.warn("[ENGINE] Errore calcolo nextCheckInfo:", err.message);
      return {
        hasActive: false,
        isRunning: this.isRunning,
        error: err.message
      };
    }
  }
}

AutomationEngine.getRomeDateParts = getRomeDateParts;
AutomationEngine.getNextDaily1800RomeMs = getNextDaily1800RomeMs;

module.exports = AutomationEngine;
