// lib/full_prompt.js - THE FULL AS A REVIEW (v7.52, Matt, 2026-12-28).
//
// Six close-ups of the OUTSIDE of the book: the four corners of the back cover and the two
// halves of the spine. The old six (page edges, staples, centerfold) found almost nothing in
// 19 test books, and the new Deep already catches covers that are coming off.
//
// Like the Deep review it reads Main's cached rules (buildMainPrefix) plus the text below, is
// handed the defect list, and returns only what CHANGES: new damage, and (v7.53, Matt) Back and
// Spine entries that a close-up shows are wrong, such as glare that was read as a crease. It never sees the grade it is checking.
// mergeFull() turns the answer into a grade; the rules there are arithmetic, not requests.
//
// Old clients and books shot with the old six still run the older prompt in api/assess_full.js.

export const FULL_KEYS_V2 = ['upper_spine', 'lower_spine', 'back_tl', 'back_tr', 'back_bl', 'back_br'];
export const FULL_LABELS_V2 = {
  upper_spine: 'Upper Spine', lower_spine: 'Lower Spine',
  back_tl: 'Back Top Left', back_tr: 'Back Top Right', back_bl: 'Back Bottom Left', back_br: 'Back Bottom Right'
};
const SHOT = {
  upper_spine: 'CLOSE-UP, UPPER HALF OF THE SPINE, seen from the spine side',
  lower_spine: 'CLOSE-UP, LOWER HALF OF THE SPINE, seen from the spine side',
  back_tl: 'CLOSE-UP, BACK cover, TOP LEFT corner (outer edge side)',
  back_tr: 'CLOSE-UP, BACK cover, TOP RIGHT corner (spine side)',
  back_bl: 'CLOSE-UP, BACK cover, BOTTOM LEFT corner (outer edge side)',
  back_br: 'CLOSE-UP, BACK cover, BOTTOM RIGHT corner (spine side)'
};

