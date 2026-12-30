// test-full-defects.mjs — v6.44
//
// A Full pass is the only pass that sees the six structural images, so it is
// the only one that can produce a staple / page / outer-edge defect AND the
// only one that could ever re-derive it. Main, Deep and Batch all replace
// roboGrade.defects wholesale with what their own photographs showed. Without
// the carry, every one of them deletes the Full's findings — silently, and in
// a way that looks exactly like the book not having those defects.
//
// The functions are SLICED out of index.html and api/assess_full.js rather
// than copied here, so this tests the shipping code.
// Run: node test-full-defects.mjs

import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok    ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '\n        ' + extra : '')); }
};

const slice = (src, from, to, what) => {
  const i = src.indexOf(from);
  const j = src.indexOf(to, i + from.length);
  if (i === -1 || j === -1) {
    throw new Error('test-full-defects: could not find ' + what + '. It has been renamed '
      + 'or moved and this test is now checking nothing. Fix the slice.');
  }
  return src.slice(i, j);
};

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const clientSrc =
  slice(html, 'function fullDefectsOf(rg) {', 'function mergeRestorationFlags', 'the carry helpers')
  + '\nexport { fullDefectsOf, carryFullDefects };\n';
const { fullDefectsOf, carryFullDefects } =
  await import('data:text/javascript;base64,' + Buffer.from(clientSrc).toString('base64'));

const fullSrc = readFileSync(new URL('./api/assess_full.js', import.meta.url), 'utf8');
const serverSrc =
  slice(fullSrc, "const _FULL_DEFECT_CATEGORIES", '\nexport default async function handler', 'the sanitizer and the grade gate')
  + '\nexport { _sanitizeFullDefects };\n';
const { _sanitizeFullDefects, applyFullGradeGate } =
  await import('data:text/javascript;base64,' + Buffer.from(serverSrc).toString('base64'));

const cover = (n) => ({ type: 'Corner wear ' + n, category: 'Front', severity: 'Low' });
const structural = (n) => ({ type: 'Staple rust ' + n, category: 'Interior', severity: 'Low', fullAddition: true });

// ── the sanitizer ─────────────────────────────────────────────────────────
{
  const out = _sanitizeFullDefects([
    { type: 'Staple rust', location: 'top staple', measurement: '2mm', severity: 'Low', colorBreaking: false, category: 'Interior' },
  ]);
  ok('a well-formed entry survives and is stamped', out.length === 1 && out[0].fullAddition === true && out[0].deepAddition === false);
}
ok('a non-array is an empty list', _sanitizeFullDefects(null).length === 0 && _sanitizeFullDefects('x').length === 0);
ok('an entry with no type is dropped', _sanitizeFullDefects([{ location: 'somewhere' }]).length === 0);
ok('an unknown category becomes Interior',
  _sanitizeFullDefects([{ type: 'X', category: 'Staples' }])[0].category === 'Interior');
ok('an unknown severity becomes Low',
  _sanitizeFullDefects([{ type: 'X', severity: 'Catastrophic' }])[0].severity === 'Low');
ok('a real category is kept',
  _sanitizeFullDefects([{ type: 'X', category: 'Spine' }])[0].category === 'Spine');
ok('the list is capped at 6',
  _sanitizeFullDefects(Array.from({ length: 20 }, (_, i) => ({ type: 'D' + i }))).length === 6);
ok('a junk entry cannot break the shape',
  _sanitizeFullDefects([null, 5, { type: 'X', location: { nope: true } }]).length === 1
  && _sanitizeFullDefects([{ type: 'X', location: { nope: true } }])[0].location === '');
ok('an absurdly long string is truncated',
  _sanitizeFullDefects([{ type: 'X'.repeat(500) }])[0].type.length === 80);

// ── fullDefectsOf ─────────────────────────────────────────────────────────
ok('finds only the marked entries',
  fullDefectsOf({ defects: [cover(1), structural(1), cover(2), structural(2)] }).length === 2);
ok('a missing roboGrade is an empty list', fullDefectsOf(null).length === 0);
ok('a roboGrade with no defects is an empty list', fullDefectsOf({}).length === 0);

// ── the carry: Main / Deep re-assess ──────────────────────────────────────
{
  const prior = { defects: [cover(1), structural(1), structural(2)] };
  const next  = { defects: [cover(9), cover(8)] };          // a Deep re-run
  carryFullDefects(prior, next);
  ok('a Deep re-assess keeps the Full findings',
    next.defects.length === 4 && fullDefectsOf(next).length === 2);
  ok("and keeps its OWN defects too",
    next.defects.filter(d => !d.fullAddition).length === 2
    && next.defects[0].type === 'Corner wear 9');
}
{
  const prior = { defects: [cover(1)] };
  const next  = { defects: [cover(9)] };
  carryFullDefects(prior, next);
  ok('nothing to carry leaves the list alone', next.defects.length === 1);
}
{
  // The Full itself re-running: its OWN fresh findings must win outright.
  const prior = { defects: [structural(1), structural(2)] };
  const next  = { defects: [cover(9), structural(7)] };
  carryFullDefects(prior, next);
  ok('a fresh Full result is not stacked on top of the old one',
    fullDefectsOf(next).length === 1 && fullDefectsOf(next)[0].type === 'Staple rust 7');
}
{
  const next = { defects: [cover(9)] };
  carryFullDefects(null, next);
  ok('a null prior is harmless', next.defects.length === 1);
  ok('a null next is returned unchanged', carryFullDefects({ defects: [structural(1)] }, null) === null);
}
{
  // Twice in a row must not duplicate: the second call sees them already there.
  const prior = { defects: [structural(1)] };
  const next  = { defects: [cover(9)] };
  carryFullDefects(prior, next);
  carryFullDefects(prior, next);
  ok('carrying twice does not duplicate', fullDefectsOf(next).length === 1 && next.defects.length === 2);
}

