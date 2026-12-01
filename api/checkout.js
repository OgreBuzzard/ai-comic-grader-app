import Stripe from 'stripe';
import { unlimitedOnSale, unlimitedState } from '../lib/unlimited.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Credit packages — LIVE MODE price IDs from Stripe dashboard (S11)
// All three are one-time payments; webhook fulfills credits via metadata.credits
const PACKAGES = {
  comic_stack: { credits: 5,  priceId: 'price_1TRiZdAJVXkUtIkTabh9WbaK', name: 'Comic Stack' },  // $10  ($2.00 each)
  comic_wall:  { credits: 20,  priceId: 'price_1TRibUAJVXkUtIkTjFBhmBdJ', name: 'Comic Wall'  },  // $30  ($1.50 each)
  short_box:   { credits: 100, priceId: 'price_1TRibzAJVXkUtIkTiEgc7QCM', name: 'Short Box'   },  // $100 ($1.00 each)
};
// v6.90: Unlimited's LIVE price id lives HERE, beside the packs - not in a
// Vercel env var (6.79 said env var; the packs never used one and Matt
// rightly could not find where it was meant to go). The env var
// STRIPE_PRICE_UNLIMITED still overrides it if anyone ever sets one.
const UNLIMITED_PRICE_ID = 'price_1UhmoVAJVXkUtIkTAN7Zxva9';   // $150 one-time - Unlimited Grading

export default async function handler(req, res) {
  // v6.73: answer the CORS preflight (see check-cors.mjs for why every
  // endpoint the app calls must).
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, x-client-secret');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  // Verify Firebase auth token
  const authHeader = req.headers['authorization'] || '';
  const idToken = authHeader.replace('Bearer ', '');
  if (!idToken) return res.status(401).json({ error: 'Unauthorized' });

  let userId;
  try {
    const { initializeApp, getApps, cert } = await import('firebase-admin/app');
    const { getAuth } = await import('firebase-admin/auth');
    if (!getApps().length) {
      initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
    }
    const decoded = await getAuth().verifyIdToken(idToken);
    userId = decoded.uid;
  } catch (e) {
    return res.status(401).json({ error: 'Invalid token' });
  }

  const { package: pkg } = req.body;
  // v6.79: UNLIMITED. The price id is UNLIMITED_PRICE_ID above. Refused here - BEFORE anyone
  // pays - outside the sale window, while a week is pending or running, and
  // for an account that refunded Unlimited before.
  if (pkg === 'unlimited') {
    if (!(process.env.STRIPE_PRICE_UNLIMITED || UNLIMITED_PRICE_ID)) return res.status(503).json({ error: 'unlimited_not_configured', message: 'Unlimited is not available yet.' });
    // UNLIMITED_TESTERS: comma-separated uids that may buy before the sale opens (Matt's test).
    const _tester = String(process.env.UNLIMITED_TESTERS || '').split(',').map(x => x.trim()).includes(userId);
    if (!unlimitedOnSale() && !_tester) return res.status(400).json({ error: 'unlimited_not_on_sale', message: 'Unlimited is not on sale right now.' });
    try {
      const { getFirestore } = await import('firebase-admin/firestore');
      const u = (await getFirestore().collection('users').doc(userId).get()).data() || {};
      if (u.unlimitedBlocked) return res.status(400).json({ error: 'unlimited_blocked', message: 'Unlimited is not available on this account.' });
      const st = unlimitedState(u).status;
      if (st === 'pending' || st === 'active') return res.status(400).json({ error: 'unlimited_active', message: 'You already have an Unlimited week. You can buy another when it ends.' });
    } catch (e) { console.warn('[checkout] unlimited state check failed:', e && e.message); }
  }
  // v6.83: no credit packs while an Unlimited period is pending or running.
  if (pkg !== 'unlimited') {
    try {
      const { getFirestore } = await import('firebase-admin/firestore');
      const u = (await getFirestore().collection('users').doc(userId).get()).data() || {};
      const st = unlimitedState(u).status;
      if (st === 'pending' || st === 'active') return res.status(400).json({ error: 'unlimited_active', message: 'You have Unlimited Grading. You will be able to purchase credits again once the time runs out.' });
    } catch (e) { console.warn('[checkout] unlimited check failed (allowing):', e && e.message); }
  }
  const selected = pkg === 'unlimited'
    ? { credits: 0, priceId: process.env.STRIPE_PRICE_UNLIMITED || UNLIMITED_PRICE_ID, name: 'Unlimited Grading' }
    : PACKAGES[pkg];
  if (!selected) return res.status(400).json({ error: 'Invalid package' });

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      mode: 'payment',
      line_items: [{ price: selected.priceId, quantity: 1 }],
      // PWA-only 5% promo (GRADEMYGRAILS) — surfaces the promo-code field at checkout.
      allow_promotion_codes: true,
      // Stripe Tax integration (S11). automatic_tax computes the right rate
      // based on buyer location and our registrations (currently WA only).
      // Requires a billing address to compute against — without it, Stripe
      // can't determine jurisdiction and the session creation fails.
      automatic_tax: { enabled: true },
      billing_address_collection: 'required',
      // Tax-ID collection is offered (not required) so business buyers can
      // self-identify for B2B tax handling. Stripe handles reverse-charge
      // and exemptions automatically when a valid tax ID is provided.
      tax_id_collection: { enabled: true },
      metadata: {
        userId,
        credits: selected.credits,
        package: pkg,
      },
      success_url: `${process.env.APP_URL || 'https://robograder.app'}/?payment=success&credits=${selected.credits}${pkg === 'unlimited' ? '&unlimited=1' : ''}&sid={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.APP_URL || 'https://robograder.app'}/?payment=cancelled`,
    });

    res.status(200).json({ url: session.url });
  } catch (e) {
    console.error('Stripe checkout error:', e);
    res.status(500).json({ error: 'Failed to create checkout session' });
  }
}
