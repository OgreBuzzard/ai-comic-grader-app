// =============================================================================
// api/assess_full.js — Full Assessment verification endpoint
// =============================================================================
//
// Architecture (v4.0, May 2026 — feature parked, wire up later):
//   Takes a list of interior 2-page-spread images for one of 12 hand-picked
//   high-value books. Does NOT regrade — the grade is locked from the initial
//   + deep assessment. This endpoint only VERIFIES that:
//     (a) the book qualifies (title+issue match the 12-book whitelist, raw)
//     (b) each provided image is an interior page (not a cover, selfie, or
//         unrelated image)
//     (c) the set has no obvious duplicates
//
// On pass: server returns { verified: true, fullAssessmentRan: true } and the
// client marks the book Gold across detail/list/label/public views. The credit
// charged on the client side is consumed.
//
// On reject: server returns { rejected: true, refund: true, reasons, imageIssues }
// and the client refunds the credit. The user is asked to fix the offending
// images and try again.
//
// Why "weak" verification (per Matt's Q1 answer May 26):
//   The owner of one of these 12 books is not going to risk fabricating
//   interior images. Anyone considering a purchase will scrutinize the photos
//   themselves; the threat of being caught is sufficient deterrent. The server
//   only needs to confirm each image is plausibly a comic interior page from
//   roughly the right era — not page-by-page sequence verification.
//
// Streaming/SSE: this endpoint supports SSE so the client modal can advance
// through the verification visibly. Three phases:
//   phase 0 (populating)   — eligibility check passed, about to call Anthropic
//   phase 1 (mint)         — first text token received
//   phase 2 (verifying)    — model has reached the verdict portion of output
//   phase 3 (confirming)   — verdict + reasons captured
//
// =============================================================================
import { ROBOGRADE_VERSION, GRADING_EPOCH } from '../lib/version.js';
import { PRIMARY_MODEL, MAIN_EFFORT, ratesFor, costOf } from '../lib/model.js';
// v7.52: the Full as a review of six new close-ups. The older prompt below still serves the
// installed apps, and books shot with the old six (interior_staple, outer_edge and so on).
import { buildMainPrefix } from '../lib/main_prompt.js';
import { reviewList } from '../lib/deep_prompt.js';
import { FULL_KEYS_V2, FULL_LABELS_V2, fullReviewRules, fullReviewContent, mergeFull, fetchRefBack } from '../lib/full_prompt.js';
import { anthropicWithRetry } from '../lib/anthropic_retry.js';
import { computeScoreCeilingPenalty, mergePhotograder, PHOTOGRADER_RUBRIC_CLOSEUP } from '../lib/photograder.js';
import { enforceCgcGrade } from '../lib/grade_definitions.js';
import { getAdminDb as getCreditDb, verifyUidFromAuthHeader } from '../lib/batch_common.js';
import { reserveCredit, refundCredit, insufficientCreditsPayload } from '../lib/credits.js';
import { imageHashOf } from '../lib/unlimited.js';

// ── S15 May 30: Full Assessment REDESIGN (8 fixed named slots) ───────────────
// The old design required 16/32 two-page-spread photos per book — impractical
// to shoot on a $10k+ book, expensive to store/assess, and a maintenance
// burden (per-book page-count tracking). The redesign uses 8 FIXED, NAMED,
// ACTUALLY-ASSESSED slots that represent the book's completeness far more
// practically. Each slot has a defined purpose and its own examination
// standard (see SLOT_SPECS + the prompt builder below).
//
// This endpoint now does a REAL (if lighter-than-initial) assessment, not just
// presence-verification. It examines the 6 images (S20 #36) by their per-slot
// standards and may adjust the grade. Page quality is FROZEN at the initial
// call (the interior covers that informed PQ moved to Deep). Precision
// modifier may go as low as 1 (or 0) — the 6 images give a near-complete view.
//
// GATE (widened): a book qualifies for Full Assessment if it is on the Deep
// Assessment list (the historic high-value set) OR it cleared a basic quality
// bar — RoboScore >= 30 OR predicted grade >= 3.0. The lighter imagery/storage
// demand makes a wider net practical. Slabbed books are still excluded (can't
// shoot the interior through a case).
// S20 (#36): Full drops to 6 slots. Interior Front / Interior Back moved to the
// Deep pass (interior-cover condition is now judged there). Full covers staples,
// page completeness, outer edge/trimming, and interior staples only.
const FULL_SLOT_COUNT = 6;

// The 6 slots, in order. `key` is the storage slot name; `label` is the
// user-facing name; `exam` is what the model examines this image for.
const FULL_SLOTS = [
  { key: 'exterior_top_staple', label: 'Exterior Top Staple',
    exam: 'Close-up of the TOP staple from the OUTSIDE of the spine. Macro zoom. Examine for rust, discoloration, wear around the staple hole, popped or missing staple.' },
  { key: 'exterior_bottom_staple', label: 'Exterior Bottom Staple',
    exam: 'Close-up of the BOTTOM staple from the OUTSIDE of the spine. Macro zoom. Examine for rust, discoloration, wear around the staple hole, popped or missing staple.' },
  { key: 'top_pages', label: 'Top Pages',
    exam: 'Looking down at the TOP of the book, showing the tops of all pages with the centerfold crease visible and a portion of the cover (to confirm it is the same book). Examine for tears, frays, and any sign that interior pages are missing or married (stuck/foreign pages).' },
  { key: 'bottom_pages', label: 'Bottom Pages',
    exam: 'Same as Top Pages but looking UP from the BOTTOM of the book. Together with Top Pages this confirms the interior pages are complete. Examine for tears, frays, missing or married pages.' },
  { key: 'outer_edge', label: 'Outer Edge',
    exam: 'The OUTER edge of the book (opposite the spine) with the back cover shown in raking light. Examine for tears and frays, and for signs of TRIMMING (an unnaturally clean, straight, or fresh-cut edge; reduced page margins). Trimming is very difficult to detect reliably — only flag it when the evidence is clear, and phrase any trimming observation cautiously.' },
  { key: 'interior_staple', label: 'Interior Staples',
    exam: 'Same close framing of both staples but from the INSIDE of the book (centerfold). Examine for rust, wear, popped staples, and any sign the staples were replaced or disturbed.' }
];
const SPEC_BY_KEY = Object.fromEntries(FULL_SLOTS.map(s => [ s.key, s ]));


// The historic high-value "Deep Assessment list" — these always qualify for
// Full Assessment regardless of score. Kept as a title/issue set so the
// server can recognize them. (The client mirrors this list for Deep
// eligibility; keep in sync if it changes.)
const DEEP_LIST_BOOKS = [
  { title: 'action comics', issue: '1' },
  { title: 'superman', issue: '1' },
  { title: 'detective comics', issue: '27' },
  { title: 'batman', issue: '1' },
  { title: 'all-star comics', issue: '8' },
  { title: 'marvel comics', issue: '1' },
  { title: 'captain america comics', issue: '1' },
  { title: 'amazing fantasy', issue: '15' },
  { title: 'fantastic four', issue: '1' },
  { title: 'incredible hulk', issue: '1' },
  { title: 'x-men', issue: '1' },
  { title: 'uncanny x-men', issue: '1' },
  { title: 'tales of suspense', issue: '39' }
];

// Server-side title normalization. MUST stay aligned with the client's
// normalizeTitle() — keep this in sync if the client normalizer changes.
function normalizeTitleServer(t) {
  if (!t) return '';
  let s = String(t).trim().toLowerCase();
  s = s.replace(/^the\s+/i, '');     // strip leading "the"
  s = s.replace(/\s+/g, ' ');         // collapse whitespace
  return s;
}