// ── the Batch swap, exactly as index.html performs it ─────────────────────
{
  const roboGrade = { defects: [cover(1), structural(1), structural(2)] };
  const pick = [cover(5), cover(6), structural(99)];   // a batch pass cannot really produce one, but
  const carried = fullDefectsOf(roboGrade);
  roboGrade.defects = pick.filter(d => d && d.fullAddition !== true).concat(carried);
  ok('a Batch keeps the Full findings and drops any impostor',
    roboGrade.defects.length === 4
    && fullDefectsOf(roboGrade).map(d => d.type).join() === 'Staple rust 1,Staple rust 2');
}

// ── the cap is not applied to structural defects ──────────────────────────
{
  const prior = { defects: [structural(1), structural(2), structural(3)] };
  const next  = { defects: Array.from({ length: 13 }, (_, i) => cover(i)) };   // a full Deep cap
  carryFullDefects(prior, next);
  ok('structural defects are appended BEYOND the 13-defect cap, never competing for a slot',
    next.defects.length === 16 && fullDefectsOf(next).length === 3);
}

// ── the grade gate ────────────────────────────────────────────────────────
// Matt's rule (2026-11-06): a Full leaves the grade alone more often than not.
// Lower ONLY on a new structural defect; raise ONLY from at-or-above the 9.6
// Deep ceiling with nothing new found. Enforced, not requested — until
// fullDefects existed there was no way to check the model against it.
const G = (grade, prior, n) => applyFullGradeGate(grade, prior, n);

ok('no new defect, grade held: stands', G(9.0, 9.0, 0).grade === 9.0 && G(9.0, 9.0, 0).blocked === null);
ok('new defect, grade lowered: stands', G(8.5, 9.0, 2).grade === 8.5 && G(8.5, 9.0, 2).blocked === null);
ok('9.6 prior, nothing found, raised to 9.8: stands',
  G(9.8, 9.6, 0).grade === 9.8 && G(9.8, 9.6, 0).blocked === null);
ok('9.8 prior, nothing found, held: stands', G(9.8, 9.8, 0).grade === 9.8);

ok('RAISE with a new defect is blocked', G(9.8, 9.6, 1).grade === 9.6 && /raise blocked/.test(G(9.8, 9.6, 1).blocked));
ok('RAISE from below 9.6 is blocked', G(9.6, 9.4, 0).grade === 9.4 && /below the 9.6/.test(G(9.6, 9.4, 0).blocked));
ok('RAISE from well below is blocked', G(8.0, 5.0, 0).grade === 5.0);
ok('DROP with no new defect is blocked',
  G(8.0, 9.0, 0).grade === 9.0 && /drop blocked/.test(G(8.0, 9.0, 0).blocked));
ok('DROP with a new defect from a low prior stands', G(4.0, 5.0, 1).grade === 4.0);

ok('a null grade is passed through untouched', G(null, 9.0, 0).grade === null);
ok('a missing prior cannot gate anything', G(9.8, NaN, 3).grade === 9.8 && G(9.8, NaN, 3).blocked === null);
ok('the boundary is inclusive: exactly 9.6 may raise', G(9.8, 9.6, 0).grade === 9.8);

