'use strict';
// Seeded, bounded fuzzing of the client's pure input handling (node --test).
// FUZZ_ITERATIONS / FUZZ_SEED: see test/_fuzz.js. Out-of-range values are mixed
// into every target.

const test = require('node:test');
const assert = require('node:assert');
const { ITERATIONS, rng, NUMBERS, STRINGS, WRONG_TYPES, randText, hostile, where } = require('./_fuzz');
const { FileEngineClient, InvalidRequestError } = require('../dist/fileengine_grpc_client');
const {
  escapeFilter, escapeRdn, effectiveRoles, groupForRole, isPersonDn, isReservedRole,
  normaliseRoleName, CORE_ONLY_ROLES,
} = require('../dist/directory');
const { classifyServerError } = require('../dist/errors');

// ── LDAP escaping ─────────────────────────────────────────────────────────

function unescapeFilter(s) {
  return s.replace(/\\([0-9a-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

test('fuzz: escapeFilter leaves no live special and round-trips', () => {
  const r = rng('escapeFilter');
  for (let i = 0; i < ITERATIONS; i++) {
    const v = r.random() < 0.85 ? hostile(r) : r.pick([...NUMBERS, ...WRONG_TYPES.filter((x) => typeof x !== 'symbol')]);
    const out = escapeFilter(v);
    const ctx = where(i, 'escapeFilter', v);
    assert.ok(!/[*()\0]/.test(out), ctx);
    assert.ok(!/\\(?![0-9a-f]{2})/.test(out), ctx);       // every backslash starts an escape
    assert.strictEqual(unescapeFilter(out), String(v), ctx);
  }
});

/** Parse an RFC 4514 attribute value back to its string, or throw if malformed. */
function parseRdnValue(s) {
  let out = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\') {
      const hex = s.slice(k + 1, k + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); k += 2; continue; }
      if (k + 1 >= s.length) throw new Error('dangling backslash');
      out += s[k + 1]; k += 1; continue;
    }
    if (',+"<>;'.includes(c) || c === '\0') throw new Error(`unescaped ${JSON.stringify(c)} at ${k}`);
    out += c;
  }
  if (s.endsWith(' ') && !s.endsWith('\\ ')) throw new Error('unescaped trailing space');
  return out;
}

test('fuzz: escapeRdn output parses back to the input', () => {
  const r = rng('escapeRdn');
  for (let i = 0; i < ITERATIONS; i++) {
    const v = r.random() < 0.05 ? r.pick([' ', '  ', '#', ' # ']) : hostile(r);
    const out = escapeRdn(v);
    const ctx = where(i, 'escapeRdn', v);
    assert.doesNotThrow(() => parseRdnValue(out), ctx);
    assert.strictEqual(parseRdnValue(out), v, ctx);
    assert.ok(!out.startsWith('#') && !out.startsWith(' '), ctx);
  }
});

// ── role rules vs an oracle ───────────────────────────────────────────────

test('fuzz: role rules', () => {
  const r = rng('roles');
  const reserved = ['system_admin', ' SYSTEM_x ', 'Tenant_Admin', 'erasure_admin', 'accountability_reader', 'system_'];
  for (let i = 0; i < ITERATIONS; i++) {
    const groups = Array.from({ length: r.int(0, 8) }, () => r.pick([...reserved, ...STRINGS.slice(0, 25),
      'users', 'administrators', 'ADMINISTRATORS', ' erasure_admins ', '', null, randText(r, 10)]));
    const out = effectiveRoles(groups);
    const ctx = where(i, 'effectiveRoles', groups);
    assert.deepStrictEqual(out, [...new Set(out)].sort(), ctx);
    assert.ok(out.every((x) => !isReservedRole(x) || x === 'tenant_admin' || x === 'erasure_admin'), ctx);
    assert.strictEqual(out.includes('tenant_admin'),
      groups.some((g) => g && normaliseRoleName(g) === 'administrators'), ctx);
    const role = r.pick([...reserved, ...STRINGS, 'tenant_admin', 'users', ' Users ']);
    const n = normaliseRoleName(role);
    assert.strictEqual(isReservedRole(role), n !== '' && (n.startsWith('system_') || CORE_ONLY_ROLES.has(n)), ctx);
    const g = groupForRole(role);
    assert.ok(g === '' || !isReservedRole(g), where(i, 'groupForRole', role));
  }
});

test('fuzz: isPersonDn is strictly under the user base and never the bind DN', () => {
  const r = rng('personDn');
  const base = 'ou=users,dc=x';
  const bind = 'cn=admin,dc=x';
  for (let i = 0; i < ITERATIONS; i++) {
    const dn = r.pick([`uid=${randText(r, 8)},${base}`, `uid=a,${base.toUpperCase()}`, base, `,${base}`,
      'uid=a,ou=xusers,dc=x', `uid=a,${base},dc=evil`, `uid=a,${base}\0`, bind, ` ${bind.toUpperCase()} `,
      '', null, undefined, `uid=../..,${base}`, 'x'.repeat(100000) + ',' + base, 'uid=a,ou=services,dc=x', hostile(r)]);
    const d = (dn || '').trim().toLowerCase();
    assert.strictEqual(isPersonDn(dn, base, bind), d !== '' && d !== bind && d.endsWith(',' + base), where(i, 'personDn', dn));
  }
  assert.strictEqual(isPersonDn(`uid=a,${base}`, '', bind), false);
});

test('fuzz: classifyServerError is total and a read-only failover always wins', () => {
  const r = rng('classify');
  const keys = ['read-only', 'readonly', 'unavailable', 'permission', 'not found', 'already exists', 'invalid'];
  for (let i = 0; i < ITERATIONS; i++) {
    const parts = Array.from({ length: r.int(0, 3) }, () => (r.random() < 0.5 ? r.pick(keys) : hostile(r)));
    const msg = r.random() < 0.05 ? r.pick([null, undefined, '']) : parts.join(' ');
    const got = classifyServerError(msg);
    const low = String(msg || '').toLowerCase();
    const ctx = where(i, 'classify', msg);
    if (low.includes('read-only') || low.includes('readonly')) assert.strictEqual(got && got.name, 'WriteUnavailableError', ctx);
    if (got === null) assert.ok(!keys.some((k) => low.includes(k)), ctx);
  }
});

// ── range validation and putStream ────────────────────────────────────────

function downloadClient() {
  const recorded = { requests: [] };
  const { EventEmitter } = require('events');
  const c = Object.create(FileEngineClient.prototype);
  c.client = {
    StreamFileDownload(req) {
      recorded.requests.push(req);
      const em = new EventEmitter();
      em.destroy = () => {};
      process.nextTick(() => { em.emit('data', { success: true, data: Buffer.from('x') }); em.emit('end'); });
      return em;
    },
    GetFile(req, _md, cb) { recorded.requests.push(req); cb(null, { success: true, data: Buffer.from('x') }); },
  };
  c.auth = () => ({ user: 'u', roles: [], tenant: 't', claims: {} });
  c.serviceMetadata = () => undefined;
  return { c, recorded };
}

test('fuzz: out-of-range offsets/lengths are refused before any RPC', async () => {
  const r = rng('range');
  const pool = [...NUMBERS, 0, 5, 1024, '5', null, undefined, [], {}, true];
  for (let i = 0; i < ITERATIONS; i++) {
    const offset = r.pick(pool);
    const length = r.pick(pool);
    const { c, recorded } = downloadClient();
    // null/undefined mean "the default" (`range.offset ?? 0`). Integers past
    // MAX_SAFE_INTEGER are refused: a Number there no longer names one int64.
    const valid = (v) => v == null || (Number.isSafeInteger(v) && v >= 0);
    const ctx = where(i, 'range', { offset: String(offset), length: String(length) });
    const run = r.pick([
      () => c.get('f', 0, { offset, length }),
      () => c.getRange('f', { offset, length }),
      async () => { for await (const _ of c.getStream('f', '', { offset, length })) { /* drain */ } },
    ]);
    if (valid(offset) && valid(length)) {
      await run();
      assert.strictEqual(recorded.requests.length, 1, ctx);
      assert.strictEqual(recorded.requests[0].offset, offset ?? 0, ctx);
      assert.strictEqual(recorded.requests[0].length, length ?? 0, ctx);
    } else {
      await assert.rejects(run, (e) => e instanceof InvalidRequestError, ctx);
      assert.strictEqual(recorded.requests.length, 0, ctx);
    }
  }
});

test('fuzz: putStream messages are bounded and reassemble exactly', async () => {
  const r = rng('putStream');
  for (let i = 0; i < ITERATIONS; i++) {
    const chunks = Array.from({ length: r.int(0, 6) }, () => {
      const k = r.random();
      if (k < 0.1) return null;
      if (k < 0.2) return Buffer.alloc(0);
      if (k < 0.35) return randText(r, 30);
      if (k < 0.45) return new Uint8Array(r.int(1, 50)).map(() => r.int(0, 255));
      return Buffer.from(Array.from({ length: r.pick([1, 7, 64, 3000]) }, () => r.int(0, 255)));
    });
    const size = r.pick([1, 2, 3, 7, 64, 4096, 0, -1, -(2 ** 53), 2 ** 53, 1.5, NaN, Infinity, -Infinity]);
    const messages = [];
    const c = Object.create(FileEngineClient.prototype);
    c.client = { StreamFileUpload: (_md, cb) => ({ write: (m) => { messages.push(m); return true; },
      once() {}, end: () => cb(null, { success: true }), destroy() {} }) };
    c.auth = () => ({ user: 'u', roles: [], tenant: 't', claims: {} });
    c.serviceMetadata = () => undefined;
    const useAsync = r.random() < 0.5;
    const source = useAsync ? (async function* () { yield* chunks; })() : chunks;
    if (!Number.isFinite(size)) {
      await assert.rejects(() => c.putStream('f1', source, size), InvalidRequestError, where(i, 'putStream', size));
      assert.strictEqual(messages.length, 0, where(i, 'putStream', size));
      continue;
    }
    await c.putStream('f1', source, size);
    const limit = Math.max(1, Math.floor(size));
    const expected = Buffer.concat(chunks.filter((x) => x != null).map((x) => Buffer.from(x)));
    const ctx = where(i, 'putStream', { sizes: chunks.map((x) => (x == null ? null : x.length)), size });
    assert.ok(messages.length >= 1, ctx);
    assert.strictEqual(messages[0].uid, 'f1', ctx);
    assert.ok(messages.slice(1).every((m) => m.uid === undefined), ctx);
    assert.ok(messages.every((m) => !m.data || m.data.length <= Math.ceil(limit)), ctx);
    assert.ok(Buffer.concat(messages.map((m) => m.data || Buffer.alloc(0))).equals(expected), ctx);
  }
});

test('fuzz: an ACL effect other than allow/deny is refused, never sent as ALLOW', async () => {
  const r = rng('effect');
  for (let i = 0; i < ITERATIONS; i++) {
    const sent = [];
    const c = Object.create(FileEngineClient.prototype);
    c.client = { GrantPermission(req, _md, cb) { sent.push(req); cb(null, { success: true }); } };
    c.auth = () => ({ user: 'u', roles: [], tenant: 't', claims: {} });
    c.serviceMetadata = () => undefined;
    const base = r.pick(['allow', 'deny', null]);
    const v = base === null ? hostile(r)
      : r.pick(['', ' ', '\t', '\n ']) + [...base].map((ch) => (r.random() < 0.5 ? ch.toUpperCase() : ch)).join('')
        + r.pick(['', ' ', '\t']);
    const key = String(v).trim().toUpperCase();
    const ctx = where(i, 'effect', v);
    if (key === 'ALLOW' || key === 'DENY') {
      await c.grantPermission('f', 'p', 'r', v);
      assert.strictEqual(sent[0].effect, key, ctx);
    } else {
      await assert.rejects(() => c.grantPermission('f', 'p', 'r', v), InvalidRequestError, ctx);
      assert.strictEqual(sent.length, 0, ctx);
    }
  }
});
