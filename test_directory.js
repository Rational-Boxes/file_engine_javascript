// Copyright (C) 2026 James Hickman
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Lesser General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Lesser General Public License for more details.
//
// You should have received a copy of the GNU Lesser General Public License
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

// Role lookups read membership from the directory, not the core's empty table.
// The rules are the HTTP bridge's. The live part runs against the dev directory
// (LDAP_URL, default ldap://localhost:1389) and compares with ldapsearch; it is
// skipped when that is unreachable.
'use strict';
const { execFileSync } = require('child_process');
const {
  FileEngineClient, Directory, effectiveRoles, groupForRole, isPersonDn, isReservedRole,
  ServiceUnavailableError,
} = require('./dist/fileengine_grpc_client');
const { escapeFilter, escapeRdn } = require('./dist/directory');

const LDAP_URL = process.env.LDAP_URL || 'ldap://localhost:1389';
const BIND_DN = process.env.LDAP_BIND_DN || 'cn=admin,dc=rationalboxes,dc=com';
const BIND_PW = process.env.LDAP_BIND_PW || 'admin';
const USER_BASE = 'ou=users,dc=rationalboxes,dc=com';
const TENANT_BASE = 'ou=tenants,dc=rationalboxes,dc=com';

let passed = 0, failed = 0;
function ok(c, m) { if (c) { passed++; console.log('  ✓', m); } else { failed++; console.log('  ✗', m); } }
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function ldapsearch(base, filter, attr) {
  try {
    const out = execFileSync('ldapsearch', ['-x', '-LLL', '-o', 'ldif-wrap=no', '-H', LDAP_URL,
      '-D', BIND_DN, '-w', BIND_PW, '-b', base, filter, attr], { encoding: 'utf8' });
    return [...out.matchAll(new RegExp(`^${attr}: (.+)$`, 'gm'))].map((m) => m[1]);
  } catch { return null; }
}
function expectedMembers(tenant, group) {
  const uids = new Set();
  for (const dn of ldapsearch(`ou=${tenant},${TENANT_BASE}`,
    `(&(objectClass=groupOfNames)(cn=${group}))`, 'member') || []) {
    if (isPersonDn(dn, USER_BASE, BIND_DN)) for (const u of ldapsearch(dn, '(objectClass=*)', 'uid') || []) uids.add(u);
  }
  return [...uids].sort();
}

