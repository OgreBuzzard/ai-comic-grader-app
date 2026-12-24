// lib/ablation.js — NAMED PROMPT-CLAUSE ABLATION. Diagnostic only, off by default.
// =============================================================================
// WHY THIS EXISTS
//
// The grading prompt is ~22,000 tokens of corrections accumulated against ONE
// model. Opus 5.5 grades +0.63 higher than Opus 5 and lists fewer defects, and
// nobody knows which of those corrections is responsible — or whether any of
// them is still earning its place on Opus 5 either. Swapping the model and
// reading the grade, which is what the first 5.5 attempt did, cannot answer
// that. Removing one named clause at a time can.
//
// See shared/Notes/OPUS_55_ABLATION_PLAN.md for the arms and the hard stop.
//
// ── HOW IT WORKS, AND WHY NOT INSIDE THE TEMPLATE LITERAL ───────────────────
// The clauses are plain text inside the systemPrompt template literal in
// api/assess.js. This file does NOT touch that literal: it edits the ASSEMBLED
// string afterwards, by locating each clause between a start marker and an end
// marker. That is deliberate. Threading ${...} calls through a 22,000-token
// template literal is exactly how 5.29 shipped with a module dead on arrival
// (a backtick inside a CSS comment), and a parse check will not catch it.
//
// ── IT FAILS LOUD ───────────────────────────────────────────────────────────
// If a clause's start marker is not found, apply() THROWS. A silent no-op is the
// worst possible failure here: the arm runs, costs $3.25, reports "no effect",
// and the conclusion is that the clause does not matter when in fact it was
// never removed. If a prompt edit breaks a marker, the round stops instead.
//
// ── WHEN THE PROMPT IS EDITED ───────────────────────────────────────────────
// Markers are short and distinctive so ordinary rewording elsewhere does not
// break them. Reword a CLAUSE ITSELF and its arm will throw — fix the marker
// here in the same commit, and note that results from before and after are not
// comparable.

// kind 'insert': place `text` immediately AFTER the first occurrence of `after`.
//                 Added 2026-10-02: every arm until now subtracted, and all four
//                 came back null. Subtracting can only measure what is already
//                 there; the severity-binding variant ADDS a rule. The field is
//                 still called `ablate` on the wire for compatibility — read the
//                 ids as "prompt variants", of which a removal is one kind.
// kind 'remove': delete from `from` up to (not including) `to`.
//                `to` of '\n' means "to the end of that line".
// kind 'replace': apply each [find, replaceWith] pair. Used where a clause is
//                referred to elsewhere, so deleting it would leave the prompt
//                talking about a rule that is no longer there.
import { defectAliasPromptBlock } from './defect_index.js';
const ALIAS_BLOCK = defectAliasPromptBlock();

const FIND_G1 = "CUMULATIVE-FRONT-DEFECT RULE: widespread soiling/discoloration + multiple additional defects (any combo of corner blunting + edge wear + crease + spine-side stress) \u2192 Front MUST be \u2264 30 regardless of individual severities. Mid-grade books (CGC 3.0\u20134.5) routinely show this. Without this rule, individual defects each rate Med and the sum lands 32\u201340 (CGC 5.5\u20137.0 territory) \u2014 a systematic over-grade. When in doubt at 30, go to 28. MID-GRADE EXTENSION: for CGC 5.0\u20137.0 books showing several color-breaking defects plus accumulation, Front MUST be \u2264 37 (not 38\u201346). LIGHT-ACCUMULATION-ACROSS-FACES (targeted fix for a 6.0\u20138.0 over-grade): even when EVERY defect is individually LOW and non-color-breaking, a book carrying wear on 3+ of the four faces (front, back, spine, interior) is NOT a Very Fine book \u2014 Front MUST be \u2264 37 and the overall grade seats in the Fine band (6.0\u20137.5), never 8.0+. A genuine 8.0+ book is clean or near-clean on ALL faces, with any wear confined to a single area. Scattered light soiling + a corner rub + edge tanning + a few spine stress lines spread across multiple faces is textbook Fine, not Very Fine \u2014 do not let each defect being \"light\" talk the grade up to 8.0. (This does not apply to books clean on all but one face, and does not touch high-grade/Deep grading.)";
const REPL_G1 = "FRONT-CAP LADDER \u2014 DECIDED BY COUNTING YOUR OWN DEFECTS ARRAY, NOT BY HOW THE BOOK READS. Before scoring Front, count three things across the defect entries you recorded in Phase 1:\n    C = how many entries you flagged colorBreaking\n    D = how many entries you rated Med or High\n    F = how many of the four faces (Front, Back, Spine, Interior) carry at least one entry\n  Take the FIRST rung that matches and apply its cap:\n    RUNG 1 \u2014 C \u2265 3 OR D \u2265 4 \u2192 Front MUST be \u2264 30, and the overall grade seats 3.0\u20135.5. This is the accumulated-damage rung. Without it, defects that each read as ordinary sum to Front 32\u201340 and the book lands at CGC 5.5\u20137.0, which is the single most common over-grade in this system. When in doubt at 30, go to 28.\n    RUNG 2 \u2014 F \u2265 3 \u2192 Front MUST be \u2264 37 and the overall grade seats in the Fine band (6.0\u20137.5), never 8.0+. A genuine 8.0+ book is clean or near-clean on ALL faces with any wear confined to one area. Scattered soiling + a corner rub + edge tanning + a few spine stress lines spread across multiple faces is textbook Fine, not Very Fine.\n    RUNG 3 \u2014 otherwise \u2192 score Front from its band ladder normally.\n  THE COUNTS DECIDE, NOT THE ADJECTIVES. Do not re-read your own list and judge whether the wear \"feels light\" or whether the book \"presents well\" \u2014 rung 1 either counts out or it does not. A copy you would describe as bright, attractive, solid-looking, glossy or flat can sit on rung 1; eye appeal is not an input to this ladder. Equally, do NOT raise a severity or set a colorBreaking flag in order to reach a rung: the counts are taken from the entries you already wrote, unchanged.\n  ON A BOUNDARY, TAKE THE LOWER RUNG. Exactly C = 3, or exactly D = 4, is rung 1, not rung 2. Grading a little low is a smaller error than grading a little high. (Does not apply to high-grade / Deep grading.)";

const FIND_K1 = "a book carrying wear on 3+ of the four faces (front, back, spine, interior) is NOT a Very Fine book \u2014 Front MUST be \u2264 37 and the overall grade seats in the Fine band (6.0\u20137.5), never 8.0+.";
const REPL_K1 = "a book carrying wear on 3+ of the four faces (front, back, spine, interior) is NOT a Very Fine book \u2014 Front MUST be \u2264 30 and the overall grade seats in the Very Good to Fine range (4.5\u20136.0), never 7.0+.";

const X1_ANCHOR = "(Unlike the census/statistical anchors, which must NEVER appear in user-visible text, the reference-cover comparison is fine to mention when useful.)";
const X1_RECONCILE = "(Unlike the census/statistical anchors, which must NEVER appear in user-visible text, the reference-cover comparison is fine to mention when useful.)\n\n  RECONCILE THE COMPARISON AGAINST YOUR OWN DEFECT LIST BEFORE YOU WRITE IT. The referenceComparison field is written LAST, not first \u2014 it is a reconciliation, not a first impression. Before writing it, re-read the defects array you just built. If it contains ANY of: tape, tape pull, missing piece, paper loss, tear, chipping, a colour-breaking crease, or writing/marker \u2014 then the comparison MUST say where that defect sits against the reference. \"Cover matches the reference\" is a contradiction of your own list and is not an acceptable output when your list contains one of those. Either name the defect in the comparison, or delete it from the defects array because you no longer believe it is there. You may not report both.\n  AND LOOK FOR WHAT IS THERE THAT SHOULD NOT BE, not only for what is missing. A pale or discoloured patch sitting INSIDE printed artwork \u2014 a blotch of bare paper in the middle of a solid colour field, a light streak across inked art \u2014 is not a printing variation if the reference shows clean unbroken art in that spot. The reference answers one question better than anything else available to you: is this mark part of the printed image, or is it damage? Use it for that, on the whole cover, not only at the edges and corners.";
const X1_TAPE_FIND = "CHECK 1 \u2014 TAPE";
const X1_TAPE_REPL = "CHECK 1b \u2014 TAPE PULL (lifted ink and paper). The opposite of CHECK 1 and routinely missed because CHECK 1 describes tape that is PRESENT. A tape pull is where tape was removed and took the printed surface with it. What it looks like: an irregular PALE patch sitting inside printed artwork \u2014 lighter than everything around it, because the ink and the top layer of paper are gone and bare pulp is showing. Its edges are ragged and feathery, never machine-cut and never a clean tear line; the patch often carries speckles of surviving ink and a slightly fibrous or fuzzy texture. The cover silhouette stays INTACT and nothing shows through from behind, which is exactly why this is not paper loss and why CHECK 2 will not catch it. It is hardest to see in the middle of a cover where strong colour masks it, and easiest on dark ink. Do not file it as soiling (soiling is DARKER than its surroundings; a pull is LIGHTER), as a crease, or as edge wear. Name it \"Tape pull\", give its location and rough size, and treat it as grade-limiting: a small one typically seats a book 7.0-9.0, a large one with substantial missing paper far lower.\n\nCHECK 1 \u2014 TAPE";

