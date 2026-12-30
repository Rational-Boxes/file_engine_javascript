'use strict';
// Seeded, bounded random input (no dependencies). FUZZ_ITERATIONS (default 200)
// bounds each target; FUZZ_SEED (default 20261230) fixes the PRNG; every failure
// message carries both so a case reproduces with FUZZ_SEED=<seed>.

const ITERATIONS = Number.parseInt(process.env.FUZZ_ITERATIONS || '200', 10);
const SEED = Number.parseInt(process.env.FUZZ_SEED || '20261230', 10);

/** mulberry32, salted per target so targets do not share a stream. */
function rng(salt) {
  let h = SEED >>> 0;
  for (const ch of String(salt)) h = Math.imul(h ^ ch.charCodeAt(0), 2654435761) >>> 0;
  let a = h || 1;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    random: next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
  };
}

// Deliberately out-of-range / hostile values.
const NUMBERS = [0, -1, -0, 1.5, NaN, Infinity, -Infinity, 2 ** 31, 2 ** 53, 2 ** 53 + 1,
  Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 2 ** 63, 2 ** 64, 1e308, -1e308];
const STRINGS = ['', ' ', '\0', 'a\0b', 'x'.repeat(100000), '../', '../../etc/passwd', '/etc/passwd',
  '%2e%2e%2f', '..%2f', '\\..\\', '\ud800', '\udfff', 'a\ud800b', 'аdmin',
  'ѕуѕtеm_аdmіn', '‮txt.exe', '﻿', '​', '*', '(', ')', '\\', '*)(uid=*',
  'null', 'undefined', 'NaN', '-1', '9'.repeat(400), '\r\nX-Injected: 1', '\t', 'é', '日本語',
  '#', ' lead', 'trail ', ',', '+', '"', '<', '>', ';', '='];
const WRONG_TYPES = [null, undefined, [], ['a'], {}, { a: 1 }, 1, 1.5, true, Symbol.iterator];

function randText(r, max = 40) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.:/\\*()=,@ %\0\t\n' +
    'éа​\ud800#+"<>;';
  let s = '';
  const n = r.int(0, max);
  for (let i = 0; i < n; i++) s += alphabet[r.int(0, alphabet.length - 1)];
  return s;
}

function hostile(r) { return r.random() < 0.5 ? r.pick(STRINGS) : randText(r); }

function where(i, target, value) {
  let shown;
  try { shown = JSON.stringify(value); } catch { shown = String(value); }
  if (shown && shown.length > 200) shown = shown.slice(0, 200) + `...(len ${shown.length})`;
  return `[FUZZ_SEED=${SEED} target=${target} iteration=${i}] input=${shown}`;
}

module.exports = { ITERATIONS, SEED, rng, NUMBERS, STRINGS, WRONG_TYPES, randText, hostile, where };
