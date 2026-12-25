const KL_DATE_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kuala_Lumpur' });
const KL_TIME_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Kuala_Lumpur',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

function formatKlDate(date = new Date()) {
  return KL_DATE_FMT.format(date);
}

function formatKlTime(date = new Date()) {
  return KL_TIME_FMT.format(date);
}

const HTML_ESCAPE_TEST_RE = /[&<>]/;
const HTML_ESCAPE_REPLACE_RE = /[&<>]/g;

function replaceHtmlEntity(ch) {
  if (ch === '&') return '&amp;';
  return ch === '<' ? '&lt;' : '&gt;';
}

// HTML-escape dynamic content (TGV API data / user input) before it enters HTML messages, or Telegram returns 400 and drops the whole message
function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (!HTML_ESCAPE_TEST_RE.test(str)) return str;
  return str.replace(HTML_ESCAPE_REPLACE_RE, replaceHtmlEntity);
}

module.exports = {
  escapeHtml,
  formatKlDate,
  formatKlTime
};
