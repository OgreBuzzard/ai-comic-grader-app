#!/usr/bin/env node
// make-ios-index.mjs — generate the iOS Capacitor web/index.html from production index.html
//
// Usage:  node make-ios-index.mjs <path-to-production-index.html> <output-path>
// e.g.    node make-ios-index.mjs index.html web/index.html
//
// WHY THIS EXISTS (S17): the iOS app loads local files, and its index.html is a
// PATCHED copy of production. Hand-maintaining that copy loses fixes. This script
// applies every iOS delta mechanically. If production drifts so an anchor no longer
// matches, the script FAILS LOUDLY instead of silently producing a broken build.
//
// THE iOS DELTAS (do not remove any without understanding the S16 handoff):
//  D1. Fetch interceptor — /api/* → https://robograder.app (local files have no server)
//  D2/D3. initializeAuth(app,{persistence:indexedDBLocalPersistence}) instead of getAuth(app)
//      — getAuth's popup/redirect startup handshake HANGS in WKWebView and silently
//      queues every auth op behind it. NEVER revert this in the iOS file.
//  D4. getRedirectResult-on-load removed — triggered SOAuthorizationCoordinator interference
//  D5. raw.githubusercontent asset URLs → local relative paths
//  D6. In-app browser sheet sign-in (SFSafariViewController via @capacitor/browser):
//      open auth bridge in a sheet, poll /api/ios-auth while it's up, Browser.close()
//      on token, signInWithCustomToken. Falls back to external Safari + same poll
//      loop if the Browser plugin isn't available.
//  D7. Combined splash/sign-in: signed-out state slides the sign-in controls up into
//      the splash composition instead of cutting to the separate #auth-screen.

import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) {
  console.error('Usage: node make-ios-index.mjs <production-index.html> <output-index.html>');
  process.exit(1);
}

let html = readFileSync(inPath, 'utf8');
let applied = 0;

function mustReplace(label, anchor, replacement) {
  const i = html.indexOf(anchor);
  if (i === -1) {
    console.error(`FAIL [${label}]: anchor not found. Production index.html has drifted — update this delta.`);
    console.error('--- anchor was ---\n' + anchor.slice(0, 300));
    process.exit(1);
  }
  if (html.indexOf(anchor, i + 1) !== -1) {
    console.error(`FAIL [${label}]: anchor matches more than once — make it more specific.`);
    process.exit(1);
  }
  html = html.slice(0, i) + replacement + html.slice(i + anchor.length);
  applied++;
  console.log(`ok  [${label}]`);
}

// ── D1: fetch interceptor ────────────────────────────────────────────────────
mustReplace('D1 fetch interceptor', '<head>', `<head>
<script>
// iOS LOCAL APP: route /api/* AND the server-hosted JSON data files to production.
// value-keys.json and fmv.json live ONLY at the repo root (served by Vercel); they
// are NOT bundled into the local iOS web assets. Routing them to the server means
// they read off the deployed repo and update WITHOUT an App Store rebuild — same as
// /api/. (manifest.json is deliberately NOT routed: it must stay the local bundle's.)
(function() {
  var _origFetch = window.fetch;
  window.fetch = function(url, opts) {
    if (typeof url === 'string' && (url.startsWith('/api/') || url === '/value-keys.json' || url === '/fmv.json' || url === '/fmv_comics.json' || url === '/fmv_pokemon.json' || url === '/insert_index.json' || url === '/coupon_index.json')) {
      url = 'https://robograder.app' + url;
    }
    return _origFetch.call(this, url, opts);
  };
})();
</script>`);

// ── D2: firebase-auth import gains initializeAuth + indexedDBLocalPersistence ─
mustReplace('D2 auth import',
`import { getAuth, GoogleAuthProvider, OAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, signInWithCredential, signInWithCustomToken, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";`,
`import { getAuth, GoogleAuthProvider, OAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, signInWithCredential, signInWithCustomToken, signOut, onAuthStateChanged, initializeAuth, indexedDBLocalPersistence } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";`);

// ── D3: initializeAuth instead of getAuth ────────────────────────────────────
mustReplace('D3 initializeAuth',
`const auth = getAuth(app);`,
`const auth = initializeAuth(app, { persistence: indexedDBLocalPersistence });`);

// ── D4: remove getRedirectResult on load ─────────────────────────────────────
mustReplace('D4 remove getRedirectResult',
`// Capacitor iOS: check for redirect result on page load
if (window.Capacitor && window.Capacitor.isNativePlatform()) {
  getRedirectResult(auth).catch(() => {});
}`,
`// iOS: redirect result check REMOVED — the auth bridge handles sign-in
// via signInWithCustomToken, not redirect. The getRedirectResult call
// was triggering SOAuthorizationCoordinator interference on iOS.`);

