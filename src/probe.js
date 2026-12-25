const { notifyUser } = require('./telegram');
const { fetchTickets, isPromoSoldOut } = require('./tgv-api');
const { getSubscriptions, persistSubscriptions, hasPendingSave } = require('./store');
const { escapeHtml, formatKlTime } = require('./util');

const PROBE_CONCURRENCY = 6;

let probeRunning = false;
async function runProbeCycle() {
  if (probeRunning) {
    console.log('[Probe] 上一轮探测尚未结束，跳过本次触发');
    return;
  }
  probeRunning = true;
  try {
    const cycleTime = new Date();
    let dirty = false;

    // Iterate a copy: /del replaces the live array mid-cycle, and indexing the
    // new array with old positions would skip one sub and probe another twice.
    const snapshot = getSubscriptions().slice().reverse();
    const fetched = new Array(snapshot.length);

    // Phase 1: bounded concurrent ticket fetches. Skipping the await when
    // snapshot is empty keeps empty cycles synchronous (reentrancy contract).
    if (snapshot.length > 0) {
      let nextIdx = 0;
      const runWorker = async () => {
        while (nextIdx < snapshot.length) {
          const idx = nextIdx++;
          const sub = snapshot[idx];
          if (!getSubscriptions().includes(sub)) continue;
          try {
            const tickets = await fetchTickets(sub.cinemaId, sub.sessionId, sub.areaCategory);
            fetched[idx] = { ok: true, tickets };
          } catch (err) {
            fetched[idx] = { ok: false, err };
          }
        }
      };
      const workerCount = Math.min(PROBE_CONCURRENCY, snapshot.length);
      const workers = [];
      for (let w = 0; w < workerCount; w++) workers.push(runWorker());
      await Promise.all(workers);
    }

    // Phase 2: sequential processing in exact snapshot order so Telegram sends
    // never burst into 429s and mid-cycle /del checks stay deterministic.
    for (let i = 0; i < snapshot.length; i++) {
      const result = fetched[i];
      if (!result) continue;
      const sub = snapshot[i];
      // /del can replace the array while fetches or earlier sends are in flight;
      // skip entries that are gone so they neither alert nor earn strikes.
      if (!getSubscriptions().includes(sub)) continue;

      if (result.ok) {
        const tickets = result.tickets;
        sub.failCount = 0;

        // An empty list falls through: nothing is on sale, so delivered codes re-arm.
        const availableCodes = [];
        const availableTickets = [];
        const targetSet = new Set(sub.targetCodes);

        for (const t of tickets) {
          const code = String(t.ticketTypeCode);
          if (targetSet.has(code) && t.quantityAvailablePerOrder > 0 && !isPromoSoldOut(t)) {
            availableCodes.push(code);
            availableTickets.push(t);
          }
        }

        // Per-code alert state: a boolean flag shared by all codes both re-announced
        // the old code and suppressed the new one (Greptile P1). alertedCodes tracks
        // which codes have had their delivery; sub.alerted stays as the /list badge.
        if (!Array.isArray(sub.alertedCodes)) {
          // Legacy on-disk shape (alerted: true, no alertedCodes). The old flag only
          // ever meant "the codes on sale at the time were delivered" — mark exactly
          // those, so a not-yet-opened code still alerts when it opens.
          sub.alertedCodes = sub.alerted ? availableCodes.slice() : [];
        }
        // Re-arm per code: a delivered code that is no longer on sale must alert
        // again when it reopens, even while a sibling code is still on sale.
        const availableSet = new Set(availableCodes);
        const armed = sub.alertedCodes.filter((c) => availableSet.has(c));
        if (armed.length !== sub.alertedCodes.length) {
          sub.alertedCodes = armed;
          dirty = true;
        }
        const alertedSet = new Set(sub.alertedCodes);
        const fresh = availableCodes.filter((c) => !alertedSet.has(c));

        if (fresh.length > 0) {
          const now = formatKlTime(cycleTime);
          // quantityAvailablePerOrder is the per-order cap, not remaining stock.
          const matchedDescriptions = availableTickets.map(
            (t) => `🎫 <b>${escapeHtml(t.description)}</b> (RM${t.priceInCents / 100})`
          );
          const alertMsg = `🎉 <b>TGV 放票通知！</b>\n\n` +
                           `电影: <b>《${escapeHtml(sub.movieTitle || '电影')}》</b>\n` +
                           `时间: <code>${escapeHtml(sub.showTime || '')}</code>\n` +
                           `影院: <b>${escapeHtml(sub.cinemaId)}</b> | 场次: <code>${escapeHtml(sub.sessionId)}</code>\n\n` +
                           matchedDescriptions.join('\n') + `\n\n` +
                           `⏰ 触发时间: <code>${escapeHtml(now)}</code>\n` +
                           `👉 立即前往 TGV 结账！`;
          const sent = await notifyUser(alertMsg, {
            inline_keyboard: [[{ text: '🔍 查看当前票况', callback_data: 'refresh_dashboard' }]]
          });
          // Mark delivered only on success; a failed send (502/429/timeout) retries next cycle
          if (sent && sent.ok) {
            sub.alertedCodes.push(...fresh);
            sub.alerted = true;
            dirty = true;
          }
        } else if (availableCodes.length === 0 && sub.alerted) {
          // Nothing on sale any more: reset the /list badge.
          sub.alerted = false;
          dirty = true;
        }
      } else {
        const err = result.err;
        // Network, timeout and HTTP failures pause the strike count: a TGV or
        // host outage must not remove subscriptions. Only TGV's explicit
        // dead-session answer counts.
        if (!err || !err.tgvRejected) {
          console.error(`[Probe] 探测暂停计数 (${sub.cinemaId}/${sub.sessionId}) failCount=${sub.failCount || 0}: ${err && err.message}`);
          continue;
        }
        sub.failCount = (sub.failCount || 0) + 1;
        console.error(`[Probe] 探测失败 (${sub.cinemaId}/${sub.sessionId}) failCount=${sub.failCount}: ${err.message}`);
        if (sub.failCount >= 15) {
          const removed = await notifyUser(`⚠️ <b>场次自动失效提醒</b>\n电影《${escapeHtml(sub.movieTitle || sub.sessionId)}》场次已下线，已自动移出监控。`);
          // Remove only once the notice landed; a failed send retries next cycle.
          // Recompute the index after the await: /del can shift the array mid-notice.
          if (removed && removed.ok) {
            const idx = getSubscriptions().indexOf(sub);
            if (idx !== -1) {
              getSubscriptions().splice(idx, 1);
              dirty = true;
            }
          }
        }
      }
    }

    // Also retries a save that failed earlier (here or in a handler): without
    // the pending check a clean cycle would never write the in-memory state.
    if (dirty || hasPendingSave()) persistSubscriptions();
  } finally {
    probeRunning = false;
  }
}

module.exports = {
  probeRunning,
  runProbeCycle
};
