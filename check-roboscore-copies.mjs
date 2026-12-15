// check-roboscore-copies.mjs — the v3 scoring engine exists in FOUR places:
// lib/roboscore_v3.js (tested source of truth) and inline copies in index.html,
// public.html and admin/index.html. A rule changed in one and not the others
// scores the same book differently on different screens (2026-12-15: Basic and
// the coupon penalty had reached lib + index.html but not public or admin).
// Compares the engine (roundHalf .. the api object) in each copy to lib's.
// index.html's scoreBox carries extra (+)-sizing display code, so for it only
// the scoring functions up to formatGrade are compared.
//   node check-roboscore-copies.mjs
import fs from 'fs';
const blk = (s, upTo) => { const i = s.indexOf('function roundHalf(x)'); const j = s.indexOf(upTo, i); return i < 0 || j < 0 ? null : s.slice(i, j); };
const lib = fs.readFileSync('lib/roboscore_v3.js', 'utf8');
let fail = 0;
for (const [file, upTo] of [['public.html', 'var api = {'], ['admin/index.html', 'var api = {'], ['index.html', 'function formatGrade(']]) {
  const a = blk(lib, upTo), b = blk(fs.readFileSync(file, 'utf8'), upTo);
  if (!a || !b) { console.log('  FAIL  ' + file + ': engine block not found'); fail++; continue; }
  if (a === b) console.log('  ok    ' + file + ' matches lib/roboscore_v3.js');
  else {
    const al = a.split('\n'), bl = b.split('\n'); let k = 0; while (k < al.length && al[k] === bl[k]) k++;
    console.log('  FAIL  ' + file + ' differs from lib/roboscore_v3.js at engine line ' + (k + 1) + ':\n        lib:  ' + (al[k] || '').trim() + '\n        here: ' + (bl[k] || '').trim());
    fail++;
  }
}
console.log(fail ? '\n' + fail + ' copy/copies out of step. Fix them before deploying.' : '\nAll engine copies agree.');
process.exit(fail ? 1 : 0);
