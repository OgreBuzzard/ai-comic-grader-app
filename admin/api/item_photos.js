// admin/api/item_photos.js - v6.98. WHY A BOOK HAS NO PHOTOS, AND GET THEM BACK.
//
// A Main writes the grade FIRST (provisionalSave:true, no photos) and the
// photos second. The photos upload to Storage in the background while the
// model works. If the second write never lands (app closed, upload stalled,
// a save error), the book shows a grade with no photos - but the files are
// often already sitting in Storage at users/{uid}/items/{id}/<slot>.jpg.
//
//   GET  { uid, id }                    -> doc state + the files in Storage
//   POST { uid, id, action: 'relink' }  -> put Storage photos back into any
//                                          EMPTY photo field, or one whose
//                                          stored URLs ALL point at missing files

import crypto from 'node:crypto';

const BUCKET = process.env.FIREBASE_STORAGE_BUCKET || 'ai-comic-grader.firebasestorage.app';
// Same slot names, same order, as index.html (STORAGE_SLOTS_*).
const GROUPS = {
  images: ['front_cover', 'back_cover', 'page_quality', 'raking_light'],
  cornerImages: ['corner_tl', 'corner_tr', 'corner_bl', 'corner_br'],
  interiorCoverImages: ['interior_cover_front', 'interior_cover_back']
};
const PRESERVE_NULLS = { interiorCoverImages: true };   // index.html saves these with preserveNulls