// ── D5: asset URLs → local ───────────────────────────────────────────────────
{
  const prefix = 'https://raw.githubusercontent.com/OgreBuzzard/ai-comic-grader-app/main/assets/';
  const n = html.split(prefix).length - 1;
  if (n === 0) {
    console.error('FAIL [D5 asset URLs]: no raw.githubusercontent asset URLs found — check the prefix.');
    process.exit(1);
  }
  html = html.split(prefix).join('assets/');
  applied++;
  console.log(`ok  [D5 asset URLs] (${n} rewritten)`);
}

// ── D6: in-app browser sheet sign-in ─────────────────────────────────────────
mustReplace('D6 browser sheet sign-in',
`    if (window.Capacitor && window.Capacitor.isNativePlatform()) {
      // iOS app: open Safari auth bridge, then poll for the custom token
      const session = 'ios_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
      window.open('https://robograder.app/auth-ios.html?s=' + session, '_blank');
      // Show polling status
      const iosStatus = document.getElementById('auth-ios-status');
      if (iosStatus) iosStatus.style.display = 'block';
      const poll = async () => {
        for (let i = 0; i < 120; i++) {
          await new Promise(r => setTimeout(r, 2000));
          try {
            const resp = await fetch('/api/ios-auth?session=' + session);
            if (resp.ok) {
              const data = await resp.json();
              if (data.customToken) {
                if (iosStatus) iosStatus.textContent = 'Signed in! Loading your collection...';
                await window._signInWithCustomToken(window._auth, data.customToken);
                await loadItems();
                return true;
              }
            }
          } catch (_) {}
        }
        return false;
      };
      const ok = await poll();
      if (!ok) {
        if (iosStatus) iosStatus.textContent = 'Sign-in timed out. Tap Continue to try again.';
      }
      return;
    }`,
`    if (window.Capacitor && window.Capacitor.isNativePlatform()) {
      // iOS app: open the auth bridge (auth-ios.html, both Apple + Google) in an
      // in-app SFSafariViewController sheet via @capacitor/browser (Guideline 4 —
      // no external Safari). The app keeps running while the sheet is up, so we
      // POLL /api/ios-auth directly and close the sheet + signInWithCustomToken the
      // instant the token lands. We do NOT depend on the robograder:// custom-scheme
      // handback or visibilitychange — NEITHER fires for an in-app sheet, which was
      // the 2.1a rejection ("Return to Robograder" did nothing after Sign in with
      // Apple). visibilitychange is kept only as a fallback for the external-Safari
      // (window.open) path.
      const session = 'ios_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
      const iosStatus = document.getElementById('splash-signin-status') || document.getElementById('auth-ios-status');
      if (iosStatus) { iosStatus.style.display = 'block'; iosStatus.textContent = 'Opening sign-in…'; }
      window._iosPendingSession = session;
      // Shared poll: wait for the custom token for this session, finish sign-in, and
      // close the sheet. Apple's consent flow can be slow on first run, so allow ~120s.
      window._iosPollAuth = async function(s, browser, maxAttempts) {
        var status = document.getElementById('splash-signin-status') || document.getElementById('auth-ios-status');
        if (status) { status.style.display = 'block'; status.textContent = 'Finishing sign-in…'; }
        for (var attempt = 0; attempt < (maxAttempts || 120); attempt++) {
          if (window._iosPendingSession !== s) return; // a newer attempt superseded this one
          try {
            var resp = await fetch('/api/ios-auth?session=' + s);
            if (resp.ok) {
              var data = await resp.json();
              if (data.customToken) {
                window._iosPendingSession = null;
                try { if (browser && typeof browser.close === 'function') await browser.close(); } catch (e) {}
                if (status) status.textContent = 'Signed in! Loading your collection…';
                await window._signInWithCustomToken(window._auth, data.customToken);
                if (typeof window.exitSplashSigninAndShowApp === 'function') window.exitSplashSigninAndShowApp();
                await loadItems();
                return;
              }
            }
          } catch (e) {}
          await new Promise(function(r) { setTimeout(r, 1000); });
        }
        if (status) status.textContent = 'Sign-in not detected. Tap Continue to try again.';
      };
      // Fallback only: if the bridge had to run in EXTERNAL Safari (no Browser
      // plugin), the app was backgrounded and JS timers suspended; poll when it
      // foregrounds again. For the in-app sheet this won't fire — the direct poll
      // below handles that case.
      if (!window._iosVisibilityHooked) {
        window._iosVisibilityHooked = true;
        document.addEventListener('visibilitychange', function() {
          if (document.visibilityState !== 'visible' || !window._iosPendingSession) return;
          window._iosPollAuth(window._iosPendingSession, null, 20);
        });
      }
      // Guideline 4: open the bridge in the in-app sheet, then poll right away and
      // close the sheet ourselves on success — no custom scheme, no user tap needed.
      (function(){
        var b = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Browser;
        var url = 'https://robograder.app/auth-ios.html?s=' + session;
        if (b && typeof b.open === 'function') {
          b.open({ url: url, presentationStyle: 'popover' }).catch(function(){ window.open(url, '_blank'); });
          window._iosPollAuth(session, b, 120);
        } else {
          window.open(url, '_blank');
        }
      })();
      return;
    }`);

