#!/usr/bin/env node
// A small, curated mutation harness.
//
// Each case: a source file, an exact text that must occur in it EXACTLY once,
// the mutant text, and the test commands expected to FAIL on the mutant. One
// mutant at a time is written into the working tree, the project is rebuilt
// (tsc -> dist/), the selected tests run, and the original bytes are ALWAYS
// restored (try/finally + exit/signal handlers) and dist/ rebuilt. Refuses to
// start if a target file has uncommitted changes.
//
//   node scripts/mutation.mjs            # all cases
//   node scripts/mutation.mjs J03 J07    # selected cases
//   node scripts/mutation.mjs --against "node test_range.js"   # judge against a fixed test set
//
// Exit: 0 all killed, 1 any survived, 2 setup error.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = ['npx', ['tsc']];

const UNIT = 'node --test test/unit.test.js';
const FUZZ = 'node --test test/fuzz.test.js';
const C = 'fileengine_grpc_client.ts';
const D = 'directory.ts';
const E = 'errors.ts';

const CASES = [
  { id: 'J01', file: C, desc: 'negative offset accepted',
    find: '  if (!Number.isSafeInteger(offset) || offset < 0) {', replace: '  if (!Number.isSafeInteger(offset)) {',
    tests: ['node test_range.js'] },
  { id: 'J02', file: C, desc: 'non-integer length accepted',
    find: '  if (!Number.isSafeInteger(length) || length < 0) {', replace: '  if (length < 0) {',
    tests: [FUZZ] },
  { id: 'J03', file: C, desc: 'putStream no longer splits oversized chunks',
    find: '              const piece = buf.subarray(off, Math.min(off + limit, buf.length));',
    replace: '              const piece = buf.subarray(off); off = buf.length;',
    tests: [UNIT] },
  { id: 'J04', file: C, desc: 'every upload message carries uid+auth',
    find: '                : { data: piece };', replace: '                : { uid, auth, data: piece };',
    tests: [UNIT] },
  { id: 'J05', file: C, desc: 'empty source sends no target',
    find: '          if (first) stream.write({ uid, auth });', replace: '',
    tests: [UNIT] },
  { id: 'J06', file: C, desc: "'deny' no longer case-insensitive",
    find: "  const key = String(e).trim().toUpperCase();",
    replace: "  const key = String(e);",
    tests: [UNIT] },
  { id: 'J07', file: C, desc: 'permission letters no longer case-insensitive',
    find: '  if (p.length === 1 && PERM_LETTERS[p.toLowerCase()]) return PERM_LETTERS[p.toLowerCase()];',
    replace: '  if (p.length === 1 && PERM_LETTERS[p]) return PERM_LETTERS[p];',
    tests: [UNIT] },
  { id: 'J08', file: E, desc: 'read-only failover classified as plain unavailable',
    find: "  if (low.includes('read-only') || low.includes('readonly')) return WriteUnavailableError;",
    replace: "  if (low.includes('read-only') || low.includes('readonly')) return ServiceUnavailableError;",
    tests: [UNIT, FUZZ] },
  { id: 'J09', file: E, desc: 'INTERNAL no longer maps to ServiceUnavailable',
    find: '  else if (code === grpc.status.INTERNAL) cls = ServiceUnavailableError;', replace: '',
    tests: [UNIT] },
  { id: 'J10', file: E, desc: 'unknown server error ignores defaultCls',
    find: '  const cls = classifyServerError(serverError) || defaultCls;',
    replace: '  const cls = classifyServerError(serverError) || (defaultCls && OperationError);',
    tests: [UNIT] },
  { id: 'J11', file: E, desc: 'transient flag dropped from ServerUnreachableError',
    find: 'export class ServerUnreachableError extends FileEngineError {\n  override readonly transient = true;',
    replace: 'export class ServerUnreachableError extends FileEngineError {\n  override readonly transient = false;',
    tests: [UNIT] },
  { id: 'J12', file: D, desc: "'*' not escaped in filter values",
    find: "return String(v).replace(/[\\\\*()\\0]/g,", replace: "return String(v).replace(/[\\\\()\\0]/g,",
    tests: ['node test_directory.js', FUZZ] },
  { id: 'J13', file: D, desc: 'leading # not escaped in RDN values',
    find: "  const lead = s.startsWith('#') || s.startsWith(' ');",
    replace: "  const lead = s.startsWith(' ');",
    tests: ['node test_directory.js', FUZZ] },
  { id: 'J14', file: D, desc: 'reserved prefix check dropped',
    find: "  return n !== '' && (n.startsWith(RESERVED_PREFIX) || CORE_ONLY_ROLES.has(n));",
    replace: "  return n !== '' && CORE_ONLY_ROLES.has(n);",
    tests: ['node test_directory.js'] },
  { id: 'J15', file: D, desc: 'bind DN accepted as a person',
    find: "  if (!d || !base || d === (bindDn || '').trim().toLowerCase()) return false;",
    replace: "  if (!d || !base || bindDn === '\\0') return false;",
    tests: [UNIT] },
  { id: 'J16', file: D, desc: 'member limit not clamped to >= 1',
    find: '    const cap = Math.max(1, Math.min(Math.floor(limit || DEFAULT_MEMBER_LIMIT), MAX_MEMBER_LIMIT));',
    replace: '    const cap = Math.min(Math.floor(limit || DEFAULT_MEMBER_LIMIT), MAX_MEMBER_LIMIT);',
    tests: [UNIT] },
  { id: 'J17', file: D, desc: 'member limit upper cap dropped',
    find: '    const cap = Math.max(1, Math.min(Math.floor(limit || DEFAULT_MEMBER_LIMIT), MAX_MEMBER_LIMIT));',
    replace: '    const cap = Math.max(1, Math.floor(limit || DEFAULT_MEMBER_LIMIT));',
    tests: [UNIT] },
  { id: 'J18', file: D, desc: 'dangling member aborts the listing',
    find: '          if (isNoSuchObject(e)) continue;   // a dangling member (deleted user)',
    replace: '          if (false) continue;',
    tests: [UNIT] },
  { id: 'J19', file: D, desc: 'bind failure reported as OperationError',
    find: '        throw new ServiceUnavailableError(`the directory is unreachable: ${(e as Error).message}`,',
    replace: '        throw new OperationError(`the directory is unreachable: ${(e as Error).message}`,',
    tests: [UNIT] },
  { id: 'J20', file: D, desc: 'administrators no longer gives tenant_admin',
    find: "  ['administrators', 'tenant_admin'], ['erasure_admins', 'erasure_admin'],",
    replace: "  ['erasure_admins', 'erasure_admin'],",
    tests: ['node test_directory.js'] },
  // fix/hardening-findings regressions
  { id: 'J21', file: C, desc: 'unknown effect string defaults to ALLOW again',
    find: "  if (key === 'DENY' || key === 'ALLOW') return key;",
    replace: "  if (key === 'DENY' || key === 'ALLOW') return key;\n  return 'ALLOW';",
    tests: [UNIT, FUZZ] },
  { id: 'J22', file: C, desc: 'NaN chunkSize accepted again (empty version)',
    find: "    if (typeof chunkSize !== 'number' || !Number.isFinite(chunkSize)) {",
    replace: "    if (typeof chunkSize !== 'number') {",
    tests: [UNIT, FUZZ] },
  { id: 'J23', file: C, desc: 'offset past MAX_SAFE_INTEGER accepted again',
    find: '  if (!Number.isSafeInteger(offset) || offset < 0) {',
    replace: '  if (!Number.isInteger(offset) || offset < 0) {',
    tests: [UNIT, FUZZ] },
  { id: 'J24', file: D, desc: "escapeRdn decides the trailing space after escaping the lead",
    find: "  if (trail) s = s.slice(0, -1) + '\\\\ ';\n  if (lead) s = '\\\\' + s;",
    replace: "  if (lead) s = '\\\\' + s;\n  if (trail || (s.endsWith(' ') && s.length > 1)) s = s.slice(0, -1) + '\\\\ ';",
    tests: [UNIT, FUZZ] },
  { id: 'J25', file: D, desc: 'truncated set before checking the next member resolves',
    find: "      for (const dn of dns) {\n        let found",
    replace: "      for (const dn of dns) {\n        if (uids.size >= cap) { truncated = true; break; }\n        let found",
    tests: [UNIT] },
];

