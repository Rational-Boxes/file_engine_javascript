'use strict';
// Offline unit tests (node --test), against fake transports. Run after a build:
//   npm run build && node --test test/
//
// They close gaps the existing scripts left: test_streaming.js asserts the
// bounded-message requirement only as a live round-trip (a client that sent one
// 10 MiB message would pass it), errors.ts had no direct test, and the
// Directory's limit clamp / dangling-member / failure mapping were live-only.

const test = require('node:test');
const assert = require('node:assert');
const {
  FileEngineClient, MAX_WIRE_CHUNK, Directory,
  FileEngineError, ServerUnreachableError, ServiceUnavailableError, WriteUnavailableError,
  AuthenticationError, PermissionDeniedError, NotFoundError, AlreadyExistsError,
  InvalidRequestError, OperationError,
} = require('../dist/fileengine_grpc_client');
const { classifyServerError, checkResponse, raiseRpc } = require('../dist/errors');
const { escapeRdn } = require('../dist/directory');
const grpc = require('@grpc/grpc-js');

/** A strict expected failure: passes while the bug is present, FAILS once the
 *  product is fixed so the marker gets removed (vitest `it.fails` semantics). */
function expectedFailure(name, reason, fn) {
  test(`[expected failure] ${name}`, async () => {
    let failedAsExpected = false;
    try { await fn(); } catch (e) { failedAsExpected = e instanceof assert.AssertionError; if (!failedAsExpected) throw e; }
    assert.ok(failedAsExpected, `now PASSES — the product was fixed; remove the expected-failure marker. (${reason})`);
  });
}

function uploadClient() {
  const recorded = { messages: [], ended: false };
  const c = Object.create(FileEngineClient.prototype);
  c.client = {
    StreamFileUpload(_md, cb) {
      return {
        write(m) { recorded.messages.push(m); return true; },
        once() {},
        end() { recorded.ended = true; cb(null, recorded.reply || { success: true, error: '' }); },
        destroy() {},
      };
    },
  };
  c.auth = () => ({ user: 'u@x', roles: [], tenant: 'acme', claims: {} });
  c.serviceMetadata = () => undefined;
  return { c, recorded };
}

// ── putStream on the wire ─────────────────────────────────────────────────

test('one oversized buffer becomes bounded messages', async () => {
  const { c, recorded } = uploadClient();
  const big = Buffer.alloc(10 * 1024 * 1024 + 3, 0xa5);
  await c.putStream('f1', [big]);
  assert.ok(recorded.messages.length > 1);
  assert.ok(recorded.messages.every((m) => m.data.length <= MAX_WIRE_CHUNK));
  assert.ok(Buffer.concat(recorded.messages.map((m) => m.data)).equals(big));
});

test('only the first message names the target', async () => {
  const { c, recorded } = uploadClient();
  await c.putStream('f1', [Buffer.alloc(10, 1), Buffer.alloc(10, 2)], 4);
  assert.strictEqual(recorded.messages[0].uid, 'f1');
  assert.strictEqual(recorded.messages[0].auth.tenant, 'acme');
  assert.ok(recorded.messages.slice(1).every((m) => m.uid === undefined && m.auth === undefined));
  assert.deepStrictEqual(recorded.messages.map((m) => m.data.length), [4, 4, 2, 4, 4, 2]);
});

test('an empty source still sends the target, once', async () => {
  const { c, recorded } = uploadClient();
  await c.putStream('f1', [Buffer.alloc(0), null, '']);
  assert.strictEqual(recorded.messages.length, 1);
  assert.strictEqual(recorded.messages[0].uid, 'f1');
  assert.strictEqual(recorded.messages[0].data, undefined);
  assert.ok(recorded.ended);
});

test('a failed reply rejects with the typed error', async () => {
  const { c, recorded } = uploadClient();
  recorded.reply = { success: false, error: 'database is read-only' };
  await assert.rejects(() => c.putStream('f1', ['x']), (e) => e instanceof WriteUnavailableError);
});