// ── D7a: splash markup — subtitle + sign-in panel ────────────────────────────
mustReplace('D7a splash markup',
`  <img id="splash-logo" src="assets/Robograder_Launch_Logo.webp" alt="Robograder"
       onerror="this.style.display='none'">
  <div id="splash-subtitle">COMIC GRADING APP</div>
</div>`,
`  <img id="splash-logo" src="assets/Robograder_Launch_Logo.webp" alt="Robograder"
       onerror="this.style.display='none'">
  <div id="splash-subtitle">COMIC GRADING APP</div>
  <div id="splash-signin">
    <button id="splash-apple-btn" onclick="iosNativeSignIn('apple')" style="display:flex;align-items:center;justify-content:center;gap:10px;background:#000;color:#fff;border:none;border-radius:10px;padding:14px 24px;font-size:16px;font-weight:600;cursor:pointer;width:280px;max-width:80vw;box-shadow:0 4px 14px rgba(0,0,0,0.35)">
      <svg width="18" height="18" viewBox="0 0 24 24"><path fill="#fff" d="M17.05 20.28c-.98.95-2.05.88-3.08.4-1.09-.5-2.08-.48-3.24 0-1.44.62-2.2.44-3.06-.4C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z"/></svg>
      Sign in with Apple
    </button>
    <button id="splash-google-btn" onclick="iosNativeSignIn('google')" style="display:flex;align-items:center;justify-content:center;gap:10px;background:#fff;color:#1a1a1a;border:none;border-radius:10px;padding:14px 24px;font-size:15px;font-weight:600;cursor:pointer;width:280px;max-width:80vw;box-shadow:0 4px 14px rgba(0,0,0,0.35)">
      <svg width="20" height="20" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>
      Sign in with Google
    </button>
    <div id="splash-signin-status">Waiting for sign-in to complete...</div>
    <div class="splash-signin-terms">By signing in you agree to our terms of service. Your collection data is private to your account.</div>
  </div>
</div>`);

// ── D7b: splash CSS — subtitle, panel, signin-mode choreography ──────────────
mustReplace('D7b splash CSS',
`    @keyframes splashLogoDropIn {
      to {
        transform: translate(-50%, 0);
        opacity: 1;
      }
    }`,
`    @keyframes splashLogoDropIn {
      to {
        transform: translate(-50%, 0);
        opacity: 1;
      }
    }
    /* ── iOS combined splash/sign-in (S17) ──────────────────────────────
       When signed out, sign-in controls slide up into the splash
       composition instead of cutting to the separate auth screen.
       .signin-mode  — added by enterSplashSignin() when auth resolves null
       .signin-fast  — added when re-showing a dismissed splash (sign-out);
                       skips the long entrance choreography delays. */
    #splash-subtitle {
      position: absolute;
      left: 50%;
      /* S22: kept in step with the base rule that D17 rewrites below. This copy
         is overridden (the base rule appears later in the generated file and
         wins), but they used to disagree — this one still said 5vh+7vh=12vh from
         before the launch-logo change — which is a trap for anyone who edits the
         first #splash-subtitle they find. Both now say the same thing, so the
         result no longer depends on CSS source order. */
      top: calc(env(safe-area-inset-top, 0px) + 18vh - 50px);
      transform: translate(-50%, -120vh);
      text-align: center;
      /* S22 (2026-09-19): Matt asked for italic and +4pt. Anchored by its top, so
         the extra height grows DOWNWARD and the gap to the logo is unchanged. */
      font-size: 20px;
      font-style: italic;
      letter-spacing: 1.5px;
      font-weight: 700;
      color: #1a1a1a;
      opacity: 0;
      pointer-events: none;
      z-index: 2;
      white-space: nowrap;
    }
    #splash.assets-ready #splash-subtitle {
      animation: splashSubtitleIn 0.6s cubic-bezier(0.22, 1, 0.36, 1) 0.95s forwards;
    }
    @keyframes splashSubtitleIn {
      to { transform: translate(-50%, 0); opacity: 0.9; }
    }
    #splash-signin {
      position: absolute;
      left: 0; right: 0; bottom: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 14px;
      padding: 12vh 24px calc(env(safe-area-inset-bottom, 0px) + 4.5vh);
      background: linear-gradient(to top, rgba(10,10,10,0.94) 0%, rgba(10,10,10,0.82) 55%, rgba(10,10,10,0) 100%);
      transform: translateY(110%);
      opacity: 0;
      pointer-events: none;
      z-index: 3;
    }
    #splash.signin-mode #splash-signin { pointer-events: auto; }
    #splash.assets-ready.signin-mode #splash-signin {
      animation: splashSigninUp 0.55s cubic-bezier(0.22, 1, 0.36, 1) 1.6s forwards;
    }
    #splash.assets-ready.signin-mode.signin-fast #splash-signin {
      animation-delay: 0.15s;
    }
    @keyframes splashSigninUp {
      to { transform: translateY(0); opacity: 1; }
    }
    .splash-signin-with {
      display: flex; align-items: center; justify-content: center; gap: 8px;
      font-size: 13px; color: #b8b8b8;
    }
    #splash-continue-btn {
      display: flex; align-items: center; justify-content: center;
      background: #2e7d32; color: #ffffff;
      box-shadow: 0 4px 14px rgba(0,0,0,0.35);
      border: none; border-radius: 10px;
      padding: 14px 28px; font-size: 16px; font-weight: 700;
      cursor: pointer; width: 280px; max-width: 80vw;
    }
    #splash-continue-btn:active { filter: brightness(0.92); }
    #splash-signin-status {
      display: none;
      font-size: 13px; color: #cfcfcf; text-align: center;
    }
    .splash-signin-terms {
      font-size: 11px; color: #8a8a8a; text-align: center; max-width: 280px; line-height: 1.5;
    }
    /* iOS splash position overrides (S17). Logo sits higher (clear of the
       Dynamic Island), robot drops lower so it clears the sign-in panel. */
    #splash-logo {
      /* S22 (2026-09-19): 2vh -> -1vh, the 3vh raise Matt asked for. THIS RULE,
         not the base one, is what positions the logo on iOS — it is !important
         and it comes last. Editing only index.html's #splash-logo does nothing
         here; that is exactly what happened on the first attempt and the
         subtitle ended up on top of the wordmark. Negative is safe: the asset
         carries 32.7% transparent padding above the mark, so the visible
         wordmark still sits ~4.5vh below the safe-area inset. */
      top: calc(env(safe-area-inset-top, 0px) - 1vh) !important;
    }
    #splash-robot {
      top: calc(56% - 25px) !important;
    }
    #splash.signin-mode #splash-robot {
      top: calc(52% - 25px) !important;
    }`);

