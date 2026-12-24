// api/assess_basic.js — BASIC (1-star) ASSESSMENT. Free, capped, front + back only.
// =============================================================================
// What it does (Matt, 2026-12-13):
//   - Two photos: FRONT and BACK cover. Nothing else is looked at.
//   - Returns the defect list and the RoboGrade: Front 0-50, Back 0-20, Spine 0-20,
//     score = their sum (0-90, so a Basic RG tops out at 9.0). No Interior.
//   - No PG, no page quality, no FMV/eBay lookup, no reference cover, no written
//     summary, no binding, no signatures. Those are what Main adds.
//   - Free: no credit is taken. Capped at BASIC_DAILY_LIMIT (5) per rolling 24 hours
//     per account (users/{uid}.basicUses, a list of timestamps).
//   - Gate refusals: NOT_COMIC / FLAGGED use up a Basic AND record a hard strike;
//     CROP_FAILURE gives the Basic back and records a soft strike. Strikes and
//     lockouts are Main's rules (lib/strikes.js), so Basic is no way around them.
//
// The prompt is lib/basic_prompt.js: Main's prompt with parts removed, built at
// run time, so fixes to Main's checks reach Basic automatically.
//
//   POST /api/assess_basic
//   { images: [{data, mediaType}, {data, mediaType}] }      front, back
//   -> 200 { gateResult:'COMIC', title, issue, ..., roboGrade:{tier:'basic', score,
//            frontScore, backScore, spineScore, defects}, basicUsesLeft }
//   -> 200 { gateResult:'NOT_COMIC'|'FLAGGED'|'CROP_FAILURE', ... }  (gate refusals)
//   -> 429 { error:'basic_daily_limit', message, resetsAt }
import process from 'node:process';
import { buildBasicPrompt } from '../lib/basic_prompt.js';
import { BASIC_MODEL, BASIC_MODELS_ALLOWED, costOf } from '../lib/model.js';
import { ROBOGRADE_VERSION } from '../lib/version.js';
import { getAdminDb, verifyUidFromAuthHeader, applyCors } from '../lib/batch_common.js';
import { lockoutResponse, recordGateStrike } from '../lib/strikes.js';

// v7.42 (Matt): OFF until Basic is announced. Uncached is ~$0.053 a run; writing a 1-hour
// entry nobody reads would be ~$0.097. TO TURN ON: set true, and put the cron
// { "path": "/api/cachewarm?mode=warmbasic", "schedule": "*/15 * * * *" } back in vercel.json.
// Then ~$0.012 a run plus ~$2 a month for the ping.
export const BASIC_CACHE_ON = false;
export const BASIC_DAILY_LIMIT = 5;   // Matt 2026-12-13: was 20; ~1.6¢ a grade on Sonnet adds up
const DAY_MS = 24 * 3600 * 1000;

