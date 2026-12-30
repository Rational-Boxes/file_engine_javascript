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

// Role membership, read from the directory (LDAP).
//
// Membership lives in LDAP: a role is a groupOfNames at
// cn=<role>,ou=<tenant>,<tenant_base> whose `member` values are user DNs. The
// core never stores it (roles travel on each request), so the core's own role
// table is empty and asking the core who holds a role answers "nobody". The
// client's role lookups read here when a directory is configured; the LDAP
// dependency stays out of the core.
//
// The rules are the HTTP bridge's (http_bridge/include/tenant_role_policy.h)
// and the Python client's (fileengine/directory.py), so every door agrees:
//   * a role is per tenant: only ou=<tenant> is searched;
//   * reserved names (system_*, tenant_admin, erasure_admin,
//     accountability_reader) confer nothing as groups;
//   * administrators gives tenant_admin, erasure_admins gives erasure_admin,
//     and the members of a derived name are those of the group it comes from;
//   * a role's members are the people under the user base, never the bind-DN
//     placeholder a groupOfNames needs, nor a machine account.
//
// Needs the optional `ldapts` package, loaded only when a lookup is made.

import { OperationError, ServiceUnavailableError } from './errors';

export const RESERVED_PREFIX = 'system_';
export const CORE_ONLY_ROLES = new Set(['tenant_admin', 'erasure_admin', 'accountability_reader']);
/** Directory group -> the role it also gives. */
export const ROLE_ALIASES: ReadonlyArray<[string, string]> = [
  ['administrators', 'tenant_admin'], ['erasure_admins', 'erasure_admin'],
];
export const DEFAULT_MEMBER_LIMIT = 500;
export const MAX_MEMBER_LIMIT = 1000;

const DEFAULT_USER_BASE = 'ou=users,dc=rationalboxes,dc=com';
const DEFAULT_TENANT_BASE = 'ou=tenants,dc=rationalboxes,dc=com';

/** Lower case, inner whitespace collapsed, ends trimmed (how LDAP compares a cn). */
export function normaliseRoleName(name: string | null | undefined): string {
  return String(name ?? '').trim().split(/\s+/).filter(Boolean).join(' ').toLowerCase();
}

export function isReservedRole(name: string | null | undefined): boolean {
  const n = normaliseRoleName(name);
  return n !== '' && (n.startsWith(RESERVED_PREFIX) || CORE_ONLY_ROLES.has(n));
}

/** A user's roles from their group names: reserved names dropped, the derived
 *  roles added. Sorted, without duplicates. */
export function effectiveRoles(groups: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const g of groups) {
    if (!g || isReservedRole(g)) continue;
    out.add(g);
    for (const [group, role] of ROLE_ALIASES) if (normaliseRoleName(g) === group) out.add(role);
  }
  return [...out].sort();
}

/** The group whose members hold `role`, or '' when nobody can. */
export function groupForRole(role: string): string {
  const n = normaliseRoleName(role);
  for (const [group, derived] of ROLE_ALIASES) if (n === derived) return group;
  if (!n || isReservedRole(n)) return '';
  return n;
}

/** A member DN to list: strictly under the user base, and not the bind DN. */
export function isPersonDn(dn: string, userBase: string, bindDn: string): boolean {
  const d = (dn || '').trim().toLowerCase();
  const base = (userBase || '').trim().toLowerCase();
  if (!d || !base || d === (bindDn || '').trim().toLowerCase()) return false;
  return d.endsWith(',' + base);
}

