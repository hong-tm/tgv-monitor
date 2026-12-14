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
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

module.exports = {
  escapeHtml,
  runWithConcurrency
};
