'use strict';

// Records real, read-only TGV boxoffice responses as sanitized JSON fixtures
// (npm run fixtures:record). The offline replay test serves these back, so the
// parser is exercised against what TGV really sends instead of hand-written
// stubs. Re-run when the live contract check reports drift.

const fs = require('fs');
const path = require('path');
const { walkLive } = require('./lib/tgv-walk');

const OUT_DIR = path.join(__dirname, '..', 'test', 'fixtures', 'recorded');

// Responses are public catalogue data, but strip anything session- or
// person-shaped on principle: the repo is public.
const SENSITIVE_KEY = /token|cookie|authorization|secret|password|email|phone|usersessionid/i;

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!SENSITIVE_KEY.test(k)) out[k] = sanitize(v);
    }
    return out;
  }
  return value;
}

(async () => {
  const { cinema, businessDate, roles } = await walkLive();
  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const [role, rec] of Object.entries(roles)) {
    const file = path.join(OUT_DIR, `${role}.json`);
    fs.writeFileSync(file, JSON.stringify(sanitize(rec), null, 2) + '\n');
    console.log(`wrote ${path.relative(process.cwd(), file)}`);
  }
  fs.writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify({ recordedAt: new Date().toISOString(), cinema, businessDate }, null, 2) + '\n');
})().catch((e) => {
  console.error(`record failed: ${e.message}`);
  process.exit(1);
});