// ── PROMOTED VARIANTS ────────────────────────────────────────────────────────
// A variant listed here is NO LONGER A VARIANT: its text now lives in
// api/assess.js and ships to every user. Its entry below is kept for the
// write-up and the evidence, not for running. applyAblation() refuses it with
// a plain message rather than letting it throw "text not found", which is what
// would otherwise happen now that the FIND string is gone from the prompt.
//
//   K1  2026-10-11  LIGHT-ACCUMULATION-ACROSS-FACES: Front cap 37 -> 30,
//                   stated band 6.0-7.5 -> 4.5-6.0. The only arm in six that
//                   ever moved the 5.5 grading delta (+0.802 -> +0.702 on the
//                   PSA books). Shipped with the Opus 5.5 cut-over.
//   X1  2026-10-11  referenceComparison must reconcile against the model's own
//                   defect list, plus CHECK 1b defining a tape pull. Targeted
//                   round 2026-10-10: on FF Annual 2, Opus 5.5 named the tape
//                   pull 6/6 (High, colour-breaking) and the comparison named
//                   it 6/6; Opus 5 found it 0/6 and said "cover matches" 6/6.
//                   Zero false positives on ASM 55 / ASM 64 across 24 passes.
const PROMOTED = {
  K1: '2026-10-11',
  X1: '2026-10-11',
  D2: '2026-12-22',   // one spine fold, one entry: MAE 0.55 vs 0.57-0.63 live, double spine entries 27% -> 1%
  W5: '2026-12-24',   // pence stamps and printed job numbers not defects; dates and shop marks Low; owner names full severity. Stamp books pass; 33-book grades unmoved
};


// ── D1: PARKED BEFORE IT RAN. Matt's objections, 2026-10-12, and they hold ──
// Written, then withdrawn the same day. Kept only so nobody rebuilds it.
//   Q1 cover attached   — cannot be answered by asking. The Main's four photos
//                         do not show the staple area. FF 51's detachment is
//                         visible on the inside front cover, which a Main never
//                         sees. A question does not create the evidence.
//   Q2 large stain      — already asked. Not a new category.
//   Q3 whole-book crease— already asked. "A bend is a bend." Relabelling an
//                         existing check is not a new capability.
//   Q4 overall soiling  — ACTIVELY HARMFUL. Soiling is already OVER-reported
//                         across the set. This would add false positives to a
//                         defect that needs fewer, not more.
//   Q5 lies flat        — same problem as Q1. The spine photo is already the
//                         attempt at this, and photos answer it poorly.
// Matt's summary, which is the part worth keeping: "you're acting like you've
// suddenly invented a whole new method for finding something we haven't been
// looking for." Six months of prompt work had already asked most of this. The
// arm was pattern-matching "defects missed -> add a check" for the seventh time.
// WHAT WAS SKIPPED: establishing whether the damage is VISIBLE in the four Main
// photos at all, before writing any prompt. That costs nothing and does not need
// the model. Do that first.
// ── (original reasoning follows) ───────────────────────────────────────────
// ── D1: THE DEFECTS THAT PUT A BOOK BELOW 5.0 ARE WHOLE-BOOK CONDITIONS ─────
// Built 2026-10-12 from the grade-parity round (13 books, 6 reps, live 5.53).
//
// THE FINDING THAT MOTIVATES IT, and it is not "we over-grade".
// Sorted by TRUE grade, the error is almost entirely at the bottom:
//     low  3.5-4.5   n=4   +1.42
//     mid  5.5-7.0   n=7   +0.39
//     high 8.5-9.0   n=2   +0.01
// corr(truth, error) = -0.59; fitted, predicted = 0.70 x truth + 2.55. High-
// grade books are already right. A 3.5 reads 5.0.
//
// AND THE CAUSE IS DETECTION, NOT CALIBRATION. Defects found per pass:
//     books graded <= 4.5   6.79
//     books graded >= 8.5   3.50
// A 3.5 book should carry far more than twice the defects of a 9.0. It does
// not. The low-grade books read high because the damage that put them there is
// never named, so there is nothing to deduct for.
//
// WHAT WAS MISSED, from the grading labels (grader_notes.csv):
//   FF 51  (CGC 3.5, read 5.08) — CGC: staple detached, stain interior front
//     cover, stain interior back cover, moderate creasing to cover. Matt adds
//     that the cover is DETACHED and there is a severe water stain, and that
//     those two are most of why it is a 3.5. Robograder listed: spine wear,
//     corner wear, edge wear, tanning. No detachment. No stain. No creasing.
//   ASM 129 (CGC 4.5, read 6.42) — CGC: Whole Book Wear, Right Center Whole
//     Book Crease, Whole Book Soiling, Whole Book Bend, Left Center Back Cover
//     Large Crease Breaks Color. Robograder: "Front presents bright and glossy,
//     with light wear at the spine edge and a soft bottom-left corner."
//
// THE PATTERN IN THE MISSES: every one is a WHOLE-BOOK condition — the book as
// an object — and the prompt has no check for any of them. Its checks walk
// regions: corners, edges, spine, tape, paper loss. A cover hanging off its
// staples, a stain across half a page, a crease running the length of the book,
// overall grime, a bend through the whole stack: none of these is a region, so
// the region walk never asks about them and they are silently absent.
//
// D1 ADDS ONE CHECK, placed BEFORE the region walk, because by Phase 1's own
// warning ("once you name something a lesser defect you stop reconsidering it")
// the order matters. It asks five yes/no questions about the object, and it
// states the grade consequence, because naming a detached cover and then
// seating the book at 6.0 anyway would be the same failure one step later.
//
// WHY ONLY ONE ARM. Session 22 ran six arms chasing defect COUNT and each one
// produced a new theory that falsified the last. The discipline here: one
// change, one mechanism, a decision rule fixed in advance, and no second arm
// until this one has reported.
//
// PASS / FAIL, SET BEFORE THE ROUND RUNS:
//   PASS  the four low-grade books (FF 51, ASM 129, ASM 28, ASM 41) improve by
//         >= 0.5 on mean delta, AND the two high-grade books (ASM 55, ASM 64)
//         move less than 0.3, AND the three already-accurate books (ASM 97,
//         MFC 65, ASM 34) do not drop more than 0.3.
//   FAIL  the high-grade or already-accurate books lose more than that. That is
//         invented damage, and it is worse than the problem being fixed.
//   NULL  low-grade books move less than 0.3. Then the misses are not about the
//         prompt lacking a question, and the next thing to test is whether the
//         Main's four photos physically show the damage at all — FF 51's
//         detachment is clearest on the inside front cover, which a Main never
//         sees. 10-image sets now exist for ASM 11, ASM 97, ASM 129 and FF 51.
//   Do NOT read the overall mean. Read the three bands.
const D1_FIND = "CHECK 0 \u2014 REFERENCE COMPARISON";
const D1_REPL = `CHECK 0a \u2014 THE BOOK AS AN OBJECT (do this FIRST, before any region-by-region walk). Step back from the surface and ask five questions about the whole book. Each is grade-limiting on its own, and each is routinely missed because it is not located in any one corner or edge:
1. IS THE COVER STILL ATTACHED? Look at the staple area and the spine fold. A cover detached at one or both staples, or hanging by a partial tear, or separated from the interior along the fold, is a MAJOR structural defect \u2014 name it "Cover detached" or "Cover partially detached" and say which staple. A detached cover caps a book in the Good range or below no matter how clean the artwork is.
2. IS THERE A STAIN OR DISCOLOURATION COVERING A LARGE AREA? Not edge tanning, which is normal ageing \u2014 a patch, tidemark, ring or spreading discolouration that covers a meaningful fraction of a face or page. Water damage leaves a hard-edged tidemark and often cockled, wavy paper. Name it "Stain" or "Water damage", give its extent as a fraction of the face, and treat a large one as grade-limiting in the Good to Very Good range.
3. IS THERE A CREASE OR BEND RUNNING THROUGH THE WHOLE BOOK? A fold or bend that passes through the cover and continues into the interior pages \u2014 often visible as a soft ridge across the full height or width, or as a corner that does not lie flat through the stack. This is not "corner crease". Name it "Whole-book crease" or "Whole-book bend".
4. IS THE BOOK SOILED OVERALL? Not one fingerprint \u2014 a general grubbiness, dulling or grey cast across a whole face, the look of a book handled for decades. Name it "Soiling" and give the face.
5. DOES THE BOOK LIE FLAT AND HOLD TOGETHER? Cockling, waviness, a warped or rolled spine, pages proud of the cover, a stack that fans open.
ANSWER ALL FIVE BEFORE MOVING ON. If the answer to any is yes, that defect goes in the defects array with its own entry \u2014 it is never folded into "edge wear", "corner wear" or "tanning", and it is never omitted because the cover art still presents well. A book can look bright and glossy in a photograph and still be a 3.5 because of one of these five. If the answer to all five is no, say nothing about them and continue \u2014 do not invent any of them to fill the list.

CHECK 0 \u2014 REFERENCE COMPARISON`;