// ── v7.52: the new six (lib/full_prompt.js) ───────────────────────────────
const { mergeFull, FULL_KEYS_V2, fullReviewContent, fullReviewRules, refBackNames } = await import('./lib/full_prompt.js');
{
  const good = Object.fromEntries(FULL_KEYS_V2.map(k => [k, 'ok']));
  const d = (severity, category = 'Spine') => ({ type: 'Staple rust', location: 'top staple', severity, category });
  const m = (o, prior, b = 18, s = 17) => mergeFull({ photos: good, add: [], ...o }, { priorGrade: prior, backScore: b, spineScore: s });
  ok('new: nothing added, the grade holds even if the model says lower', m({ grade: '7.0' }, 8.5).grade === 8.5);
  ok('new: nothing added, the grade holds even if the model says higher', m({ grade: '9.4', confirm98: true }, 9.2).grade === 9.2);
  ok('new: 9.6 becomes 9.8 only when confirmed', m({ grade: '9.8', confirm98: true }, 9.6).grade === 9.8 && m({ grade: '9.8' }, 9.6).grade === 9.6);
  ok('new: 9.6 stays when a photo was unusable', m({ grade: '9.8', confirm98: true, photos: { ...good, back_tl: 'blurry' } }, 9.6).grade === 9.6);
  ok('new: a Low find costs at most one step, and only from 9.0', m({ add: [d('Low')], grade: '8.0' }, 9.4).grade === 9.2 && m({ add: [d('Low')], grade: '5.0' }, 7.0).grade === 7.0);
  ok('new: a Med find costs at most three steps', m({ add: [d('Med')], grade: '5.0' }, 9.4).grade === 8.5);
  ok('new: a High find is not limited', m({ add: [d('High')], grade: '4.0' }, 9.4).grade === 4.0);
  ok('new: a find never raises', m({ add: [d('High')], grade: '9.8', confirm98: true }, 9.6).grade === 9.6);
  const x = m({ add: [d('Med')], grade: '9.0', backScore: 10, spineScore: 12 }, 9.4);
  ok('new: only the scores of the damaged areas move, and only down', x.spineScore === 12 && x.backScore === 18);
  ok('new: a score never rises', m({ add: [d('Med')], grade: '9.0', spineScore: 20 }, 9.4).spineScore === 17);
  ok('new: bad photos are reported with their slot', JSON.stringify(mergeFull({ photos: { ...good, back_bl: 'glare' } }, { priorGrade: 8 }).imageIssues) === JSON.stringify([{ index: 4, slot: 'back_bl', problem: 'glare' }]));
  ok('new: the applied gate agrees with the merge', G(9.8, 9.6, 0).grade === 9.8 && G(8.5, 9.4, 1).grade === 8.5);
  {
    const L = [{ type: 'Page Quality', category: 'Interior' }, { type: 'Crease', location: 'back cover, bottom left', category: 'Back', severity: 'High', colorBreaking: true },
      { type: 'Spine stress', category: 'Spine', severity: 'Med' }, { type: 'Cover detached at lower staple', category: 'Spine', severity: 'High' }, { type: 'Edge wear', category: 'Front', severity: 'Med' }];
    const c = (o, prior = 7.0) => mergeFull({ photos: good, add: [], ...o }, { priorGrade: prior, backScore: 12, spineScore: 12, defects: L });
    const rm = (n, photo) => ({ remove: [{ n, photo, why: 'glare' }] });
    const a = c({ ...rm(1, 'back_bl'), grade: '9.0', backScore: 20, spineScore: 20 });
    ok('fix: a false back crease goes, the grade rises two steps at most', a.list.length === 4 && a.grade === 8.0 && a.backScore === 16 && a.spineScore === 12);
    ok('fix: never past 9.6', c({ ...rm(1, 'back_bl'), grade: '9.8', confirm98: true }, 9.4).grade === 9.6);
    ok('fix: a spine photo cannot clear a back defect', c({ ...rm(1, 'upper_spine'), grade: '9.0' }).grade === 7.0);
    ok('fix: an unusable photo clears nothing', c({ ...rm(1, 'back_bl'), grade: '9.0', photos: { ...good, back_bl: 'glare' } }).list.length === 5);
    ok('fix: a detached cover cannot be cleared from outside', c({ ...rm(3, 'lower_spine'), grade: '9.0' }).list.length === 5);
    ok('fix: front defects are off limits', c({ ...rm(4, 'back_tl'), grade: '9.0' }).list.length === 5);
    const d2 = c({ downgrade: [{ n: 1, photo: 'back_bl', severity: 'Low', colorBreaking: false, why: 'ink whole' }], grade: '7.5' });
    ok('fix: a downgrade keeps the entry and lets the grade rise', d2.list[1].severity === 'Low' && d2.list[1].colorBreaking === false && d2.grade === 7.5);
    ok('fix: a downgrade cannot raise a severity', c({ downgrade: [{ n: 2, photo: 'upper_spine', severity: 'High' }], grade: '6.0' }).corrections.length === 0);
    const e = c({ ...rm(2, 'upper_spine'), add: [d('High', 'Back')], grade: '8.0' });
    ok('fix: worse new damage beats a small correction', e.grade === 7.0);
    ok('fix: the client list is not mutated', L.length === 5 && L[1].severity === 'High');
  }
  const im = { type: 'image', source: {} };
  const c = fullReviewContent({ blocks: Object.fromEntries(FULL_KEYS_V2.map(k => [k, im])), backCover: im, interiorPhoto: im, refBack: null, book: 'X', list: '', binding: 'square' });
  ok('new: eight photos, each with a label', c.filter(b => b.type === 'image').length === 8 && c.filter(b => b.type === 'text' && /CLOSE-UP/.test(b.text)).length >= 6);
  ok('new: the Photograder rubric is filled in', !/\$\{/.test(fullReviewRules('RUBRIC')) && /RUBRIC/.test(fullReviewRules('RUBRIC')));
  ok('new: reference names', refBackNames({ title: 'The Avengers', issue: '2', issueDate: 'Nov 1963' }).includes('avengers_2_1963_back.jpg'));
}

console.log('\n' + pass + ' passed, ' + fail + ' failed.');
process.exit(fail ? 1 : 0);