function normalizeIssueServer(i) {
  if (i == null) return '';
  let s = String(i).trim().replace(/^#/, '');
  if (/^\d+$/.test(s)) return String(parseInt(s, 10));
  return s;
}

function isDeepListBook(title, issue) {
  const t = normalizeTitleServer(title);
  const i = normalizeIssueServer(issue);
  return DEEP_LIST_BOOKS.some(b => b.title === t && b.issue === i);
}

// Full is gated CLIENT-SIDE on a completed Deep assessment AND an FMV tier,
// and every run costs a credit. The old server score/grade floor is removed: it
// would wrongly reject legitimately-valuable LOW-grade keys. The slabbed +
// prereq checks below still apply, so a book only reaches here after Main and
// Deep have run.
//
// v6.34 - THE TIER LIVES IN TWO PLACES AND THEY MUST MATCH.
// v6.32 lowered the CLIENT gate to tier 4 ($100+) and left this one at 6. The
// button therefore appeared on every $100-$499 book and the server rejected
// every one of them with INELIGIBLE_BOOK, which the client shows as the
// generic "Assessment failed. Please try again." Tier 6+ books and the
// near-perfect path still passed both gates, so it failed for some books and
// not others on the same account - and looked like an outage rather than a
// gate.
// If the tier changes again it changes in BOTH files: index.html
// isFullAssessmentEligible() and here.
// Tier 5 = $200+ (v6.86, Matt). History: 7 ($1000+) -> 6 ($500+) -> 4
// ($100+, v6.32) -> 5. Rates per tier: shared/Notes/DEEP_FULL_UNLOCK_RATES_2026-12-01.md
const FULL_MIN_FMV_TIER = 5;

function isFullEligible({ title, issueNumber, fmvTier, rgGrade, predictedGrade }) {
  // Historic mega-keys always qualify (server-authoritative list, independent
  // of the client).
  if (isDeepListBook(title, issueNumber)) return { eligible: true, reason: 'deep-list' };
  // Everything else must clear FULL_MIN_FMV_TIER. The client computes fmvTier
  // (matchFMV) and sends it. A client from BEFORE the FMV-tier gate omits
  // fmvTier -> treated as ineligible here. This is the server backstop the gate
  // previously lacked (it used to trust the client entirely).
  const t = Number(fmvTier);
  if (Number.isFinite(t) && t >= FULL_MIN_FMV_TIER) {
    return { eligible: true, reason: 'fmv-tier' + FULL_MIN_FMV_TIER };
  }
  // S22: near-perfect books unlock Full regardless of value (the perfect-10 path):
  // RG hit the 9.5 Deep ceiling, or the predicted grade is 9.6+.
  const _rg = Number(rgGrade), _pg = Number(predictedGrade);
  if ((Number.isFinite(_rg) && _rg >= 9.5) || (Number.isFinite(_pg) && _pg >= 9.6)) return { eligible: true, reason: 'near-perfect' };
  return { eligible: false, reason: 'ineligible' };
}

// v6.44: the Full's structural defects, cleaned before they go near a record.
// Trusted for CONTENT and not for SHAPE: a malformed entry must not be able to
// break the defect panel, and an unbounded list must not be able to grow a
// Firestore document without limit.
const _FULL_DEFECT_CATEGORIES = ['Front', 'Back', 'Spine', 'Interior'];
const _FULL_DEFECT_SEVERITIES = ['Low', 'Med', 'High'];
function _sanitizeFullDefects(list) {
  if (!Array.isArray(list)) return [];
  const str = (v, n) => (typeof v === 'string' ? v : '').trim().slice(0, n);
  return list
    .filter(d => d && typeof d === 'object')
    .map(d => {
      const cat = str(d.category, 20);
      const sev = str(d.severity, 10);
      return {
        type: str(d.type, 80),
        location: str(d.location, 120),
        measurement: str(d.measurement, 80),
        severity: _FULL_DEFECT_SEVERITIES.includes(sev) ? sev : 'Low',
        colorBreaking: !!d.colorBreaking,
        // Anything unrecognised lands in Interior: these six images are the
        // staples, the page edges and the outer edge, so Interior is the
        // honest default rather than a guess at a cover.
        category: _FULL_DEFECT_CATEGORIES.includes(cat) ? cat : 'Interior',
        // The marker every later pass keys off. Without it they cannot tell a
        // Full finding from one they are entitled to replace.
        fullAddition: true,
        deepAddition: false,
        revisionReason: '',
      };
    })
    .filter(d => d.type)      // a defect with no type is not a defect
    .slice(0, 6);
}

// The grade rule as arithmetic. Exported for test-full-defects.mjs.
// Returns { grade, blocked } where `blocked` is null when the model's answer
// stood, and a reason string when it did not.
export function applyFullGradeGate(grade, priorPG, newDefectCount) {
  if (grade == null || !Number.isFinite(priorPG)) return { grade, blocked: null };
  const foundNew = newDefectCount > 0;
  if (grade > priorPG && foundNew) {
    return { grade: priorPG, blocked: 'raise blocked: ' + newDefectCount + ' new structural defect(s)' };
  }
  if (grade > priorPG && priorPG < FULL_RAISE_FLOOR) {
    // Below the Deep ceiling there is nothing for a Full to confirm. The extra
    // detail confirms or lowers; it does not inflate.
    return { grade: priorPG, blocked: 'raise blocked: prior ' + priorPG + ' is below the ' + FULL_RAISE_FLOOR + ' Deep ceiling' };
  }
  if (grade < priorPG && !foundNew) {
    // A lower grade with an empty defect list is the model re-grading the book
    // from scratch on evidence it already had, which is not this pass's job.
    return { grade: priorPG, blocked: 'drop blocked: no new structural defect was reported' };
  }
  return { grade, blocked: null };
}
// The Deep pass's PG ceiling. A Full may only raise from at-or-above it.
const FULL_RAISE_FLOOR = 9.6;

export default async function handler(req, res) {
  // CORS: the iOS Capacitor app calls this cross-origin (local file origin →
  // robograder.app) and preflights with OPTIONS + custom headers. PWA is
  // same-origin and never preflights. Answer the preflight before the POST gate.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, x-client-secret');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });

  // ── SSE setup (mirrors assess.js / assess_deep.js v3.99c+) ──────────────────
  const acceptHeader = (req.headers['accept'] || req.headers['Accept'] || '').toLowerCase();
  const wantsSSE = acceptHeader.includes('text/event-stream');
  let sseInitialized = false;
  function sseEvent(type, dataObj) {
    if (!wantsSSE) return;
    if (!sseInitialized) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      sseInitialized = true;
    }
    try {
      res.write(`event: ${type}\ndata: ${JSON.stringify(dataObj)}\n\n`);
      if (typeof res.flush === 'function') res.flush();
    } catch (e) {}
  }
  function sseError(status, payload) {
    if (wantsSSE) {
      sseEvent('error', { status, ...payload });
      try { res.end(); } catch (e) {}
      return;
    }
    return res.status(status).json(payload);
  }

  // ── timing instrumentation ──────────────────────────────────────────────────
  const T0 = Date.now();
  const phaseTimings = {};
  function markPhase(name) { phaseTimings[name] = Date.now() - T0; }
  function phaseDelta(name, since) { phaseTimings[name] = Date.now() - since; }

  // ── lazy Firestore admin ────────────────────────────────────────────────────
  async function getAdminDb() {
    try {
      if (!process.env.FIREBASE_SERVICE_ACCOUNT) return null;
      const { initializeApp, getApps, cert } = await import('firebase-admin/app');
      const { getFirestore } = await import('firebase-admin/firestore');
      if (!getApps().length) {
        initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
      }
      return getFirestore();
    } catch (e) {
      console.error('getAdminDb failed:', e?.message || e);
      return null;
    }
  }

  // ── input validation ────────────────────────────────────────────────────────
  const {
    title = '',
    issueNumber = '',
    interiorImages = [],          // 6 images (S20 #36), ORDER MATCHES slotKeys (or default FULL_SLOTS)
    slotKeys = null,              // client's slot order for these images
    binding = 'saddle',           // v5.28: 'saddle' | 'square' | 'none' — decided by the Main pass
    labelDetected = false,
    initialAssessmentComplete = false,
    deepAssessmentComplete = false,
    roboScore = null,             // 0-100 RG score (for the widened gate)
    predictedGrade = null,        // 0.5-10.0 CGC-scale grade (retained for context; no longer gates)
    fmvTier = null,               // S21: FMV tier (matchFMV) computed by the client; Full needs >= 6 ($500+)
    rgGrade = null,               // S22: v3 RG grade from the Deep pass (near-perfect Full gate)
    fullUnlockReason = null,      // S22: 'near-perfect' | 'fmv-tier6' — how the client unlocked Full
    initialPageQuality = '',      // the initial PQ call, so the model can re-judge it
    priorConditionAssessment = '',// the existing Condition Assessment text to integrate into
    priorDefectNotes = '',        // the existing Defect Notes (bullets), for context
    initialAssessment = null,     // optional: the initial assessment JSON for context
    photograder = null,           // S21: the running Photograder record (prior tiers)
    // v7.52, new six only:
    backCover = null,             // Main's back cover: scale, and the same-book check
    interiorPhoto = null,         // Main's interior photo: usually the centerfold, so the staples
    issueDate = '', publisher = '', printing = '',
    retakeOf = null               // timing key of the Full this is the free retake of
  } = req.body || {};

  // Eligibility check 1: FMV gate — Deep-list mega-key OR FMV tier >= 6 ($500+).
  const elig = isFullEligible({ title, issueNumber, fmvTier, rgGrade, predictedGrade });
  if (!elig.eligible) {
    return sseError(400, {
      error: 'INELIGIBLE_BOOK',
      message: 'Full Assessment requires a near-perfect grade (RG 9.5 / predicted 9.6+), or an FMV of $200+. If your app is out of date, please update it and try again.'
    });
  }

  // Eligibility check 2: must be raw. Slabbed books can't be interior-photo'd.
  if (labelDetected === true) {
    return sseError(400, {
      error: 'INELIGIBLE_SLABBED',
      message: 'Full Assessment requires a raw book. Slabbed books cannot have interior photos.'
    });
  }

  // Eligibility check 3: both initial AND deep must be done first.
  if (!initialAssessmentComplete || !deepAssessmentComplete) {
    return sseError(400, {
      error: 'INELIGIBLE_PREREQ',
      message: 'Full Assessment unlocks only after both Main and Deep Assessments are complete.'
    });
  }

  // Eligibility check 4: one image per NAMED slot. v5.28: the count is no longer
  // fixed at 6 — a square-bound book drops the interior staple macro (its staples
  // are folded inside the block and cannot be photographed without forcing the
  // covers open) and a glue-bound book drops all three staple slots. The client
  // sends the slot keys it actually shot, so validate against THOSE rather than a
  // constant: every key known, no duplicates, count matching, and at least the
  // three structural slots that every binding requires.
  const REQUIRED_ALWAYS = [ 'top_pages', 'outer_edge', 'bottom_pages' ];
  const _keys = Array.isArray(slotKeys) && slotKeys.length ? slotKeys : FULL_SLOTS.map(s => s.key);
  const _v2 = _keys.some(k => FULL_KEYS_V2.includes(k));
  if (_v2 && (_keys.length !== 6 || FULL_KEYS_V2.some(k => !_keys.includes(k)))) {
    return sseError(400, { error: 'WRONG_SLOT_KEYS', message: 'Full Assessment needs all six close-ups.', requiredSlots: 6 });
  }
  const _badKey = _v2 ? null : _keys.find(k => !SPEC_BY_KEY[k]);
  const _dupe = _keys.length !== new Set(_keys).size;
  const _missing = _v2 ? [] : REQUIRED_ALWAYS.filter(k => !_keys.includes(k));
  if (_badKey || _dupe || _missing.length || _keys.length > FULL_SLOT_COUNT) {
    return sseError(400, {
      error: 'WRONG_SLOT_KEYS',
      message: _badKey ? `Unknown Full Assessment slot "${_badKey}".`
             : _dupe ? 'Duplicate Full Assessment slot keys.'
             : _missing.length ? `Full Assessment always requires ${_missing.join(', ')}.`
             : `Too many Full Assessment slots (${_keys.length}).`,
      requiredSlots: _keys.length
    });
  }
  if (!Array.isArray(interiorImages) || interiorImages.length !== _keys.length) {
    return sseError(400, {
      error: 'WRONG_SLOT_COUNT',
      message: `Full Assessment requires exactly ${_keys.length} images (one per named slot). Received ${Array.isArray(interiorImages) ? interiorImages.length : 0}.`,
      requiredSlots: _keys.length
    });
  }

  // Normalize each interior image into an Anthropic image block. Accept either
  // raw base64-data-URL strings or pre-formed image blocks.
  function toImageBlock(item) {
    if (item && typeof item === 'object' && item.type === 'image') return item;
    if (typeof item === 'string' && item.startsWith('data:')) {
      const m = item.match(/^data:(image\/[^;]+);base64,(.+)$/);
      if (!m) return null;
      return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
    }
    return null;
  }
  const imageBlocks = interiorImages.map(toImageBlock);
  if (imageBlocks.some(b => !b)) {
    return sseError(400, {
      error: 'BAD_IMAGE_FORMAT',
      message: 'Each interior image must be a base64 data URL or Anthropic image block.'
    });
  }

  // ── AUTH + SERVER-SIDE CREDIT FLOOR (S22, note 9646) ─────────────────────
  // Like assess_deep.js, this endpoint listed Authorization in its CORS header
  // allowance and then never read it — no caller identity, no balance check, a
  // paid Opus Full for anyone who could POST. Both are fixed here. It sits AFTER
  // the eligibility and image-format rejections above, which cost nothing and
  // must stay free, and BEFORE the model call below, which does not.
  const _CREDIT_COST = 1;
  const _fullUid = await verifyUidFromAuthHeader(req);
  if (!_fullUid) return sseError(401, { error: 'auth required' });
  let _creditDebited = false;
  let _creditsRemaining = null;
  let _unlimitedCov = null;
  // ONE FREE RETAKE. A Full that could not use some of the photos offers it, on its own log row
  // (retakeOffered). It can be claimed once, by the same user, within 60 days. A retake never
  // offers another, so nobody is sent round in circles and no book costs us more than two calls.
  let _retake = null;
  if (_v2 && typeof retakeOf === 'string' && /^full_[\w]+$/.test(retakeOf)) {
    try {
      const _db = await getAdminDb(), _ref = _db.collection('assessment_timings').doc(retakeOf);
      const _okd = await _db.runTransaction(async tx => {
        const d = (await tx.get(_ref)).data();
        if (!d || d.uid !== _fullUid || d.retakeOffered !== true || d.retakeUsed || Date.now() - Date.parse(d.createdAt) > 60 * 864e5) return false;
        tx.update(_ref, { retakeUsed: true }); return true;
      });
      if (_okd) _retake = _ref;
    } catch (e) { console.error('[full] retake check failed:', e && e.message); }
    if (!_retake) return sseError(409, { error: 'RETAKE_USED', message: 'The free retake for this book has already been used.' });
  }
  if (!_retake) try {
    const _r = await reserveCredit(await getCreditDb(), _fullUid, {
      cost: _CREDIT_COST,
      debit: req.body && req.body.serverCredits === true,
      label: 'full',
      unlimited: { kind: 'full', imageHash: imageHashOf(interiorImages) }   // v6.79
    });
    _creditDebited = _r.debited;
    _creditsRemaining = _r.remaining;
    _unlimitedCov = _r.unlimited || null;
  } catch (e) {
    if (e && e.code === 'insufficient_credits') {
      return sseError(402, insufficientCreditsPayload(e, _CREDIT_COST));
    }
    console.error('[credits:full] unexpected reserve failure (continuing):', e);
  }
  async function _refundIfDebited(why) {
    if (_retake) { const _ref = _retake; _retake = null; try { await _ref.update({ retakeUsed: false }); } catch (e) { console.error('[full] could not hand the retake back:', e && e.message); } }
    if (!_creditDebited) return;
    _creditDebited = false;
    console.log('[credits:full] refunding —', why);
    try { await refundCredit(await getCreditDb(), _fullUid, _CREDIT_COST, 'full'); }
    catch (e) { console.error('[credits:full] refund threw:', e && e.message); }
  }

  // ── S15 May 30 / S20 #36: real 6-slot Full Assessment prompt ────────────────
  // Each image maps to a named slot with its own examination standard. The
  // model examines all 6, may ADJUST the grade (structural findings can move it).
  // Page quality is FROZEN at the initial Main assessment's call (S20 #36: the
  // interior-cover photos that used to inform PQ moved to the Deep pass).
  // Precision modifier may go as low as 1 or 0 — the 6 images give a near-
  // complete view of the book's structure and page completeness.
  // Align the per-image examination specs to the order the client actually sent
  // (slotKeys). Falls back to the default FULL_SLOTS order. This keeps image i
  // mapped to the right slot guidance even if the client reorders capture/storage.
  const _binding = [ 'saddle', 'square', 'none' ].includes(String(binding)) ? String(binding) : 'saddle';
  // v5.28: SQUARE-BOUND re-aims the two exterior staple slots. The staples are
  // driven up through the last interior page and folded on the first, so nothing
  // in these photos shows a staple — what they show is whether a hidden staple is
  // pressing THROUGH the front cover. Asking the model to look for a staple here
  // would guarantee a false "missing staple" finding on every square-bound book.
  const SQUARE_EXAM = {
    exterior_top_staple: 'The front cover where the TOP hidden staple sits, a short way in from the spine. THIS BOOK IS SQUARE-BOUND: its staples are folded inside the interior block and are NOT visible from outside — do NOT report a missing, popped or absent staple. Examine only for a raised BUMP, a split, or exposed metal where the staple presses through the cover, and for rust staining around that point.',
    exterior_bottom_staple: 'Same as above for the BOTTOM hidden staple. Square-bound: no staple is visible from outside and none should be reported as missing. Look for a bump, split, exposed metal or rust staining at the cover.'
  };
  const orderedSpecs = _keys.map(k => {
    const spec = SPEC_BY_KEY[k] || { key: k, label: FULL_LABELS_V2[k], exam: '' };
    return (_binding === 'square' && SQUARE_EXAM[k]) ? Object.assign({}, spec, { exam: SQUARE_EXAM[k] }) : spec;
  });
  const slotList = orderedSpecs.map((s, i) => `${i + 1}. ${s.label} (image ${i + 1}): ${s.exam}`).join('\n');
  // What is NOT here, and why — so the model never treats an absent slot as an
  // absent finding, and so the write-up can tell the user why they were not asked.
  const _omitted = FULL_SLOTS.filter(s => !_keys.includes(s.key)).map(s => s.label);
  const bindingBlock = _binding === 'saddle' ? '' : (_binding === 'square'
    ? `\nBINDING: this book is SQUARE-BOUND. It HAS staples, but they are driven up through the last interior page and folded down on the first, with glue holding the cover wrap — so no staple is visible from the spine or the centerfold, and the owner was deliberately NOT asked to photograph them (doing so means forcing the covers wide open and risking the spine). You are receiving ${_keys.length} images, not 6. Omitted: ${_omitted.join(', ')}. NEVER report a staple as missing, popped or absent on this book, and never say the staples could not be assessed as though it were a fault. In fullAssessment, state in one clause that the book is square-bound and its staples are internal, so staple close-ups were not required.\n`
    : `\nBINDING: this book has NO STAPLES — it is glue-bound or sewn. The owner was deliberately not asked for any staple close-up. You are receiving ${_keys.length} images, not 6. Omitted: ${_omitted.join(', ')}. NEVER report a staple as missing, popped, rusted or absent, and never treat the absent photos as missing evidence. In fullAssessment, state in one clause that the book has no staples, so staple close-ups were not required.\n`);

  const initialContext = initialAssessment ? `\nINITIAL ASSESSMENT (for context — do not re-grade the cover from scratch; these 6 images are about the book's STRUCTURE and page completeness):\n${typeof initialAssessment === 'string' ? initialAssessment.slice(0, 4000) : JSON.stringify(initialAssessment).slice(0, 4000)}\n` : '';

  const priorBlock = priorConditionAssessment && priorConditionAssessment.trim()
    ? `\nPRIOR CONDITION ASSESSMENT (the existing buyer-facing write-up you are UPDATING — integrate the new findings into this; keep its accurate observations, do not contradict the cover findings without cause):\n"""\n${String(priorConditionAssessment).slice(0, 2500)}\n"""\n`
    : '\n(No prior Condition Assessment text was provided — write a brief one from the interior/structure findings.)\n';
  const priorDefectBlock = priorDefectNotes && priorDefectNotes.trim()
    ? `\nPRIOR DEFECT NOTES (context only):\n${String(priorDefectNotes).slice(0, 1500)}\n`
    : '';

  const systemPrompt = `You are performing a FULL ASSESSMENT of a vintage comic book. The book already has a grade and a written Condition Assessment from the initial (cover + corner) passes. Your job is to examine 6 specific STRUCTURAL images and INTEGRATE what they reveal into the existing Condition Assessment — not to re-grade the book from scratch.

You will receive exactly ${_keys.length} images, in this order, each with its own purpose:
${slotList}
${bindingBlock}${initialContext}${priorBlock}${priorDefectBlock}
WHAT TO DO WITH EACH IMAGE GROUP:
- Staple condition: from the Exterior Top Staple, Exterior Bottom Staple, and Interior Staples photos — note rust, wear, popping, or replacement only if present.
- Page completeness: from the Top Pages and Bottom Pages photos — confirm the interior pages are complete; flag missing or married pages only if you actually see evidence.
- Outer edge / trimming: from the Outer Edge photo — note frays or clear trimming signs only if present.
- Page quality: DO NOT change page quality. It is fixed at the initial assessment's call (${initialPageQuality || 'not provided'}) and this pass does not re-judge it. (The interior-cover photos that used to inform page quality are now handled by the Deep pass.)

WRITING THE FULL-ASSESSMENT WRITE-UP (S20: a SEPARATE field "fullAssessment"):
- Do NOT touch, repeat, or rewrite the prior Condition Assessment. Return "aiAssessment" exactly as it was given.
- In the new field "fullAssessment", write ONLY the new findings from these 6 structure images: staple condition, page completeness (missing/married pages), and any outer-edge / trimming observation.
- Mention tears or defects ONLY if actually visible. If the structure is clean, say the staples, pages, and edges confirmed the grade — do not pad and do not repeat cover findings.
- Mention trimming ONLY in the very rare case of genuine, clear signs. Keep it buyer-facing, factual, and concise (2-4 sentences).

GRADE — IMPORTANT:
- NO CHANGE IS THE NORMAL ANSWER. This is a confirmation pass. Most Full assessments should return the prior grade exactly.
- You may LOWER the grade ONLY if "fullDefects" contains a defect these 6 images revealed that was not already in the prior defect list. No new defect means no drop — if you believe the prior grade is wrong on the evidence you already had, that is not this pass's job.
- You may RAISE the grade ONLY if the prior grade is 9.6 or higher AND "fullDefects" is empty. That is the one thing this pass exists to confirm: a book already at the Deep ceiling, with a clean and complete structure, can be stated as a 9.8.
- These two rules are ENFORCED after you answer. A raise with a non-empty fullDefects, a raise from below 9.6, or a drop with an empty fullDefects is discarded and the prior grade is kept. Your grade and your fullDefects must agree with each other.
- The PRIOR predicted grade, from the Main + Deep passes, is ${predictedGrade != null && predictedGrade !== '' ? predictedGrade : 'not provided'} on the CGC 0.5-10 scale.
- If the prior grade is 9.6 or higher, this book is a PERFECT-10 CANDIDATE. The Full pass exists to give the confidence to confirm perfection. If the 6 structural images show a clean, complete, defect-free interior — staples sound, pages complete and unmarried, no trimming, no interior tanning — you MAY raise the grade up to a maximum of 9.8 to reflect that confirmed perfection. If ANY defect is visible, keep the grade or lower it.
- If the prior grade is BELOW 9.6, KEEP it. Return it unchanged unless the 6 structural images reveal a NEW, specific defect that LOWERS it. NEVER return a grade higher than the prior grade for these books — the extra detail confirms or lowers, it does not inflate.
- In all cases the grade change should be small and explainable; default to keeping the existing grade.

PAGE QUALITY: do NOT change it — return the initial page-quality call unchanged and set pageQualityChanged to "same".

${PHOTOGRADER_RUBRIC_CLOSEUP}

## RESPONSE FORMAT — STRICT
Your entire response must be a JSON object and nothing else. First character an opening curly brace, last character a closing curly brace. No text before or after.

JSON shape:
{
  "grade": <number, final CGC-scale grade. ONE OF THESE EXACT VALUES AND NOTHING ELSE: 0.5, 1.0, 1.5, 1.8, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0, 9.2, 9.4, 9.6, 9.8. This is the complete CGC/PSA scale; there are no values between them. 9.1, 9.3, 9.5 and 9.7 ARE NOT GRADES and no service issues them — above 9.0 the scale steps 9.0, 9.2, 9.4, 9.6, 9.8. If the book sits between two positions, you must choose one; choose the lower unless the evidence clearly supports the higher. DO NOT COPY THE v3 RoboGrade VALUE INTO THIS FIELD. v3 is a different scale — half-points from 0 to 10, where 9.5 is legal. This field is not that scale. Derive it from the defects you observed by grading down from a perfect copy, then state the ladder position that result lands on. MAX 9.8 on this pass. MAX 9.8; NEVER return 9.9 or 10.0. A book with ANY visible defect cannot be 9.8. If the prior grade was 9.6+ AND the interior/structure is clean and complete, you MAY confirm up to 9.8; otherwise keep the prior grade, lowering only if the interior reveals a NEW problem (trimming, missing/married pages, detached centerfold, staple damage). For a book graded below 9.6, do NOT raise the grade.>,
  "gradeChanged": "<'same' | 'down' | 'up'>",
  "pageQuality": "<the initial page-quality designation, UNCHANGED — do not re-judge it>",
  "pageQualityChanged": "same",
  "photograder": { "focus": "A", "lighting": "A", "flags": [ {"category":"lighting","image":"Interior","note":"shadow across gutter"} ] },
  "fullAssessmentRan": true,
  "aiAssessment": ${JSON.stringify(typeof priorConditionAssessment === 'string' ? priorConditionAssessment : '')},
  "fullAssessment": "<ONLY the new Full-Assessment findings from the 6 structure images — staples, page completeness, outer edge / trimming. Do NOT repeat the prior Condition Assessment. 2-4 sentences; if the structure is clean, say it confirmed the grade. NO GRADE NUMBERS IN THIS TEXT: never write a grade number or grade name (no \"CGC 9.0\", no \"9.2\", no \"VF/NM\") — the number is shown beside the write-up, and a later pass or a Batch can move it, which would leave the text contradicting the screen. Say in words whether the grade held, moved up or moved down, and why.>",
  "slotFindings": [
    { "slot": "exterior_top_staple", "observations": "<what you saw — concise>" }
  ],
  "interiorComplete": <true | false — false only if Top/Bottom Pages show missing/married pages>,
  "trimmingSuspected": <true | false — only true with clear Outer Edge evidence>,
  "fullDefects": [
    { "type": "Staple rust", "location": "top staple, exterior", "measurement": "light orange halo, ~2mm", "severity": "Low", "colorBreaking": false, "category": "Interior" }
  ],
  "fullAssessmentNotes": "<1-3 sentence internal summary of what the interior/structure pass found and any grade/PQ effect>",
  "restorationFlags": []
}

RESTORATION (v5.27): these 6 structural images are the only pass that can see two specific kinds of restoration, so say so when you see them. REPLACED OR RESET STAPLES — staples that are bright, unrusted, differently shaped, or sitting in torn/doubled holes on a book whose wear says otherwise; and TRIMMING — a cut outer edge, squarer and cleaner than the other edges, with no natural fray. Also flag reinforcement or backing material and married/added pages if the page photos show them. Put each as a short phrase in "restorationFlags" ("staples replaced", "outer edge trimmed"), naming what and where. Flag ONLY when confident — and NEVER state or imply the book is UNrestored: much restoration cannot be seen in ordinary light, so a clean structural pass says nothing either way. An empty array means "nothing seen here", never "nothing there". Keep trimmingSuspected as it is defined above; restorationFlags is in addition to it, not instead of it. MAX 8 entries.

FULL DEFECTS (v6.44) — THE STRUCTURAL FINDINGS AS DATA, NOT ONLY AS PROSE:
- "fullDefects" is the list of defects YOU can see in these 6 structural images and that the cover and corner passes could not have seen: staple condition, page completeness, outer-edge fraying or trimming, interior structural damage.
- ONLY structural findings from THESE images. Do NOT restate a cover, spine or corner defect from the prior list — those are already recorded, and repeating one here would double-count it against the grade.
- Each entry takes the same shape as the prior defect entries: type, location, measurement, severity ("Low" | "Med" | "High"), colorBreaking, category.
- "category" must be one of Front / Back / Spine / Interior. Staples, pages and the outer edge are "Interior" unless the damage is plainly on a cover.
- An empty array is the normal and expected answer for a sound book. Do NOT pad it. MAX 6 entries.
- The grade you return must already account for these. "fullDefects" records WHAT you saw; "grade" records what it is worth. They must agree: do not list a High-severity structural defect and return the prior grade unchanged.

Rules:
- Include a slotFindings entry for EACH of the ${_keys.length} slots you were given, in order, with brief observations. Do not invent entries for slots that were not sent.
- Every "observations" string concise. fullAssessmentNotes ≤ 3 sentences.
- Never mention internal references, census data, or grade priors. Report only what these 6 images show, integrated with the prior assessment text.
`;

  try {
    markPhase('promptAssemblyAtMs');
    const _primaryStart = Date.now();

    sseEvent('phase', { phase: 0, name: 'populating' });

    const _antBody = {
      model: PRIMARY_MODEL,
      // S15 May 29: effort=medium via output_config + adaptive thinking
      // enabled. See assess.js for full rationale comments — same setup here.
      // Thinking helps the calibration step (defects → grade); medium scopes
      // its depth. Parser at line ~456 handles thinking blocks correctly.
      output_config: { effort: 'medium' },
      thinking: { type: 'adaptive' },
      // S15 May 29: bumped 2048 → 8192. Thinking tokens count toward
      // max_tokens. Full's per-image output is small (one issue note per image), so 4k
      // headroom is enough.
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: `${orderedSpecs.length} FULL ASSESSMENT IMAGES, in slot order (${orderedSpecs.map(s => s.label).join(', ')}):` },
          ...imageBlocks,
          { type: 'text', text: 'Verify these images and return the JSON.' }
        ]
      }]
    };

    if (_v2) {
      const _ia = (initialAssessment && typeof initialAssessment === 'object') ? initialAssessment : {};
      const _list = reviewList(_ia.defects).map((d, i) => `  ${i + 1}. ` + [d.category, d.type, d.location, d.measurement, d.severity || 'note only'].filter(Boolean).join(' · ')).join('\n');
      const _refBack = await fetchRefBack({ title, issue: issueNumber, issueDate }, process.env.APP_URL || 'https://robograder.app');
      phaseTimings.refBack = !!_refBack;
      _antBody.output_config = { effort: MAIN_EFFORT };
      _antBody.system = [{ type: 'text', text: buildMainPrefix(null), cache_control: { type: 'ephemeral', ttl: '1h' } }, { type: 'text', text: fullReviewRules(PHOTOGRADER_RUBRIC_CLOSEUP) }];
      _antBody.messages = [{ role: 'user', content: fullReviewContent({
        blocks: Object.fromEntries(_keys.map((k, i) => [k, imageBlocks[i]])),
        backCover: toImageBlock(backCover), interiorPhoto: toImageBlock(interiorPhoto), refBack: _refBack,
        book: [title, issueNumber ? '#' + issueNumber : '', issueDate, publisher, printing].filter(Boolean).join(', '),
        pageQuality: initialPageQuality, list: _list, binding: _binding
      }) }];
    }
    const _antHeaders = { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01',
      ...(_v2 ? { 'anthropic-beta': 'extended-cache-ttl-2025-04-11' } : {}) };

    let text;
    let _inputTokens = null, _outputTokens = null, _cacheReadInputTokens = null;
    let _cacheCreationInputTokens = null, _stopReason = null, _responseModel = null;

    if (wantsSSE) {
      _antBody.stream = true;
      const ctrl = new AbortController();
      // Verification is image-heavy (up to 32 images). Allow more time than
      // the standard 55s ceiling — Vercel kills functions at 60s anyway.
      const _streamTimeout = setTimeout(() => ctrl.abort(), 58000);

      let streamResponse;
      try {
        streamResponse = await anthropicWithRetry(
          () => fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: _antHeaders,
            body: JSON.stringify(_antBody),
            signal: ctrl.signal
          }),
          { deadlineMs: 58000, maxAttempts: 3, label: 'full-stream' }
        );
      } catch (e) {
        clearTimeout(_streamTimeout);
        throw e;
      }

      if (!streamResponse.ok) {
        clearTimeout(_streamTimeout);
        const errBody = await streamResponse.text();
        await _refundIfDebited('full: model error ' + streamResponse.status);
        sseError(500, { error: 'Anthropic API error: ' + errBody, _diagnostics: { phaseTimings, primaryNotOk: true } });
        return;
      }

      const reader = streamResponse.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let accumulated = '';
      const phasesEmitted = new Set();
      let firstTokenSeen = false;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const evt of events) {
          const dataLines = evt.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean);
          if (!dataLines.length) continue;
          const payload = dataLines.join('');
          let parsedEvt;
          try { parsedEvt = JSON.parse(payload); } catch (e) { continue; }
          const t = parsedEvt.type;
          if (t === 'content_block_delta' && parsedEvt.delta && parsedEvt.delta.type === 'text_delta') {
            const chunk = parsedEvt.delta.text || '';
            if (!firstTokenSeen && chunk) {
              firstTokenSeen = true;
              if (!phasesEmitted.has(1)) { sseEvent('phase', { phase: 1, name: 'mint' }); phasesEmitted.add(1); }
            }
            accumulated += chunk;
            // Phase 2 fires when the model has produced the verification verdict.
            // Phase 3 fires when imageIssues array appears (or stream ends).
            if (!phasesEmitted.has(2) && accumulated.includes(_v2 ? '"add"' : '"verified"')) {
              sseEvent('phase', { phase: 2, name: 'verifying' });
              phasesEmitted.add(2);
            }
            if (!phasesEmitted.has(3) && accumulated.includes(_v2 ? '"fullAssessment"' : '"imageIssues"')) {
              sseEvent('phase', { phase: 3, name: 'confirming' });
              phasesEmitted.add(3);
            }
          } else if (t === 'message_start' && parsedEvt.message) {
            const u = parsedEvt.message.usage || {};
            _inputTokens = u.input_tokens || _inputTokens;
            _cacheReadInputTokens = u.cache_read_input_tokens || _cacheReadInputTokens;
            _cacheCreationInputTokens = u.cache_creation_input_tokens || _cacheCreationInputTokens;
            _responseModel = parsedEvt.message.model || _responseModel;
          } else if (t === 'message_delta') {
            const u = parsedEvt.usage || {};
            _outputTokens = u.output_tokens || _outputTokens;
            _stopReason = parsedEvt.delta && parsedEvt.delta.stop_reason || _stopReason;
          }
        }
      }
      clearTimeout(_streamTimeout);
      phaseDelta('primaryCallMs', _primaryStart);
      text = accumulated.trim();

      // Safety net for any unfired phases.
      for (const [p, n] of [[1,'mint'],[2,'verifying'],[3,'confirming']]) {
        if (!phasesEmitted.has(p)) { sseEvent('phase', { phase: p, name: n }); phasesEmitted.add(p); }
      }
    } else {
      // Non-streaming branch
      const ctrl = new AbortController();
      const _to = setTimeout(() => ctrl.abort(), 58000);
      let response;
      try {
        response = await anthropicWithRetry(
          () => fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: _antHeaders,
            body: JSON.stringify(_antBody),
            signal: ctrl.signal
          }),
          { deadlineMs: 58000, maxAttempts: 3, label: 'full' }
        );
      } finally {
        clearTimeout(_to);
      }
      phaseDelta('primaryCallMs', _primaryStart);
      if (!response.ok) {
        const err = await response.text();
        await _refundIfDebited('full: model error ' + response.status);
        return res.status(500).json({ error: 'Anthropic API error: ' + err, _diagnostics: { phaseTimings, primaryNotOk: true } });
      }
      const data = await response.json();
      const _usage = (data && data.usage) || {};
      _inputTokens = _usage.input_tokens || null;
      _outputTokens = _usage.output_tokens || null;
      _cacheReadInputTokens = _usage.cache_read_input_tokens || null;
      _cacheCreationInputTokens = _usage.cache_creation_input_tokens || null;
      _stopReason = (data && data.stop_reason) || null;
      _responseModel = (data && data.model) || null;
      // S15 May 29: with adaptive thinking enabled (Opus 4.8), the first
      // content block is a 'thinking' block and content[0].text is undefined.
      // Find the text block by type rather than position. Falls back to
      // content[0].text for backward compat with non-thinking responses
      // (where content[0] IS the text block).
      const _textBlock = (data.content || []).find(b => b && b.type === 'text');
      text = (_textBlock ? _textBlock.text : data.content[0].text).trim();
    }

    const _rawTextChars = text.length;
    const _primaryParseStart = Date.now();

    let clean = text.replace(/```json/gi, '').replace(/```/g, '').trim();
    const _fb = clean.indexOf('{'), _lb = clean.lastIndexOf('}');
    if (_fb !== -1 && _lb !== -1 && (_fb > 0 || _lb < clean.length - 1)) clean = clean.slice(_fb, _lb + 1);

    let parsed;
    try { parsed = JSON.parse(clean); }
    catch (e) {
      const errPayload = { error: 'Failed to parse verification response: ' + (text || '').slice(0, 500), _diagnostics: { phaseTimings, parseError: true } };
      if (wantsSSE) {
        sseEvent('error', errPayload);
        try { res.end(); } catch (err) {}
        return;
      }
      return res.status(500).json(errPayload);
    }
    phaseDelta('primaryParseMs', _primaryParseStart);

    let _merged = null;
    if (_v2) {
      if (parsed.sameBook === false) {
        await _refundIfDebited('full: different book');
        const _mm = { gateResult: 'IMAGE_MISMATCH', gateReason: String(parsed.mismatchReason || '').trim()
          || "These close-ups don't appear to be the same comic as the one you assessed. Re-take the photos of that book and try again.", _diagnostics: { phaseTimings } };
        if (wantsSSE) { sseEvent('result', _mm); try { res.end(); } catch (e) {} return; }
        return res.status(200).json(_mm);
      }
      const _ia = (initialAssessment && typeof initialAssessment === 'object') ? initialAssessment : {};
      _merged = mergeFull(parsed, { priorGrade: predictedGrade, backScore: _ia.backScore, spineScore: _ia.spineScore, defects: _ia.defects });
      // Hand the rest of this function what the older prompt used to return.
      parsed = { ...parsed, grade: _merged.grade, fullDefects: _merged.add, imageIssues: _merged.imageIssues,
        aiAssessment: typeof priorConditionAssessment === 'string' ? priorConditionAssessment : '',
        slotFindings: FULL_KEYS_V2.map(k => ({ slot: k, observations: String((parsed.photos || {})[k] || 'ok') })),
        interiorComplete: !_merged.imageIssues.length, trimmingSuspected: false, fullAssessmentNotes: '' };
    }

    // S15 May 30: parse the grade-bearing Full Assessment response. This is no
    // longer a verified/rejected verdict — it's an actual (lighter) assessment
    // that may adjust the grade and re-judge page quality. Defensive
    // normalization keeps the client contract stable across model variation.
    const _num = (v, lo, hi, dflt) => {
      const n = parseFloat(v);
      if (!Number.isFinite(n)) return dflt;
      return Math.min(hi, Math.max(lo, n));
    };
    // Range-clamp, then snap onto the CGC/PSA ladder. This is the path that
    // produced the PG 9.5 on RG-ID TKRHZY: the clamp bounded the range but
    // never checked that the value was a grade any service issues.
    // Guard the null default as well — Math.min(null, 9.9) is 0, which would
    // have published a 0.0 grade and a roboScore of 0 had the model ever
    // returned an unparseable grade with no prior predictedGrade to fall back
    // on. Stays a Number: roboScore below multiplies it.
    const _gradeRaw = _num(parsed.grade, 0.5, 10.0, parseFloat(predictedGrade) || null);
    let grade = Number.isFinite(_gradeRaw)
      ? parseFloat(enforceCgcGrade(Math.min(_gradeRaw, 9.9), 'full'))
      : null;

    // ── v6.45: THE FULL'S GRADE RULE IS ENFORCED, NOT REQUESTED ──────────
    // Matt's rule, stated 2026-11-06: a Full should leave the grade alone more
    // often than not. It may LOWER only when a new defect is revealed that was
    // not noted before, and it may RAISE only from at-or-near the Deep ceiling
    // (9.6) when nothing new was found - confirming a 9.8 is justifiable.
    //
    // The prompt has asked for this since S20 and asking is not the same as
    // getting. Until v6.44 there was nothing to check the model against: it
    // returned a grade and some prose, and "was a new defect revealed?" was a
    // question only the prose could answer. fullDefects made it DATA, so the
    // rule became arithmetic, and arithmetic is where it belongs.
    //
    // Both directions are clamped to the PRIOR grade rather than rejected: a
    // Full is a confirmation pass, so "no change" is the correct answer
    // whenever the move is not earned, and it is never a reason to fail the
    // run the user has already paid for.
    const _priorPG = parseFloat(predictedGrade);
    const _fullDefects = _sanitizeFullDefects(parsed.fullDefects);
    // The new Full's limits are in mergeFull(); this gate is the older prompt's.
    const _gated = _merged ? { grade, blocked: null } : applyFullGradeGate(grade, _priorPG, _fullDefects.length);
    grade = _gated.grade;
    if (_gated.blocked) {
      console.log('[full-grade-gate] ' + _gated.blocked
        + ' (model said ' + _gradeRaw + ', held at ' + _priorPG + ')');
    }
    // S21 Photograder: Full sees close-up strips → grades Focus/Lighting only;
    // Cropping/Angle carry forward from Main via the merge. The PM is
    // monotonically clamped against the prior tier's PM (the Deep result), and
    // it becomes both the ± and the score ceiling (100 − PM). Full runs only on
    // raw books, so slabbed is always false here.
    // The client sends the running Photograder as a top-level `photograder`
    // param, and `initialAssessment` IS the prior roboGrade (so its
    // confidenceRange is the prior tier's PM).
    const _fullPriorPG = photograder || null;
    // Prefer the honest key; fall back to the legacy one for older records.
    const _fullPriorPM = (initialAssessment && typeof initialAssessment === 'object')
      ? ((typeof initialAssessment.scoreCeilingPenalty === 'number') ? initialAssessment.scoreCeilingPenalty
        : ((typeof initialAssessment.confidenceRange === 'number') ? initialAssessment.confidenceRange : null))
      : null;
    const _fullPG = mergePhotograder(_fullPriorPG, parsed.photograder);
    const confidenceRange = computeScoreCeilingPenalty(_fullPG, 'full', false, _fullPriorPM);
    _fullPG.pm = confidenceRange;
    _fullPG.tier = 'full';
    // S20 (#36): page quality is FROZEN at the initial Main call. Full no longer
    // sees the interior-cover photos (moved to Deep), so it does not re-judge PQ.
    // Force the initial value when we have one; only fall back to the model's
    // value if no initial PQ was supplied.
    const pageQuality = (initialPageQuality && String(initialPageQuality).trim())
      ? String(initialPageQuality).trim()
      : ((typeof parsed.pageQuality === 'string' && parsed.pageQuality.trim()) ? parsed.pageQuality.trim() : '');
    const pageQualityChanged = 'same';
    const slotFindings = Array.isArray(parsed.slotFindings)
      ? parsed.slotFindings.filter(x => x && typeof x === 'object').slice(0, FULL_SLOT_COUNT) : [];
    const imageIssues = Array.isArray(parsed.imageIssues)
      ? parsed.imageIssues.filter(x => x && typeof x.index === 'number').slice(0, FULL_SLOT_COUNT) : [];
    const interiorComplete = parsed.interiorComplete !== false; // default true unless explicitly false
    const trimmingSuspected = parsed.trimmingSuspected === true;
    const fullAssessmentNotes = (typeof parsed.fullAssessmentNotes === 'string')
      ? parsed.fullAssessmentNotes.trim() : '';
    const aiAssessment = (typeof parsed.aiAssessment === 'string' && parsed.aiAssessment.trim())
      ? parsed.aiAssessment.trim() : '';
    // S20 (#53): Full observations live in their own field, not appended to aiAssessment.
    const fullAssessment = (typeof parsed.fullAssessment === 'string' && parsed.fullAssessment.trim())
      ? parsed.fullAssessment.trim() : '';
    // v6.45: derived from the grade that SHIPPED, not from the model's own
    // claim about it. With the gate above those can now disagree, and the
    // field is read by the client and the admin.
    const gradeChanged = (grade == null || !Number.isFinite(_priorPG))
      ? (['same', 'up', 'down'].includes(parsed.gradeChanged) ? parsed.gradeChanged : 'same')
      : (grade > _priorPG ? 'up' : grade < _priorPG ? 'down' : 'same');

    // A Full Assessment always "runs" (it produces a grade); there is no
    // refund/rejection path anymore. imageIssues simply note any unusable
    // images — they don't void the assessment.
    const result = {
      fullAssessmentRan: true,
      grade,
      gradeChanged,
      pageQuality,
      pageQualityChanged,
      scoreCeilingPenalty: confidenceRange,
      confidenceRange,   // legacy alias - see lib/photograder.js
      aiAssessment,
      fullAssessment,
      slotFindings,
      interiorComplete,
      trimmingSuspected,
      fullAssessmentNotes,
      imageIssues,
      title: normalizeTitleServer(title),
      issue: normalizeIssueServer(issueNumber),
      slotCount: FULL_SLOT_COUNT,
      eligibility: elig.reason,
      // S16: Recompute the RoboScore from the revised CGC grade. With 8
      // interior/structure images on top of the main + corner photos, the
      // evidence is near-complete. The score ceiling is 100 - confidenceRange
      // (which can be 0 for a fully-documented, pristine book). This lets
      // the Full Assessment score exceed the Deep ceiling (97) when the
      // interior confirms a near-perfect book.
      // S16: RG score from Full Assessment. The 9.8 grade cap prevents 10.0,
      // and the prompt instructs consistency with prior defects, but the Full
      // Assessment CAN adjust the grade in either direction if justified.
      roboScore: Math.min(Math.round(grade * 10), 100 - confidenceRange),
      // v6.44 - THE FULL PASS NOW RETURNS DEFECTS.
      // It never did: it returned a revised grade and prose, so a staple or an
      // outer-edge finding existed only as a sentence and vanished from the
      // defect list the moment any later pass rewrote it. These are stamped
      // fullAddition so the client can carry them through a Main or Deep
      // re-assess and through a Batch, none of which ever see these six images
      // and none of which could therefore re-derive them.
      fullDefects: _fullDefects,
      ...(_merged ? { backScore: _merged.backScore, spineScore: _merged.spineScore, defectsAfter: _merged.list, corrections: _merged.corrections, retakeOffered: _merged.imageIssues.length > 0 && !_retake } : {}),
      restorationFlags: Array.isArray(parsed.restorationFlags) ? parsed.restorationFlags.map(String).slice(0, 8) : [],
      photograder: _fullPG,
      _diagnostics: { phaseTimings }
    };

    phaseTimings.totalMs = Date.now() - T0;
    result._diagnostics.phaseTimings = phaseTimings;
    // v7.51: for the Calibration Studio, as Main and Deep already do.
    result._diagnostics.inputTokens = _inputTokens; result._diagnostics.outputTokens = _outputTokens;
    result._diagnostics.costUsd = costOf({ input_tokens: _inputTokens || 0, output_tokens: _outputTokens || 0,
      cache_read_input_tokens: _cacheReadInputTokens || 0, cache_creation_input_tokens: _cacheCreationInputTokens || 0 }, PRIMARY_MODEL, '1h');

    // Timing record for diagnostics
    try {
      const db = await getAdminDb();
      if (db) {
        const key = `full_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        // S20 (#33): return the log's doc key so the client persists it on the
        // item (assessmentTimingKeys) — the bridge for admin Logs → open item.
        result._diagnostics.timingKey = key;
        await db.collection('assessment_timings').doc(key).set({
          // v6.50 - DEEP/FULL ORPHANS WERE INVISIBLE TO THE SWEEP.
          // api/assess.js has written these three fields since the Punisher 1
          // incident: a charged assessment is PENDING until the client calls
          // /api/credit_settle on save, and whatever is still pending after the
          // grace period is refunded by the cron. Only Main ever wrote them.
          // So a Deep or a Full that was charged and whose client never saved -
          // app killed, signal lost, or the ReferenceError that broke every
          // Deep in 6.41 - took the credit and was unsweepable. That is why
          // the sweep has been reporting "scanned 0" while Matt was losing
          // credits to the 6.41 bug: it could not see them.
          // SAFE TO ADD HERE AND ONLY HERE. This is the SUCCESS row, and its
          // key is the one returned in _diagnostics.timingKey, which
          // _recordTimingKey() stashes on the item and _settleCredits() hands
          // to /api/credit_settle. The error rows have already refunded, so
          // they must stay absent - a pending stamp on top of a refund is a
          // double refund.
          // NOT ADDED to assess_clean or the batch runner: neither records a
          // timing key on the item, so nothing would ever settle them and
          // every successful run would be refunded 15 minutes later. Wiring
          // _recordTimingKey through those flows comes first.
          // v6.54: WHAT THIS ROW COST IN CREDITS, on the SUCCESS path.
          // Only the error row and the slabcheck row carried creditsCharged;
          // the success rows - which are nearly all of the spend - did not.
          // admin/api/stats.js computes coverage = stamped / cost-bearing rows
          // and WITHHOLDS cost-per-credit below 0.8, so the card could never
          // populate no matter how many books were assessed. That is exactly
          // the bug Matt reported: "you said it would start populating after
          // more books were assessed, but it never did."
          // 0, not absent, for an uncharged run: a batch pass genuinely charges
          // nothing (the 3 credits sit on the batch_credits row), and recording
          // a real 0 keeps the row inside the coverage count, where leaving the
          // field off would not.
          creditsCharged: _creditDebited ? _CREDIT_COST : 0, ...(_unlimitedCov ? { unlimited: true } : {}),
          // v6.95: who ran it. Main rows always had this; Deep and Full did not,
          // so admin could not add up what an Unlimited week cost.
          uid: (typeof _fullUid !== 'undefined' && _fullUid) ? _fullUid : null,
          // v6.54: the per-type cost averages need a discriminator. Nothing on
          // these rows said what KIND of assessment they were - the admin was
          // averaging Main, Deep, Full, Batch passes and Post-Cleaning into one
          // number, which is why it could not answer "what does a Main cost".
          kind: 'full',
          ...(_merged ? { fullSet: 2, retakeOffered: result.retakeOffered, unusablePhotos: _merged.imageIssues.map(x => x.slot + ':' + x.problem), addedDefects: _fullDefects.length, correctedDefects: _merged.corrections.map(c => `${c.action} ${c.type} (${c.photo})`), ...(_retake ? { retake: true } : {}) } : {}),
          ...(_creditDebited ? {
            creditSettled: false,
            creditPendingUid: _fullUid || null,
            creditPendingCost: _CREDIT_COST,
            creditPendingLabel: 'full',
            creditPendingAt: Date.now()
          } : {}),
          createdAt: new Date().toISOString(),
          totalMs: phaseTimings.totalMs,
          phases: phaseTimings,
          version: ROBOGRADE_VERSION,
          epoch: GRADING_EPOCH,   // pool by THIS, not by version - see lib/version.js
          model: PRIMARY_MODEL,
          fullAssessment: true,
          grade,
          // S22: the admin LOGS tab reads `predictedGrade` / `precisionMod`, not
          // `grade` / `confidenceRange`. Full has been writing the latter names
          // since it shipped, so every Full row rendered with a blank grade —
          // 0 of 10 Full rows in the current log window carry a readable grade.
          // Written under BOTH names: `grade` stays for anything already reading
          // it, `predictedGrade` is what the dashboard renders.
          // Full does not recompute RG subscores (it refines the CGC-scale grade
          // only), so rgScore/front/back/spine/interior are deliberately absent
          // rather than logged as nulls that would read as "it produced zero".
          predictedGrade: (grade != null) ? String(grade) : null,
          precisionMod: (confidenceRange != null) ? confidenceRange : null,
          pageQuality,
          pageQualityChanged,
          confidenceRange,
          interiorComplete,
          trimmingSuspected,
          title: normalizeTitleServer(title),
          issue: normalizeIssueServer(issueNumber),
          slotCount: FULL_SLOT_COUNT,
          issueCount: imageIssues.length,
          inputTokens: _inputTokens,
          outputTokens: _outputTokens,
          cacheReadInputTokens: _cacheReadInputTokens,
          cacheCreationInputTokens: _cacheCreationInputTokens,
          // S22: was a hardcoded $5/$25 block with a comment telling the next
          // person to keep it in step with assess.js by hand. It was NOT kept in
          // step — when grading moved to Opus 5.5 ($4/$20, cache read 5%) this
          // kept billing the log at Opus 5 rates, overstating every Full by ~20%.
          // Now reads lib/model.js like assess.js does. Nothing to remember.
          // S22 2026-10-11: this block used to hardcode the cache-read
          // multiplier at 0.05, while api/assess.js hardcoded 0.10. Exactly one
          // of them was right at any moment, and the Opus 5.5 cut-over flipped
          // which. Both now call the one helper in lib/model.js, which carries
          // the multiplier PER MODEL. Deep does not currently send
          // CORRECTION 2026-10-12: an earlier version of this comment claimed
          // Deep "does not currently send cache_control at all". Wrong. Deep
          // splits its prompt at §§CACHE_SPLIT§§ and puts a 1h ephemeral
          // cache_control on the static half, and the breakpoint covers the
          // system text plus all 9 invariant images. What is true is that it is
          // GATED: DEEP_CACHE_ENABLED is (cacheProfile === 'batch'), so only
          // Batch passes cache and an ordinary user Deep never does. The cache
          // terms below are therefore zero on a standalone Deep and non-zero
          // inside a Batch.
          costUsd: costOf({
            input_tokens: _inputTokens || 0,
            output_tokens: _outputTokens || 0,
            cache_read_input_tokens: _cacheReadInputTokens || 0,
            cache_creation_input_tokens: _cacheCreationInputTokens || 0
          }, PRIMARY_MODEL, '1h'),
          stopReason: _stopReason,
          responseModel: _responseModel,
          rawTextChars: _rawTextChars,
          imageCount: imageBlocks.length,
          rawText: typeof text === 'string' ? text.slice(0, 8000) : null,
          timedOut: false
        });
      }
    } catch (e) {
      console.error('full timing write failed (non-fatal):', e);
    }

    if (_creditDebited && Number.isFinite(_creditsRemaining)) {
      result.creditsCharged = _CREDIT_COST;
      result.creditsRemaining = _creditsRemaining;
    }
    if (_unlimitedCov) {   // v6.79
      result.creditsCharged = 0;
      result.unlimited = { covered: true, endsAt: _unlimitedCov.endsAt };
      if (Number.isFinite(_creditsRemaining)) result.creditsRemaining = _creditsRemaining;
    }
    if (wantsSSE) {
      sseEvent('result', result);
      try { res.end(); } catch (e) {}
      return;
    }
    return res.status(200).json(result);
  } catch (err) {
    // The Full failed, so the user keeps their credit.
    await _refundIfDebited('full error: ' + String((err && err.message) || err).slice(0, 120));
    phaseTimings.totalMs = Date.now() - T0;
    phaseTimings.errorAtMs = phaseTimings.totalMs;
    try {
      const db = await getAdminDb();
      if (db) {
        const key = `full_err_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await db.collection('assessment_timings').doc(key).set({
          // S22: what this assessment COST THE USER in credits. Nothing recorded
          // this before, so the admin's "cost per credit" was really cost per
          // ASSESSMENT — a lower, different number. Gross: a later refund is
          // subtracted from the ledger / the item's refund stamp, not from here.
          creditsCharged: (typeof _CREDIT_COST === 'number') ? _CREDIT_COST : null,
          createdAt: new Date().toISOString(),
          totalMs: phaseTimings.totalMs,
          phases: phaseTimings,
          version: ROBOGRADE_VERSION,
          epoch: GRADING_EPOCH,   // pool by THIS, not by version - see lib/version.js
          model: PRIMARY_MODEL,
          fullAssessment: true,
          imageCount: Array.isArray(imageBlocks) ? imageBlocks.length : 0,
          costUsd: 0,
          errorMessage: String(err.message || err).slice(0, 500),
          timedOut: /timeout|abort/i.test(String(err.message || err))
        });
      }
    } catch (e) {
      console.error('full err timing write failed (non-fatal):', e);
    }
    const errPayload = { error: err.message, _diagnostics: { phaseTimings } };
    if (wantsSSE) {
      sseEvent('error', errPayload);
      try { res.end(); } catch (e) {}
      return;
    }
    return res.status(500).json(errPayload);
  }
}