// ── D7c: splash sign-in mode helpers (window.enterSplashSignin / exit) ───────
mustReplace('D7c splash helpers',
`// Show iOS-specific auth UI when running in Capacitor
if (window.Capacitor && window.Capacitor.isNativePlatform()) {
  var _pwaBtns = document.getElementById('auth-pwa-buttons');
  var _iosBtns = document.getElementById('auth-ios-buttons');
  if (_pwaBtns) _pwaBtns.style.display = 'none';
  if (_iosBtns) _iosBtns.style.display = 'flex';
}`,
`// Show iOS-specific auth UI when running in Capacitor
if (window.Capacitor && window.Capacitor.isNativePlatform()) {
  var _pwaBtns = document.getElementById('auth-pwa-buttons');
  var _iosBtns = document.getElementById('auth-ios-buttons');
  if (_pwaBtns) _pwaBtns.style.display = 'none';
  if (_iosBtns) _iosBtns.style.display = 'flex';
}

// iOS combined splash/sign-in (S17): the signed-out state lives ON the splash.
// enterSplashSignin() — called when auth resolves to no user. Keeps (or
// re-shows) the splash and slides the sign-in panel up into it.
window.enterSplashSignin = function() {
  var splash = document.getElementById('splash');
  var authScreen = document.getElementById('auth-screen');
  var appEl = document.getElementById('app');
  if (!splash) { if (authScreen) authScreen.style.display = 'flex'; return; }
  if (appEl) appEl.style.display = 'none';
  if (authScreen) authScreen.style.display = 'none';
  if (splash.style.display === 'none' || splash.classList.contains('exit')) {
    // Re-showing after sign-out (or a dismissed splash): skip entrance choreography.
    splash.classList.remove('exit');
    splash.style.display = '';
    splash.classList.add('assets-ready');
    splash.classList.add('signin-fast');
    document.body.style.overflow = 'hidden';
  }
  splash.classList.add('signin-mode');
};
// exitSplashSigninAndShowApp() — called after a successful sign-in.
window.exitSplashSigninAndShowApp = function() {
  var splash = document.getElementById('splash');
  var authScreen = document.getElementById('auth-screen');
  var appEl = document.getElementById('app');
  if (splash) splash.classList.remove('signin-mode', 'signin-fast');
  if (authScreen) authScreen.style.display = 'none';
  if (appEl) appEl.style.display = '';
  if (typeof window.signalAppReady === 'function') window.signalAppReady();
  // If the splash was previously dismissed (sign-out -> sign-in again), the
  // app-ready listener inside runSplash is spent (once:true) — dismiss directly.
  setTimeout(function() {
    if (splash && splash.style.display !== 'none' && !splash.classList.contains('exit')) {
      splash.classList.add('exit');
      document.body.classList.add('app-ready');
      setTimeout(function() { splash.style.display = 'none'; document.body.style.overflow = ''; }, 460);
    }
  }, 60);
};`);