function parseServiceAccount() {
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT not set');
  if (raw.includes('\\"')) raw = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  try { return JSON.parse(raw); }
  catch { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); }
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // Same auth bar as every other admin endpoint: a signed-in Firebase user
  // whose email is in ADMIN_EMAILS. That variable exists ONLY on the admin
  // deployment, which is why this file lives here and not in the main app.
  let callerEmail = '';
  try {
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
    if (!m) return res.status(401).json({ error: 'auth required' });
    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    if (!process.env.FIREBASE_SERVICE_ACCOUNT) return res.status(500).json({ error: 'server misconfigured: FIREBASE_SERVICE_ACCOUNT not set' });
    if (!getApps().length) initializeApp({ credential: cert(parseServiceAccount()) });
    const decoded = await getAuth().verifyIdToken(m[1].trim());
    callerEmail = String(decoded.email || '').toLowerCase();
    const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!adminEmails.includes(callerEmail)) return res.status(403).json({ error: 'not an admin' });
  } catch (e) {
    return res.status(401).json({ error: 'auth failed', detail: String((e && e.message) || e) });
  }




  const src = (req.body && Object.keys(req.body).length) ? req.body : (req.query || {});
  const uid = String(src.uid || '').trim(), id = String(src.id || '').trim();
  const action = String(src.action || '').trim();
  if (!uid || !id) return res.status(400).json({ error: 'uid and id required' });
  try {
    const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
    const { getStorage } = await import('firebase-admin/storage');
    const db = getFirestore();
    const ref = db.collection('users').doc(uid).collection('items').doc(id);
    const snap = await ref.get();
    if (!snap.exists) return res.status(404).json({ error: 'no such item' });
    const it = snap.data() || {};
    const bucket = getStorage().bucket(BUCKET);
    const [files] = await bucket.getFiles({ prefix: `users/${uid}/items/${id}/` });
    const bySlot = {};
    for (const f of files) {
      const slot = f.name.split('/').pop().replace(/\.jpg$/i, '');
      bySlot[slot] = f;
    }
    const urlOf = async (f) => {
      let tok = f.metadata && f.metadata.metadata && f.metadata.metadata.firebaseStorageDownloadTokens;
      if (!tok) {
        tok = crypto.randomUUID();
        await f.setMetadata({ metadata: { firebaseStorageDownloadTokens: tok } });
      }
      tok = String(tok).split(',')[0];
      return `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(f.name)}?alt=media&token=${tok}`;
    };
    // v6.98b: where each stored photo URL actually points, and whether that
    // file exists. A record can hold 4 URLs that all point at nothing.
    const fileNames = new Set(files.map(f => f.name));
    const pathOf = (x) => {
      const u = typeof x === 'string' ? x : (x && x.url);
      const m = u && String(u).match(/\/o\/([^?]+)/);
      return m ? decodeURIComponent(m[1]) : null;
    };
    // v7.00: the file can exist and the link still fail - a Storage download
    // URL carries a TOKEN, and re-uploading to the same path issues a new one.
    // New Mutants 98: all 10 files present, 8 links dead. Check the token too.
    const tokenOf = (x) => { const u = typeof x === 'string' ? x : (x && x.url); const m = u && String(u).match(/[?&]token=([^&]+)/); return m ? decodeURIComponent(m[1]) : null; };
    const tokensOfFile = (f) => String((f.metadata && f.metadata.metadata && f.metadata.metadata.firebaseStorageDownloadTokens) || '').split(',').filter(Boolean);
    const fileByName = Object.fromEntries(files.map(f => [f.name, f]));
    const entryState = async (x) => {
      const path = pathOf(x);
      if (!path) return { path: null, exists: false };
      if (fileNames.has(path)) {
        const t = tokenOf(x), ok = !t || tokensOfFile(fileByName[path]).includes(t);
        return { path, exists: true, here: true, tokenOk: ok };
      }
      try { const [ok] = await bucket.file(path).exists(); return { path, exists: !!ok, here: false }; }
      catch (e) { return { path, exists: null, here: false }; }
    };
    const fieldCount = k => (Array.isArray(it[k]) ? it[k].filter(x => x && (typeof x === 'string' || x.url)).length : 0);

    if (action === 'relink') {
      const upd = {}, done = [];
      // 1. Links whose file is here but whose token is stale: same file, fresh
      //    URL. Everything else on the entry (source, capturedAt, hash) is kept.
      for (const field of Object.keys(GROUPS)) {
        const arr = Array.isArray(it[field]) ? it[field] : [];
        let fixed = 0;
        const out = [];
        for (const x of arr) {
          const st = x ? await entryState(x) : null;
          if (st && st.exists && st.here && st.tokenOk === false) {
            const url = await urlOf(fileByName[st.path]);
            out.push(typeof x === 'string' ? url : { ...x, url });
            fixed++;
          } else out.push(x);
        }
        if (fixed) { upd[field] = out; done.push(field + ' (' + fixed + ' stale link' + (fixed === 1 ? '' : 's') + ')'); }
      }
      // 2. Empty fields, or fields whose links all point at missing files.
      for (const [field, slots] of Object.entries(GROUPS)) {
        if (upd[field]) continue;
        if (fieldCount(field) > 0) {
          // Only replace a field whose stored photos ALL point at missing files.
          const st = await Promise.all((it[field] || []).filter(Boolean).map(entryState));
          if (!st.length || st.some(e => e.exists !== false)) continue;
        }
        const have = slots.filter(s => bySlot[s]);
        if (!have.length) continue;
        const urls = [];
        for (const s of slots) urls.push(bySlot[s] ? await urlOf(bySlot[s]) : null);
        // images / cornerImages are stored as {url, source, capturedAt, hash}
        // (index.html zipImageArray); interiorCoverImages as plain URLs. The
        // capture source was lost with the provisional write, so these are
        // marked 'relinked' (the Verified badge will not count them).
        upd[field] = PRESERVE_NULLS[field] ? urls
          : urls.filter(Boolean).map(url => ({ url, source: 'relinked', capturedAt: null, hash: null }));
        done.push(field + ' (' + have.length + ')');
      }
      if (!done.length) return res.status(200).json({ ok: true, relinked: [], note: 'nothing to relink: every empty photo field has no files in Storage' });
      upd.photosRelinkedAt = new Date().toISOString();
      upd.photosRelinkedBy = callerEmail;
      // The list thumbnail: drop a stale empty array so the app falls back to
      // the front cover image.
      if (upd.images && Array.isArray(it.thumbnails) && !it.thumbnails.filter(Boolean).length) upd.thumbnails = FieldValue.delete();
      await ref.update(upd);
      return res.status(200).json({ ok: true, relinked: done });
    }
    if (action) return res.status(400).json({ error: 'unknown action ' + action });

    return res.status(200).json({
      ok: true,
      provisionalSave: it.provisionalSave === true,
      client: { platform: it.clientPlatform || null, appVersion: it.clientAppVersion || null, savedAt: it.clientSavedAt || null },
      fields: Object.fromEntries(Object.keys(GROUPS).map(k => [k, fieldCount(k)])),
      entries: Object.fromEntries(await Promise.all(Object.keys(GROUPS).map(async k =>
        [k, await Promise.all((Array.isArray(it[k]) ? it[k] : []).filter(Boolean).map(entryState))]))),
      files: files.map(f => ({ slot: f.name.split('/').pop(), size: Number(f.metadata && f.metadata.size) || null, updated: (f.metadata && f.metadata.updated) || null }))
    });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
}
