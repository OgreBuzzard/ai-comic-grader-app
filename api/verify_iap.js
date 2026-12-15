// api/verify_iap.js — iOS StoreKit 2 receipt validation + credit fulfillment.
//
// The iOS app sends the StoreKit 2 `jwsRepresentation` from a completed
// purchase. We verify it with app-store-server-api's decodeTransaction, which
// checks the JWS signature AND validates the certificate chain — pinning the
// chain's root to Apple's Root CA G3 SHA-256 fingerprint. That means NO root
// certificate file or env var is needed (an earlier env-var approach kept
// getting truncated on paste). Then we read productId + transactionId from the
// VERIFIED payload, map the product to a credit count, and grant credits
// idempotently keyed on the Apple transactionId — mirroring webhook.js (Stripe)
// so the admin dashboard sees all purchases in one place.
//
// Imports MUST stay at the very top (no statement before them) — a top-level
// statement before ESM imports breaks Vercel's ESM detection (OPT_500, S17).
// A static import is also REQUIRED for Vercel to detect this file as ESM at all;
// without one it's parsed as CommonJS, `export default` throws at load, and the
// function dies before setting CORS — surfacing as an opaque "network error" on
// the cross-origin iOS client. So we keep a zero-risk Node built-in import here
// and load the pure-ESM app-store-server-api dynamically inside the handler.
// (Imported `process` is genuinely used below for process.env, so the bundler
// can't drop it and ESM detection holds.)
import process from 'node:process';
import { effectiveBonusForNextPurchase, nextBonuses, TIER_CONFIG, tierOf } from '../lib/repeat_bonus.js';
import { UNLIMITED_PRODUCT_ID, grantUnlimitedInTx } from '../lib/unlimited.js';

const BUNDLE_ID = 'app.robograder';