// ── D7d: onAuthStateChanged signed-out branch → splash sign-in ───────────────
mustReplace('D7d onAuthStateChanged signed-out',
`  } else {
    window._loadingState = false;
    if (authScreen) authScreen.style.display = "flex";
    if (appEl) appEl.style.display = "none";
    if (!window._firebaseReady) {
      window._firebaseReady = true;
      window.dispatchEvent(new Event("firebase-ready"));
    }
    if (typeof window.signalAppReady === "function") window.signalAppReady();
  }
});`,
`  } else {
    window._loadingState = false;
    // iOS: sign-in lives on the splash (no separate auth screen, splash stays up)
    if (appEl) appEl.style.display = "none";
    if (!window._firebaseReady) {
      window._firebaseReady = true;
      window.dispatchEvent(new Event("firebase-ready"));
    }
    if (typeof window.enterSplashSignin === "function") window.enterSplashSignin();
    else if (authScreen) authScreen.style.display = "flex";
  }
});`);

// ── D7e: auth fallback timer → splash sign-in ────────────────────────────────
mustReplace('D7e tryRevealAuthScreen',
`  const authScreen = document.getElementById("auth-screen");
  if (authScreen) authScreen.style.display = "flex";
  if (typeof window.signalAppReady === "function") window.signalAppReady();
}`,
`  // iOS: sign-in lives on the splash (no separate auth screen, splash stays up)
  if (typeof window.enterSplashSignin === "function") window.enterSplashSignin();
  else {
    const authScreen = document.getElementById("auth-screen");
    if (authScreen) authScreen.style.display = "flex";
  }
}`);

// ── D7f: runSplash — don't force-dismiss or click-dismiss in signin-mode ─────
mustReplace('D7f max-dwell guard',
`  setTimeout(() => {
    if (!dismissed) dismiss();
  }, MAX_DWELL_MS);
  splash.addEventListener("click", () => {
    const elapsed = Date.now() - splashStartTime;
    if (elapsed >= MIN_DWELL_MS) dismiss();
  });`,
`  setTimeout(() => {
    if (!dismissed && !splash.classList.contains("signin-mode")) dismiss();
  }, MAX_DWELL_MS);
  splash.addEventListener("click", () => {
    if (splash.classList.contains("signin-mode")) return;
    const elapsed = Date.now() - splashStartTime;
    if (elapsed >= MIN_DWELL_MS) dismiss();
  });`);

// ── D8: iOS StoreKit 2 in-app purchasing (RESTORED from build 4, S19) ─────────
// The external-Stripe-browser approach was rejected (3.1.1 + purchase error).
// Restore the native StoreKit flow: buyCredits routes to _iosBuyCredits on
// native; helpers verify the StoreKit 2 JWS via /api/verify_iap; the modal shows
// real StoreKit prices. IOS_CREDITS matches verify_iap.js (5/20/100).

// 8a: buyCredits routes to StoreKit on native (PWA keeps Stripe below).
mustReplace('D8a buyCredits native branch',
`  try {
    const token = await window._currentUser.getIdToken();
    const resp = await fetch("/api/checkout", {`,
`  try {
    if (window.Capacitor && window.Capacitor.isNativePlatform()) { await _iosBuyCredits(pkg); return; }
    const token = await window._currentUser.getIdToken();
    const resp = await fetch("/api/checkout", {`);

