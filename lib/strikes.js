// lib/strikes.js — gate strikes and lockouts for api/assess_basic.js.
// =============================================================================
// THE SAME RULES AS MAIN. api/assess.js has carried this logic inline since S20;
// Basic uses this copy so a free assessment cannot be used to get around it.
// The numbers below MUST match api/assess.js (check-paired-constants.mjs
// compares them). Summary:
//   HARD strikes (NOT_COMIC, FLAGGED): 3 in 24h -> 24h lockout; 10 in 96h ->
//     account flagged for review.
//   SOFT strikes (CROP_FAILURE and other comic-type refusals): 8 in 24h -> 24h
//     lockout. Lenient on purpose: a person learning to photograph a book is
//     never stopped, someone hammering the same bad photo is.
// Basic's own daily cap is separate (api/assess_basic.js): NOT_COMIC and
// FLAGGED use up a Basic; a CROP_FAILURE does not.
const STRIKE_LOCKOUT_THRESHOLD = 3;
const STRIKE_LOCKOUT_WINDOW_MS = 24 * 60 * 60 * 1000;
const STRIKE_LOCKOUT_DURATION_MS = 24 * 60 * 60 * 1000;
const STRIKE_PERMANENT_THRESHOLD = 10;
const STRIKE_PERMANENT_WINDOW_MS = 96 * 60 * 60 * 1000;
const HARD_STRIKE_GATES = ['NOT_COMIC', 'FLAGGED'];
const STRIKE_SOFT_THRESHOLD = 8;
const STRIKE_SOFT_WINDOW_MS = 24 * 60 * 60 * 1000;
const STRIKE_SOFT_LOCKOUT_DURATION_MS = 24 * 60 * 60 * 1000;

// v7.47 OWNER EXEMPT. Calibration runs send known test photos through the live site; eight
// crop refusals in a day locked Matt's own account. Same address and verified-email rule as
// api/probe.js. `decoded` is a VERIFIED Firebase token, never anything from the request body.
const OWNER_EMAIL = 'wherethehellismatt@gmail.com';
export function isOwnerToken(decoded) {
  return !!decoded && decoded.email_verified === true && String(decoded.email || '').toLowerCase() === OWNER_EMAIL;
}

function countInWindow(list, windowMs) {
  const cutoff = Date.now() - windowMs;
  return list.filter(s => { const t = new Date(s.timestamp).getTime(); return !isNaN(t) && t >= cutoff; }).length;
}

// Returns null if the account may assess, else { status, body } to send back.
// Same wording as api/assess.js so the client's existing handling applies.
export function lockoutResponse(userData) {
  if (!userData) return null;
  if (userData.accountFlagged) {
    return { status: 403, body: { error: 'account_flagged', message: 'Your account has been flagged for review due to repeated invalid uploads. Please contact support if you believe this is an error.' } };
  }
  if (userData.assessmentLockedUntil && new Date(userData.assessmentLockedUntil).getTime() > Date.now()) {
    return { status: 429, body: { error: 'temp_lockout', unlockAt: userData.assessmentLockedUntil,
      message: `Assessment temporarily locked due to repeated invalid uploads. Try again after ${new Date(userData.assessmentLockedUntil).toLocaleString()}.` } };
  }
  return null;
}

// Records one gate strike on users/{uid} and applies a lockout if a threshold is
// crossed. Returns the lockout info ({type:'temp', unlockAt} | {type:'permanent'})
// or null. Never throws.
export async function recordGateStrike(userRef, gateResult, reason) {
  try {
    const snap = await userRef.get();
    const data = snap.exists ? snap.data() : {};
    const hist = Array.isArray(data.strikeHistory) ? [...data.strikeHistory] : [];
    const catOf = s => s.category || (HARD_STRIKE_GATES.includes(s.gateResult) ? 'hard' : 'soft');
    hist.push({ timestamp: new Date().toISOString(), gateResult, category: HARD_STRIKE_GATES.includes(gateResult) ? 'hard' : 'soft', reason: reason || '', source: 'basic' });
    const hard = hist.filter(s => catOf(s) === 'hard'), soft = hist.filter(s => catOf(s) === 'soft');
    const hard24 = countInWindow(hard, STRIKE_LOCKOUT_WINDOW_MS);
    const soft24 = countInWindow(soft, STRIKE_SOFT_WINDOW_MS);
    const hard96 = countInWindow(hard, STRIKE_PERMANENT_WINDOW_MS);
    const update = { strikes: hist.length, strikeHistory: hist, lastStrikeAt: new Date().toISOString() };
    let info = null;
    if (hard96 >= STRIKE_PERMANENT_THRESHOLD) {
      update.accountFlagged = true;
      update.flaggedAt = data.flaggedAt || new Date().toISOString();
      info = { type: 'permanent' };
    } else if (hard24 >= STRIKE_LOCKOUT_THRESHOLD || soft24 >= STRIKE_SOFT_THRESHOLD) {
      const dur = hard24 >= STRIKE_LOCKOUT_THRESHOLD ? STRIKE_LOCKOUT_DURATION_MS : STRIKE_SOFT_LOCKOUT_DURATION_MS;
      update.assessmentLockedUntil = new Date(Date.now() + dur).toISOString();
      info = { type: 'temp', unlockAt: update.assessmentLockedUntil };
    }
    await userRef.set(update, { merge: true });
    return info;
  } catch (e) {
    console.error('[strikes] recording failed:', e && e.message);
    return null;
  }
}