// Product ID → credits granted. Keep in sync with App Store Connect AND
// checkout.js (Stripe) so iOS and PWA grant the same.
const PRODUCT_CREDITS = {
  'app.robograder.credits.stack': 5,
  'app.robograder.credits.wall': 20,
  'app.robograder.credits.shortbox': 100,
  'app.robograder.credits.shortbox2': 100,
};

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    // 1. Authenticate the user from their Firebase ID token (never trust a
    //    client-sent uid).
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) return res.status(401).json({ error: 'Missing auth token' });

    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    const { getFirestore, FieldValue } = await import('firebase-admin/firestore');
    if (!getApps().length) {
      initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    }
    const decodedToken = await getAuth().verifyIdToken(idToken);
    const uid = decodedToken.uid;

    // 2. Verify + decode the StoreKit 2 JWS (signature + cert chain pinned to
    //    Apple's Root CA G3 fingerprint).
    const { jws } = req.body || {};
    if (!jws) return res.status(400).json({ error: 'Missing jws' });

    let tx;
    try {
      const { decodeTransaction } = await import('app-store-server-api');
      tx = await decodeTransaction(jws);
    } catch (e) {
      return res.status(400).json({ error: 'Receipt verification failed: ' + ((e && e.message) || e) });
    }

    if (tx.bundleId && tx.bundleId !== BUNDLE_ID) {
      return res.status(400).json({ error: 'Bundle mismatch' });
    }
    const _isUnl = tx.productId === UNLIMITED_PRODUCT_ID;
    const baseCredits = _isUnl ? 0 : PRODUCT_CREDITS[tx.productId];
    if (!baseCredits && !_isUnl) return res.status(400).json({ error: 'Unknown product: ' + tx.productId });
    const transactionId = String(tx.transactionId);
    const envName = tx.environment || 'Production';
    const tier = tierOf({ productId: tx.productId });

    // 3. Grant credits idempotently, keyed on the Apple transactionId.
    const db = getFirestore();

    // Repeat-Purchase Discount (all tiers, shared 1-year clock): escalating bonus
    // from the account's PRIOR production, non-refunded purchases at this tier or
    // higher, computed BEFORE the txn (this purchase isn't written yet).
    let bonusCredits = 0, nextBonusesCache = null, lastPurchaseAt = null;
    if ((_isUnl || TIER_CONFIG[tier]) && envName === 'Production') {
      const nowMs = Date.now();
      const priorSnap = await db.collection('purchases').where('userId', '==', uid).get();
      const priorDatas = priorSnap.docs.map(d => d.data());
      // S22: EFFECTIVE, not earned. A customer whose repeat Comic Stack bonus has
        // made the Stack cheaper per credit than an unbonused Comic Wall gets the
        // Wall unlocked to parity, so moving up a tier is never a worse deal.
        // See the CROSS-TIER PARITY UNLOCK block in lib/repeat_bonus.js.
        bonusCredits = _isUnl ? 0 : effectiveBonusForNextPurchase(priorDatas, tier, nowMs);
      lastPurchaseAt = new Date(nowMs).toISOString();
      nextBonusesCache = nextBonuses([...priorDatas, { tier: _isUnl ? 'unlimited' : tier, environment: envName, createdAtMs: nowMs }], nowMs);
    }
    const credits = baseCredits + bonusCredits;   // total granted

    const purchaseRef = db.collection('purchases').doc('iap_' + transactionId);
    const userRef = db.collection('users').doc(uid);
    let alreadyProcessed = false;
    let _unlOutcome = null;
    const _purchaseDocId = 'iap_' + transactionId, _SOURCE = 'ios_iap';
    await db.runTransaction(async (t) => {
      const existing = await t.get(purchaseRef);
      if (existing.exists) { alreadyProcessed = true; return; }
      const userSnap = await t.get(userRef);
      if (_isUnl) {
        // v6.79: UNLIMITED - a week of uncharged assessments, not credits.
        _unlOutcome = grantUnlimitedInTx(t, userRef, userSnap, { purchaseId: _purchaseDocId, source: _SOURCE });
        // 2026-12-15: an Unlimited purchase raises the repeat bonus like a Short Box
        // (lib/repeat_bonus.js chainTierOf), so refresh the Buy page's cached offers.
        if (nextBonusesCache) t.set(userRef, { nextBonuses: nextBonusesCache, lastPurchaseAt, nextShortBoxBonus: nextBonusesCache.short_box, lastShortBoxAt: lastPurchaseAt }, { merge: true });
      } else {
      const userUpdate = {
        assessmentCredits: FieldValue.increment(credits),
        totalPurchased: FieldValue.increment(credits),
        everPurchased: true,   // S21: authoritative purchaser flag (gates the Give feature)
      };
      if (nextBonusesCache) {
        userUpdate.nextBonuses = nextBonusesCache;
        userUpdate.lastPurchaseAt = lastPurchaseAt;
        userUpdate.nextShortBoxBonus = nextBonusesCache.short_box;   // legacy (older clients)
        userUpdate.lastShortBoxAt = lastPurchaseAt;                  // legacy
      }
      if (userSnap.exists) t.update(userRef, userUpdate);
      else t.set(userRef, userUpdate, { merge: true });
      }
      t.set(purchaseRef, {
        userId: uid,
        credits,
        baseCredits,
        bonusCredits,
        tier: _isUnl ? 'unlimited' : tier,
        ...(_isUnl ? { unlimitedOutcome: _unlOutcome } : {}),
        productId: tx.productId,
        transactionId,
        originalTransactionId: tx.originalTransactionId ? String(tx.originalTransactionId) : null,
        source: 'ios_iap',
        environment: envName,
        createdAt: FieldValue.serverTimestamp(),
      });
    });

    console.log(`[verify_iap] ${alreadyProcessed ? 'already-processed' : 'credited'} ${credits} (base ${baseCredits}+bonus ${bonusCredits}) to ${uid} (tx ${transactionId}, ${envName})`);
    if (_isUnl) console.log(`[verify_iap] unlimited ${_unlOutcome || 'already-processed'} for ${uid} (tx ${transactionId})`);
    return res.status(200).json({ ok: true, credits, baseCredits, bonusCredits, alreadyProcessed, ...(_isUnl ? { unlimited: _unlOutcome || 'already_processed' } : {}) });
  } catch (e) {
    console.error('[verify_iap]', e && (e.stack || e.message || e));
    return res.status(400).json({ error: (e && e.message) || 'Validation failed' });
  }
}