// 8b: inject StoreKit helpers + hook _iosLoadPrices into showBuyCredits.
mustReplace('D8b storekit helpers + showBuyCredits hook',
`function showBuyCredits() {
  const modal = document.getElementById("buy-credits-modal");
  if (modal) modal.style.display = "flex";
  refreshPromoRow();
  refreshReferralEligibility();
  refreshShortBoxCard();
}`,
`__SK__
function showBuyCredits() {
  const modal = document.getElementById("buy-credits-modal");
  if (modal) modal.style.display = "flex";
  refreshPromoRow();
  refreshReferralEligibility();
  refreshShortBoxCard();
  if (window.Capacitor && window.Capacitor.isNativePlatform()) _iosLoadPrices();
}`.replace('__SK__', `
// ── iOS StoreKit 2 purchasing via @capgo/native-purchases (NativePurchases) ──
// purchase -> jwsRepresentation -> /api/verify_iap verifies + credits -> refresh.
// Crediting is server-side and idempotent (keyed on Apple transactionId).
const IOS_PRODUCT_IDS = {
  comic_stack: 'app.robograder.credits.stack',
  comic_wall:  'app.robograder.credits.wall',
  short_box:   'app.robograder.credits.shortbox2',
  unlimited:   'app.robograder.unlimited.week',   // v6.79 Unlimited (non-renewing / one-time)
};
const IOS_CREDITS = { comic_stack: 5, comic_wall: 20, short_box: 100 };

function _isCancelError(e) {
  if (!e) return false;
  const msg = ((e.message || '') + '').toLowerCase();
  const code = ((e.code != null ? e.code : '') + '').toLowerCase();
  return /cancel/.test(msg) || /cancel/.test(code) || code === '2';
}

async function _iosBuyCredits(pkg) {
  const NP = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePurchases;
  const productId = IOS_PRODUCT_IDS[pkg];
  if (!NP || !productId) { window.rgPopup("Purchases are unavailable right now. Please try again.", { type: "error" }); return; }
  let txn;
  try {
    txn = await NP.purchaseProduct({
      productIdentifier: productId, productType: 'inapp', quantity: 1,
      isConsumable: true, autoAcknowledgePurchases: true
    });
  } catch (e) {
    if (!_isCancelError(e)) {
      const msg = ((e && (e.message || e.code)) || 'Unknown error') + '';
      // v6.94: "Cannot find product" means the store has not published this
      // product to this storefront yet (or not in this country) - not a fault
      // the user can fix. Say that in words instead of the raw store error.
      if (/cannot find product|product.*not.*found|item.*unavailable/i.test(msg)) {
        window.rgPopup("This purchase isn't available from the App Store yet. Nothing was charged. Please try again later.", { type: "error" });
      } else {
        window.rgPopup("Purchase failed: " + msg, { type: "error" });
      }
    }
    return;
  }
  const jws = txn && txn.jwsRepresentation;
  if (!jws) { window.rgPopup("Purchase couldn't be verified (no receipt). If you were charged, email support@robograder.app.", { type: "error" }); return; }
  try {
    if (typeof _buyBusy === "function") _buyBusy(true);   // v6.97: "Confirming your purchase..." over the Buy screen
    const idToken = await window._currentUser.getIdToken();
    const resp = await fetch("/api/verify_iap", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
      body: JSON.stringify({ jws })
    });
    const data = await resp.json().catch(function(){ return {}; });
    // v6.97: Unlimited closes the Buy screen AT ONCE and sets the state from
    // the answer; the account re-read happens behind it (Matt, live 1.17: the
    // Buy screen sat for ~10s and the coin kept the balance until a relaunch).
    if (resp.ok && data.ok && data.unlimited) { if (typeof _buyBusy === "function") _buyBusy(false); hideBuyCredits(); if (typeof _unlimitedPurchased === "function") _unlimitedPurchased(data.unlimited); }
    else if (resp.ok && data.ok) { await loadUserCredits(); hideBuyCredits(); window.rgPopup("Added " + data.credits + " assessments to your account.", { type: "success", title: "Purchase complete", onClose: function(){ if (typeof maybeShowRepeatBuyerDiscount === "function") maybeShowRepeatBuyerDiscount(); } }); }
    else { window.rgPopup("We couldn't credit your purchase: " + (data.error || "unknown error") + "\\n\\nIf you were charged, your receipt is on file — email support@robograder.app and we'll fix it.", { type: "error" }); }
  } catch (e) {
    window.rgPopup("Network error verifying your purchase. If you were charged, reopen the app or email support@robograder.app.", { type: "error" });
  } finally {
    if (typeof _buyBusy === "function") _buyBusy(false);
  }
}

let _iosPriceCache = null;
function _applyIosPrices(products) {
  const byId = {};
  Object.keys(IOS_PRODUCT_IDS).forEach(function(k) { byId[IOS_PRODUCT_IDS[k]] = k; });
  (products || []).forEach(function(p) {
    const key = byId[p.identifier];
    if (!key) return;
    const priceEl = document.getElementById('price-' + key);
    if (priceEl && p.priceString) priceEl.textContent = p.priceString;
    const unitEl = document.getElementById('unit-' + key);
    const credits = IOS_CREDITS[key];
    if (unitEl && typeof p.price === 'number' && credits) {
      try { unitEl.textContent = '(' + new Intl.NumberFormat(undefined, { style: 'currency', currency: p.currencyCode || 'USD' }).format(p.price / credits) + ' each)'; } catch (e) {}
    }
  });
}
async function _iosFetchPrices() {
  const NP = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.NativePurchases;
  if (!NP) return null;
  const res = await NP.getProducts({ productIdentifiers: Object.values(IOS_PRODUCT_IDS), productType: 'inapp' });
  const products = (res && res.products) || [];
  if (products.length) _iosPriceCache = products;
  return products;
}
async function _iosLoadPrices() {
  if (_iosPriceCache) { _applyIosPrices(_iosPriceCache); return; }
  try { const products = await _iosFetchPrices(); if (products) _applyIosPrices(products); }
  catch (e) { console.log('[iap] getProducts failed:', e && e.message); }
}
`));

