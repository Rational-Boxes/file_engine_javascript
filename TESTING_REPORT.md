# Testing report: test/hardening-mutation-fuzz (2026-12-30)

Scope: a review of the test scripts for short-circuits, offline unit and fuzz
tests for the pure logic, and a curated mutation harness. No product source
(`*.ts`) was changed. The local dev services were stopped throughout.

## How to run

    npm run test:offline        # build, then node --test test/unit.test.js test/fuzz.test.js + the offline scripts
    npm test                    # the original live suite: needs core :50051 (fails offline, as before)
    npm run test:mutation       # node scripts/mutation.mjs [J03 J07 ...] [--against "cmd1,cmd2"]
    FUZZ_ITERATIONS=2000 FUZZ_SEED=7 node --test test/fuzz.test.js

The fuzz defaults are 200 iterations and seed 20261230, and failure messages name
`FUZZ_SEED`, the target and the iteration. Note that `node --test test/` does not
work, so name the files. The mutation harness rebuilds with `tsc` for every mutant
(a mutant that fails to compile counts as "killed (build)"; none do now), refuses
to run on a dirty target, and restores the original source and rebuilds on exit.

## Counts

| | result |
|---|---|
| baseline, offline | test_range.js 15 passed; test_directory.js 12 passed (live part skipped: "dev directory not reachable", true); test_tenant_storage.js 4 passed; test_client.js and test_streaming.js **not run** (ECONNREFUSED :50051) |
| after, offline | the same three scripts unchanged (15 / 12 / 4), plus test/unit.test.js and test/fuzz.test.js: 33 passed, 0 failed (5 of them are strict expected failures) |

`test_client.js` and `test_streaming.js` are live gRPC scripts. They were
reviewed and fixed by reading only and were **not run**, because the core is stopped.

## Short-circuits found and fixed

| file | problem | fix |
|---|---|---|
| test_client.js [7] | the expected-failure call was wrapped in try/catch that counted a pass either way | a `statErr` flag; the test passes only if the call threw |
| test_client.js [4] | granted to a fixed principal `dave` and checked only the after state, so a leftover grant or read-by-default would pass | a unique `dave_${suffix}`, plus a pre-grant denial check for w/d/m |
| test_streaming.js missing-file test | used ZERO_UID, which is the root alias and exists, with a regex fallback that accepted any error | `crypto.randomUUID()`, and the test demands NotFoundError |
| test_streaming.js small-chunkSize test | checked only that the call returned | compares the bytes read back; renamed "round-trips" |
| test_tenant_storage.js | an untyped `assert.rejects` accepted any rejection, including a TypeError from the test itself | requires ServiceUnavailableError |

## Mutation testing

20 mutants on fileengine_grpc_client.ts, errors.ts and directory.ts.
**Original suite (the three offline scripts): 5 killed, 15 survived. Hardened: 20 killed, 0 survived.**

| id | file | mutation | original suite | hardened suite | killed by |
|---|---|---|---|---|---|
| J01 | `fileengine_grpc_client.ts` | negative offset accepted | killed | killed | `node test_range.js` |
| J02 | `fileengine_grpc_client.ts` | non-integer length accepted | survived | killed | `fuzz.test.js` |
| J03 | `fileengine_grpc_client.ts` | putStream no longer splits oversized chunks | survived | killed | `unit.test.js` |
| J04 | `fileengine_grpc_client.ts` | every upload message carries uid+auth | survived | killed | `unit.test.js` |
| J05 | `fileengine_grpc_client.ts` | empty source sends no target | survived | killed | `unit.test.js` |
| J06 | `fileengine_grpc_client.ts` | 'deny' no longer case-insensitive | survived | killed | `unit.test.js` |
| J07 | `fileengine_grpc_client.ts` | permission letters no longer case-insensitive | survived | killed | `unit.test.js` |
| J08 | `errors.ts` | read-only failover classified as plain unavailable | survived | killed | `unit.test.js`, `fuzz.test.js` |
| J09 | `errors.ts` | INTERNAL no longer maps to ServiceUnavailable | survived | killed | `unit.test.js` |
| J10 | `errors.ts` | unknown server error ignores defaultCls | survived | killed | `unit.test.js` |
| J11 | `errors.ts` | transient flag dropped from ServerUnreachableError | survived | killed | `unit.test.js` |
| J12 | `directory.ts` | '*' not escaped in filter values | killed | killed | `node test_directory.js`, `fuzz.test.js` |
| J13 | `directory.ts` | leading # not escaped in RDN values | killed | killed | `node test_directory.js`, `fuzz.test.js` |
| J14 | `directory.ts` | reserved prefix check dropped | killed | killed | `node test_directory.js` |
| J15 | `directory.ts` | bind DN accepted as a person | survived | killed | `unit.test.js` |
| J16 | `directory.ts` | member limit not clamped to >= 1 | survived | killed | `unit.test.js` |
| J17 | `directory.ts` | member limit upper cap dropped | survived | killed | `unit.test.js` |
| J18 | `directory.ts` | dangling member aborts the listing | survived | killed | `unit.test.js` |
| J19 | `directory.ts` | bind failure reported as OperationError | survived | killed | `unit.test.js` |
| J20 | `directory.ts` | administrators no longer gives tenant_admin | killed | killed | `node test_directory.js` |

## Offline unit tests (test/unit.test.js)

putStream wire framing, ACL effect coercion, errors.ts (classifyServerError
precedence, checkResponse, raiseRpc status mapping, transient flags and
hierarchy), and Directory against a fake ldapts factory: people only, limit
clamping, the 1000 cap, reserved and derived roles, filter escaping of the
sign-in name, failure mapping (bind gives ServiceUnavailable; NoSuchObject gives
empty), and a bind DN under the base is not a person.

## Fuzz targets (test/fuzz.test.js, helpers test/_fuzz.js)

| target | property |
|---|---|
| escapeFilter | no live LDAP special remains; round-trips |
| escapeRdn | output parses back to the input (the single-space input is excluded, see the bugs below) |
| role rules | reserved roles never assignable or leaked; tenant_admin only from administrators |
| isPersonDn | true only strictly under the user base and never the bind DN |
| classifyServerError | total; a read-only failover always wins |
| range validation | out-of-range offsets and lengths are refused before any RPC (null means the default; values above MAX_SAFE_INTEGER are pinned separately) |
| putStream | every message is bounded and the payload reassembles exactly |

Checked on several seeds with 0 failures.

## Product bugs (pinned as strict expected failures in test/unit.test.js)

The `expectedFailure` helper passes only while the assertion fails, and turns red ("now PASSES, remove the marker") once the product is fixed.

- **A NaN chunkSize writes an EMPTY version** (data loss, medium). `Math.max(1, NaN)` is NaN, so `putStream(uid, [buf], NaN)` sends no data.
- **An unknown effect string grants ALLOW** (medium). `' deny'`, `'denied'`, `'dney'` and `''` all become ALLOW. The Python client has the same bug.
- **escapeRdn(' ') double-escapes** (low). It produces an escaped backslash plus a bare trailing space.
- **usersForRole truncated=true with only dangling members left** (low). The Python client has the same edge.
- **An offset beyond Number.MAX_SAFE_INTEGER is accepted** (low). 2**63 and 2**64 are sent to int64 fields.

## Gaps

- `npm test` still needs the live core, so it cannot pass offline. That is unchanged. Use `npm run test:offline` instead.
- The live parts (test_client.js, test_streaming.js, the test_directory.js live block) were not run.
