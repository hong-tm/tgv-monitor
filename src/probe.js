const { notifyUser } = require('./telegram');
const { fetchTickets, isPromoSoldOut } = require('./tgv-api');
const { getSubscriptions, persistSubscriptions, hasPendingSave } = require('./store');
const { escapeHtml, runWithConcurrency } = require('./util');
const { DEFAULT_AREA_CATEGORY, TGV_CONCURRENCY } = require('./config');

let probeRunning = false;
async function runProbeCycle() {
  if (probeRunning) {
    console.log('[Probe] 上一轮探测尚未结束，跳过本次触发');
    return;
  }
  probeRunning = true;
  try {
    const now = new Date().toLocaleTimeString('zh-CN', { timeZone: 'Asia/Kuala_Lumpur' });
    let dirty = false;

    // Iterate a copy: /del replaces the live array mid-cycle, and indexing the
    // new array with old positions would skip one sub and probe another twice.
    const snapshot = getSubscriptions().slice().reverse();
    // Coalesce identical (cinema, session, areaCategory) fetches within the same cycle.
    const inflightTickets = new Map();
    // Serialize Telegram sends within a cycle so simultaneous promo drops do not
    // burst into per-chat HTTP 429s while TGV ticket fetches still run in parallel.
    let notifyTail = null;
    const enqueueNotify = (fn) => {
      const next = notifyTail ? notifyTail.then(fn, fn) : fn();
      const tail = next.then(() => {}, () => {});
      notifyTail = tail;
      tail.then(() => {
        if (notifyTail === tail) notifyTail = null;
      });
      return next;
    };

    const probeSub = async (sub) => {
      if (!getSubscriptions().includes(sub)) return;

      try {
        const areaCategory = sub.areaCategory || DEFAULT_AREA_CATEGORY;
        const key = `${sub.cinemaId}|${sub.sessionId}|${areaCategory}`;
        let req = inflightTickets.get(key);
        if (!req) {
          req = fetchTickets(sub.cinemaId, sub.sessionId, areaCategory);
          inflightTickets.set(key, req);
        }
        const tickets = await req;
        // /del can replace the array while the fetch is in flight; skip entries that are gone
        if (!getSubscriptions().includes(sub)) return;
        sub.failCount = 0;

        // An empty list falls through: nothing is on sale, so delivered codes re-arm.
        let availableCodes = [];
        let matchedDescriptions = [];

        for (const t of tickets) {
          const code = String(t.ticketTypeCode);
          if (sub.targetCodes.includes(code)) {
            const quota = t.quantityAvailablePerOrder;
            const limitReached = isPromoSoldOut(t);

            if (quota > 0 && !limitReached) {
              availableCodes.push(code);
              // quantityAvailablePerOrder is the per-order cap, not remaining stock.
              matchedDescriptions.push(`🎫 <b>${escapeHtml(t.description)}</b> (RM${t.priceInCents / 100})`);
            }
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
        const armed = sub.alertedCodes.filter((c) => availableCodes.includes(c));
        if (armed.length !== sub.alertedCodes.length) {
          sub.alertedCodes = armed;
          dirty = true;
        }
        const fresh = availableCodes.filter(c => !sub.alertedCodes.includes(c));

        if (fresh.length > 0) {
          const alertMsg = `🎉 <b>TGV 放票通知！</b>\n\n` +
                           `电影: <b>《${escapeHtml(sub.movieTitle || '电影')}》</b>\n` +
                           `时间: <code>${escapeHtml(sub.showTime || '')}</code>\n` +
                           `影院: <b>${escapeHtml(sub.cinemaId)}</b> | 场次: <code>${escapeHtml(sub.sessionId)}</code>\n\n` +
                           matchedDescriptions.join('\n') + `\n\n` +
                           `⏰ 触发时间: <code>${escapeHtml(now)}</code>\n` +
                           `👉 立即前往 TGV 结账！`;
          const sent = await enqueueNotify(() => notifyUser(alertMsg, {
            inline_keyboard: [[{ text: '🔍 查看当前票况', callback_data: 'refresh_dashboard' }]]
          }));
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

      } catch (err) {
        // Same guard as the success path: a sub deleted while the fetch was in
        // flight must not earn strikes or a removal notice.
        if (!getSubscriptions().includes(sub)) return;
        // Network, timeout and HTTP failures pause the strike count: a TGV or
        // host outage must not remove subscriptions. Only TGV's explicit
        // dead-session answer counts.
        if (!err || !err.tgvRejected) {
          console.error(`[Probe] 探测暂停计数 (${sub.cinemaId}/${sub.sessionId}) failCount=${sub.failCount || 0}: ${err && err.message}`);
          return;
        }
        sub.failCount = (sub.failCount || 0) + 1;
        console.error(`[Probe] 探测失败 (${sub.cinemaId}/${sub.sessionId}) failCount=${sub.failCount}: ${err.message}`);
        if (sub.failCount >= 15) {
          const removed = await enqueueNotify(() => notifyUser(`⚠️ <b>场次自动失效提醒</b>\n电影《${escapeHtml(sub.movieTitle || sub.sessionId)}》场次已下线，已自动移出监控。`));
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
    };

    // Preserve synchronous completion on an empty list (no extra await microtask).
    if (snapshot.length > 0) {
      await runWithConcurrency(snapshot, TGV_CONCURRENCY, probeSub);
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