// 8c: give the modal price/unit divs IDs so StoreKit prices inject.
mustReplace('D8c modal ids comic_stack',
`          <div style="font-size:15px;font-weight:700;color:#1a1008;margin-top:1px">$10</div>
          <div style="font-size:13px;color:#3a2a1a;margin-top:3px">5 assessments</div>
          <div style="font-size:12px;color:#6a5a4a;margin-top:1px">($2.00 each)</div>`,
`          <div id="price-comic_stack" style="font-size:15px;font-weight:700;color:#1a1008;margin-top:1px">$10</div>
          <div style="font-size:13px;color:#3a2a1a;margin-top:3px">5 assessments</div>
          <div id="unit-comic_stack" style="font-size:12px;color:#6a5a4a;margin-top:1px">($2.00 each)</div>`);

mustReplace('D8d modal ids comic_wall',
`          <div style="font-size:15px;font-weight:700;color:#1a1008;margin-top:1px">$30</div>
          <div style="font-size:13px;color:#3a2a1a;margin-top:3px">20 assessments</div>
          <div style="font-size:12px;color:#6a5a4a;margin-top:1px">($1.50 each)</div>`,
`          <div id="price-comic_wall" style="font-size:15px;font-weight:700;color:#1a1008;margin-top:1px">$30</div>
          <div style="font-size:13px;color:#3a2a1a;margin-top:3px">20 assessments</div>
          <div id="unit-comic_wall" style="font-size:12px;color:#6a5a4a;margin-top:1px">($1.50 each)</div>`);

mustReplace('D8e modal ids short_box',
`          <div style="font-size:15px;font-weight:700;color:#1a1008;margin-top:1px">$100</div>
          <div style="font-size:13px;color:#3a2a1a;margin-top:3px">100 assessments</div>
          <div id="unit-short_box" style="font-size:12px;color:#6a5a4a;margin-top:1px">($1.00 each)</div>`,
`          <div id="price-short_box" style="font-size:15px;font-weight:700;color:#1a1008;margin-top:1px">$100</div>
          <div style="font-size:13px;color:#3a2a1a;margin-top:3px">100 assessments</div>
          <div id="unit-short_box" style="font-size:12px;color:#6a5a4a;margin-top:1px">($1.00 each)</div>`);

// ── D9: disable SSE streaming on iOS (S17) ───────────────────────────────────
// The website grades via a SAME-ORIGIN SSE stream. The iOS app rewrites the
// assess call to https://robograder.app (cross-origin), and a streamed SSE
// response over a cross-origin fetch STALLS/FAILS in WKWebView ("Load failed").
// Forcing supportsResponseStreaming() to false steers iOS to the existing
// non-streaming fallback path (plain JSON response), which cross-origin fetch
// handles fine. The scan animation is cosmetic and runs on its own timer, so
// there is no visible difference. Cost-neutral: same prompt, same single call.
mustReplace('D9 disable iOS streaming',
`function supportsResponseStreaming() {
  try {
    return typeof ReadableStream !== "undefined" && typeof TextDecoder !== "undefined" && new Response(new ReadableStream).body && typeof new Response(new ReadableStream).body.getReader === "function";
  } catch (e) {
    return false;
  }
}`,
`function supportsResponseStreaming() {
  // iOS: force non-streaming. Cross-origin SSE stalls in WKWebView.
  if (window.Capacitor && window.Capacitor.isNativePlatform()) return false;
  try {
    return typeof ReadableStream !== "undefined" && typeof TextDecoder !== "undefined" && new Response(new ReadableStream).body && typeof new Response(new ReadableStream).body.getReader === "function";
  } catch (e) {
    return false;
  }
}`);

// ── D15: viewport-fit cover for iOS (Dynamic Island) ─────────────────────────
// The PWA uses viewport-fit=contain to fix a PWA-only ~49px black band on the
// splash/scan (the band is the body bg showing in the iOS Safari toolbar zone
// when cover lets content extend edge-to-edge under the bars). The iOS Capacitor
// app does NOT have that band (no browser toolbar), but it DOES need cover so the
// header/splash sit correctly under the Dynamic Island. So: PWA = contain,
// iOS = cover. This delta restores cover for the iOS build only.
mustReplace('D15 viewport-fit cover (iOS)',
'<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=contain">',
'<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover">');