// Formerly a pinned bug: Math.max(1, NaN) is NaN, so the version was written EMPTY.
test('a NaN or non-finite chunkSize is refused before anything is sent, never an empty version', async () => {
  for (const bad of [NaN, Infinity, -Infinity, '4096', null]) {
    const { c, recorded } = uploadClient();
    await assert.rejects(() => c.putStream('f1', [Buffer.from('important')], bad), InvalidRequestError, String(bad));
    assert.strictEqual(recorded.messages.length, 0, String(bad));
    assert.strictEqual(recorded.ended, false, String(bad));
  }
  const { c, recorded } = uploadClient();
  await c.putStream('f1', [Buffer.from('important')], 2.5);   // finite: floored to 2
  assert.ok(recorded.messages.every((m) => (m.data || Buffer.alloc(0)).length <= 2));
  assert.ok(Buffer.concat(recorded.messages.map((m) => m.data || Buffer.alloc(0))).equals(Buffer.from('important')));
});

// ── ACL effect coercion ───────────────────────────────────────────────────

function aclClient() {
  const recorded = { requests: [] };
  const c = Object.create(FileEngineClient.prototype);
  c.client = {
    GrantPermission(req, _md, cb) { recorded.requests.push(req); cb(null, { success: true }); },
    RevokePermission(req, _md, cb) { recorded.requests.push(req); cb(null, { success: true }); },
  };
  c.auth = () => ({ user: 'u', roles: [], tenant: 'acme', claims: {} });
  c.serviceMetadata = () => undefined;
  return { c, recorded };
}

test('deny / DENY / Deny grant a DENY; letters map to names', async () => {
  const { c, recorded } = aclClient();
  for (const e of ['deny', 'DENY', 'Deny']) await c.grantPermission('f', 'p', 'r', e);
  await c.grantPermission('f', 'p', 'W');
  await c.revokePermission('f', 'p', 'MANAGE_ACL', 'allow');
  assert.deepStrictEqual(recorded.requests.map((r) => [r.permission, r.effect]),
    [['READ', 'DENY'], ['READ', 'DENY'], ['READ', 'DENY'], ['WRITE', 'ALLOW'], ['MANAGE_ACL', 'ALLOW']]);
});

// Formerly a pinned bug: every value other than exactly 'DENY' became ALLOW.
test('an unrecognised effect is refused, not granted as ALLOW', async () => {
  const { c, recorded } = aclClient();
  for (const e of ['denied', 'dney', '', 'DENY!', 'block', 'no']) {
    await assert.rejects(() => c.grantPermission('f', 'p', 'r', e), InvalidRequestError, e);
    await assert.rejects(() => c.revokePermission('f', 'p', 'r', e), InvalidRequestError, e);
  }
  assert.strictEqual(recorded.requests.length, 0);
  await c.grantPermission('f', 'p', 'r', ' deny ');     // trimmed, case-insensitive
  await c.grantPermission('f', 'p', 'r', '\tAllow');
  assert.deepStrictEqual(recorded.requests.map((r) => r.effect), ['DENY', 'ALLOW']);
});

// ── errors.ts ─────────────────────────────────────────────────────────────

test('classifyServerError precedence and coverage', () => {
  const cases = [
    ['Database is READ-ONLY (failover)', WriteUnavailableError],
    ['primary readonly; permission denied', WriteUnavailableError],
    ['database unavailable', ServiceUnavailableError],
    ['Permission denied', PermissionDeniedError], ['not authorized', PermissionDeniedError],
    ['Forbidden', PermissionDeniedError], ['access denied', PermissionDeniedError],
    ['File not found', NotFoundError], ['does not exist', NotFoundError],
    ['no such entity', NotFoundError], ["doesn't exist", NotFoundError],
    ['already exists', AlreadyExistsError],
    ['No file data received', InvalidRequestError], ['invalid uid', InvalidRequestError],
    ['malformed', InvalidRequestError],
  ];
  for (const [msg, cls] of cases) assert.strictEqual(classifyServerError(msg), cls, msg);
  for (const msg of ['', 'E4711', 'boom', undefined, null]) assert.strictEqual(classifyServerError(msg), null);
});

test('checkResponse passes successes and throws the default class for unknown errors', () => {
  const ok = { success: true };
  assert.strictEqual(checkResponse(ok, 'op'), ok);
  assert.strictEqual(checkResponse({}, 'op').success, undefined);   // no success field: not a failure
  assert.throws(() => checkResponse({ success: false, error: 'E4711' }, 'get', 'u1', NotFoundError),
    (e) => e instanceof NotFoundError && e.operation === 'get' && e.uid === 'u1' && e.serverError === 'E4711');
  assert.throws(() => checkResponse({ success: false, error: '  ' }, 'put'),
    (e) => e instanceof OperationError && e.message.startsWith('put failed') && e.serverError === undefined);
});