function defectsFirst(prompt) {
  const bad = why => { throw new Error('variant O1: ' + why + ' - the output schema was edited; fix lib/ablation.js'); };
  const start = prompt.indexOf('\n{\n  "gateResult": "COMIC"');
  const end = prompt.indexOf('\n}', start + 2);
  if (start < 0 || end < 0) bad('schema not found');
  const lines = prompt.slice(start + 3, end).split('\n');
  const take = key => { const i = lines.findIndex(l => l.startsWith('  "' + key + '":')); if (i < 0) bad('no "' + key + '" line'); return lines.splice(i, 1)[0]; };
  const grade = take('grade'), prose = take('aiAssessment'), refc = take('referenceComparison');
  const a = lines.findIndex(l => l === '  "roboGrade": {'), b = lines.findIndex((l, i) => i > a && l === '  },');
  if (a < 0 || b < 0) bad('no roboGrade block');
  const rg = lines.splice(a, b - a + 1), inner = rg.slice(1, -1);
  const d0 = inner.findIndex(l => l === '    "defects": ['), d1 = inner.findIndex((l, i) => i > d0 && l === '    ],');
  const v = inner.findIndex(l => l.startsWith('    "version":')), sc = inner.findIndex(l => l.startsWith('    "score":')), rf = inner.findIndex(l => l.startsWith('    "restorationFlags":'));
  if (d0 < 0 || d1 < 0 || v < 0 || sc < 0 || rf < 0) bad('roboGrade fields');
  const comma = l => l.replace(/,?$/, ',');
  const used = new Set([v, sc, rf]); for (let i = d0; i <= d1; i++) used.add(i);
  const rest = inner.filter((_, i) => !used.has(i)).map(comma);
  const block = [rg[0], comma(inner[v]), ...inner.slice(d0, d1 + 1), comma(inner[rf]), ...rest, inner[sc].replace(/,$/, ''), rg[rg.length - 1]];
  const at = lines.findIndex(l => l.startsWith('  "pageQuality":')); if (at < 0) bad('no pageQuality');
  lines.splice(at + 1, 0, ...block, refc, grade, prose);
  const note = '\nWRITE THE FIELDS IN EXACTLY THE ORDER SHOWN. The defects array comes before every score and before the grade on purpose: list what you found first, then derive the scores and the grade from that list.\n';
  return prompt.slice(0, start) + '\n' + note + '\n{\n' + lines.join('\n') + prompt.slice(end);
}