async function main() {
  console.log('[rules]');
  ok(['system_admin', 'System_Admin', 'tenant_admin', 'erasure_admin', 'accountability_reader', ' SYSTEM_x ']
    .every(isReservedRole), 'reserved names');
  ok(!['users', 'administrators', 'erasure_admins', '', 'systems'].some(isReservedRole), 'ordinary names');
  ok(eq(effectiveRoles(['users', 'administrators', 'system_admin', 'tenant_admin', 'erasure_admins', 'users']),
    ['administrators', 'erasure_admin', 'erasure_admins', 'tenant_admin', 'users']), 'roles as sign-in gives them');
  ok(groupForRole('tenant_admin') === 'administrators' && groupForRole('Erasure_Admin') === 'erasure_admins'
    && groupForRole('system_admin') === '' && groupForRole('  Users ') === 'users', 'derived names list their groups');
  ok(isPersonDn('uid=a,ou=users,dc=rationalboxes,dc=com', USER_BASE, BIND_DN)
    && isPersonDn('UID=A,OU=Users,DC=rationalboxes,DC=com', USER_BASE, BIND_DN)
    && !isPersonDn(BIND_DN, USER_BASE, BIND_DN)
    && !isPersonDn('uid=svc,ou=services,dc=rationalboxes,dc=com', USER_BASE, BIND_DN)
    && !isPersonDn('uid=a,ou=xusers,dc=rationalboxes,dc=com', USER_BASE, BIND_DN)
    && !isPersonDn(USER_BASE, USER_BASE, BIND_DN), 'only people under the user base');
  ok(escapeFilter('a*(b)\\') === 'a\\2a\\28b\\29\\5c', 'filter values are escaped');
  ok(escapeRdn('a,b=c') === 'a\\,b\\=c' && escapeRdn('#x') === '\\#x', 'DN values are escaped');
  ok(Directory.fromEnv({}) === null, 'no endpoint, no directory');
  const fromEnv = Directory.fromEnv({ FILEENGINE_LDAP_ENDPOINT: 'ldap://x:389', FILEENGINE_LDAP_BIND_DN: 'cn=b',
    FILEENGINE_LDAP_TENANT_BASE: 'ou=t' });
  ok(fromEnv.endpoint === 'ldap://x:389' && fromEnv.bindDn === 'cn=b' && fromEnv.tenantBase === 'ou=t'
    && fromEnv.userBase === USER_BASE, 'configured from the shared environment');

  const fake = {
    rolesForUser: async (u, t) => [`${u}@${t}`],
    usersForRole: async (r, t, l) => ({ users: [`${r}@${t}:${l}`], truncated: false }),
    allRoles: async (t) => [t],
  };
  let c = new FileEngineClient({ serverAddress: 'localhost:1', tenant: 'acme', directory: fake });
  ok(eq(await c.getRolesForUser('bob'), ['bob@acme']) && eq(await c.getUsersForRole('users', 3), ['users@acme:3'])
    && eq(await c.getAllRoles(), ['acme']), 'the client reads roles from its directory');
  c.close();
  c = new FileEngineClient({ serverAddress: 'localhost:1', tenant: '', directory: fake });
  ok(eq(await c.getAllRoles(), ['default']), "'' is the default tenant");
  c.close();
  c = new FileEngineClient({ serverAddress: 'localhost:1', directory: false });
  ok(c.directory === null, 'directory:false keeps the core table');
  c.close();

  if (ldapsearch(TENANT_BASE, '(objectClass=*)', 'dn') === null) {
    console.log('[live] skipped: dev directory not reachable');
  } else {
    console.log('[live] against', LDAP_URL);
    const d = new Directory({ endpoint: LDAP_URL, bindDn: BIND_DN, bindPassword: BIND_PW,
      userBase: USER_BASE, tenantBase: TENANT_BASE });
    for (const t of ['default', 'filenginetest']) {
      const got = await d.usersForRole('users', t);
      const want = expectedMembers(t, 'users');
      ok(eq(got.users, want) && want.length > 0 && !got.truncated, `${t}: users = ${got.users.join(', ')}`);
    }
    ok(eq((await d.usersForRole('tenant_admin', 'default')).users, expectedMembers('default', 'administrators')),
      'tenant_admin lists administrators');
    ok(eq(await d.usersForRole('system_admin', 'default'), { users: [], truncated: false }), 'system_admin lists nobody');
    ok(eq(await d.usersForRole('nosuchrole', 'default'), { users: [], truncated: false }), 'unknown role lists nobody');
    ok(eq(await d.usersForRole('users', 'nosuchtenant'), { users: [], truncated: false }), 'unknown tenant lists nobody');
    const two = await d.usersForRole('users', 'default', 2);
    ok(two.users.length === 2 && two.truncated, 'limit cuts and says so');
    const admin = expectedMembers('default', 'administrators')[0];
    const roles = await d.rolesForUser(admin, 'default');
    ok(roles.includes('administrators') && roles.includes('tenant_admin')
      && !roles.some((r) => r.startsWith('system_')), `${admin}: ${roles.join(', ')}`);
    ok(eq(await d.rolesForUser('nobody-at-all', 'default'), []), 'unknown user has no roles');
    ok(eq(await d.rolesForUser('*', 'default'), []) && eq(await d.rolesForUser('x)(uid=*', 'default'), []),
      'filter injection finds nobody');
    ok((await d.rolesForUser('testuser@rationalboxes.com', 'default')).length > 0, 'found by email');
    const want = (ldapsearch(`ou=default,${TENANT_BASE}`, '(objectClass=groupOfNames)', 'cn') || [])
      .filter((n) => !isReservedRole(n)).sort();
    ok(eq(await d.allRoles('default'), want), `all roles: ${want.join(', ')}`);
    try {
      await new Directory({ endpoint: 'ldap://127.0.0.1:1', bindDn: BIND_DN, bindPassword: BIND_PW, timeoutMs: 2000 })
        .allRoles('default');
      ok(false, 'an unreachable directory raises');
    } catch (e) { ok(e instanceof ServiceUnavailableError, 'an unreachable directory raises'); }
  }
  console.log(`\n== directory: ${passed} passed, ${failed} failed ==`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