test('raiseRpc maps gRPC status codes', () => {
  const map = [
    [grpc.status.UNAVAILABLE, ServerUnreachableError], [grpc.status.DEADLINE_EXCEEDED, ServerUnreachableError],
    [grpc.status.UNAUTHENTICATED, AuthenticationError], [grpc.status.PERMISSION_DENIED, PermissionDeniedError],
    [grpc.status.NOT_FOUND, NotFoundError], [grpc.status.ALREADY_EXISTS, AlreadyExistsError],
    [grpc.status.INVALID_ARGUMENT, InvalidRequestError], [grpc.status.RESOURCE_EXHAUSTED, InvalidRequestError],
    [grpc.status.INTERNAL, ServiceUnavailableError], [grpc.status.UNKNOWN, FileEngineError],
  ];
  for (const [code, cls] of map) {
    assert.throws(() => raiseRpc({ code, details: 'd', message: 'm' }, 'op', 'u'),
      (e) => e.constructor === cls && e.statusCode === code && e.message.includes('gRPC op failed: d'), String(code));
  }
});

test('transient flags and the class hierarchy', () => {
  for (const C of [ServerUnreachableError, ServiceUnavailableError, WriteUnavailableError]) {
    assert.strictEqual(new C('x').transient, true, C.name);
  }
  for (const C of [AuthenticationError, PermissionDeniedError, NotFoundError, AlreadyExistsError,
    InvalidRequestError, OperationError]) {
    const e = new C('x', { operation: 'op', uid: 'u', statusCode: 5 });
    assert.strictEqual(e.transient, false, C.name);
    assert.ok(e instanceof FileEngineError && e instanceof Error, C.name);
    assert.strictEqual(e.name, C.name);
    assert.strictEqual(e.message, 'x (op=op, uid=u, grpc=5)');
  }
  assert.ok(new WriteUnavailableError('x') instanceof ServiceUnavailableError);
});

// ── Directory against a fake ldapts client ────────────────────────────────

const UB = 'ou=users,dc=x';
function fakeFactory(opts = {}) {
  const log = { searches: [], binds: 0, unbinds: 0 };
  const groups = opts.groups || {
    users: [...Array(5).keys()].map((i) => `uid=p${i},${UB}`)
      .concat(['cn=admin,dc=x', 'uid=svc,ou=services,dc=x', `uid=gone,${UB}`]),
    administrators: [`uid=p0,${UB}`],
    system_admin: [`uid=p1,${UB}`],
  };
  const factory = () => ({
    async bind() { log.binds++; if (opts.bindFails) throw new Error('ECONNREFUSED'); },
    async unbind() { log.unbinds++; },
    async search(base, { filter }) {
      log.searches.push([base, filter]);
      if (opts.searchThrows) throw opts.searchThrows;
      if (base.startsWith('ou=acme,')) {
        const cn = /\(cn=([^)]*)\)/.exec(filter);
        const mem = /\(member=(.*)\)\)$/.exec(filter);
        if (cn) return { searchEntries: groups[cn[1]] ? [{ dn: `cn=${cn[1]}`, member: groups[cn[1]] }] : [] };
        if (mem) return { searchEntries: Object.keys(groups).filter((g) => groups[g].includes(mem[1])).map((g) => ({ dn: g, cn: g })) };
        return { searchEntries: Object.keys(groups).map((g) => ({ dn: g, cn: g })) };
      }
      if (base === UB) {
        const uid = /\(uid=([^)]*)\)/.exec(filter)[1];
        return { searchEntries: /^p\d+$/.test(uid) ? [{ dn: `uid=${uid},${UB}`, uid }] : [] };
      }
      if (base.includes('uid=gone')) { const e = new Error('no such object'); e.code = 32; throw e; }
      if (base.endsWith(UB)) return { searchEntries: [{ dn: base, UID: base.slice(4).split(',')[0] }] };
      const e = new Error('no such object'); e.name = 'NoSuchObjectError'; throw e;
    },
  });
  const d = new Directory({ endpoint: 'ldap://fake', bindDn: 'cn=admin,dc=x', bindPassword: 'pw',
    userBase: UB, tenantBase: 'ou=t,dc=x' }, factory);
  return { d, log };
}

test('members are people only, sorted; a dangling member is skipped', async () => {
  const { d, log } = fakeFactory();
  assert.deepStrictEqual(await d.usersForRole('users', 'acme'),
    { users: ['p0', 'p1', 'p2', 'p3', 'p4'], truncated: false });
  assert.strictEqual(log.unbinds, 1);
});

