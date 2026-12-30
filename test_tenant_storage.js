/**
 * The tenant's own storage (F4) and the retired TriggerSync (F3), against a
 * fake transport. Mirrors python_interface/tests/test_tenant_storage.py.
 */
const assert = require('assert');
const { FileEngineClient, ServiceUnavailableError } = require('./dist/fileengine_grpc_client');

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed += 1; console.log(`  ok   ${name}`); })
    .catch((e) => { console.error(`  FAIL ${name}\n       ${e && e.message}`); process.exitCode = 1; });
}

function client(reply) {
  const recorded = { requests: [] };
  const c = Object.create(FileEngineClient.prototype);
  c.client = {
    GetTenantStorage(request, _md, cb) { recorded.requests.push(request); cb(null, reply); },
  };
  c.tenant = 'acme';
  c.auth = () => ({ user: 'admin@rationalboxes.com', tenant: 'acme', roles: [], claims: {} });
  c.serviceMetadata = () => undefined;
  return { c, recorded };
}

const reply = {
  success: true, error: '', measured_at: '1796000000',
  active: { bytes: '150', files: '2', versions: '3' },
  deleted: { bytes: '20', files: '1', versions: '1' },
  renditions: { bytes: '9', files: '4', versions: '4' },
};

(async () => {
  console.log('tenant storage');
  await test('asks for the caller\'s own tenant', async () => {
    const { c, recorded } = client(reply);
    await c.getTenantStorage();
    assert.strictEqual(recorded.requests[0].tenant, 'acme');
    assert.strictEqual(recorded.requests[0].auth.tenant, 'acme');
  });
  await test('returns the three classes as numbers', async () => {
    const { c } = client(reply);
    const got = await c.getTenantStorage();
    assert.deepStrictEqual(got.active, { bytes: 150, files: 2, versions: 3 });
    assert.strictEqual(got.deleted.bytes, 20);
    assert.strictEqual(got.renditions.files, 4);
    assert.strictEqual(got.measuredAt, 1796000000);
  });
  await test('a failed reply throws', async () => {
    const { c } = client({ success: false, error: 'database unavailable' });
    // Untyped, this passed on ANY rejection — a TypeError from a bug included.
    await assert.rejects(() => c.getTenantStorage(), (e) => e instanceof ServiceUnavailableError);
  });
  await test('triggerSync is gone', async () => {
    assert.strictEqual(typeof FileEngineClient.prototype.triggerSync, 'undefined');
  });
  console.log(`${passed} passed`);
})();
