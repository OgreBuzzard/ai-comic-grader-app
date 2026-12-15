// =============================================================================
// api/assess_signature.js — Signature Check (2026-12-14, Matt)
// =============================================================================
// FREE. Runs on the signature close-ups the user adds after Main (or Deep) flags
// a signature. Confirms one or more ADDED signatures are present, says where they
// are, names the signer only when confident ("a creator" otherwise), and checks
// the front-cover reference so printed art is never called a signature.
// It does NOT authenticate. Spec: shared/Notes/SIGNATURE_CHECK_SPEC.md.
//
// Body: { closeups:[img,img?], pages:{front,back,interior,interiorFront,interiorBack},
//         reference: url|null, title, issueNumber, issueDate, publisher, flagged:[{signer,location}] }
// Images are data: URLs (or https URLs, sent to the API as url sources).
// =============================================================================
import { anthropicWithRetry } from '../lib/anthropic_retry.js';
import { PRIMARY_MODEL, costOf } from '../lib/model.js';
import { getAdminDb, verifyUidFromAuthHeader, applyCors } from '../lib/batch_common.js';

function mediaType(t) {
  const s = (t || '').toLowerCase();
  if (s.includes('png')) return 'image/png';
  if (s.includes('webp')) return 'image/webp';
  if (s.includes('gif')) return 'image/gif';
  return 'image/jpeg';
}
function imageBlock(img) {
  if (!img || typeof img !== 'string') return null;
  if (img.startsWith('data:')) {
    const [header, data] = img.split(',');
    return { type: 'image', source: { type: 'base64', media_type: mediaType((header.match(/data:(.*);base64/) || [])[1]), data } };
  }
  if (/^https:\/\//.test(img)) return { type: 'image', source: { type: 'url', url: img } };
  return null;
}
const yearOf = s => { const m = String(s || '').match(/\b(19|20)\d{2}\b/); return m ? +m[0] : null; };
const norm = x => String(x || '').toLowerCase().replace(/^the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
async function fetchT(url, ms) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms);
  try { return await fetch(url, { headers: { 'User-Agent': 'ComicGraderApp/1.0' }, signal: c.signal }); } finally { clearTimeout(t); }
}