function mediaTypeOf(mt) {
  const c = String(mt || '').toLowerCase().split(';')[0].trim();
  if (c === 'image/jpg') return 'image/jpeg';
  return ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(c) ? c : 'image/jpeg';
}
// v7.35 FIX: the app sends each photo as a data-URL STRING (compressImage, the same
// shape /api/assess takes). This endpoint only read {data, mediaType} objects, so a
// string came through as an EMPTY image, the API refused it, and every Basic run from
// the app failed with the generic error. The Studio's Basic rounds went through
// /api/probe, which is why they passed. Both shapes are accepted now.
function toBlock(img) {
  if (typeof img === 'string') {
    const m = img.match(/^data:([^;,]+)[^,]*,(.*)$/s);
    return { type: 'image', source: { type: 'base64', media_type: mediaTypeOf(m ? m[1] : ''), data: m ? m[2] : img } };
  }
  return { type: 'image', source: { type: 'base64', media_type: mediaTypeOf(img && (img.mediaType || img.media_type)), data: String((img && img.data) || '').replace(/^data:[^,]+,/, '') } };
}
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(v) || 0)));

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });

  const uid = await verifyUidFromAuthHeader(req);
  if (!uid) return res.status(401).json({ error: 'auth required' });

  const { images = [] } = req.body || {};
  if (!Array.isArray(images) || images.length < 2 || !images[0] || !images[1]) {
    return res.status(400).json({ error: 'MISSING_COVER', message: 'A Basic assessment needs a front cover and a back cover photo.' });
  }
  // Diagnostic model override, restricted to the cheap models Basic may run on.
  const model = (req.body && BASIC_MODELS_ALLOWED.includes(req.body.model)) ? req.body.model : BASIC_MODEL;

  // ── Daily cap: reserve one use up front (in a transaction), give it back if the
  // assessment fails or the photos were cropped. A free tier fails CLOSED: with no
  // database there is no cap, so it does not run.
  const db = await getAdminDb();
  if (!db) return res.status(503).json({ error: 'basic_unavailable', message: 'Basic assessments are unavailable right now. Please try again shortly.' });
  const uRef = db.collection('users').doc(uid);
  const stamp = Date.now();
  let usesLeft = null;
  try {
    const out = await db.runTransaction(async tx => {
      const snap = await tx.get(uRef);
      const lock = lockoutResponse(snap.exists ? snap.data() : null);
      if (lock) return { locked: lock };
      const recent = ((snap.exists && snap.data().basicUses) || []).filter(t => typeof t === 'number' && t > stamp - DAY_MS);
      if (recent.length >= BASIC_DAILY_LIMIT) return { limited: true, resetsAt: Math.min(...recent) + DAY_MS };
      recent.push(stamp);
      tx.set(uRef, { basicUses: recent }, { merge: true });
      return { limited: false, left: BASIC_DAILY_LIMIT - recent.length };
    });
    if (out.locked) return res.status(out.locked.status).json(out.locked.body);
    if (out.limited) {
      return res.status(429).json({
        error: 'basic_daily_limit',
        message: "You've reached your daily limit of free assessments. Come back tomorrow for more, or buy credits to continue grading.",
        resetsAt: new Date(out.resetsAt).toISOString(),
      });
    }
    usesLeft = out.left;
  } catch (e) {
    console.error('[basic] cap transaction failed:', e && e.message);
    return res.status(503).json({ error: 'basic_unavailable', message: 'Basic assessments are unavailable right now. Please try again shortly.' });
  }
  async function giveBack(why) {
    try {
      await db.runTransaction(async tx => {
        const snap = await tx.get(uRef);
        const list = ((snap.exists && snap.data().basicUses) || []).filter(t => t !== stamp);
        tx.set(uRef, { basicUses: list }, { merge: true });
      });
      console.log('[basic] use returned -', why);
    } catch (e) { console.error('[basic] give-back failed:', e && e.message); }
  }

  // ── The model call
  let prompt;
  try { prompt = buildBasicPrompt(); }
  catch (e) {   // a Main edit broke a Basic marker: refuse rather than send a wrong prompt
    console.error('[basic] prompt build failed:', e.message);
    await giveBack('prompt build failed');
    return res.status(500).json({ error: 'basic_prompt_error', message: 'Basic assessment failed. Please try again later. Nothing was used.' });
  }
  const t0 = Date.now();
  const body = {
    model,
    max_tokens: 4096,
    // v7.37: 1-hour entry, kept alive by /api/cachewarm?mode=warmbasic. Was the
    // default 5 minutes, which sparse free-tier traffic almost never hit.
    system: [{ type: 'text', text: prompt.system, ...(BASIC_CACHE_ON ? { cache_control: { type: 'ephemeral', ttl: '1h' } } : {}) }],
    messages: [{ role: 'user', content: [
      ...images.slice(0, 2).map(toBlock),
      { type: 'text', text: prompt.userText },
    ] }],
    output_config: { effort: 'low' },
  };
  let j = null, httpOk = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'extended-cache-ttl-2025-04-11' },
        body: JSON.stringify(body),
      });
    } catch (e) { if (attempt === 2) break; await new Promise(s => setTimeout(s, 1500)); continue; }
    j = await r.json().catch(() => null);
    if (r.ok) { httpOk = true; break; }
    const msg = (j && j.error && j.error.message) || '';
    if (r.status === 400 && /effort/i.test(msg) && body.output_config) { delete body.output_config; continue; }   // a model without the effort setting
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 2000 * (attempt + 1))); continue; }
    break;
  }
  const ms = Date.now() - t0;
  if (!httpOk || !j) {
    await giveBack('model call failed');
    return res.status(502).json({ error: 'basic_failed', message: 'The assessment did not complete. Please try again. Nothing was used.' });
  }
  const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  let parsed = null;
  try { parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch (_) {}
  const cost = costOf(j.usage || {}, model, '1h');

  const timingKey = `basic_${stamp}_${Math.random().toString(36).slice(2, 8)}`;
  // Log cost + speed (kind:'basic'); awaited so Vercel does not freeze it mid-write.
  try {
    await db.collection('assessment_timings').doc(timingKey).set({
      kind: 'basic', uid, createdAt: new Date().toISOString(), totalMs: ms, model: j.model || model,
      inputTokens: (j.usage && j.usage.input_tokens) || 0, outputTokens: (j.usage && j.usage.output_tokens) || 0,
      cacheReadTokens: (j.usage && j.usage.cache_read_input_tokens) || 0, cacheWriteTokens: (j.usage && j.usage.cache_creation_input_tokens) || 0,
      costUsd: Number(cost.toFixed(6)), gateResult: parsed ? (parsed.gateResult || null) : 'PARSE_FAIL', version: ROBOGRADE_VERSION,
    });
  } catch (e) { console.warn('[basic] timing write failed (non-fatal):', e && e.message); }

  if (!parsed) {
    await giveBack('unparseable output');
    return res.status(502).json({ error: 'basic_failed', message: 'The assessment did not complete. Please try again. Nothing was used.' });
  }
  if (parsed.gateResult && parsed.gateResult !== 'COMIC') {
    if (parsed.gateResult === 'CROP_FAILURE') await giveBack('crop failure');   // someone learning the photos is not charged
    const lockout = await recordGateStrike(uRef, parsed.gateResult, parsed.gateReason);
    return res.status(200).json({ ...parsed, tier: 'basic', lockout, basicUsesLeft: parsed.gateResult === 'CROP_FAILURE' ? usesLeft + 1 : usesLeft });
  }

  const frontScore = clampInt(parsed.frontScore, 0, 50);
  const backScore = clampInt(parsed.backScore, 0, 20);
  const spineScore = clampInt(parsed.spineScore, 0, 20);
  const defects = (Array.isArray(parsed.defects) ? parsed.defects : []).slice(0, 13);
  return res.status(200).json({
    gateResult: 'COMIC',
    tier: 'basic',
    format: parsed.format || 'comic',
    adultContent: !!parsed.adultContent,
    title: parsed.title || '', issue: parsed.issue || '', issueDate: parsed.issueDate || '',
    publisher: parsed.publisher || '', printing: parsed.printing || '',
    roboGrade: {
      tier: 'basic', version: ROBOGRADE_VERSION,
      score: frontScore + backScore + spineScore,   // 0-90
      frontScore, backScore, spineScore, interiorScore: null,
      defects,
    },
    basicUsesLeft: usesLeft,
    _diagnostics: { timingKey },   // stored on the item like Main's, so admin counts the run
    usage: { ms, costUsd: Number(cost.toFixed(6)), model: j.model || model },
  });
}