const pending = new Map();
function restoreAll() {
  for (const [p, data] of pending) { writeFileSync(p, data); pending.delete(p); }
}
process.on('exit', restoreAll);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { restoreAll(); build(); process.exit(130); });

function build() {
  const r = spawnSync(BUILD[0], BUILD[1], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0;
}
function run(cmd) {
  const [bin, ...args] = cmd.split(' ');
  const r = spawnSync(bin, args, { cwd: ROOT, encoding: 'utf8', timeout: 300000,
    env: { ...process.env, FUZZ_ITERATIONS: process.env.FUZZ_ITERATIONS || '60' } });
  return r.status === 0;
}

let argv = process.argv.slice(2);
let against = null;
const k = argv.indexOf('--against');
if (k >= 0) { against = argv[k + 1].split(',').filter(Boolean); argv = argv.filter((_, i) => i !== k && i !== k + 1); }
const cases = CASES.filter((c) => !argv.length || argv.includes(c.id))
  .map((c) => (against ? { ...c, tests: against } : c));

for (const c of cases) {
  const p = join(ROOT, c.file);
  if (execFileSync('git', ['status', '--porcelain', '--', c.file], { cwd: ROOT, encoding: 'utf8' }).trim()) {
    console.error(`REFUSING: ${c.file} has uncommitted changes`); process.exit(2);
  }
  const n = readFileSync(p, 'utf8').split(c.find).length - 1;
  if (n !== 1) { console.error(`SETUP ERROR ${c.id}: find text occurs ${n} times in ${c.file}`); process.exit(2); }
}
if (!build()) { console.error('BASELINE build failed'); process.exit(2); }
for (const t of new Set(cases.flatMap((c) => c.tests))) {
  if (!run(t)) { console.error(`BASELINE FAILED: ${t}`); process.exit(2); }
}

const rows = [];
for (const c of cases) {
  const p = join(ROOT, c.file);
  const original = readFileSync(p);
  pending.set(p, original);
  let verdict;
  try {
    writeFileSync(p, original.toString('utf8').replace(c.find, () => c.replace));
    if (!build()) verdict = 'killed (build)';
    else verdict = c.tests.every(run) ? 'SURVIVED' : 'killed';
  } finally {
    writeFileSync(p, original);
    pending.delete(p);
  }
  rows.push([c.id, c.file, c.desc, c.tests.join(' + '), verdict]);
  console.log(`${c.id.padEnd(5)} ${verdict.padEnd(14)} ${c.desc}`);
}
build();   // dist/ back in step with the restored sources

console.log('\n| id | file | mutation | killing tests | result |\n|---|---|---|---|---|');
for (const r of rows) console.log(`| ${r.join(' | ')} |`);
const survived = rows.filter((r) => !r[4].startsWith('killed'));
console.log(`\n${rows.length - survived.length} killed, ${survived.length} survived`);
process.exit(survived.length ? 1 : 0);
