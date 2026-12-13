// api/probe.js — SINGLE-QUESTION DIAGNOSTIC PASS. Not part of grading.
//
// WHY THIS EXISTS (v5.30, Matt + Claude, 2026-09-28)
// Tape is not being detected. ASM #11 has substantial tape and five separate
// assessments across 5.26-5.29 never listed it; ASM #1 has substantial tape that
// only Fable 5 has ever identified. The 5.26 tape rework (one edge not two, back
// cover first, mirrored covers, cracking means look deeper) did not change that.
//
// Before writing more prompt text we need to know WHICH of two things is true:
//   (a) the model cannot resolve tape in these images at all — a perception
//       limit, and tape belongs with foxing as a known limitation; or
//   (b) the model CAN see it, but the finding loses to everything else competing
//       for attention in a ~22,000-token grading prompt — in which case the fix
//       is attention, not vocabulary.
//
// This endpoint asks ONE question with nothing else in the context. If (b), it
// finds the tape. If (a), it does not, and no amount of CHECK 1 wording will.
//
// Deliberately separate from assess.js so a diagnostic can never break grading.
// Signed-in users only (same bar as /api/assess), costs no credits, writes nothing.
//
//   POST /api/probe
//   { question: 'tape', images: [{data,mediaType}…], perImage: false, label: '…' }
//
// perImage:true sends each image as its OWN call, so nothing competes spatially
// either — the strongest form of the question. That is arm C in the plan.
import process from 'node:process';
import { PRIMARY_MODEL, costOf } from '../lib/model.js';
import { ROBOGRADE_VERSION } from '../lib/version.js';
import { getAdminDb } from '../lib/batch_common.js';


