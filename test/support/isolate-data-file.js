'use strict';

// Require this FIRST in any test file that loads src/. src/config.js reads
// TGV_DATA_FILE at require time, so without it a test would read, and on a
// missing file create, the live subscriptions.json.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

if (!process.env.TGV_DATA_FILE) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgv-monitor-test-'));
  process.env.TGV_DATA_FILE = path.join(dir, 'subscriptions.json');
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
}