export const FULL_REVIEW_RULES = `THIS IS A FULL REVIEW, the last look at a book that has already been graded twice. The front cover, the front corners, the inside covers and the page quality are settled, and the defect list so far is supplied. You have six new close-ups of the OUTSIDE of the book: the four corners of the back cover, and the spine in two halves. Your job is to find damage in them that is NOT on the list, to correct Back and Spine entries they plainly show are wrong, or to confirm that nothing changes. Where these instructions differ from the ones above, these win.

PHASE 0 is done: the book's identity is settled. Do not run the gate or crop check on close-ups; they show only part of the book on purpose. If the close-ups are clearly from a DIFFERENT comic than the back cover photo, set "sameBook": false with one sentence in "mismatchReason", and stop. When unsure, it is the same book.

NOTHING NEW IS THE NORMAL ANSWER. Most books that reach this pass have no hidden damage, and saying so is what the owner paid for. Never add a defect to show that you looked. Add one only if you could point to it on the photo and its owner would agree it is there. Glare, reflections, print dots, soft focus, printing misregistration and the texture of the cover stock are not defects.
DO NOT REPEAT THE LIST. Damage already listed for that spot is the same damage, even if it looks larger or sharper up close, or you would have named it differently. A listed "edge wear" or "spine wear" that covers the whole edge covers every small mark along it.
A close-up magnifies. Judge severity by the true size on the whole book.

STEP 1. EACH CLOSE-UP: can it be used? Fill in "photos" first. "ok" if the area it is named for is visible and sharp enough to see a spine tick or a blunted corner. "blurry" if that area is out of focus or smeared. "glare" if a reflection hides that area. "wrong" if it shows something else, or is so far away that the area is a small part of the frame. A photo that is merely imperfect is "ok". Never report damage from a photo you did not call "ok", unless it is unmistakable.

STEP 2. CHECK THE LIST. Each Back and Spine entry whose exact spot is inside one of the "ok" close-ups: is it real? The first photos were taken from farther away, and glare, a reflection, a shadow or a printed line can look like a crease or a colour break.
  - REMOVE it if the close-up shows that spot clearly and the paper is whole and the ink intact, or the reference copy shows the mark is printed.
  - DOWNGRADE it if the damage is there but plainly less serious than listed: a listed colour-breaking crease whose ink is unbroken, for example.
  - LEAVE IT ALONE in every other case: the spot is outside the close-ups, partly out of frame, at the edge of focus, or you are not sure. Wear along a whole edge or the whole spine is not disproved by one clean stretch. Soiling, tanning and fading are not disproved by a close-up. A cover that is detached or split was seen from the inside and cannot be disproved from outside. "It looks lighter up close" is not a reason. Never touch Front or Interior entries.
  Name the close-up that shows it in "photo". Most lists need no correction.

STEP 3. THE BACK CORNERS. Blunted, rounded or creased corners, broken colour, chips, tears, creases running in from an edge, stains, writing. The two corners on the outer edge take the most wear. The back cover is usually pale paper, so look for grey or brown breaks in the surface as well as missing ink.

STEP 4. THE SPINE, end to end across the two halves. Ticks and stress lines (count the ones that break colour), splits at the ends, chips, a rolled spine, colour rubbed off the fold. Then each staple:
  - RUST is brown or orange, on the metal or spread into the paper around it. Low: a few specks, or a faint tint. Med: most of the staple, or the paper beside it is stained. High: rust has spread well into the paper or eaten through it.
  - Dull grey or dark metal with no brown or orange is ordinary age. It is not a defect.
  - Torn or missing paper around a staple, a staple standing proud or missing, or cover paper pulled away from it. If the list already has the cover detached there, that is the same damage.
  - STAPLES REPLACED: bright, unworn staples in worn, doubled or enlarged holes. Put that in "restorationFlags".
  Staples, ticks and splits are category Spine.

STEP 5. THE INTERIOR PHOTO, if there is one, was taken for an earlier pass. If it is the CENTERFOLD and the staples can be seen, check them for rust and for torn paper. If it is any other spread, or the staples cannot be made out, ignore it and say nothing about it.

STEP 6. SCORE AND GRADE the whole book from the CORRECTED list: what is left of the supplied list plus what you added. Score Back and Spine with the PHASE 2 bands. Give the predicted grade with the tier definitions in PHASE 3. There is no earlier grade to respect. If nothing changed, still give both.
  "confirm98": true only if all six photos are "ok", you added nothing, and the back cover and spine show no wear beyond a trace. Otherwise false.

${'${PHOTOGRADER}'}
Judge the photo quality of the six close-ups only.

Output ONLY this JSON, in this order, and nothing before or after it. Use empty arrays when there is nothing to report. Fields named in the instructions above that are not here are not wanted.
{
  "sameBook": true,
  "mismatchReason": "",
  "photos": { "upper_spine": "ok|blurry|glare|wrong", "lower_spine": "", "back_tl": "", "back_tr": "", "back_bl": "", "back_br": "" },
  "remove": [ {"n": 3, "photo": "upper_spine|lower_spine|back_tl|back_tr|back_bl|back_br", "why": "max 10 words"} ],
  "downgrade": [ {"n": 1, "photo": "", "severity": "Low|Med", "colorBreaking": false, "type": "only if the name was wrong", "why": "max 10 words"} ],
  "add": [ {"type": "", "location": "max 12 words; say back cover, or which staple", "measurement": "", "severity": "Low|Med|High", "colorBreaking": false, "category": "Back|Spine|Interior|Front"} ],
  "backScore": 0,
  "spineScore": 0,
  "grade": "one of 0.5, 1.0, 1.5, 1.8, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0, 9.2, 9.4, 9.6, 9.8",
  "confirm98": false,
  "fullAssessment": "For the owner: what this closer look at the spine, staples and back cover showed. MAX 3 sentences, 50 words. Name new damage and where it is. If a mark reported earlier turned out not to be damage, or to be lighter, say so. If nothing changed, say what was confirmed. If a photo could not be used, say what could not be checked. Never mention points, the list, or a grade number or name.",
  "restorationFlags": [],
  "photograder": { "focus": "A", "lighting": "A", "flags": [ {"category": "focus", "image": "Upper Spine", "note": "blurry"} ] }
}
`;

export function fullReviewRules(photograderRubric) {
  return FULL_REVIEW_RULES.replace('${PHOTOGRADER}', photograderRubric);
}

// The user message: photos with a label in front of each, then the book and the list.
export function fullReviewContent({ blocks, backCover, interiorPhoto, refBack, book, pageQuality, list, binding }) {
  const img = (label, b) => (b ? [{ type: 'text', text: label }, b] : []);
  const bind = binding === 'square'
    ? '\nBINDING: square-bound. Its staples are folded inside the book and cannot be seen from outside. Never report a staple as missing. A bump or exposed metal where one presses through the cover IS a defect.'
    : binding === 'none' ? '\nBINDING: glued, with no staples at all. Never report anything about staples.' : '';
  return [
    ...img('CLEAN REFERENCE COPY of this exact issue, near-mint: BACK COVER. It is not the book being graded. Any mark that is also on the reference is PRINTED ART, not a defect.', refBack),
    { type: 'text', text: 'THE BOOK BEING REVIEWED:' },
    ...img('BACK COVER (seen by the first pass; here for scale)', backCover),
    ...FULL_KEYS_V2.flatMap(k => img(SHOT[k], blocks[k])),
    ...img('INTERIOR PHOTO from the first pass', interiorPhoto),
    { type: 'text', text: 'THE BOOK: ' + (book || 'unknown') + bind + '\nPAGE QUALITY (settled): ' + (pageQuality || 'not given')
      + '\n\nTHE DEFECT LIST SO FAR:\n' + (list || '  (no defects found)') + '\n\nReview the six close-ups. Return the JSON.' }
  ];
}

