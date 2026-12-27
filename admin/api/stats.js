// /api/stats.js
// Top-level dashboard aggregates.

// Helper: unescape if env var was double-escaped during paste.
function parseServiceAccount() {
  let raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT not set');
  if (raw.includes('\\"')) {
    raw = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return JSON.parse(raw);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    const { getFirestore } = await import('firebase-admin/firestore');

    if (!getApps().length) {
      initializeApp({ credential: cert(parseServiceAccount()) });
    }

    const auth = req.headers.authorization || '';
    const m = auth.match(/^Bearer\s+(.+)$/);
    if (!m) return res.status(401).json({ error: 'Unauthorized' });

    let decoded;
    try { decoded = await getAuth().verifyIdToken(m[1]); }
    catch { return res.status(401).json({ error: 'Unauthorized' }); }

    const adminEmails = (process.env.ADMIN_EMAILS || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    const callerEmail = (decoded.email || '').toLowerCase();
    if (!callerEmail || !adminEmails.includes(callerEmail)) {
      console.warn(`[admin-stats] denied: ${callerEmail || '<no email>'}`);
      return res.status(403).json({ error: 'Forbidden' });
    }

    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const cutoffs = { day: now - DAY, week: now - 7 * DAY, month: now - 30 * DAY };
    // Chart bars are UTC calendar days (Matt, 2026-12-14). The boxes are rolling
    // 24h/7d/30d windows, so today's bar is smaller than the 24h box: UTC
    // midnight is 4pm Seattle, and the bar only counts since then.
    const _dayKey = ms => new Date(ms).toISOString().slice(0, 10);
    const APPLE_CUTOFF_MS = Date.UTC(2026, 7, 14); // Aug 14 2026: Apple 30%->15% (small-business)
    const perCredit = { day: { net: 0, credits: 0 }, week: { net: 0, credits: 0 }, month: { net: 0, credits: 0 } };
    const assessCost = { day: { cents: 0, n: 0 }, week: { cents: 0, n: 0 }, month: { cents: 0, n: 0 } };
    // ── TRUE COST PER CREDIT (S22, 2026-10-19, Matt's ask) ──────────────────
    // `assessCost` above is cost per ASSESSMENT and has always been labelled
    // "Cost / Credit Used", which is a different number and a lower one. Matt:
    // "we're refunding credits on Deep runs that don't raise the grade, so a
    // good portion of our assessments don't actually charge a credit and that
    // is pure cost with 0 credits decremented."
    //
    // He is right, and there are four separate leaks between the two figures:
    //   1. REFUNDS — a Deep that does not raise the grade costs full price and
    //      charges nothing.
    //   2. BATCH — 3 credits buys 10 assessments.
    //   3. UNCHARGED WORK — slab-checks, probes, the comparison pass.
    //   4. CACHE WARMING — real money, no assessment row at all, invisible to
    //      every figure on this page except its own line.
    // Each pushes the real cost of a credit ABOVE the cost of an assessment.
    //
    // numerator   = every dollar Anthropic billed in the window (all kinds) + the
    //               keep-warm ping's spend in the window
    // denominator = credits actually charged, net of refunds
    //
    // The denominator is new data: `creditsCharged` on each timing row, minus
    // server refunds from `credit_events` and client Deep refunds from the
    // item's `deepRefundAt`. None of it existed before 5.65, so `coverage`
    // reports the share of cost-bearing rows that carry the field — a window
    // with low coverage gets null rather than a confidently wrong number.
    const creditUse = {
      day:   { charged: 0, refunded: 0, costCents: 0, stampedCents: 0, rows: 0, stamped: 0 },
      week:  { charged: 0, refunded: 0, costCents: 0, stampedCents: 0, rows: 0, stamped: 0 },
      month: { charged: 0, refunded: 0, costCents: 0, stampedCents: 0, rows: 0, stamped: 0 },
    };
    // ── v6.54: COST BY ASSESSMENT KIND (Matt's ask, 2026-11-10) ────────────
    // "add a line that averages the cost/credit for Main assessments over the
    // last day/week/month and then separately averages Deep assessments over
    // the same spans, and one more that averages all assessments combined."
    // Full, Batch and Post-Cleaning are deliberately NOT broken out - they are
    // rare, and a mean over three rows is noise wearing a number's clothes.
    // They are in `all`, because they are real assessments that cost real money.
    // slabcheck is NOT in `all`: it is a one-second identity check, not an
    // assessment, and ~70 of them would drag the mean down for no reason.
    //
    // KIND COMES FROM `kind` ON THE ROW, falling back to `creditPendingLabel`.
    // `kind` only exists from v6.54 onward; creditPendingLabel has been written
    // on every CHARGED row for longer, so the fallback gives Main and Deep real
    // history instead of starting both at zero today. Rows with neither are
    // counted in `all` and in no per-kind bucket - `n` on each line is what
    // says whether a figure is worth reading.
    const _kindBucket = () => ({ day: { cents: 0, n: 0 }, week: { cents: 0, n: 0 }, month: { cents: 0, n: 0 } });
    const costByKind = { main: _kindBucket(), deep: _kindBucket(), all: _kindBucket() };
    // Admin 2026-12-13: Basic (free, api/assess_basic.js) has its own bucket and is kept OUT
    // of Cost / Assessment, which is about credit-charging assessments only.
    // Probes (calibration/diagnostic) are kept out of it for the same reason.
    const basicCost = _kindBucket();
    const _uncharged = k => k === 'slabcheck' || k === 'basic' || k === 'probe' || k === 'signature';
    const _addKind = (bucket, ms, cents) => {
      if (Number.isNaN(ms)) return;
      if (ms >= cutoffs.day)   { bucket.day.cents += cents;   bucket.day.n++; }
      if (ms >= cutoffs.week)  { bucket.week.cents += cents;  bucket.week.n++; }
      if (ms >= cutoffs.month) { bucket.month.cents += cents; bucket.month.n++; }
    };
    const _eachWindow = (ms, fn) => {
      if (Number.isNaN(ms)) return;
      if (ms >= cutoffs.day) fn(creditUse.day);
      if (ms >= cutoffs.week) fn(creditUse.week);
      if (ms >= cutoffs.month) fn(creditUse.month);
    };

    const db = getFirestore();

    // v7.06 - SPEED: only the fields this page reads, not whole user / item docs.
    // Admin 2026-12-13: assessmentCredits no longer read - the Credits Outstanding card is gone (Matt).
    const usersSnap = await db.collection('users').select('createdAt').get();
    const accounts = { total: usersSnap.size, day: 0, week: 0, month: 0 };
    // S22: per-day tallies for the signups + assessments charts. Gathered in the
    // loops that already walk every doc, so they cost nothing extra.
    const signupsByDay = {};
    const itemsByDay = {};
    for (const doc of usersSnap.docs) {
      const d = doc.data();
      const ms = Date.parse(d.createdAt || '');
      if (Number.isNaN(ms)) continue;
      if (ms >= cutoffs.month) {
        const k = _dayKey(ms);
        signupsByDay[k] = (signupsByDay[k] || 0) + 1;
      }
      if (ms >= cutoffs.day) accounts.day++;
      if (ms >= cutoffs.week) accounts.week++;
      if (ms >= cutoffs.month) accounts.month++;
    }

    const itemsSnap = await db.collectionGroup('items').select('roboGradeDate', 'dateAcquired', 'deepRefundAt', 'clientPlatform').get();
    const items = { total: itemsSnap.size, day: 0, week: 0, month: 0 };
    const _scanUsers = { day: new Set(), week: new Set(), month: new Set() };
    // S21: assessment platform mix (iOS / Android / PWA-web) from the client stamp.
    // Only items saved since the stamp shipped carry clientPlatform; older ones are
    // simply not counted here (so this is a forward-looking ratio).
    const platforms = { ios:{day:0,week:0,month:0,total:0}, android:{day:0,week:0,month:0,total:0}, web:{day:0,week:0,month:0,total:0} };
    for (const doc of itemsSnap.docs) {
      const d = doc.data();
      const ms = Date.parse(d.roboGradeDate || d.dateAcquired || '');
      if (Number.isNaN(ms)) continue;
      if (ms >= cutoffs.month) {
        const k = _dayKey(ms);
        itemsByDay[k] = (itemsByDay[k] || 0) + 1;
      }
      // A Deep that did not raise the grade is refunded on the CLIENT after the
      // result lands, so the server's timing row says a credit was charged and
      // nothing contradicts it. `deepRefundAt` is that contradiction, dated so
      // it lands in the right window.
      if (d.deepRefundAt) {
        const rms = Date.parse(d.deepRefundAt);
        _eachWindow(rms, w => { w.refunded += 1; });
      }
      if (ms >= cutoffs.day) items.day++;
      if (ms >= cutoffs.week) items.week++;
      if (ms >= cutoffs.month) items.month++;
      const _u = doc.ref.parent.parent && doc.ref.parent.parent.id;
      if (_u) { if (ms >= cutoffs.day) _scanUsers.day.add(_u); if (ms >= cutoffs.week) _scanUsers.week.add(_u); if (ms >= cutoffs.month) _scanUsers.month.add(_u); }
      const cp = d.clientPlatform;
      const plat = (cp === 'ios' || cp === 'android') ? cp : (cp ? 'web' : null);
      if (plat) {
        platforms[plat].total++;
        if (ms >= cutoffs.day) platforms[plat].day++;
        if (ms >= cutoffs.week) platforms[plat].week++;
        if (ms >= cutoffs.month) platforms[plat].month++;
      }
    }

    // iOS purchase docs carry no dollar amount, so map productId → list price.
    const IOS_PRICE_CENTS = {
      'app.robograder.credits.stack': 999,
      'app.robograder.credits.wall': 2999,
      'app.robograder.credits.shortbox': 9999,
      'app.robograder.credits.shortbox2': 9999,
      // v7.05: was missing, so every App Store / Play Unlimited counted $0 -
      // CNTK's $149.99 (12/5) was absent from 24h/7d/30d/total revenue.
      'app.robograder.unlimited.week': 14999,
    };
    const purchasesSnap = await db.collection('purchases').get();
    const revenue = {
      totalCents: 0, webCents: 0, iosCents: 0, androidCents: 0, netCents: 0, webNetCents: 0, iosNetCents: 0, androidNetCents: 0, dayCents: 0, weekCents: 0, monthCents: 0,
      refundedCents: 0, refundedCount: 0,
      webDayCents: 0, webWeekCents: 0, webMonthCents: 0, iosDayCents: 0, iosWeekCents: 0, iosMonthCents: 0, androidDayCents: 0, androidWeekCents: 0, androidMonthCents: 0,
      webNetDayCents: 0, webNetWeekCents: 0, webNetMonthCents: 0, iosNetDayCents: 0, iosNetWeekCents: 0, iosNetMonthCents: 0, androidNetDayCents: 0, androidNetWeekCents: 0, androidNetMonthCents: 0,
    };
    const revByDay = {}; // net revenue per day (last 30d) for the chart
    for (const doc of purchasesSnap.docs) {
      const d = doc.data();
      // Refunded purchases earned $0 — exclude from every revenue total, tally
      // separately for visibility. (Stripe/web refunds flip this via webhook;
      // store refunds are marked manually in Firestore.)
      if (d.refunded) {
        const _rstore = d.source === 'ios_iap' || d.source === 'android_play';
        revenue.refundedCents += _rstore ? (IOS_PRICE_CENTS[d.productId] || 0) : (d.amountCents || 0);
        revenue.refundedCount++;
        continue;
      }
      const platform = d.source === 'ios_iap' ? 'ios'
        : d.source === 'android_play' ? 'android'
        : 'web';
      let amt;
      if (platform === 'ios' || platform === 'android') {
        // Skip Sandbox/test store buys — not real revenue.
        if (d.environment && d.environment !== 'Production') continue;
        amt = IOS_PRICE_CENTS[d.productId] || 0;   // list price (cents); same product IDs on both stores
        revenue[platform + 'Cents'] += amt;
      } else {
        amt = Math.max(0, (d.amountCents || 0) - (d.taxCents || 0));   // v7.05: sales tax is not revenue
        revenue.webCents += amt;
      }
      const c = d.createdAt;
      const ms = (c && typeof c.toMillis === 'function') ? c.toMillis() : (d.createdAtMs || Date.parse(c || ''));
      // Net = what you keep. Apple: 70% before Aug 14 2026, 85% (small-business) on/after.
      // Google (small-business tier) 85%; Stripe = amount − 2.9% − $0.30.
      const _iosKeep = (Number.isFinite(ms) && ms >= APPLE_CUTOFF_MS) ? 0.85 : 0.70;
      const netCents = platform === 'ios' ? Math.round(amt * _iosKeep)
        : platform === 'android' ? Math.round(amt * 0.85)
        : Math.max(0, Math.round(amt - (amt * 0.029 + 30)));
      revenue.totalCents += amt;
      revenue.netCents += netCents;
      revenue[platform + 'NetCents'] += netCents;
      if (Number.isNaN(ms)) continue;
      const pfx = platform;
      // S22: net earned per credit. `credits` already includes the repeat-shortbox
      // bonus (webhook/verify_iap write grant = base + bonus); web `amount` is
      // post-promo (Stripe amount_total). Signup + referral free credits aren't
      // purchases, so they never appear here.
      const _cr = +d.credits || 0;
      if (_cr > 0) {
        if (ms >= cutoffs.day) { perCredit.day.net += netCents; perCredit.day.credits += _cr; }
        if (ms >= cutoffs.week) { perCredit.week.net += netCents; perCredit.week.credits += _cr; }
        if (ms >= cutoffs.month) { perCredit.month.net += netCents; perCredit.month.credits += _cr; }
      }
      if (ms >= cutoffs.day) { revenue.dayCents += amt; revenue[pfx + 'DayCents'] += amt; revenue[pfx + 'NetDayCents'] += netCents; }
      if (ms >= cutoffs.week) { revenue.weekCents += amt; revenue[pfx + 'WeekCents'] += amt; revenue[pfx + 'NetWeekCents'] += netCents; }
      if (ms >= cutoffs.month) { revenue.monthCents += amt; revenue[pfx + 'MonthCents'] += amt; revenue[pfx + 'NetMonthCents'] += netCents; const k = _dayKey(ms); revByDay[k] = (revByDay[k] || 0) + netCents; }
    }

    // Avg cost of the last ~100 REAL assessments (excludes slab-checks + errored
    // rows). One small indexed query (150 most-recent) — does not meaningfully
    // slow the dashboard. Used to estimate the liability of outstanding credits.
    // One bounded timings read (recent ~2500 ≈ last ~5 weeks at current volume)
    // powers three things at once: avg assessment cost, period spend, and the
    // daily spend series. Bounded so the dashboard stays fast — a true lifetime
    // spend total would want a daily rollup rather than re-summing every load.
    let avgAssessmentCost = 0;
    const spend = { dayCents: 0, weekCents: 0, monthCents: 0 };
    const spendByDay = {};
    let allTimeApiCents = 0, fetchedCount = 0;
    // Diagnostics for the spend figures themselves, so a wrong number announces
    // itself instead of looking authoritative. See the Spending box.
    let spendTruncated = false;      // true = the 30d window did not reach 30 days
    let zeroCostRows = { day: 0, week: 0, month: 0 };   // billed by Anthropic, logged as $0
    try {
      // S22 2026-10-11 — THIS WAS A SINGLE .limit(2500) AND IT SILENTLY
      // TRUNCATED THE 30-DAY FIGURE.
      // The comment used to read "recent ~2500 - last ~5 weeks at current
      // volume". Volume outgrew it. Every assessment writes a row, and so does
      // every slab-check, every errored run, every one of the five passes in a
      // Batch, and every pass of a calibration round (84 rows each). Once more
      // than 2500 rows land inside 30 days, the month window stops partway
      // through the month and the dashboard under-reports spend with no sign
      // that anything is missing. Matt's Anthropic invoices for Sep 13 - Oct 11
      // total $526 against a dashboard reading of $254.
      // Now it pages back until it has genuinely crossed the 30-day cutoff, and
      // if it ever hits the hard page cap it SAYS SO (spendTruncated) rather
      // than quietly reporting a smaller number.
      const PAGE = 1000, MAX_PAGES = 30;   // hard ceiling: 30,000 rows
      let _pages = 0, _last = null, _oldestMs = null, _crossedCutoff = false;
      const _docs = [];
      while (_pages < MAX_PAGES) {
        let q = db.collection('assessment_timings').orderBy('createdAt', 'desc').limit(PAGE);
        if (_last) q = q.startAfter(_last);
        const pg = await q.get();
        if (pg.empty) { _crossedCutoff = true; break; }
        _docs.push(...pg.docs);
        _last = pg.docs[pg.docs.length - 1];
        _pages++;
        const lc = _last.data().createdAt;
        _oldestMs = (lc && typeof lc.toMillis === 'function') ? lc.toMillis() : Date.parse(lc || '');
        if (pg.docs.length < PAGE) { _crossedCutoff = true; break; }
        if (!Number.isNaN(_oldestMs) && _oldestMs < cutoffs.month) { _crossedCutoff = true; break; }
      }
      spendTruncated = !_crossedCutoff;
      const tSnap = { docs: _docs };
      fetchedCount = tSnap.docs.length;
      const costs = [];
      // v7.49: COST / ASSESSMENT COUNTS PEOPLE'S ASSESSMENTS. Calibration Studio runs are
      // Mains and Deeps on the owner's account that charge no credit, and one round is 100+ of
      // them. A Batch is ten passes at a cached price. Both still count in total spend.
      const OWNER_UID = '548lUEZMQTPLvhhnQmQg8cHCNk33';
      const _notOne = t => t.kind === 'batchpass' || (t.uid === OWNER_UID && t.creditsCharged === 0 && !t.unlimited);
      for (const doc of tSnap.docs) {
        const t = doc.data();
        const cost = +t.costUsd || 0;
        const cents = Math.round(cost * 100);
        allTimeApiCents += cents;
        const c = t.createdAt;
        const ms = (c && typeof c.toMillis === 'function') ? c.toMillis() : Date.parse(c || '');
        if (!Number.isNaN(ms)) {
          if (ms >= cutoffs.day) spend.dayCents += cents;
          if (ms >= cutoffs.week) spend.weekCents += cents;
          if (ms >= cutoffs.month) { spend.monthCents += cents; const k = _dayKey(ms); spendByDay[k] = (spendByDay[k] || 0) + cents; }
        }
        if (t.kind === 'basic' && !Number.isNaN(ms)) _addKind(basicCost, ms, cents);
        if (!_uncharged(t.kind) && !_notOne(t) && cost > 0 && !Number.isNaN(ms)) {
          if (ms >= cutoffs.day) { assessCost.day.cents += cents; assessCost.day.n++; }
          if (ms >= cutoffs.week) { assessCost.week.cents += cents; assessCost.week.n++; }
          if (ms >= cutoffs.month) { assessCost.month.cents += cents; assessCost.month.n++; }
        }
        if (!_uncharged(t.kind) && cost > 0 && costs.length < 100) costs.push(cost);
        // v6.54: per-kind cost. Same filter as assessCost above (a real
        // assessment that cost money), then split by kind.
        if (!_uncharged(t.kind) && !_notOne(t) && cost > 0 && !Number.isNaN(ms)) {
          const _k = t.kind || t.creditPendingLabel || null;
          _addKind(costByKind.all, ms, cents);
          if (_k === 'main') _addKind(costByKind.main, ms, cents);
          else if (_k === 'deep') _addKind(costByKind.deep, ms, cents);
        }
        // EVERY row's cost, including slab-checks, probes and comparison passes.
        // The point of this figure is that nothing is left out of the numerator.
        _eachWindow(ms, w => {
          w.costCents += cents;
          // Credits count from ANY row that carries them, cost or no cost. The
          // batch_credits row is the case this exists for: it holds the 3
          // credits a Batch charges and costs nothing itself, because the money
          // is already on the ten pass rows. Counting credits only on
          // cost-bearing rows put ten assessments in the numerator with nothing
          // in the denominator.
          if (typeof t.creditsCharged === 'number') w.charged += t.creditsCharged;
          // Coverage is about the COST rows: what share of the spend in this
          // window comes from rows new enough to carry the field at all.
          if (cost > 0) {
            w.rows++;
            // v6.54: the numerator has to come from the SAME rows as the
            // denominator. It used to be every dollar in the window while the
            // denominator counted only stamped rows' credits, so every
            // unstamped row inflated cost-per-credit - which is why the figure
            // had to be gated behind 80% coverage in the first place, and why
            // it never appeared. Summing only stamped rows' cost makes the
            // ratio correct at ANY coverage; coverage now just says how much of
            // the window it speaks for.
            if (typeof t.creditsCharged === 'number') { w.stamped++; w.stampedCents += cents; }
          }
        });
        // A row with no cost is NOT a free call. An errored or timed-out run
        // writes costUsd: 0, but Anthropic still billed every input token it
        // had already received. These are real money recorded as zero, and
        // counting them is the cheapest way to see how much spend is invisible.
        if (cost === 0 && !Number.isNaN(ms)) {
          if (ms >= cutoffs.day) zeroCostRows.day++;
          if (ms >= cutoffs.week) zeroCostRows.week++;
          if (ms >= cutoffs.month) zeroCostRows.month++;
        }
      }
      if (costs.length) avgAssessmentCost = costs.reduce((a, b) => a + b, 0) / costs.length;
    } catch (e) { console.warn('[admin-stats] timings read skipped:', e.message); }

    // Infra cost estimates layered on top of the Anthropic API spend so the
    // dashboard reflects true burn. Tune these two constants as usage changes:
    // Firebase ~$1/day; Vercel $20/mo amortized to ~$0.66/day.
    // Pure Anthropic API window sums, captured BEFORE infra is layered on, so the
    // Spending breakdown can show API on its own line.
    // Admin 2026-12-13: Basic gets its own Spending line, so it comes OUT of the API line
    // (the total and Profit still include it - it is real spend).
    const apiDayCents = spend.dayCents - basicCost.day.cents, apiWeekCents = spend.weekCents - basicCost.week.cents, apiMonthCents = spend.monthCents - basicCost.month.cents;

    // "Site" (infra) estimates. Firebase ~$1/day; Vercel $20/mo (~$0.66/day);
    // robograder.app domain ~$18/yr (~$0.05/day). Tune as usage changes.
    const FIREBASE_DAILY_CENTS = 100, VERCEL_DAILY_CENTS = 66, DOMAIN_DAILY_CENTS = 5;
    const INFRA_DAILY = FIREBASE_DAILY_CENTS + VERCEL_DAILY_CENTS + DOMAIN_DAILY_CENTS;
    spend.dayCents += INFRA_DAILY;
    spend.weekCents += INFRA_DAILY * 7;
    spend.monthCents += INFRA_DAILY * 30;

    // "Ads" — ACTUAL paid-ad spend from Meta + Google (admin/lib/ad_spend.js),
    // with a flat $16/day-each estimate as the per-platform fallback until each API
    // token is set. Folded into Profit below using REAL dated spend, so pre-launch
    // history is not misstated. spendAds carries all-time too.
    let adInfo = null;
    try { const { getAdSpend } = await import('../lib/ad_spend.js'); adInfo = await getAdSpend(); }
    catch (e) { console.warn('[admin-stats] ad spend fetch failed:', e.message); }
    const spendAds = (adInfo && adInfo.ads) || { dayCents: 0, weekCents: 0, monthCents: 0, allTimeCents: 0 };
    const adByDay = (adInfo && adInfo.byDayCombined) || {};
    // Fold Ads into the `spend` object (drives ONLY the Profit card + windows; the
    // Spending box reads spendBreakdown). Profit now nets out ad spend.
    spend.dayCents += spendAds.dayCents;
    spend.weekCents += spendAds.weekCents;
    spend.monthCents += spendAds.monthCents;

    // S22: EXACT all-time API cost via an append-only rollup. Timings are
    // immutable, so each load only sums the NEW timings since the last watermark
    // (count-delta, newest-first) and folds them into a persisted total. This
    // replaces the old avg×count tail ESTIMATE — the estimate re-priced ALL older
    // assessments whenever the recent-100 average moved (e.g. a post-deploy
    // cache-write at ~$0.29), which is what made all-time spend (and Profit) lurch
    // ~$80-100 on quiet days. `?rebuild=1` forces a full recompute.
    const LAUNCH_MS = Date.parse('2026-03-30');
    const _daysLive = Math.max(1, Math.round((now - LAUNCH_MS) / DAY));
    let allTimeApiCentsExact = allTimeApiCents; // fallback = the fetched-window sum
    try {
      const rollupRef = db.collection('admin_rollup').doc('apicost');
      const forceRebuild = !!(req.query && (req.query.rebuild === '1' || req.query.rebuild === 'true'));
      let _roll = null; try { const _rs = await rollupRef.get(); if (_rs.exists) _roll = _rs.data(); } catch (e) {}
      let totalTimings = 0; try { const _c = await db.collection('assessment_timings').count().get(); totalTimings = _c.data().count || 0; } catch (e) {}
      if (_roll && !forceRebuild && typeof _roll.apiCostCents === 'number' && typeof _roll.count === 'number' && _roll.count <= totalTimings) {
        allTimeApiCentsExact = _roll.apiCostCents;
        const newN = totalTimings - _roll.count;
        if (newN > 0) {
          const _ns = await db.collection('assessment_timings').orderBy('createdAt', 'desc').limit(newN).get();
          let add = 0; _ns.docs.forEach(d => { add += Math.round((+(d.data().costUsd) || 0) * 100); });
          allTimeApiCentsExact += add;
          try { await rollupRef.set({ apiCostCents: allTimeApiCentsExact, count: totalTimings, updatedAt: new Date().toISOString() }, { merge: true }); } catch (e) {}
        }
      } else {
        // Initialize / rebuild: paginate the whole collection ONCE and persist.
        let sum = 0, processed = 0, last = null;
        while (true) {
          let q = db.collection('assessment_timings').orderBy('createdAt', 'desc').limit(1000);
          if (last) q = q.startAfter(last);
          const snap = await q.get();
          if (snap.empty) break;
          snap.docs.forEach(d => { sum += Math.round((+(d.data().costUsd) || 0) * 100); });
          processed += snap.docs.length; last = snap.docs[snap.docs.length - 1];
          if (snap.docs.length < 1000) break;
        }
        allTimeApiCentsExact = sum;
        try { await rollupRef.set({ apiCostCents: sum, count: processed, updatedAt: new Date().toISOString() }, { merge: true }); } catch (e) {}
      }
    } catch (e) { console.warn('[admin-stats] apicost rollup failed; using window sum:', e.message); }
    spend.allTimeCents = allTimeApiCentsExact + INFRA_DAILY * _daysLive + (spendAds.allTimeCents || 0);

    // ── Claude Max (development) cost — factored into PROFIT ONLY, never into
    // Spending (Spending stays a pure reflection of per-assessment API cost).
    // Past charges are listed exactly; going forward a recurring $221.10 (Max 20x)
    // accrues on the 15th. Matt plans to drop to Max 5x after the Sep 15 charge —
    // when that happens, change CLAUDE_MAX_MONTHLY_CENTS (or add a rate-change row).
    const CLAUDE_MAX_PAST = [
      13.56, 11.30, 5.53, 11.06, 11.90, 11.31, 49.75, 31.01, // Mar–Apr dev ramp
      221.10, 221.10, 221.10, 221.10                          // May 15 – Aug 15
    ];
    // v6.68: A DATED RATE SCHEDULE, NOT A SINGLE CONSTANT.
    //
    // Matt changed plan on 2026-11-16. Swapping the old constant for the new
    // price would have restated every recurring charge since 2026-09-15 at the
    // new rate - the all-time Spending and Profit figures would silently move
    // for months that were already billed and already correct. The comment
    // here always said "add a rate-change row"; this is that.
    //
    // Each row is { from: first charge date AT this rate, cents: monthly }.
    // Charges accrue on the 15th; a row applies from its own date until the
    // next row's date. To record another change, append a row - never edit an
    // earlier one, because an earlier one is history that already happened.
    const CLAUDE_SUB_RATES = [
      { from: '2026-09-15', cents: 22110 },   // $221.10 (Max 20x, later renamed Ultra)
      // 2026-11-16: dropped from Max 20x to Max 10x. $110.55 inc. tax.
      // NAMING, so the history rows above are not "corrected" by a future
      // reader: Ultra is the current name for what was Max 20x. The $221.10
      // charges are that same plan under both names, so they are right as they
      // stand and must not be touched.
      { from: '2026-11-16', cents: 11055 }
    ];
    const _subRateAt = (d) => {
      let c = CLAUDE_SUB_RATES[0].cents;
      for (const r of CLAUDE_SUB_RATES) if (d >= new Date(r.from + 'T00:00:00Z').getTime()) c = r.cents;
      return c;
    };
    const CLAUDE_MAX_MONTHLY_CENTS = _subRateAt(now);   // the CURRENT rate
    let devAllTimeCents = CLAUDE_MAX_PAST.reduce((a, v) => a + Math.round(v * 100), 0);
    try {
      // Each recurring charge is billed at whatever rate was in force ON THAT
      // DAY, which is the whole point of the schedule.
      let _d = new Date(CLAUDE_SUB_RATES[0].from + 'T00:00:00Z');
      while (_d.getTime() <= now) { devAllTimeCents += _subRateAt(_d.getTime()); _d.setUTCMonth(_d.getUTCMonth() + 1); }
    } catch (e) {}
    // Amortize the CURRENT monthly rate across the period trios (so the day/week/
    // month Profit figures carry their share of the subscription).
    const _devDay = Math.round(CLAUDE_MAX_MONTHLY_CENTS / 30);
    const devCost = { allTimeCents: devAllTimeCents, dayCents: _devDay, weekCents: _devDay * 7, monthCents: CLAUDE_MAX_MONTHLY_CENTS };

    // Spending breakdown for the dashboard's Spending box — four buckets, each
    // 24h / 7d / 30d. API = Anthropic assessment cost; Ads = paid-ad plan;
    // Sub = Claude Max subscription; Site = Firebase + Vercel + domain.
    // ── KEEP-WARM PING SPEND (S22 2026-10-16, Matt's ask) ───────────────────
    // The ping spends real money and writes NO assessment_timings row, so it is
    // invisible to every other figure on this page. api/cachewarm.js keeps a
    // running total and a 30-day log at config/cache_warm/main; this reads it
    // and surfaces it as its own line under API. Shown separately rather than
    // folded in, because the whole point of the ping is that it should cost far
    // less than it saves — and that is only checkable if both numbers are on
    // screen at once.
    // Server-side refunds (a run that failed outright). The client's Deep
    // no-raise refund is counted from the item instead — see deepRefundAt above.
    // Capped and best-effort: a missing ledger must not break the dashboard, it
    // just lowers `coverage`.
    let ledgerRead = false;
    try {
      const ceSnap = await db.collection('credit_events')
        .where('createdAt', '>=', new Date(cutoffs.month).toISOString())
        .limit(5000).get();
      ledgerRead = true;
      for (const doc of ceSnap.docs) {
        const e = doc.data() || {};
        const dlt = +e.delta || 0;
        if (dlt <= 0) continue;                       // charges already come from the timing rows
        _eachWindow(Date.parse(e.createdAt || ''), w => { w.refunded += dlt; });
      }
    } catch (e) { console.warn('[admin-stats] credit_events read skipped:', e.message); }

    let warmSpend = null;
    try {
      const _ws = await db.collection('config').doc('cache_warm').collection('main').doc('main').get().catch(() => null);
      const _wd = await db.doc('cache_warm/main').get();
      const w = (_wd.exists ? _wd.data() : null) || (_ws && _ws.exists ? _ws.data() : null);
      if (w) {
        const rec = Array.isArray(w.recent) ? w.recent : [];
        const sum = (sinceMs) => rec.filter(x => Date.parse(x.at || '') >= sinceMs)
          .reduce((a, x) => a + (+x.costUsd || 0), 0);
        warmSpend = {
          allTimeCents: Math.round((+w.totalCostUsd || 0) * 100),
          dayCents:   Math.round(sum(cutoffs.day) * 100),
          weekCents:  Math.round(sum(cutoffs.week) * 100),
          monthCents: Math.round(sum(cutoffs.month) * 100),
          totalPings: +w.totalPings || 0,
          reads: +w.totalReads || 0,
          writes: +w.totalWrites || 0,
          lastWarmAt: w.lastWarmAt || null,
          // WRITES ARE THE ALARM. A healthy ping READS an existing entry. If
          // writes are a meaningful share of pings, the prefix it sends no
          // longer matches what /api/assess sends and it is paying 2x input to
          // warm an entry nobody uses.
          healthy: (+w.totalPings || 0) === 0 ? null : (+w.totalWrites || 0) / (+w.totalPings || 1) < 0.25
        };
      }
    } catch (e) { console.warn('[admin-stats] cache-warm read failed:', e.message); }

    const spendBreakdown = {
      warm: warmSpend,
      api:  { dayCents: apiDayCents, weekCents: apiWeekCents, monthCents: apiMonthCents,
              // Honesty flags. truncated = the 30d sum did not reach back a full
              // 30 days, so it is a FLOOR, not a total. zeroCost = rows that
              // cost real money and were logged as $0.
              truncated: spendTruncated, rowsScanned: fetchedCount, zeroCost: zeroCostRows },
      // S22: carry the per-platform provenance through to the UI. getAdSpend()
      // has always computed source:{meta,google} = 'api' | 'estimate', but it was
      // dropped here — so the Ads line looked authoritative whether it was real
      // spend or the $16/day/platform fallback, and there was no way to tell.
      ads:  { ...spendAds, source: (adInfo && adInfo.source) || { meta: 'missing', google: 'missing' },
              meta: (adInfo && adInfo.meta) || null, google: (adInfo && adInfo.google) || null },
      basic: { dayCents: basicCost.day.cents, weekCents: basicCost.week.cents, monthCents: basicCost.month.cents,
               n: { day: basicCost.day.n, week: basicCost.week.n, month: basicCost.month.n } },
      sub:  { dayCents: devCost.dayCents, weekCents: devCost.weekCents, monthCents: devCost.monthCents },
      site: { dayCents: INFRA_DAILY, weekCents: INFRA_DAILY * 7, monthCents: INFRA_DAILY * 30 },
    };

    // 30-day daily series (net revenue vs total spend incl. infra) for the chart.
    const series = [];
    for (let i = 29; i >= 0; i--) {
      const _cal = new Date(now - i * DAY).toISOString().slice(0, 10), k = _cal;
      series.push({
        date: _cal.slice(5),
        revCents: revByDay[k] || 0,
        spendCents: (spendByDay[k] || 0) + INFRA_DAILY + (adByDay[_cal] || 0),
        signups: signupsByDay[k] || 0,
        assessments: itemsByDay[k] || 0,
      });
    }

    return res.status(200).json({
      accounts, items, scanUsers: { day: _scanUsers.day.size, week: _scanUsers.week.size, month: _scanUsers.month.size }, platforms, revenue, spend, spendBreakdown, series, devCost,
      credits: { avgAssessmentCost: +avgAssessmentCost.toFixed(4) },
      perCredit: {
        day: perCredit.day.credits ? +(perCredit.day.net / 100 / perCredit.day.credits).toFixed(4) : null,
        week: perCredit.week.credits ? +(perCredit.week.net / 100 / perCredit.week.credits).toFixed(4) : null,
        month: perCredit.month.credits ? +(perCredit.month.net / 100 / perCredit.month.credits).toFixed(4) : null,
      },
      // TRUE cost per credit charged. Numerator includes the keep-warm ping,
      // which is the point: the ping is supposed to pay for itself by making
      // assessments cheaper, and that is only checkable if its cost sits in the
      // same fraction as the saving it produces. `coverage` is the share of
      // cost-bearing rows carrying creditsCharged — below 0.8 the window
      // predates the instrumentation and the figure is withheld rather than
      // published wrong.
      costPerCredit: (() => {
        const out = { day: null, week: null, month: null, coverage: {}, detail: {}, ledgerRead };
        for (const k of ['day', 'week', 'month']) {
          const w = creditUse[k];
          const warmCents = warmSpend ? (+warmSpend[k + 'Cents'] || 0) : 0;
          const net = w.charged - w.refunded;
          const cov = w.rows ? +(w.stamped / w.rows).toFixed(3) : 0;
          out.coverage[k] = cov;
          out.detail[k] = { creditsCharged: w.charged, creditsRefunded: w.refunded,
                            creditsNet: net, apiCents: w.costCents, warmCents,
                            rows: w.rows, rowsStamped: w.stamped };
          // Warm-ping spend is pro-rated by coverage: it is overhead for the
          // whole window, so charging all of it against a partial set of
          // credits would overstate the cost. At full coverage this is the
          // whole ping, which is correct.
          if (net > 0 && cov > 0) out[k] = +((w.stampedCents + warmCents * cov) / 100 / net).toFixed(4);
        }
        return out;
      })(),
      costByKind: {
        main: { day: costByKind.main.day.n ? +(costByKind.main.day.cents / 100 / costByKind.main.day.n).toFixed(4) : null,
                week: costByKind.main.week.n ? +(costByKind.main.week.cents / 100 / costByKind.main.week.n).toFixed(4) : null,
                month: costByKind.main.month.n ? +(costByKind.main.month.cents / 100 / costByKind.main.month.n).toFixed(4) : null,
                n: { day: costByKind.main.day.n, week: costByKind.main.week.n, month: costByKind.main.month.n } },
        deep: { day: costByKind.deep.day.n ? +(costByKind.deep.day.cents / 100 / costByKind.deep.day.n).toFixed(4) : null,
                week: costByKind.deep.week.n ? +(costByKind.deep.week.cents / 100 / costByKind.deep.week.n).toFixed(4) : null,
                month: costByKind.deep.month.n ? +(costByKind.deep.month.cents / 100 / costByKind.deep.month.n).toFixed(4) : null,
                n: { day: costByKind.deep.day.n, week: costByKind.deep.week.n, month: costByKind.deep.month.n } },
        all:  { day: costByKind.all.day.n ? +(costByKind.all.day.cents / 100 / costByKind.all.day.n).toFixed(4) : null,
                week: costByKind.all.week.n ? +(costByKind.all.week.cents / 100 / costByKind.all.week.n).toFixed(4) : null,
                month: costByKind.all.month.n ? +(costByKind.all.month.cents / 100 / costByKind.all.month.n).toFixed(4) : null,
                n: { day: costByKind.all.day.n, week: costByKind.all.week.n, month: costByKind.all.month.n } },
      },
      assessCost: {
        day: assessCost.day.n ? +(assessCost.day.cents / 100 / assessCost.day.n).toFixed(4) : null,
        week: assessCost.week.n ? +(assessCost.week.cents / 100 / assessCost.week.n).toFixed(4) : null,
        month: assessCost.month.n ? +(assessCost.month.cents / 100 / assessCost.month.n).toFixed(4) : null,
        // v6.63: n is published so the Cost/Assessment card can tell "no rows
        // matched" apart from "this field never arrived". assessCost and
        // costByKind use the IDENTICAL row filter, so if this n is non-zero
        // while costByKind's is zero, the bug is in the split; if both are
        // zero, no cost-bearing timing rows exist in the window; and if
        // assessCost itself is missing from the response, the admin project is
        // running a build older than v6.54. Three outcomes, one line of data.
        n: { day: assessCost.day.n, week: assessCost.week.n, month: assessCost.month.n },
      },
      // Echoed so the card can say which build answered it. A stale admin
      // deploy and a genuinely empty window look identical otherwise, and that
      // ambiguity has now cost two round-trips.
      statsBuild: '6.63',
      generatedAt: new Date().toISOString(),
    });

  } catch (e) {
    console.error('[admin-stats] error:', e);
    return res.status(500).json({ error: 'Stats computation failed' });
  }
}