// The issue's credited creators from ComicVine (writer, artists, colorist,
// letterer, editor, cover). Best effort: any failure returns [] and the model
// falls back on what it knows about the issue.
async function creatorCredits(title, issue, issueDate) {
  const key = process.env.COMICVINE_API_KEY;
  if (!key || !title || !issue) return [];
  try {
    const vr = await fetchT(`https://comicvine.gamespot.com/api/volumes/?api_key=${key}&format=json&filter=name:${encodeURIComponent(title)}&field_list=id,name,start_year&limit=50`, 5000);
    if (!vr.ok) return [];
    const vd = await vr.json();
    let vols = (vd.results || []).filter(v => norm(v.name) === norm(title));
    if (!vols.length) vols = vd.results || [];
    const y = yearOf(issueDate);
    vols.sort((a, b) => {
      const ya = +a.start_year || 9999, yb = +b.start_year || 9999;
      return y ? (Math.abs(ya - y) - Math.abs(yb - y)) : (ya - yb);
    });
    // The volume must have started on or before the issue's year.
    const vol = vols.find(v => !y || !+v.start_year || +v.start_year <= y) || vols[0];
    if (!vol) return [];
    const iss = String(issue).replace(/^#/, '');
    const ir = await fetchT(`https://comicvine.gamespot.com/api/issues/?api_key=${key}&format=json&filter=volume:${vol.id},issue_number:${encodeURIComponent(iss)}&field_list=id,person_credits&limit=1`, 5000);
    if (!ir.ok) return [];
    const id = await ir.json();
    const hit = (id.results || [])[0];
    return ((hit && hit.person_credits) || []).map(p => ({ name: p.name, role: p.role })).slice(0, 40);
  } catch (e) {
    console.warn('[assess_signature] credits lookup failed (non-fatal):', e && e.message);
    return [];
  }
}

const LOCATIONS = ['front', 'back', 'interior', 'interiorFront', 'interiorBack'];
const LOCATION_NAMES = { front: 'front cover', back: 'back cover', interior: 'interior page', interiorFront: 'inside front cover', interiorBack: 'inside back cover' };

export default async function handler(req, res) {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'API key not configured' });
  const uid = await verifyUidFromAuthHeader(req);
  if (!uid) return res.status(401).json({ error: 'auth required' });

  const b = req.body || {};
  const closeups = (b.closeups || []).map(imageBlock).filter(Boolean).slice(0, 2);
  if (!closeups.length) return res.status(400).json({ error: 'Add at least one signature photo first.' });
  const pages = b.pages || {};
  const title = String(b.title || ''), issueNumber = String(b.issueNumber || '');
  const publisher = String(b.publisher || '');
  const credits = await creatorCredits(title, issueNumber, b.issueDate);

  const content = [];
  closeups.forEach((blk, i) => {
    content.push({ type: 'text', text: `SIGNATURE CLOSE-UP ${i + 1}:` });
    content.push(blk);
  });
  for (const loc of LOCATIONS) {
    const blk = imageBlock(pages[loc]);
    if (blk) { content.push({ type: 'text', text: `THIS COPY — ${LOCATION_NAMES[loc]} (full photo, to place the close-ups):` }); content.push(blk); }
  }
  const ref = imageBlock(b.reference);
  if (ref) { content.push({ type: 'text', text: 'REFERENCE — a clean scan of this issue\'s printed FRONT cover (every copy looks like this):' }); content.push(ref); }

  const label = [title, issueNumber && ('#' + issueNumber)].filter(Boolean).join(' ');
  const flagged = Array.isArray(b.flagged) ? b.flagged.filter(Boolean).map(s => `${s.signer || 'unnamed'}${s.location ? ' (' + s.location + ')' : ''}`).join(', ') : '';
  const creditText = credits.length
    ? credits.map(c => `${c.name} — ${c.role}`).join('; ')
    : '(no credit list available; use what you know about this issue\'s creators, and say less rather than guess)';
  content.push({ type: 'text', text: `You are checking a comic book${label ? ` (${label}${publisher ? ', ' + publisher : ''})` : ''} for ADDED SIGNATURES: a name written onto THIS copy by hand in pen or marker after it was printed.

The grading pass flagged: ${flagged || 'a possible signature'}.

Credited creators of this issue: ${creditText}

Do this:
1. For each close-up, decide whether it shows an added signature. Signs of one: ink sitting on top of the print, pen or marker texture, sheen, indentation, strokes crossing the printed art.
2. Find where each signature is on this copy using the full photos: front, back, interior, interiorFront or interiorBack.
3. If a signature is on the FRONT cover and the reference is supplied, look at the same spot on the reference. If the mark is on the reference, it is printed art, not a signature: set inInk false.
4. Name the signer only when the signature is legible AND matches a credited creator, or is a name you are confident of. Stan Lee signed many Marvel books he did not work on, so on a Marvel book a Stan Lee signature is plausible even when he is not credited. Anyone else who is not credited: name them only when the signature is plainly legible. When unsure, signer is "" — a wrong name is worse than none.
5. You do not authenticate signatures. Never say a signature is genuine, verified or authentic.

Respond with STRICT JSON only:
{"present": true|false, "signatures": [{"location": "front"|"back"|"interior"|"interiorFront"|"interiorBack"|"", "signer": "Name or empty", "role": "the creator's role on this issue, or empty", "inInk": true|false|null}], "note": "two or three plain sentences for the owner: how many added signatures, where, by whom (or 'a creator'), and that each is in ink rather than printed. End with: Robograder does not authenticate signatures."}` });

  const model = PRIMARY_MODEL;
  const t0 = Date.now();
  let response;
  try {
    response = await anthropicWithRetry(
      () => fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: 'user', content }] }),
      }),
      { deadlineMs: 50000, maxAttempts: 3, label: 'signature' }
    );
  } catch (e) {
    return res.status(500).json({ error: 'Signature check failed: ' + (e.message || e) });
  }
  if (!response.ok) return res.status(500).json({ error: 'Anthropic API error: ' + (await response.text()).slice(0, 400) });
  const data = await response.json();
  const text = ((data.content || []).find(x => x && x.type === 'text') || {}).text || '';
  let clean = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  const fb = clean.indexOf('{'), lb = clean.lastIndexOf('}');
  if (fb !== -1 && lb !== -1) clean = clean.slice(fb, lb + 1);
  let parsed;
  try { parsed = JSON.parse(clean); } catch (e) { return res.status(500).json({ error: 'Could not read the signature check result. Please try again.' }); }

  // Log cost alongside the other runs (kind:'signature'); non-fatal.
  try {
    const db = await getAdminDb();
    const cost = costOf(data.usage || {}, model, '5m');
    if (db) await db.collection('assessment_timings').doc(`signature_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`).set({
      kind: 'signature', uid, createdAt: new Date().toISOString(), totalMs: Date.now() - t0, model: data.model || model,
      inputTokens: (data.usage && data.usage.input_tokens) || 0, outputTokens: (data.usage && data.usage.output_tokens) || 0,
      costUsd: Number(cost.toFixed(6)), credits: credits.length,
    });
  } catch (e) { console.warn('[assess_signature] timing write failed (non-fatal):', e && e.message); }

  const sigs = (Array.isArray(parsed.signatures) ? parsed.signatures : []).slice(0, 6).map(s => ({
    location: LOCATIONS.includes(s && s.location) ? s.location : '',
    signer: typeof (s && s.signer) === 'string' ? s.signer.trim() : '',
    role: typeof (s && s.role) === 'string' ? s.role.trim() : '',
    inInk: (s && (s.inInk === true || s.inInk === false)) ? s.inInk : null,
  }));
  return res.status(200).json({
    kind: 'signature',
    present: parsed.present === true && sigs.some(s => s.inInk !== false),
    signatures: sigs,
    note: typeof parsed.note === 'string' ? parsed.note.trim() : '',
    creditsFound: credits.length,
  });
}
