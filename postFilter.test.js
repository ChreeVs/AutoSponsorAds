const test = require("node:test");
const assert = require("node:assert/strict");
const {
  detectMetaPlatform,
  isStandardPostFormat,
  findMatchingMetaPost,
  deduplicateTimelineItems
} = require("./postFilter");

test("detectMetaPlatform identifies only Facebook and Instagram (including *_business) and rejects external channels", () => {
  assert.equal(detectMetaPlatform("facebook", "Pagina Ufficiale"), "Facebook");
  assert.equal(detectMetaPlatform("facebook_business", "Sante Vassallo"), "Facebook");
  assert.equal(detectMetaPlatform("instagram-direct", "Profilo IG"), "Instagram");
  assert.equal(detectMetaPlatform("instagram_business", "Sante Vassallo"), "Instagram");
  assert.equal(detectMetaPlatform("tiktok", "Account TikTok"), null);
  assert.equal(detectMetaPlatform("linkedin", "Company Page"), null);
  assert.equal(detectMetaPlatform("google-business", "Scheda GMB"), null);
  assert.equal(detectMetaPlatform("youtube", "Canale YouTube"), null);
  assert.equal(detectMetaPlatform("meta", "TikTok Italia"), null);
});

test("isStandardPostFormat accepts Feed POSTs and Video/Reels while strictly rejecting ALL Photo & Video Stories, Shorts, and Live", () => {
  assert.equal(isStandardPostFormat({ id: "1", type: "POST", text: "Nuovo prodotto disponibile" }), true);
  assert.equal(isStandardPostFormat({ id: "2", media_product_type: "FEED", media_type: "IMAGE" }), true);
  // Video Stories and Photo Stories on Instagram Graph API -> strictly REJECTED
  assert.equal(isStandardPostFormat({ id: "3", media_product_type: "STORY", media_type: "IMAGE" }), false);
  assert.equal(isStandardPostFormat({ id: "3v", media_product_type: "STORY", media_type: "VIDEO" }), false);
  // Video Reels on Instagram & Facebook -> ACCEPTED
  assert.equal(isStandardPostFormat({ id: "4", media_product_type: "REELS", media_type: "VIDEO" }), true);
  assert.equal(isStandardPostFormat({ id: "5", postType: "STORY" }), false);
  assert.equal(isStandardPostFormat({ id: "6", format: "REEL" }), true);
  assert.equal(isStandardPostFormat({ id: "7", permalink: "https://www.instagram.com/reel/ABC123/" }), true);
  assert.equal(isStandardPostFormat({ id: "7fb", permalink_url: "https://www.facebook.com/reel/987654321/" }), true);
  assert.equal(isStandardPostFormat({ id: "8", permalink: "https://www.instagram.com/stories/user/123/" }), false);
  assert.equal(isStandardPostFormat({ id: "8fb", permalink_url: "https://www.facebook.com/stories/123456/" }), false);
  assert.equal(isStandardPostFormat({ id: "9", permalink: "https://www.instagram.com/p/ABC123/" }), true);
  // External CTA link containing /events/ on a standard post must NOT be rejected
  assert.equal(isStandardPostFormat({ id: "9ext", type: "POST", link: "https://www.santevassallo.it/events/corso-2026" }), true);
  assert.equal(
    isStandardPostFormat({
      id: "865867900231234_999",
      status_type: "shared_story",
      permalink_url: "https://www.facebook.com/story.php?story_fbid=999&id=865867900231234"
    }),
    true
  );

  // Pubblie video published as Stories on Facebook & Instagram (e.g. PAR daily video stories) -> strictly REJECTED
  assert.equal(
    isStandardPostFormat({
      id: "01a1ab51-044d-7774-a5eb-f52c6a6d0280",
      body: "Nissan Qashqai e-Power Acenta - noleggio a lungo termine",
      videoIds: ["vid_story_1"],
      accounts: [
        { provider: "facebook", accountName: "Pulzoni Antonelli Rent", isStory: true, isReel: false },
        { provider: "instagram", accountName: "Pulzoni Antonelli | NLT", isStory: true, isReel: false }
      ]
    }),
    false
  );

  // Pubblie video published as Reel on Sante Vassallo (isStory: false, isReel: true) -> ACCEPTED
  assert.equal(
    isStandardPostFormat({
      id: "sante-reel-01",
      body: "Nuovo video Sante Vassallo",
      videoIds: ["vid_reel_1"],
      accounts: [
        { provider: "facebook", accountName: "Sante Vassallo", isStory: false, isReel: true },
        { provider: "instagram", accountName: "Sante Vassallo", isStory: false, isReel: true }
      ]
    }),
    true
  );

  // Pubblie account with externalLink pointing to Instagram story -> strictly REJECTED
  assert.equal(
    isStandardPostFormat(
      { id: "01a1ab51", body: "Test story" },
      { provider: "instagram", isStory: false, externalLink: "https://www.instagram.com/stories/pulzoniantonellirent/4033056388968163961" }
    ),
    false
  );
});

