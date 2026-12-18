// HTML-escape dynamic content (TGV API data / user input) before it enters HTML messages, or Telegram returns 400 and drops the whole message
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Run an async worker over `items` with at most `limit` in flight at once.
async function runWithConcurrency(items, limit, worker) {
  if (items.length === 0) return;
  const cap = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1;
  let cursor = 0;
  let aborted = false;
  let hasError = false;
  let firstErr;
  const workerCount = Math.min(cap, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (!aborted && cursor < items.length) {
      const idx = cursor++;
      try {
        await worker(items[idx], idx);
      } catch (err) {
        if (!hasError) {
          aborted = true;
          hasError = true;
          firstErr = err;
        }
        return;
      }
    }
  });
  await Promise.all(runners);
  if (hasError) throw firstErr;
}

module.exports = {
  escapeHtml,
  runWithConcurrency
};
