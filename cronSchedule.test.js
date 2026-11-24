const test = require("node:test");
const assert = require("node:assert/strict");
const { getRomeDateParts, getNextDaily1800RomeMs, shouldRunCloudflareCron } = require("./cronSchedule");
const db = require("./db");
const AutomationEngine = require("./automationEngine");

test("shouldRunCloudflareCron: winter CET (UTC+1) runs at 17:00 UTC and skips 16:00 UTC", () => {
  // 2026-11-24 is in CET (UTC+1)
  const utc16 = Date.parse("2026-11-24T16:00:00.000Z"); // 17:00 Europe/Rome
  const utc17 = Date.parse("2026-11-24T17:00:00.000Z"); // 18:00 Europe/Rome

  const dec16 = shouldRunCloudflareCron({ cron: "0 16,17 * * *", scheduledTime: utc16 });
  assert.equal(dec16.shouldRun, false);
  assert.equal(dec16.rome.hour, 17);

  const dec17 = shouldRunCloudflareCron({ cron: "0 16,17 * * *", scheduledTime: utc17 });
  assert.equal(dec17.shouldRun, true);
  assert.equal(dec17.rome.hour, 18);
});

test("shouldRunCloudflareCron: summer CEST (UTC+2) runs at 16:00 UTC and skips 17:00 UTC", () => {
  // 2026-07-15 is in CEST (UTC+2)
  const utc16 = Date.parse("2026-07-15T16:00:00.000Z"); // 18:00 Europe/Rome
  const utc17 = Date.parse("2026-07-15T17:00:00.000Z"); // 19:00 Europe/Rome

  const dec16 = shouldRunCloudflareCron({ cron: "0 16,17 * * *", scheduledTime: utc16 });
  assert.equal(dec16.shouldRun, true);
  assert.equal(dec16.rome.hour, 18);

  const dec17 = shouldRunCloudflareCron({ cron: "0 16,17 * * *", scheduledTime: utc17 });
  assert.equal(dec17.shouldRun, false);
  assert.equal(dec17.rome.hour, 19);
});

test("shouldRunCloudflareCron: handles sub-second clock jitter before 18:00 without skipping", () => {
  // 200ms before 17:00:00 UTC in CET -> 17:59:59.800 Rome time, rounds cleanly to 18:00
  const jitterMs = Date.parse("2026-11-24T16:59:59.800Z");
  const dec = shouldRunCloudflareCron({ cron: "0 16,17 * * *", scheduledTime: jitterMs });
  assert.equal(dec.shouldRun, true);
  assert.equal(dec.rome.hour, 18);
});

test("shouldRunCloudflareCron: allows manual Cloudflare Dashboard test triggers at other hours", () => {
  const manualMs = Date.parse("2026-11-24T10:23:00.000Z"); // 11:23 Europe/Rome
  const dec = shouldRunCloudflareCron({ cron: "0 16,17 * * *", scheduledTime: manualMs });
  assert.equal(dec.shouldRun, true);
});

test("getNextDaily1800RomeMs computes next 18:00 Europe/Rome accurately", () => {
  // 2026-11-24 14:30 UTC = 15:30 Rome -> next check is today 17:00 UTC (18:00 Rome)
  const beforeMs = Date.parse("2026-11-24T14:30:00.000Z");
  const nextBefore = getNextDaily1800RomeMs(beforeMs);
  assert.equal(new Date(nextBefore).toISOString(), "2026-11-24T17:00:00.000Z");

  // 2026-11-24 17:05 UTC = 18:05 Rome -> next check is tomorrow 17:00 UTC (18:00 Rome)
  const afterMs = Date.parse("2026-11-24T17:05:00.000Z");
  const nextAfter = getNextDaily1800RomeMs(afterMs);
  assert.equal(new Date(nextAfter).toISOString(), "2026-11-25T17:00:00.000Z");
  assert.equal(getRomeDateParts(nextAfter).hour, 18);
});

test("AutomationEngine resets isRunning lock on failure and avoids N+1 DB lookups", async () => {
  const origGetAutomations = db.getAutomations;
  const origGetProcessedPostIds = db.getProcessedPostIds;
  const origIsPostProcessed = db.isPostProcessed;
  const origGetTimelineDecisions = db.getTimelineDecisions;
  const origGetTimelineDecision = db.getTimelineDecision;
  const origGetPubblieMappings = db.getPubblieMappings;
  const origUpdateCheck = db.updateAutomationCheckResult;
  const origRecordLog = db.recordLog;

  try {
    const mockMeta = {
      async getFacebookPosts() {
        return {
          data: [
            { id: "p_done", message: "Gia sponsorizzato", created_time: "2026-11-24T12:00:00Z" },
            { id: "p_excl", message: "Escluso dal flow", created_time: "2026-11-24T13:00:00Z" }
          ]
        };
      }
    };
    const engine = new AutomationEngine(mockMeta);

    // 1. Simulate transient DB error -> isRunning MUST reset to false
    db.getAutomations = async () => { throw new Error("Simulated transient PG error"); };
    await assert.rejects(() => engine.runAllDueAutomations("CLOUDFLARE_CRON", true), /Simulated transient PG error/);
    assert.equal(engine.isRunning, false);

    // 2. Simulate normal batch run -> verify zero N+1 DB calls
    let processedSetCalls = 0;
    let perPostProcessedCalls = 0;
    let timelineAllCalls = 0;
    let perPostTimelineCalls = 0;

    db.getAutomations = async () => [{
      id: "auto_1",
      name: "Test FB",
      enabled: true,
      platform: "Facebook",
      source_id: "12345",
      ad_account_id: "act_1",
      campaign_id: "camp_1",
      adset_id: "adset_1",
      start_time: "2026-11-20T00:00:00Z",
      filter_keywords: "",
      exclude_keywords: ""
    }];
    db.getProcessedPostIds = async () => {
      processedSetCalls++;
      return new Set(["p_done"]);
    };
    db.isPostProcessed = async () => {
      perPostProcessedCalls++;
      return false;
    };
    db.getTimelineDecisions = async () => {
      timelineAllCalls++;
      return {
        p_excl: { post_id: "p_excl", sponsorship_status: "EXCLUDED" }
      };
    };
    db.getTimelineDecision = async () => {
      perPostTimelineCalls++;
      return null;
    };
    db.getPubblieMappings = async () => [];
    db.updateAutomationCheckResult = async () => {};
    db.recordLog = async () => {};

    const res = await engine.runAllDueAutomations("CLOUDFLARE_CRON", true);
    assert.equal(engine.isRunning, false);
    assert.equal(res.executedCount, 1);
    assert.equal(res.results[0].postsFound, 2);
    assert.equal(res.results[0].skippedCount, 2);
    assert.equal(res.results[0].adsCreated, 0);
    assert.equal(processedSetCalls, 1);
    assert.equal(perPostProcessedCalls, 0);
    assert.equal(timelineAllCalls, 1);
    assert.equal(perPostTimelineCalls, 0);
  } finally {
    db.getAutomations = origGetAutomations;
    db.getProcessedPostIds = origGetProcessedPostIds;
    db.isPostProcessed = origIsPostProcessed;
    db.getTimelineDecisions = origGetTimelineDecisions;
    db.getTimelineDecision = origGetTimelineDecision;
    db.getPubblieMappings = origGetPubblieMappings;
    db.updateAutomationCheckResult = origUpdateCheck;
    db.recordLog = origRecordLog;
  }
});
