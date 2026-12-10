'use strict';

// Structural fingerprint of a JSON value (key names and value types, not
// values), plus a drift comparison. Used to check live TGV responses against
// the recorded fixtures. Drift = something the fixture has that live lost or
// changed type. Fields that only appear live are additive and ignored.

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function merge(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { types: [...new Set([...a.types, ...b.types])].sort() };
  if (a.keys || b.keys) {
    out.keys = {};
    out.optional = new Set([...(a.optional || []), ...(b.optional || [])]);
    for (const k of new Set([...Object.keys(a.keys || {}), ...Object.keys(b.keys || {})])) {
      if (!a.keys || !b.keys || !(k in a.keys) || !(k in b.keys)) out.optional.add(k);
      out.keys[k] = merge(a.keys?.[k], b.keys?.[k]);
    }
  }
  if (a.items || b.items) out.items = merge(a.items, b.items);
  return out;
}

function shapeOf(v) {
  const t = typeOf(v);
  if (t === 'array') {
    let items = null;
    for (const el of v) items = merge(items, shapeOf(el));
    return items ? { types: [t], items } : { types: [t] };
  }
  if (t === 'object') {
    const keys = {};
    for (const k of Object.keys(v)) keys[k] = shapeOf(v[k]);
    return { types: [t], keys, optional: new Set() };
  }
  return { types: [t] };
}

function drift(fixture, live, path = '$') {
  const out = [];
  // A null in the fixture carries no type information; anything live is fine.
  if (fixture.types.every((t) => t === 'null')) return out;
  for (const t of live.types) {
    if (!fixture.types.includes(t)) out.push(`${path}: type ${t} not in recorded ${fixture.types.join('|')}`);
  }
  if (out.length) return out;
  if (fixture.keys && live.keys) {
    for (const [k, sub] of Object.entries(fixture.keys)) {
      if (!(k in live.keys)) {
        if (!fixture.optional.has(k)) out.push(`${path}.${k}: missing from live response`);
        continue;
      }
      out.push(...drift(sub, live.keys[k], `${path}.${k}`));
    }
  }
  if (fixture.items && live.items) out.push(...drift(fixture.items, live.items, `${path}[]`));
  return out;
}

module.exports = { shapeOf, drift };