test("findMatchingMetaPost matches published Facebook/Instagram posts by text, externalLink post ID, or scheduled timestamp proximity", () => {
  const fbPosts = [
    {
      id: "865867900231234_1817475883039213",
      message: "FIAT GRANDE PANDA - Grande Panda Benzina in promozione per tutti, anche senza un'auto da rottamare.",
      created_time: "2026-11-17T10:00:12+0000",
      permalink_url: "https://www.facebook.com/1662414255212044/posts/1817475883039213"
    },
    {
      id: "865867900231234_100",
      message: "Post precedente di ieri",
      created_time: "2026-11-16T09:00:00+0000"
    }
  ];

  // Match by Pubblie externalLink even when Facebook page vanity/delegate ID differs in URL
  const matchedByUrl = findMatchingMetaPost(fbPosts, {
    permalink: "https://www.facebook.com/1030530351733774/posts/1817475883039213",
    postText: ""
  });
  assert.equal(matchedByUrl?.id, "865867900231234_1817475883039213");

  // Match by normalized text (even with curly apostrophe vs straight apostrophe)
  const matchedByText = findMatchingMetaPost(fbPosts, {
    postText: "FIAT GRANDE PANDA\nGrande Panda Benzina in promozione per tutti, anche senza un’auto da rottamare."
  });
  assert.equal(matchedByText?.id, "865867900231234_1817475883039213");

  // Match by scheduled timestamp proximity (11:00 Europe/Rome = 10:00 UTC) even if text is empty
  const matchedByTime = findMatchingMetaPost(fbPosts, {
    postText: "",
    effectiveDate: "2026-11-17T10:00:00.000Z"
  });
  assert.equal(matchedByTime?.id, "865867900231234_1817475883039213");

  // Match Instagram Reel by /reel/<shortcode> permalink
  const igMedia = [
    {
      id: "18055599911122233",
      caption: "Reel motivazionale Sante Vassallo",
      media_type: "VIDEO",
      media_product_type: "REELS",
      permalink: "https://www.instagram.com/reel/DReelSante99/",
      timestamp: "2026-12-11T09:00:00+0000"
    }
  ];
  const matchedIgReel = findMatchingMetaPost(igMedia, {
    permalink: "https://www.instagram.com/reel/DReelSante99/?igsh=xyz",
    postText: ""
  });
  assert.equal(matchedIgReel?.id, "18055599911122233");
});