/** RFC 4515 escaping of a value placed in a search filter. */
export function escapeFilter(v: string): string {
  return String(v).replace(/[\\*()\0]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

/** RFC 4514 escaping of an attribute value placed in a DN. */
export function escapeRdn(v: string): string {
  let s = String(v).replace(/[\\,+"<>;=]/g, (c) => '\\' + c).replace(/\0/g, '\\00');
  // Decide both ends on the unescaped value: escaping the lead first made a
  // lone ' ' look like it also had an unescaped trailing space.
  const lead = s.startsWith('#') || s.startsWith(' ');
  const trail = s.endsWith(' ') && s.length > 1;
  if (trail) s = s.slice(0, -1) + '\\ ';
  if (lead) s = '\\' + s;
  return s;
}

export interface DirectoryOptions {
  endpoint: string;
  bindDn?: string;
  bindPassword?: string;
  userBase?: string;
  tenantBase?: string;
  /** Per-operation and connect timeout, milliseconds. */
  timeoutMs?: number;
}

// The slice of ldapts this module uses.
interface LdapEntry { dn: string; [attr: string]: unknown }
interface LdapClient {
  bind(dn: string, password: string): Promise<void>;
  search(base: string, opts: { scope: 'base' | 'sub'; filter: string; attributes: string[] }):
    Promise<{ searchEntries: LdapEntry[] }>;
  unbind(): Promise<void>;
}
type ClientFactory = (url: string, timeoutMs: number) => LdapClient;

function values(entry: LdapEntry, attr: string): string[] {
  const key = Object.keys(entry).find((k) => k.toLowerCase() === attr.toLowerCase());
  const v = key ? entry[key] : undefined;
  if (v === undefined || v === null) return [];
  return (Array.isArray(v) ? v : [v]).map((x) => String(x));
}

function isNoSuchObject(e: unknown): boolean {
  const err = e as { name?: string; code?: number };
  return err?.name === 'NoSuchObjectError' || err?.code === 32;
}

function defaultFactory(url: string, timeoutMs: number): LdapClient {
  let mod: { Client: new (o: { url: string; timeout: number; connectTimeout: number }) => LdapClient };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('ldapts');
  } catch {
    throw new OperationError('role lookups need the ldapts package (npm install ldapts)',
      { operation: 'directory' });
  }
  return new mod.Client({ url, timeout: timeoutMs, connectTimeout: timeoutMs });
}

/** Read-only role lookups against the directory, as a service: one bind per
 *  call with the configured account; no user's password is involved. */
export class Directory {
  readonly endpoint: string;
  readonly bindDn: string;
  readonly userBase: string;
  readonly tenantBase: string;
  private readonly bindPassword: string;
  private readonly timeoutMs: number;
  private readonly factory: ClientFactory;

  constructor(opts: DirectoryOptions, factory: ClientFactory = defaultFactory) {
    if (!opts.endpoint) throw new Error('a directory endpoint is required');
    this.endpoint = opts.endpoint;
    this.bindDn = opts.bindDn ?? '';
    this.bindPassword = opts.bindPassword ?? '';
    this.userBase = opts.userBase || DEFAULT_USER_BASE;
    this.tenantBase = opts.tenantBase || DEFAULT_TENANT_BASE;
    this.timeoutMs = opts.timeoutMs ?? 10000;
    this.factory = factory;
  }

  /** The directory named by FILEENGINE_LDAP_ENDPOINT and friends, or null. */
  static fromEnv(env: { [k: string]: string | undefined } = process.env): Directory | null {
    const endpoint = (env.FILEENGINE_LDAP_ENDPOINT || '').trim();
    if (!endpoint) return null;
    return new Directory({
      endpoint,
      bindDn: env.FILEENGINE_LDAP_BIND_DN || '',
      bindPassword: env.FILEENGINE_LDAP_BIND_PASSWORD || '',
      userBase: env.FILEENGINE_LDAP_USER_BASE || DEFAULT_USER_BASE,
      tenantBase: env.FILEENGINE_LDAP_TENANT_BASE || DEFAULT_TENANT_BASE,
    });
  }

  private tenantDn(tenant: string): string {
    return `ou=${escapeRdn(tenant || 'default')},${this.tenantBase}`;
  }

  private async withClient<T>(operation: string, fn: (c: LdapClient) => Promise<T>, empty: T): Promise<T> {
    const c = this.factory(this.endpoint, this.timeoutMs);
    try {
      try {
        if (this.bindDn) await c.bind(this.bindDn, this.bindPassword);
      } catch (e) {
        throw new ServiceUnavailableError(`the directory is unreachable: ${(e as Error).message}`,
          { operation });
      }
      try {
        return await fn(c);
      } catch (e) {
        if (isNoSuchObject(e)) return empty;
        if (e instanceof OperationError || e instanceof ServiceUnavailableError) throw e;
        throw new OperationError(`directory lookup failed: ${(e as Error).message}`, { operation });
      }
    } finally {
      try { await c.unbind(); } catch { /* already closed */ }
    }
  }

  /** The roles `user` (a uid or an email) holds in `tenant`; [] when they are
   *  not a member there or do not exist. */
  async rolesForUser(user: string, tenant: string): Promise<string[]> {
    const ident = (user || '').trim();
    if (!ident) return [];
    return this.withClient('getRolesForUser', async (c) => {
      const q = escapeFilter(ident);
      const people = await c.search(this.userBase,
        { scope: 'sub', filter: `(|(uid=${q})(mail=${q}))`, attributes: ['uid'] });
      if (!people.searchEntries.length) return [];
      const dn = people.searchEntries[0].dn;
      const groups = await c.search(this.tenantDn(tenant), {
        scope: 'sub', filter: `(&(objectClass=groupOfNames)(member=${escapeFilter(dn)}))`,
        attributes: ['cn'],
      });
      return effectiveRoles(groups.searchEntries.flatMap((e) => values(e, 'cn')));
    }, []);
  }

  /** The uids of the people in `role` of `tenant` (sorted, at most `limit`,
   *  1..1000) and whether the list was cut short. */
  async usersForRole(role: string, tenant: string, limit = DEFAULT_MEMBER_LIMIT):
    Promise<{ users: string[]; truncated: boolean }> {
    const group = groupForRole(role);
    const none = { users: [] as string[], truncated: false };
    if (!group) return none;
    const cap = Math.max(1, Math.min(Math.floor(limit || DEFAULT_MEMBER_LIMIT), MAX_MEMBER_LIMIT));
    return this.withClient('getUsersForRole', async (c) => {
      const groups = await c.search(this.tenantDn(tenant), {
        scope: 'sub', filter: `(&(objectClass=groupOfNames)(cn=${escapeFilter(group)}))`,
        attributes: ['member'],
      });
      const dns: string[] = [];
      for (const g of groups.searchEntries) {
        for (const dn of values(g, 'member')) {
          if (!dns.includes(dn) && isPersonDn(dn, this.userBase, this.bindDn)) dns.push(dn);
        }
      }
      const uids = new Set<string>();
      let truncated = false;
      for (const dn of dns) {
        let found: { searchEntries: LdapEntry[] };
        try {
          found = await c.search(dn, { scope: 'base', filter: '(objectClass=*)', attributes: ['uid'] });
        } catch (e) {
          if (isNoSuchObject(e)) continue;   // a dangling member (deleted user)
          throw e;
        }
        const uid = found.searchEntries[0] ? values(found.searchEntries[0], 'uid')[0] : '';
        if (!uid || uids.has(uid)) continue;
        // Cut short only when a real person is left out, not a dangling member.
        if (uids.size >= cap) { truncated = true; break; }
        uids.add(uid);
      }
      return { users: [...uids].sort(), truncated };
    }, none);
  }

  /** Every role defined in `tenant`, reserved names left out. Sorted. */
  async allRoles(tenant: string): Promise<string[]> {
    return this.withClient('getAllRoles', async (c) => {
      const groups = await c.search(this.tenantDn(tenant),
        { scope: 'sub', filter: '(objectClass=groupOfNames)', attributes: ['cn'] });
      const names = new Set<string>();
      for (const g of groups.searchEntries) {
        for (const cn of values(g, 'cn')) if (cn && !isReservedRole(cn)) names.add(cn);
      }
      return [...names].sort().slice(0, MAX_MEMBER_LIMIT);
    }, []);
  }
}