export const GRADES = [0.5, 1.0, 1.5, 1.8, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0, 9.2, 9.4, 9.6, 9.8];
const RANK = { low: 1, med: 2, medium: 2, high: 3 };
const PROBLEMS = ['blurry', 'glare', 'wrong'];

// THE GRADE. It holds unless there is a reason in the data to move it:
//   up    only 9.6 -> 9.8, with nothing new, all six photos usable, and confirm98.
//   down  only when something was added, and only as far as the worst addition can carry:
//         Low  one step, and only on a book already 9.0 or better
//         Med  three steps
//         High as far as the model says.
//   up    also when a Back or Spine entry was removed or downgraded and the list ends up lighter:
//         two steps at most, and never past 9.6 (v7.53).
// Without the limits a trivial addition would let the model regrade the whole book.
// THE LIST (v7.53). A removal or downgrade counts only for a Back or Spine entry, only when the
// close-up it names was usable and can show that side, and never for a cover, split or tape
// finding, which comes from the inside photos. `defects` is what the client sent; `list` is the
// same list corrected, page-quality lines included.
const weight = d => [0, 0.5, 1.5, 3][RANK[String((d && d.severity) || '').toLowerCase()] || 0];
const INSIDE = /detach|split|loose|tape|wrap|missing|staple/i;
const cap1 = v => { const s = String(v || '').trim().toLowerCase(); return s.startsWith('h') ? 'High' : s.startsWith('m') ? 'Med' : s.startsWith('l') ? 'Low' : ''; };
export function correctList(out, defects) {
  const list = (Array.isArray(defects) ? defects : []).filter(Boolean).map(d => ({ ...d }));
  const numbered = list.filter(d => !/^page quality/i.test(String(d.type || '')));   // as reviewList() numbers them
  const photos = (out && out.photos) || {}, corrections = [], gone = new Set(), seen = new Set();
  const allowed = c => {
    const d = numbered[Number(c && c.n) - 1], k = String((c && c.photo) || '').trim().toLowerCase();
    if (!d || seen.has(d) || !FULL_KEYS_V2.includes(k) || String(photos[k] || '').toLowerCase().trim() !== 'ok') return null;
    const cat = String(d.category || '').toLowerCase();
    if (cat === 'back' ? !k.startsWith('back_') : cat !== 'spine') return null;
    return INSIDE.test(String(d.type || '')) ? null : d;
  };
  const arr = x => (Array.isArray(x) ? x : []);
  for (const c of arr(out && out.remove)) {
    const d = allowed(c); if (!d) continue;
    seen.add(d); gone.add(d); corrections.push({ action: 'removed', type: d.type, location: d.location || '', category: d.category, from: d.severity || '', to: '', photo: c.photo, why: String(c.why || '') });
  }
  for (const c of arr(out && out.downgrade)) {
    const d = allowed(c), to = cap1(c && c.severity); if (!d || !to) continue;
    if ((RANK[to.toLowerCase()] || 0) >= (RANK[String(d.severity || '').toLowerCase()] || 0)) continue;
    seen.add(d); corrections.push({ action: 'downgraded', type: d.type, location: d.location || '', category: d.category, from: d.severity, to, photo: c.photo, why: String(c.why || '') });
    d.severity = to; if (c.colorBreaking === false) d.colorBreaking = false;
    if (String(c.type || '').trim()) d.type = String(c.type).trim();
    d.revisionReason = String(c.why || 'corrected from the close-ups');
  }
  return { list: list.filter(d => !gone.has(d)), corrections };
}

