// admin/api/unlimited.js — v6.79. Every Unlimited buyer and how many
// assessments their week has run (Matt: "my own view in admin on how many
// assessments each user has run with their Unlimited purchases"). Read only.
// Counts come from users/{uid}.unlimited.uses, incremented in the same
// transaction that covers each assessment (lib/unlimited.js).

function parseServiceAccount() {
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT not set');
  if (raw.includes('\\"')) raw = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  try { return JSON.parse(raw); }
  catch { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); }
}

// v7.06: a week's window [first use, end) for matching cost rows, and a
// purchase's net (what Robograder keeps) - same rules as stats.js.
const _H = 3600 * 1000;
function _win(x, now) {
  if (!x) return null;
  const first = Date.parse(x.originalStartedAt || x.startedAt || '') || null;
  if (!first) return null;
  const shifted = Date.parse(x.startedAt || '') || first;
  let end = shifted + 360 * _H;
  if (x.revokedAt) end = Math.min(end, Date.parse(x.revokedAt) || end);
  return [first, end];
}
const _STORE_CENTS = { 'app.robograder.unlimited.week': 14999 };
function _net(p) {
  if (!p || p.refunded) return 0;
  if (p.source === 'ios_iap' || p.source === 'android_play') {
    if (p.environment && p.environment !== 'Production') return 0;
    const amt = _STORE_CENTS[p.productId] || 0;
    const ms = (p.createdAt && typeof p.createdAt.toMillis === 'function') ? p.createdAt.toMillis() : (Date.parse(p.createdAt || '') || p.createdAtMs || Date.now());
    const keep = p.source === 'android_play' ? 0.85 : (ms >= Date.UTC(2026, 7, 14) ? 0.85 : 0.70);
    return +(amt * keep / 100).toFixed(2);
  }
  const amt = Math.max(0, (p.amountCents || 0) - (p.taxCents || 0));
  return amt ? +(Math.max(0, amt - (amt * 0.029 + 30)) / 100).toFixed(2) : 0;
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


  // v6.79: every account that has bought Unlimited, with what its week has run.
  try {
    const { getFirestore } = await import('firebase-admin/firestore');
    const db = getFirestore();
    const snap = await db.collection('users').where('unlimited.purchasedAt', '>', '').get();
    const now = Date.now();
    const rows = snap.docs.map(d => {
      const u = d.data() || {};
      const x = u.unlimited || {};
      const startBy = Math.max(Date.parse(x.startBy || '') || 0, Date.parse('2027-02-01T08:00:00Z'));   // v6.96: 31 Jan 2027 floor
      let start = x.startedAt ? Date.parse(x.startedAt) : null;
      if (!start && startBy && now >= startBy) start = startBy;
      const end = start ? start + 360 * 3600 * 1000 : null;   // v6.82: 15 days
      const status = x.revokedAt ? 'refunded' : !start ? 'not started' : now < end ? 'running' : 'ended';
      return {
        uid: d.id, name: u.displayName || u.email || d.id, email: u.email || null, transferCode: u.transferCode || null,
        status, purchasedAt: x.purchasedAt || null, source: x.source || null,
        startedAt: start ? new Date(start).toISOString() : null, endsAt: end ? new Date(end).toISOString() : null,
        startBy: startBy ? new Date(startBy).toISOString() : null, uses: x.uses || 0, usesByKind: x.usesByKind || {},
        revokedAt: x.revokedAt || null, revokeReason: x.revokeReason || null,
        blocked: !!u.unlimitedBlocked, credits: u.assessmentCredits ?? null,
        pastWeeks: (Array.isArray(u.unlimitedHistory) ? u.unlimitedHistory : []).map(h => ({ purchasedAt: h.purchasedAt, uses: h.uses || 0, usesByKind: h.usesByKind || {}, revokedAt: h.revokedAt || null, purchaseId: h.purchaseId || null, _w: _win(h, now) })),
        purchaseId: x.purchaseId || null, _w: _win(x, now)
      };
    }).sort((a, b) => String(b.purchasedAt).localeCompare(String(a.purchasedAt)));

    // v7.06 (Matt): per purchase - what it earned (after Apple / Google /
    // Stripe), the credits it consumed (Main/Deep/Full 1, Batch 3) and its token
    // cost; plus totals. Refunded weeks earn nothing and are left out of totals.
    const weeks = [];
    for (const r of rows) { weeks.push({ row: r, w: r, uid: r.uid }); for (const p of r.pastWeeks) weeks.push({ row: r, w: p, uid: r.uid }); }
    const pids = [...new Set(weeks.map(x => x.w.purchaseId).filter(Boolean))];
    const pdocs = {};
    if (pids.length) {
      const snaps = await db.getAll(...pids.map(id => db.collection('purchases').doc(String(id))));
      snaps.forEach(sn => { if (sn.exists) pdocs[sn.id] = sn.data(); });
    }
    const costRows = {};
    await Promise.all([...new Set(rows.map(r => r.uid))].map(async uid => {
      const t = await db.collection('assessment_timings').where('uid', '==', uid).select('createdAt', 'costUsd', 'unlimited', 'kind').get();
      costRows[uid] = t.docs.map(d => d.data() || {}).filter(r => r.unlimited === true || r.kind === 'batchpass')
        .map(r => ({ t: Date.parse(r.createdAt || ''), c: Number(r.costUsd) || 0 })).filter(r => r.t);
    }));
    const tot = { purchases: 0, paid: 0, users: 0, revenueNet: 0, credits: 0, costUsd: 0 };
    const users = new Set();
    // Cost/user counts only paid weeks that were started and used at least once
    // (gifted weeks and never-started weeks would drag the average down).
    const costUsers = new Set(); let costPaidUsed = 0;
    for (const { w, uid } of weeks) {
      const k = w.usesByKind || {};
      w.creditsUsed = (k.main || 0) + (k.deep || 0) + (k.full || 0) + 3 * (k.batch || 0);
      const win = w._w;
      w.costUsd = win ? +((costRows[uid] || []).filter(r => r.t >= win[0] && r.t < win[1]).reduce((s, r) => s + r.c, 0)).toFixed(2) : 0;
      w.revenueNet = _net(pdocs[w.purchaseId]);
      delete w._w;
      if (w.revokedAt || (w.status === 'refunded') || (w.purchaseId && pdocs[w.purchaseId] && pdocs[w.purchaseId].refunded)) continue;
      tot.purchases++; if (w.revenueNet > 0) tot.paid++;
      tot.revenueNet += w.revenueNet; tot.credits += w.creditsUsed; tot.costUsd += w.costUsd; users.add(uid);
      if (w.revenueNet > 0 && (w.uses || 0) >= 1) { costUsers.add(uid); costPaidUsed += w.costUsd; }
    }
    tot.users = users.size;
    tot.revenueNet = +tot.revenueNet.toFixed(2); tot.costUsd = +tot.costUsd.toFixed(2);
    tot.creditsPerPurchase = tot.purchases ? +(tot.credits / tot.purchases).toFixed(1) : 0;
    tot.costPerUser = costUsers.size ? +(costPaidUsed / costUsers.size).toFixed(2) : 0;
    tot.revenuePerUser = tot.users ? +(tot.revenueNet / tot.users).toFixed(2) : 0;
    return res.status(200).json({ ok: true, count: rows.length, totalUses: rows.reduce((s, r) => s + r.uses, 0), rows, totals: tot });
  } catch (e) {
    return res.status(500).json({ error: String((e && e.message) || e) });
  }
}
