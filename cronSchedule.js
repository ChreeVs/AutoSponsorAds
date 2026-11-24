function getRomeDateParts(utcMs = Date.now()) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Rome",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const parts = {};
  for (const p of formatter.formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  if (parts.hour === 24) parts.hour = 0;
  return parts;
}

function getNextDaily1800RomeMs(nowMs = Date.now()) {
  const parts = getRomeDateParts(nowMs);
  const romeAsUtcMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const offsetMs = romeAsUtcMs - Math.floor(nowMs / 1000) * 1000;
  const todayTargetRomeUtcMs = Date.UTC(parts.year, parts.month - 1, parts.day, 18, 0, 0);
  let targetUtcMs = todayTargetRomeUtcMs - offsetMs;

  if (targetUtcMs <= nowMs) {
    const tomorrowProbeMs = targetUtcMs + 24 * 3600 * 1000;
    const tomParts = getRomeDateParts(tomorrowProbeMs);
    const tomRomeAsUtcMs = Date.UTC(tomParts.year, tomParts.month - 1, tomParts.day, tomParts.hour, tomParts.minute, tomParts.second);
    const tomOffsetMs = tomRomeAsUtcMs - Math.floor(tomorrowProbeMs / 1000) * 1000;
    targetUtcMs = Date.UTC(tomParts.year, tomParts.month - 1, tomParts.day, 18, 0, 0) - tomOffsetMs;
  }

  return targetUtcMs;
}

/**
 * Decides whether a Cloudflare Workers Cron Trigger invocation should execute
 * the daily 18:00 Europe/Rome automation check.
 *
 * Uses event.scheduledTime (rounded to the nearest minute to prevent sub-second
 * clock jitter such as 16:59:59.900Z being misclassified as 17:59 Rome time).
 * For the DST-pair trigger "0 16,17 * * *":
 * - Runs at 18:00 Europe/Rome (16:00 UTC in CEST summer, 17:00 UTC in CET winter).
 * - Skips the off-DST twin trigger (17:00 Rome in winter, 19:00 Rome in summer).
 * - Allows manual "Trigger Cron" test invocations from Cloudflare Dashboard outside
 *   the 17:00 / 19:00 exact twin ticks.
 */
function shouldRunCloudflareCron(event, nowMs = Date.now()) {
  const rawRefMs = (event && event.scheduledTime !== undefined && event.scheduledTime !== null && Number.isFinite(Number(event.scheduledTime)))
    ? Number(event.scheduledTime)
    : nowMs;

  // Round to nearest minute so 16:59:59.800 UTC maps cleanly to 17:00 UTC (18:00 CET)
  const roundedMs = Math.round(rawRefMs / 60000) * 60000;
  const rome = getRomeDateParts(roundedMs);

  if (event && event.cron === "0 16,17 * * *") {
    if (rome.hour === 18) {
      return {
        shouldRun: true,
        rome,
        reason: `Orario programmato raggiunto (${String(rome.hour).padStart(2, "0")}:${String(rome.minute).padStart(2, "0")} Europe/Rome)`
      };
    }

    // Twin DST tick: 16:00 UTC in winter = 17:00 Rome, 17:00 UTC in summer = 19:00 Rome
    if ((rome.hour === 17 || rome.hour === 19) && rome.minute <= 2) {
      return {
        shouldRun: false,
        rome,
        reason: `Trigger gemello ora solare/legale ignorato (${String(rome.hour).padStart(2, "0")}:${String(rome.minute).padStart(2, "0")} Europe/Rome, esecuzione fissata alle 18:00)`
      };
    }

    return {
      shouldRun: true,
      rome,
      reason: `Esecuzione manuale/test Cloudflare Cron (${String(rome.hour).padStart(2, "0")}:${String(rome.minute).padStart(2, "0")} Europe/Rome)`
    };
  }

  return {
    shouldRun: true,
    rome,
    reason: `Trigger cron diretto (${String(rome.hour).padStart(2, "0")}:${String(rome.minute).padStart(2, "0")} Europe/Rome)`
  };
}

module.exports = {
  getRomeDateParts,
  getNextDaily1800RomeMs,
  shouldRunCloudflareCron
};