export const CLAUSES = {
  // ── A arms: clauses that tell the model NOT to call a defect. The hypothesis
  // is that a model better calibrated about its own uncertainty obeys these
  // MORE often, which would produce 5.5's exact signature: fewer defects, a
  // higher grade, and LOWER variance than Opus 5.
  A1: {
    label: 'EVIDENCE STANDARD — do not manufacture minor wear / under-grading a clean book is a HARD ERROR',
    kind: 'remove',
    from: '  • Clean high-grade books are common and legitimate.',
    to: '\n'
  },
  A2: {
    label: 'PRESENCE vs SEVERITY — if unsure whether a defect is PRESENT, omit it',
    kind: 'remove',
    from: '  • PRESENCE vs SEVERITY uncertainty:',
    to: '\n'
  },
  A3: {
    label: 'CHECK EACH PASS tail — "Absence is fine — do not invent"',
    kind: 'remove',
    from: ' Absence is fine — do not invent; only list what you actually see.',
    to: '\n'
  },
  A4: {
    label: 'banded-wear GUARD — never as a precautionary hedge on a clean-presenting book',
    kind: 'remove',
    from: 'GUARD (per the EVIDENCE STANDARD):',
    to: '\n'
  },
  A5: {
    label: 'the 4–8 written-defect limit (raised rather than deleted — three later rules refer to it)',
    kind: 'replace',
    pairs: [
      ['a typical Silver Age book has 4–8 worth noting, not 12–15.',
       'list every defect you can actually see.'],
      ['the 4–8 limit governs how many you WRITE', 'the listing limit governs how many you WRITE'],
      ['(which defects the 4–8 cap may drop)', '(which defects the listing limit may drop)']
    ]
  },

  // ── R arms: the COUNTERWEIGHTS. These were added to pull Opus 5 down off
  // specific over-grades. They were sized against Opus 5, so on 5.5 they may be
  // mis-sized rather than needing removal. Removing them from Opus 5 also
  // measures how much of its good bias is the prompt rather than the model —
  // worth knowing whatever ships.
  R1: {
    label: 'CUMULATIVE-FRONT-DEFECT RULE (Front ≤ 30)',
    kind: 'remove',
    from: 'CUMULATIVE-FRONT-DEFECT RULE:',
    to: 'MID-GRADE EXTENSION:'
  },
  R2: {
    label: 'LIGHT-ACCUMULATION-ACROSS-FACES (Front ≤ 37, seats in the Fine band)',
    kind: 'remove',
    from: 'LIGHT-ACCUMULATION-ACROSS-FACES',
    to: 'EYE APPEAL IS NOT A SCORE'
  },
  R3: {
    label: 'BUT wear that IS visible is NOT clean — count it fully',
    kind: 'remove',
    from: '  • BUT wear that IS visible is NOT clean',
    to: '\n'
  },

  // ── S1: BIND THE DEFECT INDEX TO SEVERITY ────────────────────────────────
  // THE EVIDENCE (handoff §56). Grade is an almost deterministic function of
  // severity-weighted defect load: load (High=3, Med=2, Low=1) against grade is
  // r = -0.967 on Opus 5 and r = -0.976 on Opus 5.5. The engine is faithful.
  // Mean load is 8.5 on Opus 5 and 5.3 on 5.5, a 37% drop, and the per-book load
  // drop against the per-book grade gap is r = -0.830. The whole gap is load.
  //
  // Load is count x severity, which is why every single-factor investigation
  // failed: count alone is r = -0.17, and mean severity moves only 1.82 -> 1.68.
  // Neither is dramatic. The product is.
  //
  // WHY THIS SHAPE OF RULE. api/assess.js already injects the CGC defect index,
  // but its legend says "use only to sanity-check the ceiling" — advisory, and
  // advisory is the instruction class 5.5 ignores (A2 null, §53; R1/R2 null and
  // it returns Front 45 against a "MUST be <= 37", §52). This makes the index a
  // LOOKUP that assigns severity: find the row, compare redStart to the working
  // grade, set severity. Not a judgement and not a cap — a table read.
  //
  // ASM 8 is the case it is built from. Opus 5 calls the missing piece High on
  // all three reps and grades 3.5. 5.5 called it High once (3.5), named it
  // something else once (4.0), and did not list it at all once (4.0). The index
  // has missing piece cover at [0.5, 0.5] — red at every grade.
  S1: {
    label: 'bind the CGC defect index to severity assignment, with aliases',
    kind: 'insert',
    after: 'Use only to sanity-check the ceiling for defects you actually observe.',
    text: '\n\nINDEX-BOUND SEVERITY — APPLY THIS AS A LOOKUP, NOT A JUDGEMENT. For every defect you record, find its row in the index above, then: if the row\'s <red> value is AT OR BELOW the grade this book would otherwise receive, that defect is grade-limiting here and its severity is HIGH — not Med, however ordinary the defect looks. If <red> is above that grade but <yellow> is at or below it, severity is MED or LOW on its own merits. If <yellow> is above that grade, the defect is minor and severity is LOW. Worked example: a book presenting around 4.0 that carries a missing piece — missing piece cover is 0.5/0.5, so <red> 0.5 is at or below 4.0, and the missing piece is HIGH. A book presenting around 8.0 with soiling — soiling is 7.0/9.0, so <red> 9.0 is above 8.0 and <yellow> 7.0 is at or below it: Med or Low on its merits. Do this before scoring any category. Severity assigned this way is not negotiable downward on the grounds that the book otherwise presents well.\n\nTHE INDEX USES CGC VOCABULARY AND YOU DO NOT. Match by meaning, never by exact wording — a defect you can name is in the index under CGC\'s term for it. ALIASES: ' + ALIAS_BLOCK + '. If a defect genuinely has no row, score it on its merits and do not treat the absence as evidence that it is minor. CORNER WEAR / CORNER BLUNTING HAS NO ROW ON PURPOSE and is the case that matters most: it is handling damage carried by the CGC grade-tier definitions, not by this index. Do NOT read it onto the bindery chip or bindery tear rows \u2014 those are MANUFACTURING defects, which is why they only turn red at 8.0 and are excused below it, and corner wear is not excused below it.'
  },
  // ── W1: SEVERITY IS A LOOKUP, AND LOW IS NOT A DEFAULT ───────────────────
  // Built 2026-10-03 from the enumeration probe (handoff §62/§63), which
  // relocated the gap after six arms had aimed at the wrong thing.
  //
  // THE EVIDENCE. Given a 450-token prompt with nothing competing, 5.5 and
  // Opus 5 enumerate the SAME NUMBER of defects on the five mid-grade books
  // that carry the entire +0.63 bias -- 10.5 against 10.2. What differs is
  // severity:
  //
  //                        mean severity   Med-or-High per book
  //     Opus 5.5                1.06              0.7
  //     Opus 5                  1.46              4.7
  //     Matt's ground truth       --              5.0
  //
  // On the HIGH-grade books both models sit at exactly 1.00 and agree. On the
  // wrecked books (ASM 1/8/11) 5.5 escalates fine and finds MORE than Opus 5.
  // So 5.5 is not severity-blind; it specifically will not escalate MID-GRADE
  // wear. Load is count x severity, and six arms spent themselves on count.
  //
  // WHY THIS IS NOT A RESTATEMENT. SEVERITY CALIBRATION already carries most of
  // these rules, and 5.5 is not missing them -- it is VIOLATING them:
  //   * "Partial spine stress lines" is listed under MED and there is NO Low
  //     tier for spine stress lines at all. 5.5 assigns Low to 10 of 18.
  //   * "Three or more corners with significant damage" is listed under HIGH.
  //     5.5 lists corner wear across multiple corners and calls it Low 27 of 27.
  //   * "Light tanning that affects gloss" is MED; Low is reserved for tanning
  //     "visible only in raking light". 5.5 assigns Low to 20 of 20.
  // A rule the model reads and declines to apply does not get obeyed harder when
  // reworded -- that is what R1/R2 proved. So W1 does not reword the rubric. It
  // converts it into an ORDERED PROCEDURE with the Low escape hatch closed and
  // the corner test made arithmetic, which is the one instruction type that has
  // ever moved this model (S1 fired 3/3 exactly where it bound a lookup).
  //
  // NO INVENTION PRESSURE. This is a floor on SEVERITY, not on COUNT. Every
  // defect it relabels is one the model already recorded; nothing here asks for
  // another entry, and no target number appears. ASM 55 and ASM 64 remain the
  // invention check.
  //
  // CALIBRATED TO OPUS 5, NOT TO MATT. Matt's sheet is one untrained opinion
  // with n=1 per type per book, and he said so himself. Opus 5 sits at -0.04 to
  // -0.17 against PSA, the only third-party truth available. Where the two
  // disagree -- corner blunting, which Matt calls Low 4 times of 5 and Opus 5
  // calls Med 7 times of 8 -- this follows Opus 5 AND the prompt's own existing
  // 3-or-more-corners rule. Excluding corner wear would have halved the
  // expected effect and made the arm unmeasurable.
  //
  // THE DO-NO-HARM SHAPE. Opus 5 already assigns Med to spine stress (14/14)
  // and corner wear (7/8), so the floor is close to a no-op for it there. The
  // one place it will bind on Opus 5 is tanning (11 Med / 7 Low). That is the
  // measured risk and it is why the Opus 5 round is not optional.
  W1: {
    label: 'Severity by ordered lookup: close the Low default, count corners, no Low tier for spine stress',
    kind: 'insert',
    after: '  Page quality is NEVER assigned a severity — it is a descriptive observation, not a defect.',
    text: '\n  SEVERITY IS ASSIGNED BY LOOKUP, NOT BY FEEL. For every defect you have recorded, work the three lists above TOP-DOWN and take the FIRST line that matches what you can see. LOW IS NOT A DEFAULT — it is reachable only when no HIGH line and no MED line matches. Three cases account for almost every misassignment:\n    • SPINE STRESS LINES HAVE NO LOW TIER. Read the lists again: Low contains no entry for them. Any spine stress line you can see as a distinct line is at minimum "Partial spine stress lines" = MED. Full-length with colour loss = HIGH.\n    • CORNERS ARE COUNTED, NOT FELT. Count the corners that show blunting, rounding, rub-through or colour break, then read the count off: ONE corner = LOW, TWO = MED, THREE OR MORE = HIGH. Do the count before you choose the word. If you have written corner wear on three or four corners and labelled it Low, you have contradicted the HIGH line above.\n    • TANNING IS MED AS SOON AS IT AFFECTS GLOSS, or reads as a continuous band along any full edge. Low is reserved for tanning "visible only in raking light" — that is the whole Low entry, and a band you can see in ordinary light is not it.\n  None of this adds a defect. It assigns the right severity to defects you have ALREADY recorded, and a clean book with few defects still has few defects.'
  },
  // ── C1: FEW-SHOT ANCHORS IN THE BAND WHERE THE MODELS DISAGREE ───────────
  // Built 2026-10-03 after Matt corrected the objective (handoff §66).
  //
  // THE OBJECTIVE CHANGED. Everything up to W1 scored 5.5's bias against PSA.
  // Matt: "PSA just graded 57 and 67 too low... I'd like 5.5 to be at least
  // grading like 5. The goal isn't necessarily to hit PSA's results as closely
  // as possible." Measured model-to-model instead of against PSA:
  //
  //     mean (5.5 PG - Opus 5 PG), 11 books:  baseline +0.432
  //                                           V3       +0.461
  //                                           W1       +0.477
  //
  // So the job is ~0.2, not ~0.7 — and no arm has moved THIS metric either.
  //
  // AND THE DISAGREEMENT IS SOMEWHERE ELSE THAN PSA ERROR SUGGESTED. ASM 57 and
  // ASM 67, the two worst books against PSA, are near-agreements model to model
  // (+0.33, +0.50). The real disagreements are ASM 29 +1.00, ASM 34 +1.00,
  // ASM 28 +0.92 — and on ASM 29, ASM 34 and ASM 64, 5.5 is CLOSER to PSA than
  // Opus 5 is. Closing those moves 5.5 away from PSA. That is Matt's call,
  // taken deliberately: consistency with the shipped product is a business
  // requirement independent of PSA truth.
  //
  // WHY FEW-SHOT AND NOT ANOTHER RULE. W1 is the reason. It moved 5.5's
  // severity profile onto Opus 5's exactly (mid-band mean severity 1.13 -> 1.50
  // against Opus 5's 1.48; Med-or-High per book 1.9 -> 4.1 against 4.6) WITHOUT
  // inventing defects — and the declared grade did not move at all. Within-book,
  // load CHANGE vs PG CHANGE is r = -0.24. The inventory channel is closed; the
  // declared grade is a holistic judgement, and a holistic judgement answers to
  // worked examples, not to inventory rules.
  //
  // THE EXISTING ANCHORS LEAVE THE BAND EMPTY. CALIBRATION EXAMPLES carries
  // four: 0.5, 1.5, 6.0, 8.5. Nothing between 1.5 and 6.0 at all, and the one
  // mid anchor is "8 individually-minor defects, NONE colour-breaking -> 6.0".
  // Every book where the models disagree sits in 4.5-6.0.
  //
  // THE DISCRIMINATOR IS COLOUR BREAKING, AND IT CAME OUT OF OPUS 5'S OWN
  // OUTPUT. Opus 5 on the three disagreement books, representative reps:
  //   ASM 34 -> 6.0 : 3 Med + 2 Low, NONE colour-breaking (Front 35/50)
  //   ASM 29 -> 5.0 : 4 colour-breaking Med across front/spine + Med tanning
  //                   + 1 Low (Front 28/50)
  //   ASM 28 -> 4.5 : 3 colour-breaking Med front + a HIGH colour-breaking
  //                   spine defect + 2 Low back (Front 25/50)
  // Same ~7-defect picture, seated a grade and a half apart by how many of the
  // Meds break colour. 5.5 gives those books 7.00 / 5.92 / 5.50 — it is not
  // pricing colour breaks. The count of colour-breaking defects is ARITHMETIC,
  // which is the one instruction type that has ever bound on this model.
  //
  // CALIBRATED TO OPUS 5 BY CONSTRUCTION, which is now the stated target, so
  // "must not hurt Opus 5" is close to true by design — these anchors describe
  // what it already does. The Opus 5 round still has to confirm it.
  //
  // HONEST LIMITATION, STATED BEFORE THE RUN: these three anchors are derived
  // from three of the thirteen calibration books. That is calibrating on the
  // calibration set. They are written as generic defect pictures — counts,
  // severity mix, colour-break count, face — and name no book, so they should
  // generalise; but a pass on this set is weaker evidence than a pass on an arm
  // built from outside it, and the next round after a pass should be fresh books.
  //
  // NO 7.0 OR 7.5 ANCHOR, deliberately. That is where both models already agree
  // and only PSA dissents. Adding one there would be chasing PSA, which is no
  // longer the objective.
  C1: {
    label: 'Few-shot anchors at 4.5 / 5.0 / 6.0, with colour-breaking count as the discriminator',
    kind: 'insert',
    after: '- A few minor defects only — one color-breaking spine crease, light corner wear — on an otherwise clean, glossy, flat book → 8.5. Few, light defects on a well-kept copy earn a high grade.',
    text: '\n- Five or six defects, mostly Med, NONE of them color-breaking — blunted corners, light tanning, partial spine stress lines, a soft crease, light soiling — on a book that is otherwise flat and reasonably glossy → 6.0, with Front around 35 of 50. This is the ceiling for an accumulated-wear book: without color breaks, Med accumulation seats at 6.0 and not above it.\n- The SAME SIZE of list, six or seven defects, but THREE OR MORE of the Med defects are COLOR-BREAKING (a color-breaking corner, a color-breaking edge, color-breaking spine stress) → 5.0, with Front around 28 of 50. Count the color-breaking entries before choosing the grade: the list length is the same as the 6.0 case and the grade is a full point lower. Color breaking is what separates them, not the number of defects.\n- That same picture PLUS one HIGH-severity color-breaking defect on the spine or a cover — full-length spine wear with color loss, or a color-breaking crease running a long way → 4.5, with Front around 25 of 50. One High color-breaking defect on top of color-breaking Med accumulation takes another half grade.\nTHE RULE THESE THREE TEACH: in the 4.5-6.0 band the defect COUNT is nearly constant and the grade is set by how many defects break color. Count them. Do not read a seven-defect list with four color breaks as a 6.0 or a 7.0 because the individual defects each look ordinary.'
  },
  // ── G1: THE ROUTER. COUNT THE ARRAY INSTEAD OF READING THE PROSE. ────────
  // Built 2026-10-05 from the grade-reasoning diagnostic (handoff §67), the
  // first time this project captured what the models SAY rather than what they
  // score. Precedent: S15's latency problem was unsolvable until v3.97-d2
  // captured rawText; the fix that followed was one broad instruction aimed at
  // the mechanism the capture revealed, and latency went 53s -> 17-23s.
  //
  // WHAT THE DIAGNOSTIC SHOWED. Both models end on the identical construction —
  // "accumulated wear across faces seats this at a predicted CGC X.X". Same
  // procedure. What differs is the adjective fed into it. Over 15 assessments
  // each on the five mid-grade books:
  //
  //     softening words / damage words     Opus 5  34 / 31     Opus 5.5  76 / 19
  //
  // Same book, same photos: "multiple stress lines with light color loss"
  // (Opus 5) vs "faint spine-edge stress" (5.5); "a visible vertical crease/bend
  // running down the right side" vs "a soft bend"; "corner wear at all four
  // front corners" vs "soft corners".
  //
  // AND THE PROMPT ROUTES ON THAT ADJECTIVE. Two competing caps sat in the same
  // block: CUMULATIVE-FRONT fired on "widespread soiling + multiple additional
  // defects" (Front <= 30, CGC 3.0-4.5), LIGHT-ACCUMULATION-ACROSS-FACES fired
  // when "EVERY defect is individually LOW" (Front <= 37, grade seats 6.0-7.5).
  // Measured front sub-scores, 15 assessments each:
  //
  //     <= 30 (strict rung)      Opus 5  13/15        Opus 5.5   3/15
  //     31-37 (light rung)       Opus 5   2/15        Opus 5.5  12/15
  //
  // NEITHER MODEL IS IGNORING THE RULES. Each pins to a cap; they pin to
  // different ones, and an adjective is the switch. On ASM 34 5.5 returned
  // Front 37 three times running — exactly the cap.
  //
  // WHY THIS EXPLAINS THE W1 AND C1 NULLS. W1 moved 5.5's severity labels onto
  // Opus 5's profile and the grade did not move; C1 added anchors expressed in
  // array terms and the grade did not move. Both fixed the ARRAY while the
  // router read the PROSE. Counting the array as it stands today:
  //
  //     fires C>=3 or D>=4 on the 5 mid books    Opus 5  3/5 [28 29 41]
  //                                              5.5 shipping  0/5
  //                                              5.5 + C1 + W1 3/5 [28 29 41]
  //
  // With C1+W1 the array ALREADY routes identically to Opus 5. The array was
  // never the problem after W1 — the router was.
  //
  // WHAT G1 DOES. Replaces the three overlapping caps with ONE ordered ladder
  // whose rungs are decided by counting the defects array (colorBreaking count,
  // Med-or-High count, faces-with-wear count) and states explicitly that the
  // counts decide and the adjectives do not. Nothing is added to the inventory
  // and no count floor is introduced: it reads the entries already written.
  //
  // MUST RUN WITH C1 AND W1. G1 alone reads shipping-5.5's array, which carries
  // 1.9 Med-or-High and 1.1 colorBreaking per mid book and fires rung 1 on 0 of
  // 5. W1 is what puts the counts there. These three are one change in three
  // places, and a pass does not attribute between them.
  //
  // PREDICTED, BEFORE THE RUN: ASM 28, 29 and 41 drop to rung 1 (Front <= 30,
  // grade 3.0-5.5) from the 35/35/31 they score now. ASM 34 and ASM 48 stay on
  // rung 2 and keep 7.0 and ~6.2 — which are PSA 7 and PSA 6.5, i.e. closer to
  // truth than Opus 5's 5.67 and 5.50. Matt's call, 2026-10-05: fix the router
  // so both models land where the prompt intends, accepting that Opus 5 is
  // currently misrouting those two into a rung its own text labels CGC 3.0-4.5.
  G1: {
    label: 'Front-cap ladder routed by counting the defects array, not by narrative adjectives',
    kind: 'replace',
    pairs: [[FIND_G1, REPL_G1]]
  },
  D1: {
    label: 'PARKED, never run — see the note above. WHOLE-BOOK CONDITIONS: new CHECK 0a — detached cover, large stain, whole-book crease/bend, overall soiling, does it lie flat',
    kind: 'replace',
    pairs: [[D1_FIND, D1_REPL]]
  },
  // ── K1: CHANGE THE ONE NUMBER THE MODEL DEMONSTRABLY OBEYS ───────────────
  // Built 2026-10-05 after four powered arms (V3, W1, C1, G1) moved nothing.
  //
  // WHAT THE FOUR ARMS ESTABLISHED. 5.5 lands on Front 37 and ~CGC 6.0 for a
  // mid-grade book and no prompt text moves it. But it is not ignoring the
  // prompt — it PINS to 37 with a consistency that only a binding cap explains:
  //
  //   mid-book fronts, 5.5 + G1 + C1 + W1 (30 assessments)
  //   20 28 28 30 30 33 33 34 35 36 36 36 36 36 37 37 37 37 37 37 37 37 37 37
  //   37 37 37 37 40 46        <- fourteen of thirty are EXACTLY 37
  //
  // Opus 5 on the same books sits at 26 / 28 / 33 / 27 / 31, because it routes
  // into CUMULATIVE-FRONT (<= 30) instead. The cap 5.5 obeys is the one in
  // LIGHT-ACCUMULATION-ACROSS-FACES, and that cap is set for Opus 5's routing,
  // not 5.5's.
  //
  // SO K1 CHANGES THAT NUMBER AND NOTHING ELSE. 37 -> 30, and the band it
  // states, 6.0-7.5 -> 4.5-6.0, so the declared grade follows the sub-score
  // rather than floating free of it. One edit, one rule, visible to anyone
  // reading the prompt.
  //
  // THIS IS A CALIBRATION CONSTANT AND SHOULD BE READ AS ONE. It is not a
  // mechanism. It differs from the per-band grade subtraction Matt rejected on
  // 2026-10-05 in the way that mattered to him: that one removed points from a
  // finished grade with no stated reason and would read as an unexplained bug
  // to the next person who looked. This changes one number inside an existing,
  // named rule, in the exact place the divergence was measured. It does not
  // explain WHY 5.5 routes differently — nothing we have written does.
  //
  // RUN ALONE, NOT WITH C1/W1. Those two are each a confound and neither moved
  // the grade. K1 alone tests one variable against the shipping prompt, and if
  // it works the shipped diff is a single number.
  //
  // MUTUALLY EXCLUSIVE WITH G1 — G1 replaces this whole rule, so the two cannot
  // be combined. applyAblation will throw if both are requested, which is the
  // intended behaviour.
  //
  // ── THE RISK, STATED BEFORE THE RUN ─────────────────────────────────────
  // The rule's CONDITION — "wear on 3+ of the four faces" — is satisfied by
  // nearly every book in the calibration set, high-grade ones included:
  //
  //   ASM 55 (PSA 8.5)  wear on 3.7 faces, Front 45
  //   ASM 57 (PSA 7)    wear on 3.8 faces, Front 45
  //   ASM 67 (PSA 7)    wear on 3.8 faces, Front 46
  //
  // The model does NOT apply the cap to those books today — it applies it only
  // to books it already reads as mid-grade. That is circular, and it is the
  // only thing protecting the high end. If 5.5 ever applies the condition
  // literally, those three lose 15-16 front points and fall from ~8.5 to the
  // mid 5s.
  //
  // THAT IS THE PRIMARY FAIL CONDITION FOR THIS ROUND, not a caveat. If ASM 55,
  // 57 or 67 drop more than ~0.3, K1 fails outright regardless of what the mid
  // books do, and the next move is to bound the rule's condition rather than
  // its number.
  K1: {
    label: 'LIGHT-ACCUMULATION-ACROSS-FACES: Front cap 37 -> 30, stated band 6.0-7.5 -> 4.5-6.0',
    kind: 'replace',
    pairs: [[FIND_K1, REPL_K1]]
  },
  // ── X1: MAKE THE REFERENCE COMPARISON RECONCILE, AND DEFINE A TAPE PULL ──
  // Built 2026-10-05 from assessment C2N3BX (Fantastic Four Annual #2, v5.45,
  // Opus 5, RG 7.5 / PG 7.0) plus a full-export audit.
  //
  // WHAT HAPPENED ON C2N3BX. The cover carries an obvious tape pull on the green
  // cloak left of Doom's face — a pale irregular blotch of bare paper sitting in
  // the middle of a dark colour field — and a colour-breaking crease to the
  // right of his face. The ComicVine reference shows clean unbroken art in both
  // places. The only two Front defects listed were corner wear and edge wear,
  // and the model's referenceComparison field said:
  //
  //     "Cover matches the reference with all printed elements intact;
  //      no paper loss or tape detectable."
  //
  // THIS IS NOT AN OUTLIER. Audited across the full export:
  //   * 722 assessments carry a referenceComparison, in 563 DISTINCT strings —
  //     so the check is not literally boilerplate, and when it deviates it finds
  //     the right things: added marker writing, pencil signatures, spine-edge
  //     chipping, foxing misread as printed art.
  //   * But of the 201 assessments whose OWN defects array lists tape, a missing
  //     piece, paper loss, a tear or chipping, **170 still say the cover matches
  //     the reference.** It contradicts the same pass's own findings 85% of the
  //     time.
  //
  // Matt's read was "it's boilerplate, I don't think it actually works". Closer
  // to right than Claude's first framing of C2N3BX as a one-off failure.
  //
  // TWO EDITS, ONE MECHANISM: the model is not reconciling what it SAW against
  // what it WROTE.
  //
  //   1. The comparison becomes a RECONCILIATION written last, not a first
  //      impression written early. If the defects array contains a structural
  //      defect, the comparison must place it against the reference or the
  //      defect must be deleted — reporting both is forbidden. Plus a line
  //      redirecting the comparison to look for what is PRESENT that should not
  //      be (a pale patch inside printed art), not only for what is missing.
  //
  //   2. A new CHECK 1b defining a TAPE PULL. There is currently NO definition
  //      anywhere in the prompt. CHECK 1 defines tape by geometry — straight,
  //      parallel, machine-cut edges — which is tape PRESENT and describes the
  //      exact inverse of a pull. CHECK 2 (paper loss) misses it because the
  //      cover silhouette stays intact and nothing shows through. "Tape pull"
  //      appears in the prompt only as a tier allowance (~1/4" at 8.0, ~1/8" at
  //      9.0): named as grade-limiting, never described.
  //      Written in original wording from the defect's visual signature and the
  //      grade bands, not from CGC's prose — same rule CGC_GRADE_TIERS was
  //      written under.
  //
  // DELIBERATELY SEPARATE FROM THE 5.5 CALIBRATION. This is a DETECTION change
  // and it will add defects, which moves grades. Never run it in the same round
  // as a K/W/C/G grading variant or neither measurement means anything.
  //
  // MEASURE IT ON WHAT IT FINDS, NOT ON THE GRADE: does the tape pull on
  // FF Annual 2 get named, and does the referenceComparison stop saying "matches"
  // on books whose own list contains structural damage? The 85% figure is the
  // baseline to beat.
  X1: {
    label: 'Reference comparison must reconcile against the defect list; new CHECK 1b defines a tape pull',
    kind: 'replace',
    pairs: [[X1_ANCHOR, X1_RECONCILE], [X1_TAPE_FIND, X1_TAPE_REPL]]
  },
  // ── V3: STOP PHASE 1 SUPPRESSING THE THREE DEFECTS THAT CARRY THE GAP ────
  // Written after reading the ENTIRE prompt end to end for the first time
  // (handoff §59) rather than grepping it, which is how four earlier "absences"
  // turned out to be present all along.
  //
  // THE EVIDENCE. The whole Opus 5 -> 5.5 gap is that 5.5 REPORTS LESS: at the
  // same defect load it scores a face about 4 points LOWER, so its scoring is if
  // anything stricter. Mean front load 5.2 vs 3.4. And the un-indexed half of
  // that gap — the larger half — is corner wear, edge wear and spine wear, the
  // three most-reported defect types in the entire eval corpus (213 / 175 / 97).
  //
  // Reading Phase 1, two clauses suppress exactly those three by name:
  //
  //   EVIDENCE STANDARD: "'Edge wear', 'corner wear', and 'spine wear' are the
  //   most-fabricated defects — never list them as a hedge, a default, or an
  //   expectation that 'a book this old must have some'."
  //
  //   DEFECT PRIORITIZATION: low-impact types "should be the first folded into a
  //   banded summary (OR DROPPED) when space is tight: light spine/edge wear,
  //   corner wear/blunting, soiling, small non-color-breaking creases, bends."
  //
  // A model that follows instructions more literally will suppress the three
  // defect classes the prompt names as suspect, and will take a licence to drop
  // more readily. That is the shape of what 5.5 does.
  //
  // WHY THIS AND NOT THE PHASE 2 WORK. Phase 2 already carries at least six
  // separate anti-over-grading mechanisms (MID-GRADE GUARD, CUMULATIVE-FRONT,
  // LIGHT-ACCUMULATION-ACROSS-FACES, the defect index ceiling, banding in two
  // places, four worked CALIBRATION EXAMPLES). Four arms aimed there did
  // nothing. All of it operates on what Phase 1 recorded, and nothing in Phase 2
  // can recover a defect Phase 1 never wrote down.
  //
  // (c) was added 2026-10-03 at Matt's instruction to fix the two-caps conflict.
  // It belongs in THIS variant rather than the live prompt because the Opus 5
  // -0.20 and Opus 5.5 +0.70 baselines were measured on the current prompt:
  // editing it directly makes every number already bought incomparable. The
  // variant IS the change — if it passes, promote it.
  //
  // ALL THREE EDITS ARE THE SAME HYPOTHESIS: Phase 1 suppresses reporting. A
  // pass will not say which of the three did it, and at a resolution of ~0.16
  // grades a single small edit is unmeasurable anyway. The reserve is for
  // splitting them afterwards.
  //
  // DELETIONS ONLY, NO NEW RULE. Nothing is added, so there is no floor and no
  // pressure to invent. The anti-fabrication rule itself SURVIVES in full — the
  // sentence before ("DO NOT report wear you cannot see") and the whole
  // photographic-artifact bullet are untouched. Only the three-name callout and
  // the drop licence go.
  V3: {
    label: 'Phase 1 reporting: drop the three-name callout, the drop licence, and the 4-8 anchor',
    kind: 'replace',
    pairs: [
      ['"Edge wear", "corner wear", and "spine wear" are the most-fabricated defects — never list them as a hedge, a default, or an expectation that "a book this old must have some".',
       'Never list a defect as a hedge, a default, or an expectation that "a book this old must have some".'],
      ['should be the first folded into a banded summary (or dropped) when space is tight',
       'should be the first folded into a banded summary when space is tight (folded in, never dropped — a defect you drop stops counting toward the grade)'],
      // (c) ONE LIMIT, AND IT LIVES IN PHASE 4. The prompt carried two caps on
      // the same array: "4-8 worth noting" in Phase 1 and "MAX 13 entries" in
      // Phase 4. Both models land at 6-7 defects a book, so 13 never fires and
      // 4-8 is what binds — and 4-8 is a UX guideline Matt wrote early to keep
      // the user-facing list readable, never a grading rule. An output-shaping
      // number sitting in the INSPECTION phase is also exactly the architecture
      // violation PROMPT_STRUCTURE.md exists to prevent: Phase 1 catalogues,
      // Phase 4 formats. So the anchor goes, MAX 13 stays as the single limit,
      // and the two clauses that referred to "the 4-8 cap" are repointed to it.
      ['inventory observable defects, not everything possible — a typical Silver Age book has 4–8 worth noting, not 12–15.',
       'inventory observable defects, not everything possible. Record what is visibly there; how many of them get WRITTEN is an output question, governed once in HARD OUTPUT LIMITS at the end of these instructions, and it is not your concern while inspecting.'],
      ['the 4–8 limit governs how many you WRITE, not how many you WEIGH',
       'the output limit governs how many you WRITE, not how many you WEIGH'],
      ['DEFECT PRIORITIZATION (which defects the 4–8 cap may drop): the cap governs WHICH defects you list',
       'DEFECT PRIORITIZATION (which defects the output limit may fold into a summary): the limit governs WHICH defects you list'],
    ]
  },
  // ── v7.31 ARMS (2026-12-22). Built from the Opus 5.6 pattern analysis
  // (claude/OPUS_56_PROMPT_PATTERNS_2026-12-22.md) and the support-email review
  // (claude/SUPPORT_ISSUES_2026-12-22.md). Combine them in the Studio's
  // "Prompt variants" box, e.g. "S2,N1" (Matt's arm A) or "S2,N1,B1" (arm B).
  T1: {
    label: 'Tears: four visual tests that separate a tear from a crease (replaces CHECK 3)',
    kind: 'replace',
    pairs: [["CHECK 3 — TEARS, especially at staples and edges. A tear is split-but-still-attached paper. Inspect around both staples (both covers — tears start at staple holes), edges meeting the spine, anywhere a piece looks lifted. Reads as a thin dark line, split, or differently-angled section. Name \"Tear\" with location/length; not edge wear/crease/stress line. Tears >1/2\" are HIGH.", "CHECK 3 — TEARS (split paper). Tears are the structural defect users most often report missed, and they are usually SEEN and then NAMED WRONG: filed as a crease, a stress line or edge wear. A tear and a crease can look alike as a line. What separates them is whether the paper is still one sheet. Run these tests on BOTH covers, on every line you would otherwise call a crease, a stress line or edge wear:\n  (1) WHERE IT STARTS. A tear almost always starts AT an edge (the top or bottom edge, most often near the spine; the outer edge; the spine fold) or at a staple hole, and runs inward. A crease can sit anywhere. A line that meets an edge or a staple is a tear candidate until the other tests clear it.\n  (2) THE EDGE AT THAT POINT. Trace the cover's outline where the line meets it. A tear leaves a notch, a V, a hairline gap, or a step where the two sides no longer sit at the same height. A crease leaves the outline straight and continuous, at most bent.\n  (3) OFFSET ACROSS THE LINE. Follow any printed line, panel border or lettering that crosses it. Across a crease the art stays in register. Across a tear the two sides are shifted, one flap overlaps or lifts, or the two sides catch the light differently (one brighter, one in shadow).\n  (4) THE LINE ITSELF. A crease is a fold: a smooth line of even width, usually white where the ink cracked, often fading out at its end. A tear is a cut: a thin DARK line (the shadow in the gap, or the page behind showing through), with jagged or zig-zag edges and visible paper fibres, often with a short crease or colour break running on from its inner end.\n  Test (2) or test (3) alone confirms a tear. Test (4) confirms it when (1) also holds. Once confirmed, name it \"Tear\" with face, location and length, and do NOT also list the same line as a crease: the short crease at the inner end of a tear is part of the tear. A split along the spine fold itself is \"Spine split\", named the same way with its length along the spine. Tears over 1/2\" are HIGH, up to 1/2\" are MED, and a tear is never LOW.\n  FALSE POSITIVES: a dark line wholly inside the cover that touches no edge, staple or fold, with no offset and no gap, is a crease or printed art, not a tear. A stain's tideline is not a tear. A line that is also on the reference cover is art."]]
  },
  N1: {
    label: 'Cover tanning: define it (uneven, edge-first), one entry per face, Low by default',
    kind: 'replace',
    pairs: [
      ["    • Light tanning that affects gloss", "    • Cover tanning that is plainly brown and reaches into the art or across a large light area (see TANNING (COVER))"],
      ["    • Very light tanning visible only in raking light", "    • Cover tanning confined to a narrow band at an edge"],
      ["stain = a discoloration the printed art runs through (water/transfer/gloss/ink) — distinct from soiling (surface dirt) and tanning (overall age-toning).", "stain = a discoloration the printed art runs through (water/transfer/gloss/ink) — distinct from soiling (surface dirt) and tanning (overall age-toning).\nTANNING (COVER): WHAT IT IS AND WHAT IT IS NOT. Cover tanning is paper darkened by light or acid, and it is almost always UNEVEN: strongest along the edge that stuck out of a stack (usually the outer or top edge) and fading toward the centre, or confined to a light area of the cover that was exposed. A Silver or Bronze Age cover photographed under room light looks warm and cream all over. That even warmth is the paper stock and the lighting, it is on every copy, and it is NOT tanning. Nor is an orange, yellow, cream or buff printed background, nor a fold-out or wraparound panel. THE TEST: compare the tone at the edge of the face with the same tone in its centre, and with any white board or paper in the frame. No gradient and no edge band means no tanning entry. When tanning is real, list it ONCE per face (never one entry for the margins and another for \"overall\"). It is LOW when it is a narrow band at an edge; MED only when it is plainly brown and reaches into the art or across a large light area; HIGH only when the paper is dark brown or brittle. On a book that is otherwise clean it is usually absent: if you are about to list it there, run the test again."],
    ]
  },
  S2: {
    label: 'Severity by size for small colour breaks on books with no structural defect',
    kind: 'insert',
    after: "  Page quality is NEVER assigned a severity — it is a descriptive observation, not a defect.",
    text: "\n  SMALL COLOUR BREAKS ON AN OTHERWISE CLEAN BOOK (this overrides the two MED lines above for crease and partial spine stress lines, on clean books only). CGC's high grades are DEFINED by small colour-breaking defects: 9.4 allows a few colour-breaking spine stress lines and one or two small colour-breaking corner or edge creases, and 9.0 allows them countable and measurable. So a colour break is not MED just because it breaks colour. When the book has NO structural defect (no tear, missing piece, tape, tape pull, spine split, large stain, rust) rate these by SIZE: a spine stress line up to about 1/4\" long is LOW; a crease or corner crease up to about 1/2\" is LOW; a crease from 1/2\" to 1\", a spine stress line longer than 1/4\", or more than about five spine stress lines together is MED. Several LOW entries still add up. This changes what one small break costs, not whether it is counted. Once the book carries any structural defect, the scale above governs unchanged."
  },
  B1: {
    label: 'Back cover crease pass, plus Production crease = Low',
    kind: 'insert',
    after: "EDGES/SURFACES: check all edges and surfaces for creases, soiling, stress lines (tears/loss already caught above).",
    text: "\nBACK COVER CREASE PASS. CGC names a crease on the back cover more often than anywhere else, and the back cover (light ad stock, large white areas) shows creases best. Before leaving the back cover, scan it in strips from top to bottom for any line that breaks the print or shows white: corner creases, creases running in from an edge, and long diagonal or vertical folds. Name each one you can see, with its location and length. A line that is also on the reference back cover, or that follows a printed border, is printing, not a crease. A fine straight ridge or wrinkle that does not break colour and was made at the printer (usually parallel to the spine, often across the whole cover) is a manufacturing defect: name it \"Production crease\", LOW."
  },
  P1: {
    label: 'Page quality judged against the white board in frame (also swaps in Grade_Reference/pq_relative.jpg, in api/assess.js)',
    kind: 'insert',
    after: "PAGE QUALITY IN DEFECTS (hard rule): a \"Page quality\"/page-tone entry always gets severity=\"\" (descriptive, not a defect). Include a Page quality entry ONLY when there is something to report: page quality below White (i.e. Off-White to White or lower), OR visible tanning/foxing, OR interior tears/damage. If the page quality is White with no tanning and no interior damage, do NOT add a Page quality entry at all — the White designation is already captured in the top-level pageQuality field and interiorScore. Never list \"Page quality: White\" (or an equivalent clean-interior note) as a defect.",
    text: "\nPAGE QUALITY FROM A PHOTO. Unprinted comic paper always photographs warmer than a bleached white board, even on books CGC labels White, so the page's colour on its own says more about the lighting than the paper. When a white board, sheet of paper or bag backing is in the interior photo, judge page quality by the GAP between it and the unprinted paper (word balloons, gutters, margins), using the page quality reference image. White and Off-White to White are the common results for Silver and Bronze Age books and the difference between them is small: call White when the gap matches the White examples, rather than defaulting to Off-White to White. Go below Off-White to White only when the paper is plainly darker or browner than every reference example, or is brittle, foxed or brown at the edges."
  },
  L1: {
    label: 'Grade field: remove "choose the lower unless the evidence clearly supports the higher"',
    kind: 'replace',
    pairs: [["If the book sits between two positions, you must choose one; choose the lower unless the evidence clearly supports the higher.", "If the book sits between two positions, you must choose one; choose the one the defects you recorded support best, without leaning either way."]]
  },
  // v7.33 (2026-12-22). Found in the live-prompt rounds, not guessed: 9 of the 33
  // accuracy books carry BOTH a Med "Spine stress lines" and a Med "Spine wear"
  // entry for the same fold in most reps. Those 9 average -0.36; the other 24
  // average +0.22. Three of the four worst under-grades (ASM 6 -1.5, AF 15 -1.3,
  // ASM 50 -1.0) are among them. CGC writes the same thing as one note.
  D2: {
    label: 'One spine fold, one entry (no separate Spine stress lines + Spine wear for the same fold)',
    kind: 'insert',
    after: "Reserve it for that specific case.",
    text: " ONE FOLD, ONE ENTRY: spine stress lines and spine wear along the same stretch of the spine fold are the same damage seen two ways. Record them as ONE entry, named for the worse condition (for example \"Spine stress lines, colour-breaking\" or \"Spine wear with color loss\"), with one severity. Two spine entries are right only when they sit at different places on the spine (for example stress lines along the middle and a split at the bottom)."
  },
  // v7.36 (2026-12-23). From the stamp-book round: 80 Page Giant 1 (Superman Annual)
  // drew "Writing on spine · issue number and date · Med" on 3 of 3 reps. The spine
  // text is printed. The owner's original complaint (a date stamp on the front cover
  // read as writing) no longer happens on 5.6.
  W2: {
    label: 'SUPERSEDED BY W4, AND WRONG - do not run. Printed spine text (title, issue, date on square-bound spines) is not writing',
    kind: 'insert',
    after: "- DC COVER CODE (Bronze/Copper Age): DC Comics published from roughly 1970 to 1985 very commonly carry a small printed code on the front cover \u2014 a letter, a dash, and a 3-digit number (e.g. \"G-869\", \"C-382\", \"D-123\") \u2014 often in pencil-style or colored print near an edge or the price/publisher box. This is a printed production/distribution code, present on many copies. It is NOT owner writing and NOT a signature. Do NOT flag it as \"Writing on cover\", a defect, or a Creator signature, and do NOT assign a severity.",
    text: "\n- PRINTED SPINE TEXT: square-bound books, giants and annuals often have the title, issue number, cover date, publisher and divider bars PRINTED along the spine (for example \"80 PG. GIANT | SUPERMAN ANNUAL | No. 1 AUGUST, 1964\"). That is typeset print, part of the cover as manufactured. It is NOT writing on the spine and NOT a defect. Writing means freehand pen, pencil or marker added by an owner: uneven strokes, varying pressure, letters that do not match any printed font on the book."
  },
  // v7.38 (2026-12-23). From the stamp-book round and the support emails: pence and
  // UK price stamps read as a stain or writing (Batman 138, Batman 251), and a store
  // mark that looks handwritten read as Med writing on 3 of 3 reps (ASM 73; Matt has
  // the book: it is a stamp). Defines pence/foreign price stamps, and caps a short,
  // margin-only, can't-tell mark at Low rather than declaring it a stamp, so real
  // owner writing is still recorded.
  W3: {
    label: 'SUPERSEDED BY W4 - do not run. Pence / foreign price stamps defined; short margin marks that could be a store mark capped at Low',
    kind: 'insert',
    after: "- DATE STAMP / ARRIVAL STAMP: a stamped or inked date (sometimes a store or distributor stamp) on the cover or an interior page. It is a distribution marking, not handwriting added by an owner and not damage. An unobtrusive date/store stamp is compatible with grades all the way up. You may mention it in aiAssessment; never as a defect.",
    text: "\n- PENCE AND FOREIGN PRICE STAMPS: US comics exported to the UK and Commonwealth were over-stamped with a local price, usually in or beside the printed price box or in a top corner: \"9d\", \"10d\", \"1/-\", \"1'3\", \"6p\", \"UK 8p\", \"35p\", or a small circle, oval or square containing a price. It is a distribution marking applied to every copy shipped there. It is NOT writing, NOT a stain and NOT damage, even when the ink is smudged or circular. Do not list it as a defect.\n- SMALL MARKS YOU CANNOT CALL: store and distributor stamps were sometimes applied by hand in pencil or pen-like ink, and a short arrival date, price or store name in a margin can look exactly like handwriting. When a mark is SHORT (a word or two, initials, a date or a number), sits in a MARGIN or blank area, and does not cross the artwork, you usually cannot tell a store mark from owner writing in a photo. Record it as \"Writing or store mark\", severity Low, never Med or High. Writing that is longer, crosses the art, defaces a face or the logo, or affects readability is still owner writing and keeps its full severity."
  },
  // v7.40 (2026-12-24). REPLACES W2 AND W3; do not run either again. W2 was WRONG: the
  // 80 Page Giant 1 spine text is pen ("No. 1 | AUGUST, 1964" and the blue bars), Matt
  // said so and a close crop agrees; W2 hid it on 3 of 3 reps. W3 worked (ASM 73 Med ->
  // Low, Detective 400's date found 3/3, real names kept) but had no rule for an owner's
  // name STAMP (Weird Science 8). W4 = W3 plus: a person's name is an owner mark
  // whether written or stamped; a trade word, price or date makes it a store mark.
  W4: {
    label: 'SUPERSEDED BY W5 - do not run. Stamps and writing: pence stamps are not defects, hand-marked dates Low, owner names (written or stamped) full severity',
    kind: 'insert',
    after: "- DATE STAMP / ARRIVAL STAMP: a stamped or inked date (sometimes a store or distributor stamp) on the cover or an interior page. It is a distribution marking, not handwriting added by an owner and not damage. An unobtrusive date/store stamp is compatible with grades all the way up. You may mention it in aiAssessment; never as a defect.",
    text: "\n- PENCE AND FOREIGN PRICE STAMPS: US comics exported to the UK and Commonwealth were over-stamped with a local price (\"9d\", \"10d\", \"1/-\", \"1'3\", \"6p\", \"UK 8p\", \"35p\"), or with a small circle, oval or square holding a price or a dealer's initials (\"T&P\"). They can sit anywhere on the cover, including over the logo or the art. They are distribution markings: NOT writing, NOT a stain and NOT damage, even when smudged or faint. Do not list them as defects.\n- HANDWRITTEN ARRIVAL DATES AND STORE MARKS: newsstands also marked books by hand, in pencil or pen. A SHORT mark that is only a date, a number, a price or a shop's name (\"5-5\", \"11/27\", \"Book Center\"), clear of the figures and faces, is probably one of these, but a photo cannot prove it. Record it as \"Writing or store mark\", severity Low, never Med or High.\n- OWNER MARKS ARE DEFECTS, EVEN WHEN STAMPED. What decides it is WHOSE mark it is, not whether it was written or stamped. A PERSON'S NAME (\"M. STOKES\", \"GALEN P. COLE\"), alone or with a home address, a phone number or \"property of\", is an owner's mark: list it (\"Owner name stamp\" or \"Writing on cover\") at the severity you would give handwriting of the same size and position. A name belongs to the trade only when something on the mark says so: a word such as News, Drugs, Pharmacy, Store, Books, Exchange, Agency or Co., or a price or date stamped with it. A person's name with no such word is an owner's mark. The Low limit in the line above never applies to a person's name, to added words, lines or lettering on the spine, to anything drawn or traced over printed art or lettering, or to writing that is long, crosses the art or affects readability."
  },
  // v7.41 (2026-12-24). W4 passed 9 of 10 stamp books and failed ASM 73 (Med writing 3/3;
  // W3 had it Low). Its stamp reads "Magazine Paid" over a second small line: shop
  // business, not the date / number / shop name W4 allowed. W5 = W4 with that added, plus
  // printed job numbers: W4 also listed Batman 251's printed "S-1546" as a store mark 3/3.
  W5: {
    label: 'Stamps and writing: pence stamps not defects, dates and shop marks Low, owner names (written or stamped) full severity',
    kind: 'insert',
    after: "- DATE STAMP / ARRIVAL STAMP: a stamped or inked date (sometimes a store or distributor stamp) on the cover or an interior page. It is a distribution marking, not handwriting added by an owner and not damage. An unobtrusive date/store stamp is compatible with grades all the way up. You may mention it in aiAssessment; never as a defect.",
    text: "\n- PENCE AND FOREIGN PRICE STAMPS: US comics exported to the UK and Commonwealth were over-stamped with a local price (\"9d\", \"10d\", \"1/-\", \"1'3\", \"6p\", \"UK 8p\", \"35p\"), or with a small circle, oval or square holding a price or a dealer's initials (\"T&P\"). They can sit anywhere on the cover, including over the logo or the art. They are distribution markings: NOT writing, NOT a stain and NOT damage, even when smudged or faint. Do not list them as defects.\n- HANDWRITTEN ARRIVAL DATES AND STORE MARKS: newsstands also marked books by hand, in pencil or pen. A SHORT mark, one or two small lines, clear of the figures and faces, that is a date, a number, a price, a shop's name or shop business (\"5-5\", \"11/27\", \"Book Center\", \"Magazine\", \"Paid\", \"Sold\", \"Rec'd\") is probably one of these, and some of these shop marks are rubber stamps cut to look like handwriting. A short margin note that you cannot read as a person's name belongs here too. A photo cannot prove it either way. Record it as \"Writing or store mark\", severity Low, never Med or High.\n- OWNER MARKS ARE DEFECTS, EVEN WHEN STAMPED. What decides it is WHOSE mark it is, not whether it was written or stamped. A PERSON'S NAME (\"M. STOKES\", \"GALEN P. COLE\"), alone or with a home address, a phone number or \"property of\", is an owner's mark: list it (\"Owner name stamp\" or \"Writing on cover\") at the severity you would give handwriting of the same size and position. A name belongs to the trade only when something on the mark says so: a word such as News, Drugs, Pharmacy, Store, Books, Exchange, Agency or Co., or a price or date stamped with it. A person's name with no such word is an owner's mark. The Low limit in the line above never applies to a person's name, to added words, lines or lettering on the spine, to anything drawn or traced over printed art or lettering, or to writing that is long, crosses the art or affects readability.\n  A publisher's PRINTED job number is not a mark on the book and is NOT a defect: a tiny code of a letter or two and digits (\"S-1546\", \"SO-212\", \"X-98\") drawn into the cover art near an edge or corner, in the same black as the line art. Do not list it."
  },
  // v7.41. The output format had the model write "grade" BEFORE the defects array and
  // the sub-scores (and "referenceComparison" too, though CHECK 0 says to write it after
  // re-reading that array). O1 changes only the ORDER the same fields are written in.
  O1: {
    label: 'TESTED 2026-12-24, NOT SHIPPED (grades 0.17 higher, no more accurate). Write the defects first, then the scores, then the grade',
    kind: 'fn',
    fn: defectsFirst
  }

};

