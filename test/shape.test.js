'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { shapeOf, drift } = require('../scripts/lib/shape.js');

const recorded = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'recorded', 'gettickets.sellable.json'), 'utf8')).response;

test('identical, additive and reordered responses show no drift', () => {
  const live = JSON.parse(JSON.stringify(recorded));
  live.results.tickets[0].brandNewField = 1;
  live.results.tickets.reverse();
  assert.deepEqual(drift(shapeOf(recorded), shapeOf(live)), []);
});

test('a dropped or retyped field the parser reads is reported with its path', () => {
  const live = JSON.parse(JSON.stringify(recorded));
  for (const t of live.results.tickets) {
    delete t.ticketTypeCode;
    t.priceInCents = String(t.priceInCents);
  }
  assert.deepEqual(drift(shapeOf(recorded), shapeOf(live)).sort(), [
    '$.results.tickets[].priceInCents: type string not in recorded number',
    '$.results.tickets[].ticketTypeCode: missing from live response'
  ]);
});

test('a moved container (results.tickets -> results.items) is drift', () => {
  const live = { success: true, error: null, results: { items: recorded.results.tickets } };
  assert.deepEqual(drift(shapeOf(recorded), shapeOf(live)), ['$.results.tickets: missing from live response']);
});
