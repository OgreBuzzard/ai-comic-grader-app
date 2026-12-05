// lib/printing_checks.js - v7.02 (Matt, 2026-12-05)
// =============================================================================
// PRINTING CHECKS FOR SPECIFIC BOOKS
//
// Some keys have reprints that look almost identical to the first printing and
// are worth a fraction of it. A general instruction for all of them would bloat
// the Main prompt that EVERY book pays for, and the Main pass cannot know which
// book it is holding until it has read the cover anyway. So these checks run
// AFTER the Main (or Deep) pass has identified the book: a small, separate call
// with only that book's instructions and the photos that can answer it. It
// costs nothing on every other book.
//
// The result sets `printing` (which the FMV lookup reads: a later printing is
// its own book and never takes the first printing's value) and adds one
// sentence of evidence to the write-up.
//
// To add a book: copy an entry. `match` gets the identified title / issue /
// year / publisher. `prompt` is the instruction. `verdicts` maps the call's
// answer to the stored printing string ('' = original first printing).
// =============================================================================

import { anthropicWithRetry, fetchTimeout } from './anthropic_retry.js';
import { PRIMARY_MODEL, costOf } from './model.js';

const norm = s => String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const normIssue = n => String(n == null ? '' : n).trim().replace(/^#/, '').replace(/^0+(?=\d)/, '');

const CHECKS = [
  {
    id: 'tmnt1_mirage',
    label: 'Teenage Mutant Ninja Turtles #1 (Mirage, 1984)',
    match: ({ title, issue, year, publisher }) => {
      const t = norm(title).replace(/^eastman (and|&) laird s /, '');
      if (!/^(the )?teenage mutant ninja turtles$/.test(t) && t !== 'tmnt') return false;
      if (normIssue(issue) !== '1') return false;
      if (year && (year < 1984 || year > 1985)) return false;          // later TMNT #1s are other books
      if (publisher && !/mirage/i.test(publisher) && year == null) return false;
      return true;
    },
    // Source: tmnt-ninjaturtles.com (TMNT: A Collection) - "1st Printing
    // Authentication" and "Three Easy Steps" (front cover). Matt, 2026-12-05.
    prompt: `This is TEENAGE MUTANT NINJA TURTLES #1 (Mirage Studios, 1984), black-and-white, oversized, with a black-and-red cover. Its 1st, 2nd and 3rd printings share the SAME cover art and the 1st is worth many times more, so decide which printing this copy is from the photos. Work through these checks in order and report what you can actually SEE. Do not guess from overall impressions.

FRONT COVER
1. TITLE BLOOD: the middle "T" of the big word TURTLES (the second T). 1st and 2nd printings: a SINGLE red blood spot on that T. 3rd printing: MULTIPLE blood spots.
2. BUILDING CORNER (the key 1st-vs-2nd check): find the turtle holding SAI (Raphael) and the dark cross-hatched building directly above his head in the skyline (the one with a small T-shaped rooftop structure). Its dark wedge ends in a point at its right end, against the pink sky. 2nd printing: a TINY BLACK DASH sits in the pink just beyond and slightly above that point, between the tip and the hatch lines of the building behind it. It is EASY TO MISTAKE for the end of one of those hatch lines - look for a short isolated mark that is not connected to any hatch line. 1st printing, 3rd printing and counterfeits: that gap is clean pink, with nothing between the tip and the hatching. Zoom into this one spot; it decides 1st vs 2nd.
3. SHREDDER'S HAND SHADOW (bottom-left of the cover art): genuine printings show FINE CROSS-HATCHING inside the shadow. Counterfeits: the shadow is SOLID BLACK with no hatching.
4. RED SHADE (weak evidence only, photo lighting changes it): 1st/2nd deep rich red; 3rd lighter, pinkish; counterfeit deeper hot-pink/maroon.

BACK COVER
5. Lower left: genuine copies print "(c)1984 MIRAGE STUDIOS" with "$1.50" directly below. A missing $1.50, or a horizontal scraped/blurred line through the center, indicates a COUNTERFEIT.

INSIDE COVERS (only if a photo shows them)
6. Inside front cover, upper left under "QUENTIN EASTMAN": nothing printed below it = 1st printing. "SECOND PRINTING / JUNE, 1984" = 2nd printing. A Mirage address of "Sharon, Connecticut" = 3rd printing ("Dover, New Hampshire" = 1st).
7. Inside back cover: an ad for "GOBBLEDYGOOK #1 & #2" (with a 1983 copyright at the bottom) = 1st printing; T-SHIRT IRON-ONS ad = 2nd printing.

INTERIOR (only if a photo shows that page)
8. Page 15, first word balloon: "NAGI'S" = 1st or 3rd; "SAKI'S" = 2nd.

DECIDING: printed text inside the covers (6, 7) settles it outright. Otherwise the building corner (2) separates 1st from 2nd, the title blood (1) separates the 3rd, and the shadow (3) plus the back cover (5) flag counterfeits. If the photos are too small or too blurry to see the building corner clearly, say "unsure" rather than defaulting to a 1st printing.

Respond with ONLY this JSON:
{"printing": "1st" | "2nd" | "3rd" | "counterfeit" | "unsure", "confidence": "high" | "medium" | "low", "evidence": "one or two plain sentences naming exactly what you saw, e.g. 'No black spot at the building corner above Raphael; single blood spot on the middle T.'"}`,
    verdicts: { '1st': '', '2nd': '2nd print', '3rd': '3rd print', counterfeit: 'Counterfeit (suspected)' }
  }
];

export function findPrintingCheck(ident) {
  return CHECKS.find(c => { try { return c.match(ident || {}); } catch (e) { return false; } }) || null;
}

/**
 * Run a book's printing check. `images` is [{label, block}] where block is an
 * Anthropic image block. Never throws: on any failure it returns null and the
 * assessment stands as the Main/Deep pass left it.
 */
export async function runPrintingCheck(check, images, apiKey) {
  if (!check || !apiKey || !Array.isArray(images) || !images.length) return null;
  const content = [];
  for (const im of images) {
    if (!im || !im.block) continue;
    content.push({ type: 'text', text: 'PHOTO: ' + im.label });
    content.push(im.block);
  }
  content.push({ type: 'text', text: check.prompt });
  const t0 = Date.now();
  try {
    const body = JSON.stringify({ model: PRIMARY_MODEL, max_tokens: 400, messages: [{ role: 'user', content }] });
    const resp = await anthropicWithRetry(
      (remainingMs) => fetchTimeout('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body
      }, remainingMs),
      { deadlineMs: 30000, maxAttempts: 2, label: 'printing:' + check.id }
    );
    const json = await resp.json();
    const tb = Array.isArray(json.content) ? json.content.find(b => b.type === 'text') : null;
    const m = tb && tb.text.match(/\{[\s\S]*\}/);
    const obj = m ? JSON.parse(m[0]) : null;
    const verdict = obj && String(obj.printing || '').toLowerCase().trim();
    const costUsd = json.usage ? costOf(json.usage, json.model || PRIMARY_MODEL) : 0;
    if (!verdict) return { checkId: check.id, verdict: 'error', costUsd, ms: Date.now() - t0 };
    return {
      checkId: check.id, label: check.label,
      verdict, confidence: String(obj.confidence || '').toLowerCase(),
      evidence: String(obj.evidence || '').trim().slice(0, 400),
      printing: Object.prototype.hasOwnProperty.call(check.verdicts, verdict) ? check.verdicts[verdict] : null,
      costUsd, ms: Date.now() - t0
    };
  } catch (e) {
    console.warn('[printing-check] ' + check.id + ' failed:', (e && e.message) || e);
    return null;
  }
}

/** Apply a check result to an assessment object (Main `parsed` or Deep result). */
export function applyPrintingCheck(out, r) {
  if (!out || !r) return;
  out.printingCheck = { id: r.checkId, verdict: r.verdict, confidence: r.confidence || null, evidence: r.evidence || null };
  if (r.verdict === 'unsure' || r.verdict === 'error' || r.printing == null) return;
  // A low-confidence "1st" never overwrites a printing the grader already
  // named; anything else the check decided wins.
  if (r.printing === '' && out.printing && r.confidence === 'low') return;
  out.printing = r.printing;
}
