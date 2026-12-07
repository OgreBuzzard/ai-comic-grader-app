// admin/api/unlimited_usage.js - v6.95. ONE account's Unlimited weeks, one
// entry per purchase (Matt: "if they purchase multiple unlimiteds, I can
// separate out their usage by purchase"). For each: assessments run, the
// credits they would have cost, what they cost us in tokens, and both per day.
// Read only.

const H = 3600 * 1000;
const WEEK_H = 360;          // lib/unlimited.js UNLIMITED_HOURS
const BATCH_CREDITS = 3;     // lib/batch_common.js BATCH_CREDIT_COST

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



  // v6.95: per-purchase usage for ONE account.
  const src = (req.body && Object.keys(req.body).length) ? req.body : (req.query || {});
  const uid = String(src.uid || '').trim();
  if (!uid) return res.status(400).json({ error: 'uid required' });
  try {
    const { getFirestore } = await import('firebase-admin/firestore');
    const db = getFirestore();
    const uRef = db.collection('users').doc(uid);
    const snap = await uRef.get();
    if (!snap.exists) return res.status(404).json({ error: 'no such user' });
    const u = snap.data() || {};
    const weeksRaw = [...(Array.isArray(u.unlimitedHistory) ? u.unlimitedHistory : [])];
    if (u.unlimited && u.unlimited.purchasedAt) weeksRaw.push(u.unlimited);
    if (!weeksRaw.length) return res.status(200).json({ ok: true, uid, weeks: [] });

    const now = Date.now();
    const weeks = weeksRaw.map((x, i) => {
      const startBy = Math.max(Date.parse(x.startBy || '') || 0, Date.parse('2027-02-01T08:00:00Z'));   // v6.96: 31 Jan 2027 floor
      let shifted = x.startedAt ? Date.parse(x.startedAt) : null;
      if (!shifted && startBy && now >= startBy) shifted = startBy;
      const first = x.originalStartedAt ? Date.parse(x.originalStartedAt) : shifted;
      let end = shifted ? shifted + WEEK_H * H : null;
      if (end && x.revokedAt) end = Math.min(end, Date.parse(x.revokedAt) || end);
      const status = x.revokedAt ? 'ended early (' + (x.revokeReason || '?') + ')' : !first ? 'not started' : now < end ? 'running' : 'ended';
      return {
        purchaseId: x.purchaseId || null, source: x.source || null, purchasedAt: x.purchasedAt || null,
        current: i === weeksRaw.length - 1 && x === u.unlimited,
        firstUseAt: first ? new Date(first).toISOString() : null, endsAt: end ? new Date(end).toISOString() : null,
        bonusHours: x.bonusHours || 0, restartedAt: x.restartedAt || null, status,
        _first: first, _end: end,
        uses: 0, usesByKind: { main: 0, deep: 0, full: 0, batch: 0 }, creditsEquivalent: 0,
        costUsd: 0, costRows: 0, days: [],
        // v7.05: each use, and the cost rows found per kind, so a use with no cost
        // record shows up instead of silently reading as free (Matt: 1 Main + 3
        // Deep = $0.07 - the three Deeps had no cost rows at all).
        useList: [], costRowsByKind: { main: 0, deep: 0, full: 0, batchpass: 0 }
      };
    });

    // What each week RAN: users/{uid}/unlimited_uses, one row per covered
    // assessment, stamped with the purchase it ran under.
    const usesSnap = await uRef.collection('unlimited_uses').get();
    const byPid = new Map(weeks.map(w => [w.purchaseId, w]));
    for (const d of usesSnap.docs) {
      const r = d.data() || {};
      const w = byPid.get(r.purchaseId) || weeks.find(w => w._first && r.at >= w._first && r.at < (w._end || Infinity));
      if (!w) continue;
      w.uses++;
      if (w.usesByKind[r.kind] != null) w.usesByKind[r.kind]++;
      w.creditsEquivalent += r.kind === 'batch' ? BATCH_CREDITS : 1;
      w.useList.push({ kind: r.kind || '?', at: Number.isFinite(r.at) ? new Date(r.at).toISOString() : null });
      if (w._first) { const day = Math.floor((r.at - w._first) / (24 * H)); (w.days[day] ||= { uses: 0, costUsd: 0 }).uses++; }
    }

    // What each week COST: assessment_timings rows by this uid inside the week,
    // that Unlimited covered (unlimited:true), plus Batch passes (a Batch
    // during a running week is always covered). Deep and Full rows carry uid
    // only from v6.95; earlier ones cannot be attributed and are not counted.
    const tSnap = await db.collection('assessment_timings').where('uid', '==', uid)
      .select('createdAt', 'costUsd', 'unlimited', 'kind').get();
    for (const d of tSnap.docs) {
      const r = d.data() || {};
      if (!(r.unlimited === true || r.kind === 'batchpass')) continue;
      const t = Date.parse(r.createdAt || '');
      const c = Number(r.costUsd) || 0;
      if (!t) continue;
      const w = weeks.find(w => w._first && t >= w._first && t < (w._end || Infinity));
      if (!w) continue;
      w.costUsd += c; w.costRows++;
      { const kk = r.kind === 'batchpass' ? 'batchpass' : (r.kind || 'main'); if (w.costRowsByKind[kk] != null) w.costRowsByKind[kk]++; }
      const day = Math.floor((t - w._first) / (24 * H));
      (w.days[day] ||= { uses: 0, costUsd: 0 }).costUsd += c;
    }

    for (const w of weeks) {
      const span = w._first && w._end ? Math.max(15, Math.ceil((w._end - w._first) / (24 * H))) : 15;
      w.days = Array.from({ length: span }, (_, i) => ({ day: i + 1, uses: (w.days[i] && w.days[i].uses) || 0, costUsd: +(((w.days[i] && w.days[i].costUsd) || 0)).toFixed(4) }));
      w.costUsd = +w.costUsd.toFixed(2);
      // Uses with no matching cost row (Main/Deep/Full are one row each; a Batch
      // is many rows, so it is not checked).
      w.uncosted = {};
      for (const kk of ['main', 'deep', 'full']) {
        const gap = (w.usesByKind[kk] || 0) - (w.costRowsByKind[kk] || 0);
        if (gap > 0) w.uncosted[kk] = gap;
      }
      w.useList.sort((a, b) => String(a.at).localeCompare(String(b.at)));
      delete w._first; delete w._end;
    }
    weeks.reverse();   // newest first
    return res.status(200).json({ ok: true, uid, weeks });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
}