// ── D16: header clears the Dynamic Island on iOS ─────────────────────────────
// DISABLED for a test: D15 (viewport-fit=cover) alone makes the header's
// existing env(safe-area-inset-top) padding report the real Dynamic Island
// inset, which may already be enough. If the header clears the Island with
// D15 alone, leave this off (the max(...,59px) floor was overcompensation for
// a build that was never properly tested). If the header hides, re-enable.
// mustReplace('D16 header Dynamic Island (iOS)',
// '#header { background: #ffffff; border-bottom: 1px solid #d8d0c8; padding: calc(env(safe-area-inset-top, 0px) + 10px) 14px 10px; position: sticky; top: 0; z-index: 100; }',
// '#header { background: #ffffff; border-bottom: 1px solid #d8d0c8; padding: calc(max(env(safe-area-inset-top, 0px), 59px) + 10px) 14px 10px; position: sticky; top: 0; z-index: 100; }');

// ── D17: raise the splash subtitle on iOS ────────────────────────────────────
// The PWA base CSS positions #splash-subtitle at 22vh (below the new taller
// launch logo). On iOS the logo sits higher (2vh), so the subtitle can sit
// slightly higher too (21vh) to keep the same gap. The D7b delta also defines #splash-subtitle, but the base
// rule appears LATER in the generated file and would win, so rewrite the base
// value directly here. PWA file keeps 9vh (untouched).
// S22: index.html moved the subtitle a further 10px up on 2026-09-13
// (22vh - 30px -> 22vh - 40px) and this delta was not mirrored, so the anchor
// no longer matched and the iOS generator would have failed loudly here.
// S22 (2026-09-19): splash raised again — logo up 3vh, subtitle up 3vh + 10px.
// Base is now 19vh - 50px, iOS 18vh - 50px. The 1vh iOS/base gap is preserved.
// If you move the subtitle in index.html, move BOTH strings below AND the copy
// in the D7b block, or this delta stops matching.
mustReplace('D17 subtitle iOS position',
'top: calc(env(safe-area-inset-top, 0px) + 22vh - 50px);',
'top: calc(env(safe-area-inset-top, 0px) + 18vh - 50px);');


// ── Version stamp (S23) ──────────────────────────────────────────────────────
// The client version constant in index.html is a hand-maintained MIRROR of
// lib/version.js, and it has silently drifted twice: stranded at 5.16 against a
// 5.21 lib, and again at 5.21 inside the shipped 1.12 builds, where it labelled
// a calibration round with the wrong version. A build must never be able to
// misreport the code it was built from, so the generator now stamps it from
// lib/version.js instead of trusting the mirror. Injection, not a check —
// there is nothing for a human to remember.
{
  const { ROBOGRADE_VERSION } = await import('./lib/version.js');
  const re = /window\.RG_GRADING_VERSION = window\.RG_GRADING_VERSION \|\| "[0-9.]+";/;
  const found = html.match(re);
  if (!found) {
    console.error('\n\u2717 VERSION STAMP: could not find the RG_GRADING_VERSION line in index.html.');
    console.error('  The anchor moved. Fix this before shipping — a build that cannot be');
    console.error('  stamped will report the wrong version.');
    process.exit(1);
  }
  const mirror = (found[0].match(/"([0-9.]+)"/) || [])[1];
  html = html.replace(re, `window.RG_GRADING_VERSION = window.RG_GRADING_VERSION || "${ROBOGRADE_VERSION}";`);
  if (mirror !== ROBOGRADE_VERSION) {
    console.log(`  \u26a0 version stamp: index.html mirror said ${mirror}, lib/version.js says ${ROBOGRADE_VERSION} \u2014 stamped ${ROBOGRADE_VERSION}.`);
    console.log(`    (the source mirror is stale; bump it in index.html so the PWA agrees)`);
  } else {
    console.log(`  \u2713 version stamp: ${ROBOGRADE_VERSION}`);
  }
}

writeFileSync(outPath, html);
console.log(`\nAll ${applied} deltas applied. Wrote ${outPath} (${html.length.toLocaleString()} bytes).`);

// Re-stage the locally-bundled sibling files (robograde-panel.js, etc.) next to
// the generated index so they can NEVER go stale in the app bundle — this is how
// the Photograder render was lost in 1.0.4. Parse the index for /*.js|css refs,
// copy each from the source dir to the output dir.
{
  const srcDir = dirname(inPath), outDir = dirname(outPath);
  const siblings = [...new Set([...html.matchAll(/(?:src|href)="\/([a-zA-Z0-9_.\-]+\.(?:js|css))"/g)].map(m => m[1]))];
  let copied = 0;
  for (const f of siblings) {
    const from = join(srcDir, f), to = join(outDir, f);
    if (from === to || !existsSync(from)) continue;
    try { copyFileSync(from, to); copied++; console.log(`  staged sibling: ${f}`); }
    catch (e) { console.error(`  WARN could not stage ${f}: ${e.message}`); }
  }
  console.log(`Staged ${copied} bundled sibling file(s) alongside the index.`);
}