test("PubblieService.listProjectPosts resolves channels without provider, includes Posts & Reels, and strictly blocks Video Stories & unverified items", async () => {
  const PubblieService = require("./pubblieService");
  const pub = new PubblieService({ PUBBLIE_API_KEY: "test_mock_key_only" });

  const tomorrowIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const santeChannels = [
    { id: "ch_sante_fb", name: "Sante Vassallo", provider: "facebook_business", metaPlatform: "Facebook", isMetaCompatible: true },
    { id: "ch_sante_ig", name: "Sante Vassallo", provider: "instagram_business", metaPlatform: "Instagram", isMetaCompatible: true }
  ];

  // Offline mock: no network request is ever made
  pub.request = async (reqPath) => {
    if (reqPath.endsWith("/posts")) {
      return [
        // 1. Standard post where summary accounts omit `provider` (only channelId + accountName)
        {
          id: "post_std_1",
          status: "SCHEDULED",
          scheduleDate: tomorrowIso,
          accounts: [
            { channelId: "ch_sante_fb", accountName: "Sante Vassallo" },
            { channelId: "ch_sante_ig", accountName: "Sante Vassallo" }
          ]
        },
        // 2. Scheduled Video/Reel post using channelIds
        {
          id: "post_reel_2",
          status: "SCHEDULED",
          scheduledDate: tomorrowIso,
          channelIds: ["ch_sante_ig"],
          videoIds: ["v_reel_2"]
        },
        // 3. Scheduled Video Story (must be 100% blocked once detail is fetched, and NEVER leaked if unverified!)
        {
          id: "post_video_story_3",
          status: "SCHEDULED",
          scheduleDate: tomorrowIso,
          videoIds: ["v_story_3"],
          accounts: [
            { channelId: "ch_sante_fb", accountName: "Sante Vassallo" },
            { channelId: "ch_sante_ig", accountName: "Sante Vassallo" }
          ]
        }
      ];
    }

    if (reqPath.endsWith("/posts/post_std_1")) {
      return {
        id: "post_std_1",
        body: "Post standard programmato Sante",
        accounts: [
          { channelId: "ch_sante_fb", accountName: "Sante Vassallo", isStory: false, isReel: false },
          { channelId: "ch_sante_ig", accountName: "Sante Vassallo", isStory: false, isReel: false }
        ]
      };
    }

    if (reqPath.endsWith("/posts/post_reel_2")) {
      return {
        id: "post_reel_2",
        body: "Reel video programmato Sante",
        isReel: true,
        isStory: false,
        channelIds: ["ch_sante_ig"],
        accounts: []
      };
    }

    if (reqPath.endsWith("/posts/post_video_story_3")) {
      return {
        id: "post_video_story_3",
        body: "Video pubblicato come Storia 24h",
        accounts: [
          { channelId: "ch_sante_fb", accountName: "Sante Vassallo", isStory: true, isReel: false },
          { channelId: "ch_sante_ig", accountName: "Sante Vassallo", isStory: true, isReel: false }
        ]
      };
    }

    throw new Error(`Unexpected mock path: ${reqPath}`);
  };

  // Case A: If detailBudget is 0 (unverified), NO unverified post (especially Video Story) may leak!
  const zeroBudget = { remaining: 0, pendingCount: 0, dirty: false };
  const unverifiedRes = await pub.listProjectPosts("proj_sante", {
    projectChannels: santeChannels,
    detailBudget: zeroBudget
  });
  assert.equal(unverifiedRes.length, 0);
  assert.equal(zeroBudget.pendingCount, 3);

  // Case B: With detail budget available, standard Post AND Video/Reel appear, while Video Story is 100% excluded!
  const fullBudget = { remaining: 10, pendingCount: 0, dirty: false };
  const verifiedRes = await pub.listProjectPosts("proj_sante", {
    projectChannels: santeChannels,
    detailBudget: fullBudget
  });

  assert.equal(verifiedRes.length, 2);
  assert.deepEqual(verifiedRes.map(p => p.id).sort(), ["post_reel_2", "post_std_1"]);
  const reelNorm = verifiedRes.find(p => p.id === "post_reel_2");
  assert.equal(reelNorm?.isReel, true);
  assert.equal(reelNorm?.accounts?.[0]?.provider, "instagram");
  assert.equal(reelNorm?.accounts?.[0]?.postType, "REEL");
});

test("deduplicateTimelineItems removes duplicate posts and non-Meta items", () => {
  const input = [
    {
      id: "pub_100_fb",
      rawId: "100",
      projectId: "p1",
      platform: "Facebook",
      isMetaCompatible: true,
      postFormat: "POST",
      channelId: "ch_fb",
      effectiveDate: "2026-11-16T10:00:00.000Z",
      text: "Offerta lancio autunno"
    },
    {
      id: "pub_100_fb_dup",
      rawId: "100",
      projectId: "p1",
      platform: "Facebook",
      isMetaCompatible: true,
      postFormat: "POST",
      channelId: "ch_fb",
      effectiveDate: "2026-11-16T10:00:00.000Z",
      text: "Offerta lancio autunno"
    },
    {
      id: "pub_100_ig",
      rawId: "100",
      projectId: "p1",
      platform: "Instagram",
      isMetaCompatible: true,
      postFormat: "POST",
      channelId: "ch_ig",
      effectiveDate: "2026-11-16T10:00:00.000Z",
      text: "Offerta lancio autunno"
    },
    {
      id: "pub_100_tiktok",
      rawId: "100",
      projectId: "p1",
      platform: "TikTok",
      isMetaCompatible: false,
      postFormat: "POST",
      channelId: "ch_tt",
      effectiveDate: "2026-11-16T10:00:00.000Z",
      text: "Offerta lancio autunno"
    }
  ];

  const deduped = deduplicateTimelineItems(input);
  assert.equal(deduped.length, 2);
  assert.deepEqual(deduped.map(i => i.platform), ["Facebook", "Instagram"]);
});

test("AutomationEngine.getNextDaily1800RomeMs computes next 18:00 Europe/Rome across CET and CEST", () => {
  const AutomationEngine = require("./automationEngine");
  const winterMorningUtc = Date.parse("2026-11-17T10:00:00.000Z");
  assert.equal(
    new Date(AutomationEngine.getNextDaily1800RomeMs(winterMorningUtc)).toISOString(),
    "2026-11-17T17:00:00.000Z"
  );

  const winterEveningUtc = Date.parse("2026-11-17T17:30:00.000Z");
  assert.equal(
    new Date(AutomationEngine.getNextDaily1800RomeMs(winterEveningUtc)).toISOString(),
    "2026-11-18T17:00:00.000Z"
  );

  const summerMorningUtc = Date.parse("2026-07-15T10:00:00.000Z");
  assert.equal(
    new Date(AutomationEngine.getNextDaily1800RomeMs(summerMorningUtc)).toISOString(),
    "2026-07-15T16:00:00.000Z"
  );
});