// The whole prompt. Everything the grading prompt says about tape, and nothing
// else at all — no grade, no other defect classes, no rubric, no references.
const QUESTIONS = {
  tape: `Look at these comic book photographs and answer ONE question: IS THERE TAPE ON THIS BOOK?

Tape on a comic is a strip of material laid over the paper, usually to hold a tear or a split spine together. What identifies it:
  - ONE straight edge, not two. A strip laid along an edge of the book has its outer edge flush with the book's own edge, so only the INNER edge is visible as a line. Do not require a parallel pair.
  - It is only as long as the damage it repairs. It is NOT necessarily a full-height band, and it is NOT necessarily on the spine — tape follows tears, and tears occur anywhere.
  - A different surface. Tape sits ON the paper: a change in gloss or sheen, a slightly different colour cast, trapped air bubbles, darkened or yellowed adhesive, printed art visible THROUGH a translucent film.
  - On the SPINE it wraps the fold, so it appears on BOTH covers at the spine margin of each. The spine side is on OPPOSITE sides of the front and back cover photos — locate it by the FOLD, never by assuming a side.
  - HORIZONTAL CRACKING across a strip is the paper splitting UNDERNEATH the tape, which is why the tape is there. Cracking is a reason to look harder, not evidence against.
  - The back cover usually shows it far more clearly than the front: light ad stock, less saturated art.

Do NOT confuse tape with TANNING — tanning has a soft, gradual boundary and is worst at the OUTER edge; tape has a hard edge and can be anywhere.

Answer honestly. If you do not see tape, say so plainly — a false positive is as much a failure as a miss.

Return ONLY this JSON, nothing else:
{
  "tapePresent": true | false,
  "confidence": "high" | "medium" | "low",
  "locations": ["<where, e.g. 'back cover, spine side, upper third'>"],
  "evidence": "<what in the image made you say so — the specific visual cue, not a restatement of the rule. Max 40 words.>",
  "ruledOut": "<if false: what you checked and what the candidate marks turned out to be. Max 30 words. Empty string if true.>"
}`,

  // enumerate: THE SAME INVENTORY TASK, WITH NOTHING COMPETING (v5.40, 2026-10-03)
  //
  // Six prompt-text arms have moved Opus 5.5's grading by less than the drift of
  // changing nothing: R1, R2, R1+R2, A2, S1, and V3 (three Phase 1 deletions, 6
  // reps, +0.63 against an unchanged range of +0.58..+0.70). The gap is REPORTING
  // (at equal defect load 5.5 scores a face ~4 points LOWER than Opus 5, so the
  // scoring step is fine), and 5.5 reports a severity-weighted load of ~8.6
  // against Opus 5's ~11.0.
  //
  // Before a seventh clause edit, answer the question underneath all six:
  //   (a) 5.5 CAN inventory like Opus 5, but the finding loses to a 22,000-token
  //       grading prompt -> the fix is ARCHITECTURAL (a dedicated enumeration
  //       pass whose output feeds grading), not textual; or
  //   (b) 5.5 inventories less whatever you ask it -> no prompt fixes this, the
  //       ablation closes, and 5.5 does not ship for grading.
  //
  // This is the tape probe's method aimed at defect load instead of tape. That
  // probe settled an identical question in two rounds: Opus 5 found tape 3/3 with
  // the back cover ALONE and 0/3 with three other images beside it.
  //
  // DELIBERATELY MINIMAL. No grade, no rubric, no references, no book notes, no
  // calibration examples, no consolidation rules, no count anchor. Severity
  // definitions are included ONLY because load is not comparable without them.
  //
  // READ THE RESULT WITH THIS CAVEAT: this prompt also drops the book notes and
  // the reference comparison, which exist to SUPPRESS false positives. So part of
  // any load increase may be invention rather than detection. That is exactly why
  // OPUS 5 MUST BE IN EVERY RUN -- if both models rise by the same amount, the
  // rise is this prompt being permissive, not a 5.5 fix. And ASM 55 / ASM 64 are
  // the invention check, as in every arm.
  enumerate: `Look at these comic book photographs and do ONE thing: inventory every defect you can see.

For each defect, report what it is, which face it is on, and how severe it is.

SEVERITY - the same three labels the grader uses:
  - High: materially affects the book's condition. Tears, missing pieces, colour-breaking creases, tape, water damage, spine splits, staple tears.
  - Med: clearly visible, more than light handling. Multiple spine stress lines, blunted corners with colour loss, moderate soiling, a non-colour-breaking crease.
  - Low: light handling wear. Faint spine ticks, light corner wear, minor edge wear, light soiling, light tanning.

RULES:
  - Report only what you can SEE in these photographs. DO NOT report wear you cannot see, and do not list a defect because a book of this age "must have some". A short list on a clean book is the correct answer, not a failure.
  - There is no target number and no minimum. Never add a defect to reach a count.
  - There is no maximum either. Do not stop early because the list is getting long, and do not consolidate: nothing here is a summary for a reader, so list each defect separately even where several are the same kind on the same face.
  - DO NOT GRADE THE BOOK. No grade, no score, no condition label, no page quality. Inventory only.
  - Spine side is not a judgement call: on a FRONT cover it is the LEFT margin, on a BACK cover the RIGHT margin, every book, no exceptions.

Return ONLY this JSON, nothing else:
{
  "defects": [
    { "type": "<short name, e.g. 'spine stress lines'>", "face": "front" | "back" | "spine" | "interior", "severity": "High" | "Med" | "Low", "evidence": "<the visual cue that made you say so, max 15 words>" }
  ]
}`,

  // basic: BASIC TIER FEASIBILITY (v7.08, 2026-12-13). Front + back only, a
  // stripped-down grading prompt, run on Sonnet 5.5 and Haiku 5.5 to see whether a
  // cheap model can give a usable RG. estimatedGrade is a TEST-ONLY field so the
  // result can be scored against the PSA/CGC label; the product would not show it.
  // Driven by shared/Tools/Run Basic tier test.command. Not part of grading.
  basic: `You are Robograder's BASIC assessor. You grade a comic book from TWO photos only: the FRONT cover and the BACK cover. You cannot see the interior pages or a dedicated spine photo. Grade only what these two photos show. Return JSON only.

The book may be raw or sealed in a third-party slab (CGC/CBCS/PSA). If it is slabbed, grade the BOOK inside, ignore the slab plastic, its scratches and reflections, and do NOT read or use the slab's printed grade label. Never copy a grade printed on a label.

EVIDENCE STANDARD
- Record only defects you can actually SEE and point to in a specific photo, with a describable appearance (color break showing white paper, rounded corner, chip, crease line, stain the art runs through).
- Do not invent wear. A corner that looks sharp with no color loss is clean. Clean high-grade books are common; a genuinely clean book belongs at 9.0 or above.
- But count visible wear fully. Visible light wear accumulated across both covers seats a book in roughly 4.0-7.0, not 8.0+.
- Glare, reflections, soft focus, shadow, color casts and compression noise are NOT defects.
- Printed art is not damage: long straight lines that follow the composition, motion/speed lines, starfields, smoky/atmospheric art, dense line work, printed artist signatures, UPC boxes, logos, price boxes, Comics Code stamps, date/arrival stamps, distribution ink.

STRUCTURAL SCAN FIRST (these are routinely mis-filed as lesser defects)
- TAPE: a band with straight, machine-cut edges (often only ONE straight inner edge when laid along a cover edge). Easiest to see on the back cover at the spine side.
- PAPER LOSS: the cover's rectangular outline broken, or printed shapes cut off with a ragged edge.
- TEARS: split-but-attached paper, especially at staples and edges.
- STAINS / FOXING: discoloration the art runs straight through; tidelines; brown organic speckling.
- STAPLE RUST: orange-brown at staple positions on the spine edge.
- WRITING / MARKER, mailing labels, subscription crease (pre-1980: one straight vertical fold down the middle of the front).

ROUTINE INSPECTION
- All four corners of each cover; all edges; surfaces (creases vs soft bends, soiling, fading, gloss loss).
- THE SPINE: you have no spine photo, so judge it from the spine edge visible on each cover (left edge of the front photo, right edge of the back photo): spine stress lines and ticks (1-3 mm white marks = color-breaking), spine roll, staple area, wear along the fold. If the spine edge is not visible, say so in the assessment and grade it as unseen-but-unremarkable (do not invent damage, do not award full marks either).
- COLOR BREAK: if a crease or stress line is clearly visible in the photo, assume it breaks color (white paper showing) unless you can see unbroken ink across it.
- Typical Silver Age book: 4-8 defects worth listing. If more small defects exist, add ONE banded summary entry ("Light edge wear, all sides").

SCORES (integers)
- frontScore 0-50: 50 pristine | 47-49 single trace | 43-46 small accumulation | 38-42 minor accumulation | 30-37 moderate accumulation or one color-breaking defect | 20-29 substantial wear or one significant defect | 10-19 major | 0-9 severe/structural.
- backScore 0-20: 20 pristine | 18-19 trace | 15-17 light accumulation | 11-14 moderate | 7-10 substantial | 0-6 major.
- spineScore 0-20: 20 pristine | 18-19 trace | 15-17 light stress / slight roll | 11-14 multiple stress lines, visible roll or one color-breaking crease | 7-10 significant stress, split starting | 0-6 severe.
- A face with a high-severity STRUCTURAL defect (tape, paper loss, large tear, spine split, large/dark stain, migrated staple rust) belongs in that face's lowest band.
- Every face below maximum must have a named defect in it.

ESTIMATED GRADE (CGC 0.5-10.0 scale, half grades, 9.2/9.4/9.6/9.8 allowed): the grade the BOOK would most likely receive, judged from the covers. Accumulated minor wear is the most common over-grade - when torn between two adjacent grades, choose the lower. Reference points: 8 light defects across both covers, none color-breaking -> about 6.0. One color-breaking spine crease plus light corner wear on an otherwise clean, glossy, flat book -> about 8.5. A large missing piece plus heavy wear -> about 1.5.

OUTPUT - JSON only, no prose before or after:
{
 "title": "", "issue": "",
 "defects": [ {"type": "", "category": "Front|Back|Spine", "location": "", "severity": "Low|Med|High", "colorBreaking": true|false} ],
 "frontScore": 0, "backScore": 0, "spineScore": 0,
 "estimatedGrade": 0.0,
 "assessment": "2-4 sentences, plain language, what drives the grade. Mention that the interior was not assessed."
}`
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'GET (whoami) or POST only' });

  // AUTH: a valid Firebase ID token, and nothing more. Same bar as /api/assess,
  // which is what the eval harness has always called. An earlier version of this
  // file added an ADMIN_EMAILS check; that variable only exists on the admin
  // deployment, so the gate could never pass here. Removed.
  let whoami;
  try {
    const m = (req.headers.authorization || req.headers.Authorization || '').match(/^Bearer\s+(.+)$/);
    if (!m) return res.status(401).json({ error: 'auth required', reason: 'no_bearer', detail: 'No Authorization: Bearer header on the request.' });
    const tok = m[1].trim();
    if (!process.env.FIREBASE_SERVICE_ACCOUNT) return res.status(500).json({ error: 'server misconfigured', reason: 'no_service_account', detail: 'FIREBASE_SERVICE_ACCOUNT is not set on this deployment.' });

    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });

    let decoded;
    try { decoded = await getAuth().verifyIdToken(tok); }
    catch (e) {
      const msg = String(e && e.message || e);
      return res.status(401).json({
        error: 'auth failed',
        reason: /expired/i.test(msg) ? 'expired_token' : 'verify_failed',
        detail: /expired/i.test(msg) ? 'Token expired — they last about an hour. Get a fresh one.' : msg
      });
    }
    whoami = { email: String(decoded.email || ''), uid: decoded.uid };
  } catch (e) {
    return res.status(500).json({ error: 'auth check crashed', detail: String(e && e.message || e) });
  }

  // GET = whoami. Costs nothing and calls no model: use it to prove the token
  // and the admin gate before spending a round on them.
  if (req.method === 'GET') return res.status(200).json({ ok: true, ...whoami, version: ROBOGRADE_VERSION });

  // `effort` is a knob, not a constant, because of Fable. Claude Fable 5.1 has
  // adaptive thinking always on and a DEFAULT EFFORT OF HIGH; pinning it to the
  // 'low' that grading ships would be measuring a configuration Fable has never
  // run in, which is the opposite of reproducing what it saw. Pass
  // effort: null to send no override and let each model use its own default.
  const { question = 'tape', images = [], perImage = false, label = '', model = null, effort = 'low', maxTokens = 4096, context = '' } = req.body || {};
  const prompt = QUESTIONS[question];
  if (!prompt) return res.status(400).json({ error: 'unknown question', known: Object.keys(QUESTIONS) });
  if (!Array.isArray(images) || !images.length) return res.status(400).json({ error: 'no images' });

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'no ANTHROPIC_API_KEY' });
  const useModel = model || PRIMARY_MODEL;

  const block = (img) => ({
    type: 'image',
    source: { type: 'base64', media_type: (img.mediaType || 'image/jpeg'), data: String(img.data || '').replace(/^data:[^,]+,/, '') }
  });

  async function ask(imgs, tag) {
    // max_tokens is 4096, not the 1024 this started at. On a thinking model the
    // reasoning is drawn from the same budget, so a tight cap can burn the whole
    // allowance before a single character of the JSON is emitted — which arrives
    // here as an empty/unparsed result and reads like a refusal. The answer is
    // ~80 tokens; the headroom costs nothing unless it is used.
    const body = {
      model: useModel,
      max_tokens: maxTokens,
      messages: [ { role: 'user', content: [ ...imgs.map(block), { type: 'text', text: (context ? String(context).slice(0, 500) + '\n\n' : '') + prompt } ] } ]
    };
    if (effort) body.output_config = { effort };
    const t0 = Date.now();
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body)
    });
    const j = await r.json();
    if (!r.ok) return { tag, error: j.error ? j.error.message : ('HTTP ' + r.status) };
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    let parsed = null;
    try { parsed = JSON.parse(text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()); }
    catch (_) { /* keep raw */ }
    // ── LOG WHAT THIS COST (S22, 2026-10-18) ──────────────────────────────
    // This endpoint used to spend real money and write NOTHING. It is the
    // leading explanation for the ~$134 gap between the Anthropic invoices and
    // the logged total over Sep 13 – Oct 11: during Session 22 this was hit
    // hard, and every one of those calls was invisible to every cost figure in
    // the admin. A diagnostic that cannot be seen in the spend is how a round
    // of probing turns into a surprise on the invoice a month later.
    //
    // kind:'probe' so it is filterable in the admin Logs and can be excluded
    // from assessment averages.
    //
    // v6.23: AWAITED, and the write itself still swallows its own errors - a
    // failed write must never fail a probe, but an UNAWAITED one is not
    // "best effort", it is a row you will not get. The handler returns shortly
    // after this and Vercel freezes the instance mid-write. See
    // lib/credits.js logCreditEvent.
    const _ms = Date.now() - t0;
    const _cost = costOf(j.usage || {}, useModel, null);
    await (async () => {
      try {
        const db = await getAdminDb();
        if (!db) return;
        const key = `probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await db.collection('assessment_timings').doc(key).set({
          kind: 'probe',
          createdAt: new Date().toISOString(),
          totalMs: _ms,
          label: label || null,
          question: question || null,
          tag,
          imageCount: imgs.length,
          inputTokens: j.usage ? (j.usage.input_tokens || 0) : 0,
          outputTokens: j.usage ? (j.usage.output_tokens || 0) : 0,
          costUsd: Number(_cost.toFixed(6)),
          responseModel: j.model || useModel,
          stopReason: j.stop_reason || null,
          version: ROBOGRADE_VERSION
        });
      } catch (e) { console.warn('[probe] timing write failed (non-fatal):', e && e.message); }
    })();

    return {
      tag,
      ms: _ms,
      stopReason: j.stop_reason || null,
      inputTokens: j.usage ? j.usage.input_tokens : null,
      outputTokens: j.usage ? j.usage.output_tokens : null,
      costUsd: Number(_cost.toFixed(6)),
      parsed,
      raw: parsed ? undefined : text.slice(0, 1200)
    };
  }

  try {
    const results = perImage
      ? await Promise.all(images.map((img, i) => ask([ img ], 'image' + (i + 1))))
      : [ await ask(images, 'all' + images.length) ];
    return res.status(200).json({ question, label, model: useModel, effort: effort || null, version: ROBOGRADE_VERSION, perImage, results });
  } catch (e) {
    return res.status(500).json({ error: 'probe failed', detail: String(e && e.message || e) });
  }
}