export const CLAUSE_IDS = Object.keys(CLAUSES);

// Normalises whatever arrived in the request body into a clean id list.
// Unknown ids are returned separately rather than ignored, so a typo in an arm
// is reported instead of quietly producing a baseline run.
export function parseAblation(raw) {
  const list = Array.isArray(raw) ? raw
             : (typeof raw === 'string' ? raw.split(',') : []);
  const ids = [], unknown = [];
  for (const x of list) {
    const id = String(x || '').trim().toUpperCase();
    if (!id) continue;
    if (CLAUSES[id]) { if (!ids.includes(id)) ids.push(id); }
    else unknown.push(id);
  }
  return { ids, unknown };
}

// Returns { prompt, applied, removedChars }. THROWS if any requested clause
// could not be located — see "IT FAILS LOUD" above.
export function applyAblation(prompt, ids) {
  let out = String(prompt);
  const applied = [];
  const before = out.length;

  for (const id of ids) {
    const c = CLAUSES[id];
    if (PROMOTED[id]) throw new Error('variant ' + id + ' was PROMOTED INTO THE LIVE PROMPT on ' + PROMOTED[id] + '. It is not a variant any more — it is what ships. Running it as a variant is a no-op at best and double-applies at worst. Drop the --variant flag.');
    if (!c) throw new Error('ablation: unknown clause id ' + id);

    if (c.kind === 'fn') { out = c.fn(out); applied.push(id); continue; }

    if (c.kind === 'replace') {
      for (const [find, repl] of c.pairs) {
        if (!out.includes(find)) {
          throw new Error('ablation ' + id + ': text not found in prompt: "' + find.slice(0, 60) + '…" — the prompt was edited; fix lib/ablation.js');
        }
        out = out.split(find).join(repl);
      }
      applied.push(id);
      continue;
    }

    if (c.kind === 'insert') {
      const i = out.indexOf(c.after);
      if (i === -1) {
        throw new Error('variant ' + id + ': anchor not found: "' + c.after.slice(0, 60) + '…" — the prompt was edited; fix lib/ablation.js');
      }
      const at = i + c.after.length;
      out = out.slice(0, at) + c.text + out.slice(at);
      applied.push(id);
      continue;
    }

    const i = out.indexOf(c.from);
    if (i === -1) {
      throw new Error('ablation ' + id + ': start marker not found: "' + c.from.slice(0, 60) + '…" — the prompt was edited; fix lib/ablation.js');
    }
    let j;
    if (c.to === '\n') {
      j = out.indexOf('\n', i);
      if (j === -1) j = out.length;
    } else {
      j = out.indexOf(c.to, i + c.from.length);
      if (j === -1) {
        throw new Error('ablation ' + id + ': end marker not found after start: "' + c.to.slice(0, 60) + '…" — fix lib/ablation.js');
      }
    }
    out = out.slice(0, i) + out.slice(j);
    applied.push(id);
  }

  // NEGATIVE on an insert variant. Named for its original use; read it as a
  // signed character delta.
  return { prompt: out, applied, removedChars: before - out.length };
}