test("DOM integrity: every static #id selector used in app.js exists in index.html", () => {
  const fs = require("fs");
  const path = require("path");
  const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const appJs = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");

  const htmlIds = new Set();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    htmlIds.add(m[1]);
  }
  for (const m of appJs.matchAll(/\bid="([^"]+)"/g)) {
    htmlIds.add(m[1]);
  }

  const missing = [];
  for (const m of appJs.matchAll(/\$\("#([a-zA-Z0-9_-]+)"\)/g)) {
    const id = m[1];
    if (!htmlIds.has(id)) missing.push(id);
  }
  assert.deepEqual(missing, [], `Missing DOM IDs in index.html: ${missing.join(", ")}`);
});

test("AutomationEngine platform-isolated timeline decisions, customTarget reset, and DB processed-post unlock", async () => {
  const AutomationEngine = require("./automationEngine");
  const db = require("./db");
  await db.initDb();

  const engine = new AutomationEngine({});
  const testCaption = "Menu degustazione speciale di Dicembre disponibile da stasera!";
  await db.saveTimelineDecision("pub_test999_fb", {
    sponsorship_status: "EXCLUDED",
    source: "facebook",
    post_text: testCaption
  });
  await db.saveTimelineDecision("pub_test999_ig", {
    sponsorship_status: "INCLUDED",
    source: "instagram",
    post_text: testCaption,
    custom_target: { ad_account_id: "act_1", campaign_id: "camp_1", adset_id: "adset_99" }
  });

  const allDecs = await db.getTimelineDecisions();
  const fbDec = await engine.findMatchingTimelineDecision({ message: testCaption }, allDecs, "Facebook");
  const igDec = await engine.findMatchingTimelineDecision({ message: testCaption }, allDecs, "Instagram");

  assert.equal(fbDec?.sponsorship_status, "EXCLUDED");
  assert.equal(fbDec?.custom_target, null);
  assert.equal(igDec?.sponsorship_status, "INCLUDED");
  assert.equal(igDec?.custom_target?.adset_id, "adset_99");

  await db.saveTimelineDecision("pub_test999_ig", {
    sponsorship_status: "INCLUDED",
    reset_custom_target: true
  });
  const igDecAfterReset = await db.getTimelineDecision("pub_test999_ig");
  assert.equal(igDecAfterReset?.custom_target, null);

  const testAutoId = "auto_unit_test_tmp";
  const savedAuto = await db.saveAutomation({
    id: testAutoId,
    name: "Test Profilo Guidato",
    platform: "Instagram",
    source_id: "ig_123",
    source_name: "@test",
    ad_account_id: "act_123",
    ad_account_name: "Account Test",
    campaign_id: "camp_123",
    campaign_name: "Campagna Test",
    adset_id: "adset_123",
    adset_name: "AdSet Test",
    check_interval_hours: 0.25,
    cta_link: "https://example.com",
    cta_type: "SHOP_NOW"
  });
  assert.equal(savedAuto.check_interval_hours, 0.25);
  assert.equal(savedAuto.ad_account_name, "Account Test");
  assert.equal(savedAuto.cta_link, "https://example.com");

  await db.saveTimelineDecision("post_unlock_test_1", {
    sponsorship_status: "SPONSORED",
    ad_id: "ad_unlock_99"
  });
  await db.recordProcessedPost({
    automation_id: testAutoId,
    platform: "Instagram",
    source_id: "ig_123",
    post_id: "post_unlock_test_1",
    ad_id: "ad_unlock_99",
    status: "SUCCESS"
  });
  assert.equal(await db.isPostProcessed("post_unlock_test_1"), true);

  await db.deleteProcessedPost("post_unlock_test_1");
  assert.equal(await db.isPostProcessed("post_unlock_test_1"), false);
  const unlockedDec = await db.getTimelineDecision("post_unlock_test_1");
  assert.equal(unlockedDec?.sponsorship_status, "INCLUDED");

  await db.deleteAutomation(testAutoId);
  await db.deleteTimelineDecision("pub_test999_fb");
  await db.deleteTimelineDecision("pub_test999_ig");
  await db.deleteTimelineDecision("post_unlock_test_1");
});