export function mergeFull(out, { priorGrade, backScore, spineScore, defects } = {}) {
  const photos = (out && out.photos) || {};
  const imageIssues = FULL_KEYS_V2.map((k, index) => ({ index, slot: k, problem: String(photos[k] || 'ok').toLowerCase().trim() }))
    .filter(x => PROBLEMS.includes(x.problem));
  const add = (Array.isArray(out && out.add) ? out.add : []).filter(d => d && String(d.type || '').trim());
  const { list, corrections } = correctList(out, defects);
  const W = { low: 0.5, med: 1.5, high: 3 };
  // How much heavier (+) or lighter (-) this pass made the list, in all or for one category.
  const net = cat => add.filter(d => !cat || String(d.category || '').toLowerCase() === cat).reduce((a, d) => a + (weight(d) || 0.5), 0)
    - corrections.filter(c => !cat || String(c.category || '').toLowerCase() === cat).reduce((a, c) => a + (W[String(c.from).toLowerCase()] || 0) - (W[String(c.to).toLowerCase()] || 0), 0);
  const step = (g, n) => { let k = GRADES.findIndex(x => Math.abs(x - g) < 0.01); if (k < 0) k = GRADES.filter(x => x <= g).length - 1; return GRADES[Math.min(GRADES.length - 1, Math.max(0, k + n))]; };
  const prior = parseFloat(priorGrade), said = parseFloat(out && out.grade);
  let grade = Number.isFinite(prior) ? prior : (Number.isFinite(said) ? said : null);
  if (Number.isFinite(prior)) {
    if (corrections.length && net() < 0 && Number.isFinite(said) && said > prior && prior < 9.6) {
      grade = Math.min(said, step(prior, 2), 9.6);
    } else if (!add.length) {
      if (prior >= 9.6 && prior < 9.8 && out.confirm98 === true && !imageIssues.length) grade = 9.8;
    } else if (Number.isFinite(said) && said < prior) {
      const worst = Math.max(...add.map(d => RANK[String(d.severity || '').toLowerCase()] || 1));
      const steps = worst >= 3 ? Infinity : worst === 2 ? 3 : prior >= 9.0 ? 1 : 0;
      let at = GRADES.findIndex(g => Math.abs(g - prior) < 0.01); if (at < 0) at = GRADES.filter(g => g <= prior).length - 1;
      grade = Math.max(said, GRADES[Math.max(0, at - Math.min(steps, at))]);
      if (steps === 0) grade = prior;
    }
  }
  // Back and Spine points follow the list: down where it got heavier, up (4 of 20 at most) where
  // a correction made it lighter, otherwise unchanged. RoboGrade then moves with them.
  const lower = (cat, now, was) => {
    const a = Number(now), b = Number(was), n = net(cat);
    if (was == null || !Number.isFinite(b)) return null;
    if (now == null || !Number.isFinite(a) || !n) return b;
    return n > 0 ? Math.max(0, Math.min(a, b)) : Math.min(20, Math.max(b, Math.min(a, b + 4)));
  };
  return { grade, add, imageIssues, list, corrections, backScore: lower('back', out && out.backScore, backScore), spineScore: lower('spine', out && out.spineScore, spineScore) };
}

// The near-mint back cover in /reference_covers/, if this issue has one. Same names as
// api/assess.js: <title>_<issue>_<year>_back.jpg, with a year either way.
const ALIASES = [['x-men', 'uncanny-x-men'], ['incredible-hulk', 'hulk'], ['invincible-iron-man', 'iron-man'], ['mighty-thor', 'thor'],
  ['journey-into-mystery', 'thor'], ['amazing-spider-man', 'spider-man'], ['wolverine-limited-series', 'wolverine']];
export function refBackNames({ title, issue, issueDate }) {
  const slug = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const s0 = [slug(String(title || '').replace(/^the\s+/i, '')), slug(title)].filter(Boolean);
  const slugs = new Set(s0);
  for (const s of s0) for (const [a, b] of ALIASES) { if (s === a) slugs.add(b); else if (s === b) slugs.add(a); }
  const iss = String(issue == null ? '' : issue).replace(/^#/, '').replace(/^0+(\d)/, '$1').trim();
  const y = Number((String(issueDate || '').match(/(?:19|20)\d{2}/) || [])[0]) || null;
  if (!iss || !slugs.size) return [];
  return [...slugs].flatMap(s => (y ? [y, y - 1, y + 1].map(v => `${s}_${iss}_${v}`) : [`${s}_${iss}`])).map(n => n + '_back.jpg');
}
export async function fetchRefBack(book, base) {
  try {
    const hits = await Promise.all(refBackNames(book).map(async n => {
      const r = await fetch(`${base}/reference_covers/${n}`, { signal: AbortSignal.timeout(4000) }).catch(() => null);
      if (!r || !r.ok || !/image/.test(r.headers.get('content-type') || '')) return null;
      const b = Buffer.from(await r.arrayBuffer());
      return b.length <= 3.5e6 ? b.toString('base64') : null;
    }));
    const data = hits.find(Boolean);
    return data ? { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } } : null;
  } catch { return null; }
}
