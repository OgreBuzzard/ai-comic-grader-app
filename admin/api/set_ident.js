// admin/api/set_ident.js — Admin endpoint to correct an item's Title / Issue
// (and, for cards, the card name + number) from the dashboard without hand-
// editing Firestore. Primary use: fix titles/issue numbers Robograder read wrong
// on obscure books (e.g. Gold Key covers that don't print issue numbers clearly).
// POST { userId, itemId, title?, issue?, cardNumber? }
// Schema v3 stores title/issue under comicData, so we write with dot-paths.
// Admin-gated identically to set_state.js / rescore.js.

function parseServiceAccount() {
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT not set');
  if (raw.indexOf('\\"') !== -1) {
    raw = raw.split('\\"').join('"');
    raw = raw.split('\\\\').join('\\');
  }
  return JSON.parse(raw);
}

// App-identical FMV key (mirror of index.html _fmvKeyOf / admin/api/item.js).
function _appFmvKey(title, issue) {
  let t = (title == null ? '' : title.toString()).trim().replace(/\s+/g,' ');
  let i = (issue == null ? '' : issue.toString()).trim().replace(/^#/,'');
  const titleHasAnnual = /\bannual\b/i.test(t);
  const mA = i.match(/^\s*(?:annual|ann\.?)\s*#?\s*0*(\d+)\s*$/i);
  const mB = i.match(/^\s*A\s*0*(\d+)\s*$/i);
  if (titleHasAnnual) { t = t.replace(/\bannual\b/ig,'').replace(/\s+/g,' ').trim(); const num = mA ? mA[1] : (mB ? mB[1] : i.replace(/^0+(\d)/,'$1')); i = 'A'+num; }
  else if (mA) { i = 'A'+mA[1]; } else if (mB) { i = 'A'+mB[1]; } else { i = i.replace(/^0+(\d)/,'$1'); }
  t = t.replace(/^invincible\s+iron\s+man\b/i,'Iron Man');
  return t.trim().replace(/\s+/g,' ').replace(/^The\s+/i,'').toLowerCase() + '|' + i;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    const { getFirestore } = await import('firebase-admin/firestore');

    if (!getApps().length) {
      initializeApp({ credential: cert(parseServiceAccount()) });
    }

    const authHeader = req.headers.authorization || '';
    const m = authHeader.match(/^Bearer\s+(.+)$/);
    if (!m) return res.status(401).json({ error: 'Unauthorized' });

    let decoded;
    try { decoded = await getAuth().verifyIdToken(m[1]); }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    const adminEmails = (process.env.ADMIN_EMAILS || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    if (!adminEmails.includes((decoded.email || '').toLowerCase())) {
      return res.status(403).json({ error: 'Not an admin' });
    }

    // S22: this endpoint also carries the GROUND-TRUTH fields the catalogue sets.
    // A raw book whose real CGC/PSA grade is known — graded before or after we
    // robograded it — is the high-value training case, and it cannot be inferred
    // from labelDetected, so Matt sets it by hand. Folded in here rather than as a
    // new function; the admin project is near its serverless cap.
    const { userId, itemId, title, issue, cardNumber,
            truthGraded, truthGrade, truthService,
            year, separateVolume, volumeYear } = req.body || {};
    if (!userId || !itemId) {
      return res.status(400).json({ error: 'Missing userId or itemId' });
    }
    const _hasTruth = (truthGraded != null || truthGrade != null || truthService != null);
    if (title == null && issue == null && cardNumber == null && !_hasTruth && year == null && !separateVolume) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    const db = getFirestore();
    const itemRef = db.doc(`users/${userId}/items/${itemId}`);
    const snap = await itemRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'Item not found' });

    const data = snap.data() || {};
    const isV3 = data.schemaVersion === 3 || !!data.comicData;
    const isCard = data.type === 'card';
    const prevTitle = (data.comicData && data.comicData.title) || data.title || '';
    const prevIssue = (data.comicData && data.comicData.issue) || data.issue || '';

    const upd = {
      identAdminSetAt: new Date().toISOString(),
      identAdminSetBy: decoded.email
    };
    // Truth fields live at the TOP level (not comicData) on both schema versions,
    // so one read path works for comics and cards alike.
    if (truthGraded != null) upd.truthGraded = !!truthGraded;
    if (truthGrade != null) {
      const _g = String(truthGrade).trim();
      if (_g && !/^\d{1,2}(\.\d)?$/.test(_g)) return res.status(400).json({ error: 'Invalid truthGrade' });
      upd.truthGrade = _g;
    }
    if (truthService != null) {
      const _s = String(truthService).toUpperCase();
      if (_s !== 'CGC' && _s !== 'PSA') return res.status(400).json({ error: 'truthService must be CGC or PSA' });
      upd.truthService = _s;
    }
    if (title != null) {
      if (isV3) upd['comicData.title'] = String(title); else upd.title = String(title);
      if (isCard) upd['cardData.cardIdentification.name'] = String(title);
    }
    if (issue != null) {
      if (isV3) upd['comicData.issue'] = String(issue); else upd.issue = String(issue);
    }
    if (isCard) {
      const num = (cardNumber != null ? cardNumber : issue);
      if (num != null) upd['cardData.cardIdentification.number'] = String(num);
    }

    // v7.01: COVER YEAR. Replaces the year inside issueDate ("Jan 1967" ->
    // "Jan 2024"), or sets it when there was none. The FMV volume model and the
    // catalogue both read the year from here.
    const prevDate = (data.comicData && data.comicData.issueDate) || data.issueDate || '';
    let newDate = null;
    if (year != null && !isCard) {
      const y = String(year).trim();
      if (!/^(19|20)\d\d$/.test(y)) return res.status(400).json({ error: 'Year must be 4 digits, 1900-2099' });
      newDate = /(19|20)\d\d/.test(prevDate) ? prevDate.replace(/(19|20)\d\d/, y) : y;
      if (isV3) upd['comicData.issueDate'] = newDate; else upd.issueDate = newDate;
    }

    await itemRef.update(upd);

    // v7.01: SEPARATE VOLUME. An empty override on "<title|issue>|y<year>" in
    // fmv_dashboard/comics marks a later volume: copies dated that year or later
    // stop using the plain key's curve (index.html _fmvVolKeyFor). Never
    // overwrites a curve already saved on that key.
    let volMsg = '';
    if (separateVolume && !isCard) {
      const vy = String(volumeYear || year || '').trim();
      if (!/^(19|20)\d\d$/.test(vy)) return res.status(400).json({ error: 'separateVolume needs a 4-digit year' });
      const vKey = _appFmvKey(title != null ? title : prevTitle, issue != null ? issue : prevIssue) + '|y' + vy;
      const dRef = db.doc('fmv_dashboard/comics');
      const dSnap = await dRef.get();
      const cur = dSnap.exists ? (dSnap.data() || {}) : {};
      if (!Array.isArray(cur[vKey])) await dRef.set({ [vKey]: [] }, { merge: true });
      volMsg = ` · separate volume ${vKey}`;
    }

    // S21 cover-index: teach the corrected issue number to this cover's
    // fingerprint so future identical covers auto-number correctly. Comics only
    // (cards later); requires a coverHash stamped on the item at assess time.
    // Best-effort — the identity save above already succeeded regardless.
    try {
      const coverHash = data.coverHash;
      const finalTitle = title != null ? String(title) : prevTitle;
      const finalIssue = issue != null ? String(issue) : String(prevIssue || '');
      if (!isCard && coverHash && finalTitle && finalIssue) {
        const key = finalTitle.trim().toLowerCase().replace(/[\/#]/g, ' ').replace(/\s+/g, ' ').trim();
        if (key) {
          const publisher = (data.comicData && data.comicData.publisher) || data.publisher || '';
          const idxRef = db.doc(`cover_index/${key}`);
          const idxSnap = await idxRef.get();
          const prev = (idxSnap.exists && idxSnap.data() && Array.isArray(idxSnap.data().entries)) ? idxSnap.data().entries : [];
          const entries = prev.filter(e => e && e.phash && e.phash !== coverHash);
          entries.push({ issue: finalIssue, phash: coverHash, publisher, addedAt: new Date().toISOString() });
          await idxRef.set({ entries }, { merge: true });
        }
      }
    } catch (e) { /* non-fatal: identity already saved */ }

    return res.status(200).json({
      success: true,
      message: `Saved${title != null ? ` · title "${prevTitle}" → "${title}"` : ''}${issue != null ? ` · ${isCard ? 'no.' : 'issue'} "${prevIssue}" → "${issue}"` : ''}${newDate != null ? ` · date "${prevDate}" → "${newDate}"` : ''}${volMsg}`
    });
  } catch (e) {
    return res.status(500).json({ error: e.message || 'Internal error' });
  }
}
