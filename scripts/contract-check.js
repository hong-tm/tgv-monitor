'use strict';

// Compares the shape (keys and types) of live TGV responses with the recorded
// fixtures. The live smoke asserts what the bot reads today; this catches a
// field the fixtures have that TGV dropped or retyped before a parser trips on
// it. Exit 0 = no drift, 1 = drift or request failure. Read-only.

const fs = require('fs');
const path = require('path');
const { walkLive } = require('./lib/tgv-walk');
const { shapeOf, drift } = require('./lib/shape');

const FIXTURES = path.join(__dirname, '..', 'test', 'fixtures', 'recorded');
const RETRY_DELAY_MS = 30000;

async function main() {
  const { roles } = await walkLive();
  const problems = [];
  for (const [role, live] of Object.entries(roles)) {
    const recorded = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${role}.json`), 'utf8'));
    const found = drift(shapeOf(recorded.response), shapeOf(live.response));
    console.log(`${found.length ? 'DRIFT' : 'ok   '} ${role}`);
    for (const f of found) problems.push(`${role} ${f}`);
  }
  if (problems.length) throw new Error(`live responses drifted from the recorded fixtures:\n  ${problems.join('\n  ')}`);
  console.log('contract check: PASS');
}

(async () => {
  try {
    await main();
  } catch (first) {
    console.error(`attempt 1 failed: ${first.message}; retrying in ${RETRY_DELAY_MS / 1000}s`);
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    try {
      await main();
    } catch (e) {
      console.error(`FAIL ${e.message}`);
      process.exit(1);
    }
  }
})();