for (const [limit, len, trunc] of [[2, 2, true], [0, 5, false], [-7, 1, true], [1.9, 1, true], [NaN, 5, false], [6, 5, false]]) {
  test(`member limit ${limit} is clamped`, async () => {
    const { d } = fakeFactory();
    const got = await d.usersForRole('users', 'acme', limit);
    assert.deepStrictEqual([got.users.length, got.truncated], [len, trunc]);
  });
}

test('the member limit is capped at 1000', async () => {
  const big = [...Array(1005).keys()].map((i) => `uid=b${String(i).padStart(4, '0')},${UB}`);
  const { d } = fakeFactory({ groups: { big } });
  const got = await d.usersForRole('big', 'acme', 1e9);
  assert.deepStrictEqual([got.users.length, got.truncated], [1000, true]);
});

test('reserved and derived roles', async () => {
  const { d, log } = fakeFactory();
  assert.deepStrictEqual(await d.usersForRole('system_admin', 'acme'), { users: [], truncated: false });
  assert.strictEqual(log.searches.length, 0, 'a reserved role is answered without a search');
  assert.deepStrictEqual((await d.usersForRole('Tenant_Admin', 'acme')).users, ['p0']);
  assert.deepStrictEqual(await d.rolesForUser('p0', 'acme'), ['administrators', 'tenant_admin', 'users']);
  assert.deepStrictEqual(await d.rolesForUser('p1', 'acme'), ['users']);
  assert.deepStrictEqual(await d.allRoles('acme'), ['administrators', 'users']);
});

test('the sign-in name is escaped into the filter', async () => {
  const { d, log } = fakeFactory();
  assert.deepStrictEqual(await d.rolesForUser('p*)(uid=*', 'acme'), []);
  assert.ok(log.searches.some(([, f]) => f.includes('p\\2a\\29\\28uid=\\2a')), JSON.stringify(log.searches));
  assert.deepStrictEqual(await d.rolesForUser('   ', 'acme'), []);
});

test('a bind failure is ServiceUnavailable; other failures OperationError; NoSuchObject is empty', async () => {
  await assert.rejects(() => fakeFactory({ bindFails: true }).d.allRoles('acme'), ServiceUnavailableError);
  await assert.rejects(() => fakeFactory({ searchThrows: new Error('size limit') }).d.allRoles('acme'), OperationError);
  const nso = Object.assign(new Error('x'), { code: 32 });
  assert.deepStrictEqual(await fakeFactory({ searchThrows: nso }).d.allRoles('acme'), []);
  const { d, log } = fakeFactory({ searchThrows: new Error('boom') });
  await assert.rejects(() => d.usersForRole('users', 'acme'));
  assert.strictEqual(log.unbinds, 1, 'unbind runs on failure too');
});

test('escapeRdn of a single space round-trips', () => {
  assert.strictEqual(escapeRdn(' '), '\\ ');
  assert.strictEqual(escapeRdn('  '), '\\ \\ ');
  assert.strictEqual(escapeRdn(' a '), '\\ a\\ ');
  assert.strictEqual(escapeRdn('#'), '\\#');
});

test('exactly `limit` people plus a dangling member is not reported truncated', async () => {
  const { d } = fakeFactory();
  assert.deepStrictEqual(await d.usersForRole('users', 'acme', 5),
    { users: ['p0', 'p1', 'p2', 'p3', 'p4'], truncated: false });
});

test('an offset beyond Number.MAX_SAFE_INTEGER is an invalid request', async () => {
    const calls = [];
    const c = Object.create(FileEngineClient.prototype);
    c.client = { GetFile(req, _md, cb) { calls.push(req); cb(null, { success: true, data: Buffer.alloc(0) }); } };
    c.auth = () => ({ user: 'u', roles: [], tenant: 't', claims: {} });
    c.serviceMetadata = () => undefined;
    for (const offset of [2 ** 63, 2 ** 64, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(() => c.get('f', 0, { offset }), InvalidRequestError);
    }
    assert.strictEqual(calls.length, 0);
});

test('a bind DN under the user base is still not a person', () => {
  const { isPersonDn } = require('../dist/directory');
  const svc = `uid=svc,${UB}`;
  assert.strictEqual(isPersonDn(svc, UB, svc), false);
  assert.strictEqual(isPersonDn(svc.toUpperCase(), UB, ` ${svc} `), false);
  assert.strictEqual(isPersonDn(svc, UB, 'cn=other'), true);
});
