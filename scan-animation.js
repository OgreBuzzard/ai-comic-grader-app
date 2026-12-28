// Robograder — Laser scan animation module (S13 v9 — unified-modal architecture)
// Loaded statically. Plays the chest-cavity scan animation while an
// assessment is in flight, and now also serves as the persistent shell
// that holds onscreen until the user taps COMPLETE on the assessment
// results.
//
// Public API:
//   runScanAnimation(photoUrls, kind?) -> { promise, cancel }
//     photoUrls: array of up to 4 photo URLs in slot order
//       For kind='main' (default):   [front, back, pq, spine]
//       For kind='corner':           [corner-tl, corner-tr, corner-bl, corner-br]
//     Falsy entries are skipped.
//     promise: resolves when the scan-photo sequence completes. The shell
//       REMAINS ONSCREEN after this resolves — it does NOT auto-dismiss.
//       Caller is responsible for calling RobograderScan.dismiss() when
//       the user taps COMPLETE on the results panel.
//     cancel(): aborts the in-flight scan AND tears down the shell.
//       Use this only for hard cancellation (modal exit, errors that
//       should kill the whole flow). Normal flow uses dismiss() at the
//       end instead.
//
//   slideTrackerIntoCavity(html) -> {element}
//     Renders `html` inside the cavity area as an overlay that slides in
//     from the left. Replaces the laser-scan animation visuals. Used to
//     show the 6-step progress tracker while the API call is in flight
//     and after it returns. Returns a reference to the inserted element
//     so the caller can update its contents (e.g. mark steps green).
//
//   slideResultsIntoPanel(html) -> {element}
//     Renders `html` inside the brushed-steel results panel at the bottom
//     of the chest image. Used to show score badges, PQ pill, and the
//     COMPLETE button after assessment completes. Slides up from below.
//
//   dismiss() -> void
//     Tears down the entire shell. Called when the user taps COMPLETE
//     and the assessment has been saved.
//
// Asset dependency: assets/Robograder_Scan_Frame.png (the new tall version,
// 577×1830, with chest face on top and brushed-steel results panel on
// bottom). Cavity coordinates are computed as % of the image.

(function() {
  'use strict';

  // ── Diagnostic logger (S13 v14) ─────────────────────────────────────
  // On-screen debug overlay so we can see what the runtime is actually
  // doing during the assessment animation. Independent of console logs
  // because we can't open DevTools on the phone. Pinned to top-right of
  // viewport, semi-transparent, scrolls if needed.
  //
  // Toggle with window.RobograderScan.setDebug(true|false).
  // S13 v16: defaulted OFF for production. Flip to true to re-enable
  // when debugging the modal flow. The debug code stays in place so
  // we can turn it back on without re-instrumenting everything.
  // S13 v22 (May 13): debug OFF for production. v21 testing identified
  // the refinement pass in assess.js as the source of the long pause
  // between scan-complete and step buttons cycling green. With that
  // pass disabled, the freeze should be gone. Re-enable via
  // window.RobograderScan.setDebug(true) in console if anything else
  // needs diagnosis.
  let _debugEnabled = false;
  let _debugStartTime = 0;
  let _debugPanel = null;

  function debugInit() {
    if (!_debugEnabled) return;
    if (_debugPanel && _debugPanel.parentNode) _debugPanel.remove();
    _debugStartTime = performance.now();
    _debugPanel = document.createElement('div');
    _debugPanel.id = 'rg-debug-panel';
    _debugPanel.style.cssText = 'position:fixed;top:env(safe-area-inset-top,0);right:0;width:240px;max-height:50vh;overflow-y:auto;background:rgba(0,0,0,0.85);color:#0f0;font-family:monospace;font-size:9px;line-height:1.3;padding:6px 8px;z-index:9999;pointer-events:none;border-bottom-left-radius:6px;';
    document.body.appendChild(_debugPanel);
    debugLog('=== DEBUG START ===');
  }

  function debugLog(msg) {
    if (!_debugEnabled || !_debugPanel) return;
    const t = ((performance.now() - _debugStartTime) / 1000).toFixed(2);
    const line = document.createElement('div');
    line.textContent = `[+${t}s] ${msg}`;
    _debugPanel.appendChild(line);
    _debugPanel.scrollTop = _debugPanel.scrollHeight;
  }

  // Inspect an element's computed transform — useful for confirming
  // whether a slide-in animation is firing or stuck. Returns the
  // matrix value as a string or 'none'.
  function debugTransform(el) {
    if (!el) return 'null';
    try {
      const t = window.getComputedStyle(el).transform;
      return t || 'none';
    } catch (e) {
      return 'err:' + e.message;
    }
  }

  // S17 JUMP DIAGNOSTIC: snapshot every viewport metric that could account
  // for the ~50px scan/splash jump. Logged across the mount so we can see
  // WHICH number shifts. innerHeight vs visualViewport.height diverging =
  // browser-chrome/safe-area reflow; visualViewport.offsetTop != 0 = the
  // page is scrolled/pinch-shifted under the fixed stage; the safe-area
  // inset values show whether the Dynamic Island change is the trigger.
  function debugViewport(label) {
    if (!_debugEnabled) return;
    try {
      const vv = window.visualViewport;
      const cs = getComputedStyle(document.documentElement);
      const sat = cs.getPropertyValue('--sat') ||
        (getComputedStyle(document.body).getPropertyValue('padding-top'));
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:0;height:env(safe-area-inset-top,0);width:0;';
      document.body.appendChild(probe);
      const insetTop = probe.getBoundingClientRect().height;
      probe.style.cssText = 'position:fixed;bottom:0;height:env(safe-area-inset-bottom,0);width:0;';
      const insetBot = probe.getBoundingClientRect().height;
      probe.remove();
      debugLog(`${label}: innerH=${window.innerHeight} vvH=${vv?Math.round(vv.height):'?'} vvTop=${vv?Math.round(vv.offsetTop):'?'} vvScale=${vv?vv.scale.toFixed(2):'?'} scrollY=${Math.round(window.scrollY)} saTop=${Math.round(insetTop)} saBot=${Math.round(insetBot)}`);
    } catch (e) { debugLog(`${label}: vp err ${e.message}`); }
  }

  function debugCleanup() {
    // Leave the debug panel onscreen even after dismiss so the user can
    // screenshot it. They'll see it disappear when they navigate away.
    // (Or we can remove it explicitly via setDebug(false).)
  }

  function setDebug(enabled) {
    _debugEnabled = !!enabled;
    if (!_debugEnabled && _debugPanel && _debugPanel.parentNode) {
      _debugPanel.remove();
      _debugPanel = null;
    }
  }


  // ── Slot definitions ────────────────────────────────────────────────
  // Index in the photoUrls array MUST match the slot order from the
  // image upload UI: front=0, back=1, interior=2, raking/spine=3.
  // Scan direction is assigned by playback position in runSequence
  // (1st down, 2nd up, 3rd down, 4th up) — photocopier-style alternation.
  // rotate: true on the spine slot triggers the 90° vertical rotation of
  // the captured spine photo so its long dimension fills the cavity height.
  const SLOTS_MAIN = [
    { idx: 0, slotName: 'front',    rotate: false },
    { idx: 1, slotName: 'back',     rotate: false },
    { idx: 2, slotName: 'pq',       rotate: false },
    { idx: 3, slotName: 'spine',    rotate: true  },
  ];
  // Cards: 4 slots, none rotated (slot 3 is a macro, not a spine).
  const SLOTS_CARD = [
    { idx: 0, slotName: 'card-0', rotate: false },
    { idx: 1, slotName: 'card-1', rotate: false },
    { idx: 2, slotName: 'card-2', rotate: false },
    { idx: 3, slotName: 'card-3', rotate: false },
  ];
  // S20 (#40): Deep now scans 6 images — the 4 corner macros PLUS the 2 interior
  // covers (moved here from Full in #36). The caller passes them as
  // [tl, tr, bl, br, interiorFront, interiorBack]. Slabbed books send only the
  // 4 corners (no interior); the two cover slots are simply absent then, and the
  // presence filter in runScanAnimation skips them — so this 6-slot table works
  // for both raw (6) and slabbed (4) Deep runs. Corners scan un-rotated;
  // interior covers are landscape spreads shown in natural reading orientation.
  const SLOTS_CORNER = [
    { idx: 0, slotName: 'corner-tl', rotate: false },
    { idx: 1, slotName: 'corner-tr', rotate: false },
    { idx: 3, slotName: 'corner-br', rotate: false },
    { idx: 2, slotName: 'corner-bl', rotate: false },
    { idx: 4, slotName: 'interior-cover-front', rotate: false },
    { idx: 5, slotName: 'interior-cover-back',  rotate: false },
  ];
  // S20 (#40): Full Assessment scans its 6 interior/structure images (the 2
  // interior covers moved to Deep in #36). Order matches the client's FULL_SLOTS
  // storage order. All 6 are wide 5:1 strips, so each rotates CW to display as a
  // tall strip filling the portrait scan cavity.
  // S23: scan order matches Detail/Edit display: Ext Top Staple, Ext Bottom
  // Staple, Int Staples, Top Pages, Outer Edge, Bottom Pages. idx still points
  // at the STORAGE slot (0=top,1=outer,2=bottom,3=extTop,4=extBottom,5=interior).
  // Edges are captured landscape (rotate CW to fill the tall cavity); the
  // interior staple is captured PORTRAIT, so it displays upright without rotation.
  const SLOTS_FULL = [
    { idx: 3, slotName: 'full-3', rotate: true  },  // Ext Top Staple
    { idx: 4, slotName: 'full-4', rotate: true  },  // Ext Bottom Staple
    { idx: 5, slotName: 'full-5', rotate: false },  // Int Staples (portrait capture -> upright)
    { idx: 0, slotName: 'full-0', rotate: true  },  // Top Pages
    // v6.35: CCW, not CW. The Outer Edge is shot from the opposite side of the
    // book to the other edge strips, so rotating it the same way as them put it
    // on screen upside down relative to the rest of the sweep. rotate-CCW is
    // exactly 180 degrees from rotate-CW and shares .rotated's sizing, so
    // nothing else about the slot changes.
    { idx: 1, slotName: 'full-1', rotate: true, rotateCCW: true },  // Outer Edge
    { idx: 2, slotName: 'full-2', rotate: true  },  // Bottom Pages
  ];

  // v7.52: the NEW Full (index.html FULL_SLOTS). Two landscape spine halves, then the four
  // back corners, captured portrait.
  const SLOTS_FULL2 = [
    { idx: 0, slotName: 'full-0', rotate: true  },  // Upper Spine
    { idx: 1, slotName: 'full-1', rotate: true  },  // Lower Spine
    { idx: 2, slotName: 'full-2', rotate: false },  // Back Top Left
    { idx: 3, slotName: 'full-3', rotate: false },  // Back Top Right
    { idx: 4, slotName: 'full-4', rotate: false },  // Back Bottom Left
    { idx: 5, slotName: 'full-5', rotate: false },  // Back Bottom Right
  ];

  // S22: BATCH scans all 10 images in ONE continuous sweep at Deep speed —
  // 4 main + 4 corner macros + 2 interior covers. It is NOT ten separate
  // assessment animations (that was the v2 mistake); it is one pass over every
  // photo the batch will grade, while the five workers run behind it.
  // Caller passes [front, back, pq, spine, tl, tr, bl, br, icFront, icBack].
  const SLOTS_BATCH = [
    { idx: 0, slotName: 'front',    rotate: false },
    { idx: 1, slotName: 'back',     rotate: false },
    { idx: 2, slotName: 'pq',       rotate: false },
    { idx: 3, slotName: 'spine',    rotate: true  },
    { idx: 4, slotName: 'corner-tl', rotate: false },
    { idx: 5, slotName: 'corner-tr', rotate: false },
    { idx: 7, slotName: 'corner-br', rotate: false },
    { idx: 6, slotName: 'corner-bl', rotate: false },
    { idx: 8, slotName: 'interior-cover-front', rotate: false },
    { idx: 9, slotName: 'interior-cover-back',  rotate: false },
  ];

  // S22: the UV Check scans 2 images (UV Front, UV Back) — the two that always
  // needed a blacklight. Was 8 under the old Restoration Check; the other six
  // were ordinary-light shots, now covered by Main/Deep/Full for free.
  const SLOTS_RESTORATION = [
    { idx: 0, slotName: 'resto-0', rotate: false },
    { idx: 1, slotName: 'resto-1', rotate: false },
  ];

  // ── Region coordinates (% of chest image) ───────────────────────────
  // Measured from the 577×1835 Robograder_Scan_Frame.webp (S16 update:
  // 5px taller than original 1830, coin slot area added at the bottom).
  // numbers are the source of truth for where the cavity (laser-scan
  // display, step tracker) and the results panel (score badges, PQ
  // pill, COMPLETE button) appear on the shell.
  //
  // Cavity window — the metal-framed dark rectangle in the middle of
  // the chest. Holds the laser-scan animation, then the step tracker.
  //   x: 20.8% to 86.7%  (width 65.9%, centered at 53.75%)
  //   y: 38.25% to 75.41% (height 37.16%)
  //
  // Results panel — the brushed-steel area at the bottom of the chest.
  // Holds score badges, PQ pill, and the COMPLETE button.
  //   x: 0% to 100%       (full image width)
  //   y: 86.34% to 100%   (height 13.66%)
  const CAVITY = {
    leftPct:   20.8,
    topPct:    38.25,
    widthPct:  65.9,
    heightPct: 37.16,
  };
  const RESULTS = {
    // S13 v16: brushed-steel band stretched upward by 85px in the chest
    // art (now spans y=1495 to y=1830 in chest image coords). Total
    // panel is now 335px tall (was 250). Gives content room without
    // crowding the COMPLETE button.
    leftPct:   0,
    topPct:    81.69,    // 1495/1830
    widthPct:  100,
    heightPct: 18.31,    // 335/1830
  };
  // S13 v10: Overlay panel — the Progress_Overlay.png artwork
  // S13 v16: shortened from 755px to 747px tall (Matt's update). Top-
  // left position unchanged at chest-image (X=46, Y=684); buttons inside
  // the overlay are at the same percentage positions.
  const OVERLAY = {
    leftPct:   46 / 577 * 100,    //  7.97%
    topPct:    684 / 1830 * 100,  // 37.38%
    widthPct:  474 / 577 * 100,   // 82.15%
    heightPct: 747 / 1830 * 100,  // 40.82%
  };

  // ── Timing (ms) ─────────────────────────────────────────────────────
  // S13 v18: full retiming for the persistent-results-panel architecture.
  //   0:00 → tap Assess Grade.
  //   0:00.2 → chest cavity AND results panel begin sliding up together
  //            (2000ms ease-in-out).
  //   0:02.2 → chest landed. Coin drop begins (1500ms: fade 0.5s, hold 0.5s,
  //            drop+rotate 0.5s into the coin slot).
  //   0:03.7 → coin gone. Photo 1 slides in.
  const CHEST_SLIDE_DELAY  = 200;
  const CHEST_SLIDE_TIME   = 2000;
  const COIN_DROP_TIME     = 1500;  // S16: coin fade + hold + drop into slot
  const POST_CHEST_PAUSE   = COIN_DROP_TIME;
  const DISPLAY_FADE_DELAY = 100;
  const SLIDE_DURATION     = 500;
  const SCAN_DURATION      = 2000;  // S16: was 2500 (and 3000 before). 2.0s per scan (main/corner).
  // S16: Full Assessment scans 8 images, so it runs each scan at half the main
  // duration (1.0s). _scanDurationMs is set per-run by runScanAnimation based on
  // `kind` and applied as an inline animation-duration so it overrides the CSS
  // keyframe duration (which stays 2.0s for the main/corner default).
  let _scanDurationMs = SCAN_DURATION;
  let _lastKind = null;          // S24: which sequence is running; Batch keeps its panel
  // Per-run first-photo delay (batch waits out a 3-coin drop). Set in runScanAnimation.
  let _firstPhotoDelayMs = null;
  // CSS @keyframes durations below changed in lockstep.
  const PAUSE_AFTER_SCAN   = 0;
  const FIRST_PHOTO_DELAY  = CHEST_SLIDE_DELAY + CHEST_SLIDE_TIME + POST_CHEST_PAUSE;
  const TRACKER_SLIDE_TIME = 2000;
  const RESULTS_SLIDE_TIME = 2000;  // Results panel slides up with the chest, same duration
  const OVERLAY_SLIDE_TIME = 2000;  // Progress overlay slides in from the right
  const BASIC_OVERLAY_SLIDE_TIME = 1000;  // Basic's faster slide (Matt, 2026-12-14)

  // ── CSS injection ───────────────────────────────────────────────────
  // Self-contained .rg-scan-* prefix avoids any class collision.
  //
  // S13 v11: shell sizing changed from height-fit to width-fit anchored
  // to the bottom of the viewport. Earlier height-fit math (height:
  // 100vh; width: 100vh * 0.3153) made the chest only ~63% of viewport
  // width on iPhone — the cavity ended up tiny and the photo scan looked
  // like a thumbnail in the middle of the screen. The chest's aspect
  // ratio (0.315) is much narrower than a phone viewport (~0.46), so
  // ANY full-image fit would either letterbox horizontally or extend
  // vertically beyond the viewport.
  //
  // Width-fit + bottom-anchor is the right trade-off: the chest fills
  // the viewport horizontally (cavity + results panel render at full
  // useful size), and the head/face extends offscreen above. The user
  // doesn't need to see the head during assessment — what matters is
  // the cavity (laser scan + overlay) and the brushed-steel results
  // panel, both of which now occupy the visible viewport area.
  const STYLES = `
    .rg-scan-stage {
      position: fixed;
      /* S17 (FINAL): anchor at top:0 with an explicit dvh height instead of
         inset:0. inset:0 re-fits the stage to whatever innerHeight becomes,
         and innerHeight SHRINKS 49px (saTop) during mount when the URL bar /
         safe-area band collapses — that mid-animation re-fit is the jump.
         100dvh is the dynamic viewport height: it already accounts for the
         collapsed-chrome state, so the stage height is stable across the
         shrink and the shell's slide-up keyframe no longer lurches. Fall back
         to 100vh for engines without dvh. */
      top: 0;
      left: 0;
      right: 0;
      height: 100vh;
      height: 100dvh;
      /* S16: Match app max-width on desktop — scan should not exceed the content column */
      max-width: 480px;
      margin: 0 auto;
      /* TRANSPARENT — do not change this back to an opaque color.
         History: S13 v18 deliberately made this transparent so the chest
         rises up OVER the live Edit view instead of hard-cutting to
         black. This took multiple sessions to get right and is the
         intended look. An S14 change briefly set this to #0a0d07 to kill
         a "sliver of Edit view visible / scrollable behind the overlay"
         bug — that was the wrong fix and it reverted the see-through
         rise. The CORRECT fix for the sliver/scroll bug is the body
         scroll lock (lockBodyScroll/unlockBodyScroll, added the same
         session): it freezes the page behind the overlay so nothing
         scrolls and the visible Edit view is static during the ~2s chest
         slide-up. Transparency + scroll lock together = the desired
         behavior. If a sliver bug ever recurs, fix the scroll lock, NOT
         this background. */
      background: transparent;
      overflow: hidden;
      z-index: 8500;
    }
    .rg-scan-shell {
      position: absolute;
      left: 50%;
      /* NOTE: the shell must stay TRANSPARENT. The chest art is a transparent
         WebP whose surrounding areas intentionally show the live Edit view
         through them (the "see-through rise"). An earlier S17 fallback set a
         solid background here (#8a8d91) to cover a rare chest-art load failure
         — but that filled the transparent areas with grey on EVERY assessment,
         destroying the intended look. The correct handling for a failed chest
         load is the per-image onerror retry (see chest.onerror below), NOT an
         opaque shell. Do not add a background color here. */
      width: 100%;
      aspect-ratio: 577 / 1835;
      /* Anchor to bottom of viewport. */
      bottom: 0;
      /* S13 v13: switched slide-up from animating bottom to transform
         translateY(). Animating bottom triggers a layout recalculation
         on every frame on iOS Safari, which caused the chest to "pop"
         halfway through the slide instead of moving smoothly. Transform
         is GPU-composited and animates buttery-smooth. The shell starts
         translated DOWN by 100% (so it's positioned a full chest-height
         below its anchor, offscreen below the viewport) and animates to
         translateY(0) which puts it at the anchored bottom. The X
         translation (-50%) for centering must stay in the transform
         throughout — combine into a single transform. */
      transform: translate(-50%, 100%);
      /* S13 v18: ease-in-out so the chest doesn't pop into motion. The
         old ease-out (cubic-bezier 0.22, 1, 0.36, 1) was near-linear at
         the start, so frame 3 of the user's test recording showed the
         chest appearing well up the screen rather than emerging
         gradually from the bottom. ease-in-out gives a smooth on-ramp.
         Duration extended to 2000ms to match storyboard timing. */
      animation: rgShellSlideUp 2000ms cubic-bezier(0.65, 0, 0.35, 1) 0.2s forwards;
      pointer-events: none;
    }
    @keyframes rgShellSlideUp {
      from { transform: translate(-50%, 100%); }
      to   { transform: translate(-50%, 0);    }
    }

    /* ANDROID (S21): the fixed-aspect (577:1835) shell is bottom-anchored, so on
       Android — where usable height (100dvh minus system bars) is shorter — the
       machine TOP clips above the viewport while empty room is left at the bottom.
       Nudge the whole shell DOWN so the machine top comes into view; it also lowers
       the slide-up start, which is fine. The value is a % of the shell's own height,
       so it scales per device. Android only (class added at mount); iOS + PWA use
       rgShellSlideUp unchanged. Tune the single --rg-android-scan-nudge value below
       after on-device testing on the Samsung. */
    /* S21: Android only swaps the KEYFRAME (rgShellSlideUpAndroid ends at the nudge
       instead of 0). The resting transform stays the base translate(-50%,100%) offscreen
       — do NOT set a resting transform here, or the shell paints its final position for
       one frame during the 0.2s delay (the flicker). The forwards fill-mode holds the keyframe
       end (the nudge) after the slide, so it is preserved without a resting override. */
    .rg-scan-stage.rg-android .rg-scan-shell {
      animation-name: rgShellSlideUpAndroid;
    }
    @keyframes rgShellSlideUpAndroid {
      from { transform: translate(-50%, 100%); }
      to   { transform: translate(-50%, var(--rg-android-scan-nudge, 2.25%)); }
    }

    /* The chest image itself fills the shell. */
    .rg-scan-chest {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
    }

    /* Cavity display — where photos slide and lasers scan. Positioned
       as % of the shell so it stays aligned regardless of viewport size.
       During the scan animation, this is where photos appear. After the
       scan completes (and the API has returned), the step tracker slides
       in from the left and covers this area. */
    .rg-scan-display {
      position: absolute;
      left:   ${CAVITY.leftPct}%;
      top:    ${CAVITY.topPct}%;
      width:  ${CAVITY.widthPct}%;
      height: ${CAVITY.heightPct}%;
      overflow: hidden;
      opacity: 0;
      /* S13 v18: chest slide is now 2000ms starting at 200ms, so it
         lands at 2200ms. Display fades in just after that. */
      animation: rgScanFadeIn 0.3s ease-out 2.3s forwards;
      pointer-events: none;
    }
    @keyframes rgScanFadeIn { to { opacity: 1; } }

    /* S13 v21: slit-to-slit clipping container. Positioned at the
       exact slit coordinates within the cavity (left:2.6% width:83.4%),
       full height of the cavity. overflow:hidden clips photos at the
       slit boundaries so they truly "disappear into the slit" rather
       than continuing visible past it. Lasers stay direct children of
       display (they need to extend wider than the slits). */
    .rg-scan-slot-wrap {
      position: absolute;
      left:   2.6%;
      top:    20.6%;
      width:  83.4%;
      height: 67.3%;
      overflow: hidden;
      pointer-events: none;
    }

    .rg-scan-photo {
      position: absolute;
      /* S13 v21: photo now fills 100% of its slot-wrap (which is itself
         positioned at the slit coords). The photo enters from the left
         slit at translateX(-100%) — its right edge AT the wrap's left
         edge (= left slit). At translateX(0) it fills the wrap. At
         translateX(+100%) its left edge is AT the wrap's right edge
         (= right slit) — fully outside the wrap and clipped to invisible.
         The math is now clean because the wrap's boundaries ARE the
         slits.

         OLD attempt (v18-v20): photo was positioned directly in the
         display with the same slit-coord left/width values. The display
         clipped at its own edges (cavity boundaries) which extended
         past the slits, so photo visuals leaked into the 14% strip
         between the right slit and the cavity edge. Fixed by adding
         the slot-wrap. */
      left:   0;
      top:    0;
      width:  100%;
      height: 100%;
      background-size: contain;
      background-position: center;
      background-repeat: no-repeat;
      transform: translateX(-100%);
      transition: transform 500ms cubic-bezier(0.65, 0, 0.35, 1);
    }
    .rg-scan-photo.is-spine {
      /* S16: Rotated images are visually wider; start further left */
      transform: translateX(-132%);
    }
    .rg-scan-photo.is-spine.reset {
      transition: none !important;
      transform: translateX(-132%) !important;
    }
    .rg-scan-photo.in-view  { transform: translateX(0);    }
    .rg-scan-photo.out-view { transform: translateX(100%); }
    .rg-scan-photo.reset    {
      transition: none !important;
      transform: translateX(-100%) !important;
    }
    /* v5.30: the END-OF-SCAN reveal. The cover must ALREADY be in place when the
       progress modal slides away — no movement of its own. The "in-view" class
       animates from translateX(-100%), which made the cover slide in underneath
       the departing modal; this puts it there instantly instead.
       NOTE: this whole CSS block is a JS TEMPLATE LITERAL. Never use a backtick
       here, not even to quote a class name in a comment — it terminates the
       literal, the rest of the CSS becomes executable expressions, and the module
       throws at LOAD time while still passing "node --check". That is exactly how
       5.29 shipped with scan-animation.js dead. */
    .rg-scan-photo.reveal-now {
      transition: none !important;
      transform: translateX(0) !important;
    }

    /* Spine photo rotation — captured spine photos are landscape (the
       spine runs along the long edge of the captured image). To display
       it as a vertical strip reading top-to-bottom, we rotate.
       S13 v18: switched from -90deg (CCW) to +90deg (CW) because the
       previous orientation showed the spine upside-down in real device
       testing (the dust-flap side of comics is at the top after rotation,
       not bottom). The art-side of the spine should be at the top of
       the displayed photo, which means a +90 (clockwise) rotation. */
    .rg-scan-photo.is-spine {
      background-image: none !important;
    }
    .rg-scan-photo-img {
      position: absolute;
      top: 50%;
      left: 50%;
      width:  100%;
      height: 100%;
      object-fit: contain;
      object-position: center;
      transform: translate(-50%, -50%);
    }
    .rg-scan-photo-img.rotated {
      /* S14 May 22: Fix rotated spine being too small.
         Problem: prior rule (width:100% height:100% + rotate(90deg))
         left the bounding box at container dimensions, then object-fit
         contained the LANDSCAPE spine image inside that box leaving
         most of the box empty above/below the strip. After rotation,
         the strip floated as a small vertical sliver instead of
         spanning the container.
         Fix: explicit pre-rotation dimensions. We want post-rotation
         vertical span to equal the container's height. Pre-rotation
         that means the element's HORIZONTAL axis (its width) should
         equal the container's height. Using height:100% as the
         container-height-derived value, then setting width to match
         via JS at runtime would be ideal, but for a pure CSS fix we
         can use the parent's height via absolute inset positioning:
         setting top:0 bottom:0 means the element's NATURAL height is
         the parent's full height; we then swap that into width via
         a 1:1 aspect ratio. After rotation the spine's content fills
         the height via object-fit:contain working against the square
         pre-rotation box. Tradeoff: the rotated spine occupies a
         container-height × container-height square area, which on
         a square container is correct; on a non-square container the
         rotated spine will be capped by the smaller dimension. */
      top: 50%;
      left: 50%;
      width: auto;
      height: 100%;
      aspect-ratio: 1 / 1;
      object-fit: contain;
      transform: translate(-50%, -50%) rotate(90deg);
    }
    .rg-scan-photo-img.rotated-ccw {
      top: 50%;
      left: 50%;
      width: auto;
      height: 100%;
      aspect-ratio: 1 / 1;
      object-fit: contain;
      transform: translate(-50%, -50%) rotate(-90deg);
    }

    .rg-scan-laser {
      position: absolute;
      pointer-events: none;
      opacity: 0;
      z-index: 11;
    }
    .rg-scan-laser.active { opacity: 1; }
    .rg-scan-laser.horizontal {
      /* S13 v18: laser horizontal extent now matches the slit-to-slit
         distance (same as photo width) so the beam appears to emit
         from one slit and reach the other. */
      left: 2.6%;
      width: 83.4%;
      height: 4px;
      background: linear-gradient(to right,
        rgba(83, 179, 230, 0)   0%,
        rgba(83, 179, 230, 0.6) 15%,
        rgba(255, 255, 255, 1)  50%,
        rgba(83, 179, 230, 0.6) 85%,
        rgba(83, 179, 230, 0)   100%);
      box-shadow:
        0 0 8px  rgba(83, 179, 230, 0.9),
        0 0 16px rgba(83, 179, 230, 0.7),
        0 0 32px rgba(83, 179, 230, 0.4);
    }
    .rg-scan-laser.vertical {
      /* S13 v18: vertical-scan extent matches slit Y range. */
      top:    20.6%;
      height: 67.3%;
      width: 4px;
      background: linear-gradient(to bottom,
        rgba(83, 179, 230, 0)   0%,
        rgba(83, 179, 230, 0.6) 15%,
        rgba(255, 255, 255, 1)  50%,
        rgba(83, 179, 230, 0.6) 85%,
        rgba(83, 179, 230, 0)   100%);
      box-shadow:
        0 0 8px  rgba(83, 179, 230, 0.9),
        0 0 16px rgba(83, 179, 230, 0.7),
        0 0 32px rgba(83, 179, 230, 0.4);
    }
    @keyframes rgScanFlicker {
      0% {
        box-shadow:
          0 0 8px  rgba(83, 179, 230, 0.9),
          0 0 16px rgba(83, 179, 230, 0.7),
          0 0 32px rgba(83, 179, 230, 0.4);
        filter: brightness(1);
      }
      100% {
        box-shadow:
          0 0 12px rgba(150, 210, 240, 1),
          0 0 24px rgba(83, 179, 230, 0.95),
          0 0 48px rgba(83, 179, 230, 0.6);
        filter: brightness(1.3);
      }
    }
    /* S13 v18: scan range = slit Y range (20.6% to 87.9% of cavity).
       Vertical scans (down/up) for the laser bar's top position.
       Scan duration 2500ms matches storyboard (S15 May 29: was 3000ms). */
    @keyframes rgScanDown  { from { top: 20.6%; } to { top: 87.9%;  } }
    @keyframes rgScanUp    { from { top: 87.9%; } to { top: 20.6%;  } }
    @keyframes rgScanRight { from { left: 2.6%; } to { left: 86.0%; } }
    @keyframes rgScanLeft  { from { left: 86.0%;} to { left: 2.6%;  } }
    .rg-scan-laser.scan-down  { animation: rgScanDown  2.0s cubic-bezier(0.42, 0, 0.58, 1) forwards, rgScanFlicker 0.15s infinite alternate; }
    .rg-scan-laser.scan-up    { animation: rgScanUp    2.0s cubic-bezier(0.42, 0, 0.58, 1) forwards, rgScanFlicker 0.15s infinite alternate; }
    .rg-scan-laser.scan-right { animation: rgScanRight 2.0s cubic-bezier(0.42, 0, 0.58, 1) forwards, rgScanFlicker 0.15s infinite alternate; }
    .rg-scan-laser.scan-left  { animation: rgScanLeft  2.0s cubic-bezier(0.42, 0, 0.58, 1) forwards, rgScanFlicker 0.15s infinite alternate; }

    /* S16: Coin drop animation — coin fades in, holds, drops into the slot
       with a 90° CCW rotation. The clip container cuts visibility at the
       coin slot Y-line (73.1% of the 577×1835 background). */
    .rg-coin-clip {
      position: absolute;
      top: 0; left: 0;
      width: 100%;
      height: 73.13%;   /* 1342 / 1835 — bottom of the coin slot */
      overflow: hidden;
      pointer-events: none;
      z-index: 10;
    }
    .rg-coin {
      position: absolute;
      width: 16.6%;      /* 96 / 577 */
      aspect-ratio: 1;
      left: 50%;
      top: 88.8%;        /* (1192) / 1342 — measured from Coin_Drop mockup */
      transform: translate(-50%, 0) rotate(0deg);
      opacity: 0;
      animation: rgCoinFadeIn 0.5s ease forwards,
                 rgCoinDrop 0.5s ease-in 1.0s forwards;
    }
    /* S22: the batch stack drives fade + drop from JS instead, so the single-coin
       keyframes must not also run on these. */
    .rg-coin.rg-coin-stacked {
      animation: none;
      transform: translate(-50%, 0);
      pointer-events: none;
    }
    @keyframes rgCoinFadeIn {
      from { opacity: 0; }
      to   { opacity: 1; }
    }
    @keyframes rgCoinDrop {
      from { transform: translate(-50%, 0) rotate(0deg); }
      to   { transform: translate(-50%, 250%) rotate(90deg); }
    }

    /* Step tracker overlay — slides into the cavity from the left after
       the laser-scan completes. Same coordinates as .rg-scan-display
       (it's a sibling that takes over the same physical region). */
    .rg-scan-tracker {
      position: absolute;
      left:   ${CAVITY.leftPct}%;
      top:    ${CAVITY.topPct}%;
      width:  ${CAVITY.widthPct}%;
      height: ${CAVITY.heightPct}%;
      overflow: hidden;
      transform: translateX(-110%);
      transition: transform ${TRACKER_SLIDE_TIME}ms cubic-bezier(0.22, 1, 0.36, 1);
      pointer-events: auto;
      z-index: 12;
    }
    .rg-scan-tracker.in-view {
      transform: translateX(0);
    }

    /* Results panel — sits in the brushed-steel area at the bottom of
       the chest. S13 v18: pre-rendered as part of buildDom so it slides
       up TOGETHER with the chest, eliminating the separate slide-in
       animation. The panel content is set via setResultsContent (which
       replaces innerHTML). On first render the content is placeholder
       score boxes + PQ pill + gray "ASSESSING" button; mountResults
       (in index.html) populates the real values and animates them. */
    .rg-scan-results {
      position: absolute;
      left:   ${RESULTS.leftPct}%;
      top:    ${RESULTS.topPct}%;
      width:  ${RESULTS.widthPct}%;
      height: ${RESULTS.heightPct}%;
      overflow: hidden;
      pointer-events: auto;
      z-index: 13;
    }

    /* Step boxes layer — siblings of the overlay, positioned at the same
       bounding box, but BEHIND the overlay (lower z-index). The overlay
       PNG has alpha-carved holes where the buttons should appear; the box
       PNGs (default/success/failure) live in this layer at the carved
       positions and show through those holes. Boxes are 100% opaque so
       the overlay's baked-in step text stays readable.
       Slides in from the left in lockstep with the overlay.
       S13 v15: added initial transform: translateX(-110%) so the boxes
       don't flash visible at their final position before the @keyframes
       animation starts. Without this, there was a one-frame gap between
       DOM append and class-add where the boxes rendered at translateX(0)
       briefly. */
    .rg-scan-boxes {
      position: absolute;
      left:   ${OVERLAY.leftPct}%;
      top:    ${OVERLAY.topPct}%;
      width:  ${OVERLAY.widthPct}%;
      height: ${OVERLAY.heightPct}%;
      overflow: visible;
      /* S13 v18: slides in from the right (translateX +110% → 0). */
      transform: translateX(110%);
      pointer-events: none;
      z-index: 13;
    }
    .rg-scan-boxes.slide-in {
      animation: rgOverlaySlideIn ${OVERLAY_SLIDE_TIME}ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }

    /* Overlay panel — the Progress_Overlay.png artwork. Sits ABOVE the
       boxes layer; carved-out alpha holes in the overlay artwork let the
       box PNGs show through. The overlay holds the step text (baked into
       the artwork), the green chest panel, screws, the 4×4 light grid,
       and the gauge. S13 v18: slides in from the right per storyboard. */
    .rg-scan-overlay {
      position: absolute;
      left:   ${OVERLAY.leftPct}%;
      top:    ${OVERLAY.topPct}%;
      width:  ${OVERLAY.widthPct}%;
      height: ${OVERLAY.heightPct}%;
      overflow: visible;
      transform: translateX(110%);
      pointer-events: auto;
      z-index: 14;
    }
    .rg-scan-overlay.slide-in {
      animation: rgOverlaySlideIn ${OVERLAY_SLIDE_TIME}ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    @keyframes rgOverlaySlideIn {
      from { transform: translateX(110%); }
      to   { transform: translateX(0);    }
    }

    /* S24 — THE REVEAL. At the end of a grading run the progress panel slides
       back out to the RIGHT, the same direction it came in from, uncovering the
       front-cover photo sitting in the cavity behind it. Matt watched this at
       the Baltimore booth: people track their own book into the chest, lose the
       thread during the progress panel, then get the grade with no picture
       attached to it. Showing the cover and the grade in the same frame is what
       closes the loop.
       Same easing and duration as the slide-in so it reads as one gesture
       reversing, not a second effect. */
    .rg-scan-overlay.slide-out,
    .rg-scan-boxes.slide-out {
      animation: rgOverlaySlideOut ${OVERLAY_SLIDE_TIME}ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    @keyframes rgOverlaySlideOut {
      from { transform: translateX(0);    }
      to   { transform: translateX(110%); }
    }

    /* S13 v18: cycling light grid (8 frames at 250ms each). Positioned
       inside the overlay at viewport-pixel X=57, Y=91 with size 160×160
       within the overlay's 474×755 bounding box.
         Left: 57/474 = 12.03%
         Top:  91/755 = 12.05%
         Width:  160/474 = 33.76%
         Height: 160/755 = 21.19%
       All 8 frames stacked at this position, opacity 0 until the active
       class is applied to one. The grid does NOT auto-start — it starts
       only when startGridCycle() is called (after overlay slide-in
       completes) and stops at mountResults time. */
    .rg-scan-grid {
      position: absolute;
      left:   12.03%;
      top:    12.05%;
      width:  33.76%;
      height: 21.19%;
      pointer-events: none;
      z-index: 1;
    }
    .rg-scan-grid img {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      opacity: 0;
    }
    .rg-scan-grid img.active {
      opacity: 1;
    }

    /* S13 v18: red needle. Single PNG, CSS-rotated via
       --rg-needle-rot. Pivot at bottom-center (transform-origin
       50% 100%). Pivot point in overlay coords: X=330, Y=206
       (lowered 16px from initial spec of Y=190 per user testing
       in frame 28). Wrap element extends UPWARD from pivot.
         pivot X: 330/474 = 69.62%
         pivot Y: 206/755 = 27.28%
         wrap width:  11/474 = 2.32%
         wrap height: 140/755 = 18.54%
       Off / score 0   → rotate(-48deg)
       Score 50        → rotate(0deg)
       Score 100       → rotate(+48deg)
       Default starting position: -48deg (off / pre-pulse). */
    .rg-scan-needle-wrap {
      position: absolute;
      left:   69.62%;
      top:    27.28%;
      width:  2.32%;
      height: 18.54%;
      transform: translate(-50%, -100%) rotate(var(--rg-needle-rot, -48deg));
      transform-origin: 50% 100%;
      /* S13 v19: removed CSS transition. The JS setInterval at 33ms
         (~30fps) drives the angle directly via --rg-needle-rot. The
         previous 200ms ease-out transition combined with 33ms JS
         updates was creating a backlog of 6+ overlapping transitions
         per cycle, choking the main thread enough that setTimeout
         callbacks for animateStepsFromDiagnostics were delayed by
         ~14s in v18 testing. The final-sweep class adds back a 2000ms
         transition for the single smooth sweep to the score-derived
         angle in Phase E. */
      pointer-events: none;
      z-index: 2;
    }
    .rg-scan-needle-wrap img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      object-position: bottom center;
      pointer-events: none;
    }
    .rg-scan-needle-wrap.final-sweep {
      transition: transform 2000ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    /* S16: On desktop (wider than mobile), also constrain height to viewport.
       On mobile, the shell is intentionally taller than viewport. */
    @media (min-width: 540px) {
      .rg-scan-shell {
        width: min(100%, calc(100vh * 577 / 1835));
      }
    }
    /* S18: iPad / tablet (touch) — the desktop rule above height-fits the whole
       robot to a small centered column, which looks tiny on an iPad. Give iPad
       the same IMMERSIVE width-fit the phone gets (head offscreen, cavity +
       results panel fill the view), scaled up to a 720px stage. Desktop (fine
       pointer) keeps the height-fit whole-robot treatment. 720 is a deliberate
       cap so a wide landscape iPad doesn't blow the chest up absurdly — adjust
       if it should fill more. */
    @media (min-width: 540px) and (pointer: coarse) {
      .rg-scan-stage { max-width: 720px; }
      .rg-scan-shell { width: 100%; }
    }
  `;

  let _stylesInjected = false;
  function injectStyles() {
    if (_stylesInjected) return;
    const style = document.createElement('style');
    style.id = 'rg-scan-animation-styles';
    style.textContent = STYLES;
    document.head.appendChild(style);
    _stylesInjected = true;
  }

  // ── DOM construction ────────────────────────────────────────────────
  function buildDom(activeSlots, kind) {
    const stage = document.createElement('div');
    stage.className = 'rg-scan-stage';
    stage.id = 'rg-scan-stage';
    // ANDROID (S21): tag the stage so the Android-only downward nudge applies
    // (see .rg-scan-stage.rg-android in STYLES). iOS/PWA never get this class.
    try { if (window.Capacitor && Capacitor.getPlatform && Capacitor.getPlatform() === 'android') stage.classList.add('rg-android'); } catch (e) {}

    const shell = document.createElement('div');
    shell.className = 'rg-scan-shell';
    shell.id = 'rg-scan-shell';

    const chest = document.createElement('img');
    chest.className = 'rg-scan-chest';
    // S14: sync decode + high priority so the chest bitmap is paint-ready
    // the instant the shell mounts. Combined with the sign-in preload's
    // decode() call, this stops the "overlay/chest pops in a few frames
    // late" bug — the CSS slide-up no longer races the image decode.
    chest.decoding = 'sync';
    try { chest.fetchPriority = 'high'; } catch (e) {}
    chest.setAttribute('fetchpriority', 'high');
    // S17: resilience. The chest art was observed to vanish on later
    // assessments in a long session (browser evicting the decoded bitmap
    // under memory pressure, or a re-mount racing the decode), leaving bare
    // progress bars on the page background. There was no onerror fallback.
    // On error, re-request once with a cache-busting query; if that also
    // fails, leave the shell's solid background (added in CSS) so the screen
    // degrades to a clean panel instead of broken art.
    chest._rgRetried = false;
    chest.onerror = function () {
      if (chest._rgRetried) return;
      chest._rgRetried = true;
      chest.src = 'assets/Robograder_Scan_Frame.webp?r=' + Date.now();
    };
    chest.src = 'assets/Robograder_Scan_Frame.webp';
    chest.alt = '';
    shell.appendChild(chest);

    const display = document.createElement('div');
    display.className = 'rg-scan-display';
    display.id = 'rg-scan-display';

    activeSlots.forEach(slot => {
      // S13 v21: wrap each photo in a slit-to-slit clipping container.
      // The .rg-scan-display fills the full cavity (so lasers can extend
      // beyond the slits as before), but the photos need to be clipped
      // at the slits — otherwise they slide past the visual slit-stripe
      // in the chest art and remain visible in the 14% strip between
      // the right slit and the cavity's right edge (which is what made
      // photos look like they were "disappearing too far to the right"
      // in v20 testing). The slot wrap is positioned at slit-to-slit
      // coordinates (cavity-X 2.6% to 86%), has overflow:hidden, and
      // contains the .rg-scan-photo. The photo now fills 100% of the
      // wrap (slit-to-slit width) and translates ±100% to enter/exit
      // through the slits — clean and self-clipping.
      const slotWrap = document.createElement('div');
      slotWrap.className = 'rg-scan-slot-wrap';

      const photo = document.createElement('div');
      photo.className = 'rg-scan-photo';
      photo.id = 'rg-scan-photo-' + slot.slotName;
      if (slot.rotate) {
        photo.classList.add('is-spine');
        const img = document.createElement('img');
        img.className = 'rg-scan-photo-img ' + (slot.rotateCCW ? 'rotated-ccw' : 'rotated');
        img.src = slot.url;
        img.alt = '';
        photo.appendChild(img);
      } else {
        photo.style.backgroundImage = `url('${escapeUrl(slot.url)}')`;
      }
      slotWrap.appendChild(photo);
      display.appendChild(slotWrap);
    });

    const laserH = document.createElement('div');
    laserH.className = 'rg-scan-laser horizontal';
    laserH.id = 'rg-scan-laser-h';
    display.appendChild(laserH);
    const laserV = document.createElement('div');
    laserV.className = 'rg-scan-laser vertical';
    laserV.id = 'rg-scan-laser-v';
    display.appendChild(laserV);

    shell.appendChild(display);

    // S13 v18: Results panel mounted as part of the initial DOM so it
    // slides up TOGETHER with the chest (it's a child of the shell,
    // which is what slides). Initial content is the placeholder layout
    // — three 0-value score boxes, "White" PQ pill, gray ASSESSING
    // button. mountResults (called from index.html when the API
    // returns) replaces innerHTML with the real values and animations.
    const results = document.createElement('div');
    results.className = 'rg-scan-results';
    results.id = 'rg-scan-results';
    results.innerHTML = buildResultsPlaceholder(kind);
    shell.appendChild(results);

    stage.appendChild(shell);
    document.body.appendChild(stage);
    return stage;
  }

  // S13 v18: Placeholder content for the results panel — shown from
  // the moment the chest starts sliding up. Three 0-value score boxes
  // (matching the same dimensions index.html's mountResults uses, +8px
  // per Matt's frame-37 feedback), a "White" PQ placeholder pill, and
  // a disabled gray "ASSESSING" button below. This is JUST the layout;
  // index.html's mountResults replaces this innerHTML at the end of
  // the animation with the real animated values, then transforms the
  // ASSESSING button into COMPLETE.
  function buildResultsPlaceholder(kind) {
    // v6.65: a caller may hand in its own placeholder. Post-Cleaning does, so
    // its BEFORE/AFTER layout is on screen from the first frame rather than the
    // standard RG | PG | Page Quality row being drawn and then swapped out at
    // the end. CONSUMED on read, so it can never leak into the next run.
    try {
      if (typeof window !== 'undefined' && window._cleanPanelHtml) {
        var _h = window._cleanPanelHtml;
        window._cleanPanelHtml = null;
        return _h;
      }
    } catch (e) {}
    if (kind === 'restoration') {
      // The UV Check does not produce a score — show an empty conclusion box
      // (styled like the final COLOR-TOUCH box) + ASSESSING button.
      return `
      <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:3% 5%;box-sizing:border-box;gap:14px;transform:translateY(-8px);">
        <div id="result-resto-conclusion" style="min-width:220px;min-height:48px;display:flex;align-items:center;justify-content:center;padding:12px 22px;border-radius:10px;border:2px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04)">
          <div style="font-size:16px;font-weight:800;letter-spacing:1.5px;text-align:center">&nbsp;</div>
        </div>
        <button id="assess-complete-btn" disabled
          style="align-self:center;width:auto;min-width:180px;max-width:260px;padding:0 24px;height:44px;background:#5a5a5a;color:#bbb;border:none;font-size:16px;font-weight:800;letter-spacing:2px;cursor:default;border-radius:8px;box-shadow:0 2px 6px rgba(0,0,0,0.4);">
          ASSESSING…
        </button>
      </div>`;
    }
    // S20: on a Deep/Full/Re-Assess run, the panel slides in showing the PREVIOUS
    // grade (set by _capturePrevAssessResult in index.html), then mountResults
    // animates it to the revised value. On a first assessment there's no prior
    // grade, so it shows 0 / 0.0 and animates up from zero as before.
    var _prev = (typeof window !== 'undefined' && window._prevAssessResult) || null;
    var _rgInit = _prev && _prev.rgV3 != null ? String(_prev.rgV3) : '0'; // S22: v3 grade, never the v1 0-100 score
    var _isCardScan = (typeof window !== 'undefined' && window._rgScanIsCard) || false;
    // Cards use a red PSA box (no decimals on whole grades); comics a blue GRADE box.
    var _gradeInit = _isCardScan
      ? (_prev && _prev.gradeText ? String(_prev.gradeText).replace(/\.0$/, '') : '0')
      : (_prev && _prev.gradeText ? _prev.gradeText : '0.0');
    var _gradeBg = _isCardScan ? '#b91c1c' : '#2a5a8a';
    // v6.41: PG, not CGC / PSA. This box holds OUR predicted grade. Labelling
    // it with a grading company's name states, on our own screen, that what we
    // are selling is their grade - which is exactly the claim the rest of the
    // app was scrubbed of. The number is on their SCALE; it is not their
    // grade, and the label now says so. Cards too: the same reasoning applies
    // to PSA and there is no reason to leave one of them standing.
    var _gradeLabel = 'PG';
    return `
      <div style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:3% 5%;box-sizing:border-box;gap:8px;transform:translateY(-8px);">
        <div style="display:flex;gap:12px;justify-content:center;align-items:center;">
          <div style="position:relative;width:64px;height:64px;border:1.5px solid #3a5010;background:#0f1a05;border-radius:8px;flex-shrink:0;box-shadow:0 2px 6px rgba(0,0,0,0.4)">
            <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-family:'League Spartan',sans-serif;transform:scaleX(0.7);font-size:38px;font-weight:800;color:#b8d820;line-height:1">${_rgInit}</div>
            <div style="position:absolute;bottom:4px;left:0;right:0;text-align:center;font-size:9px;color:#aaee30;opacity:0.75;letter-spacing:0.8px">RG</div>
          </div>
          <div style="position:relative;width:64px;height:64px;background:${_gradeBg};border-radius:8px;flex-shrink:0;box-shadow:0 2px 6px rgba(0,0,0,0.4)">
            <div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-family:'League Spartan',sans-serif;transform:scaleX(0.7);font-size:38px;font-weight:800;color:#e0f0ff;line-height:1">${_gradeInit}</div>
            <div style="position:absolute;bottom:4px;left:0;right:0;text-align:center;font-size:9px;color:#e0f0ff;opacity:0.75;letter-spacing:0.8px">${_gradeLabel}</div>
          </div>
        </div>
        <div id="result-pq" style="display:${_isCardScan ? 'none' : 'flex'};align-items:center;justify-content:center;min-height:22px;">
          <div style="background:#ffffff;color:#5a4e3a;padding:6px 14px;border-radius:8px;font-size:13px;font-weight:600;letter-spacing:0.03em;display:inline-block">Page Quality</div>
        </div>
        <button id="assess-complete-btn" disabled
          style="align-self:center;width:auto;min-width:180px;max-width:260px;padding:0 24px;height:44px;background:#5a5a5a;color:#bbb;border:none;font-size:16px;font-weight:800;letter-spacing:2px;cursor:default;border-radius:8px;box-shadow:0 2px 6px rgba(0,0,0,0.4);">
          ASSESSING…
        </button>
      </div>`;
  }

  function escapeUrl(url) {
    return String(url).replace(/'/g, "%27");
  }

  // ── Animation orchestration ────────────────────────────────────────
  function wait(ms, cancelToken) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        cancelToken._timers.delete(t);
        if (cancelToken.cancelled) reject(new Error('cancelled'));
        else resolve();
      }, ms);
      cancelToken._timers.add(t);
    });
  }

  async function scanPhoto(slot, scanDir, cancelToken) {
    if (cancelToken.cancelled) throw new Error('cancelled');
    debugLog(`scanPhoto start: ${slot.slotName} dir=${scanDir}`);
    const photoEl = document.getElementById('rg-scan-photo-' + slot.slotName);
    if (!photoEl) {
      debugLog(`  ⚠ photo element missing: ${slot.slotName}`);
      return;
    }

    const isVerticalScan = scanDir === 'down' || scanDir === 'up';
    const laser = document.getElementById(isVerticalScan ? 'rg-scan-laser-h' : 'rg-scan-laser-v');

    photoEl.classList.add('in-view');
    debugLog(`  ${slot.slotName}: in-view added, transform=${debugTransform(photoEl).substring(0,30)}`);
    await wait(SLIDE_DURATION, cancelToken);

    laser.classList.add('active', 'scan-' + scanDir);
    laser.style.animationDuration = _scanDurationMs + 'ms, 0.15s';
    await wait(_scanDurationMs, cancelToken);
    laser.classList.remove('scan-' + scanDir, 'active');
    laser.style.animationDuration = '';
    await wait(PAUSE_AFTER_SCAN, cancelToken);

    photoEl.classList.remove('in-view');
    photoEl.classList.add('out-view');
    debugLog(`  ${slot.slotName}: out-view added, transform=${debugTransform(photoEl).substring(0,30)}`);
    await wait(SLIDE_DURATION, cancelToken);

    photoEl.classList.remove('out-view');
    photoEl.classList.add('reset');
    photoEl.offsetHeight;  // force reflow
    requestAnimationFrame(() => {
      if (!cancelToken.cancelled) {
        photoEl.classList.remove('reset');
      }
    });
    debugLog(`  ${slot.slotName}: scan done`);
  }

  async function runSequence(activeSlots, cancelToken) {
    const _fpd = (_firstPhotoDelayMs != null) ? _firstPhotoDelayMs : FIRST_PHOTO_DELAY;
    debugLog(`runSequence start, waiting firstPhotoDelay=${_fpd}ms`);
    await wait(_fpd, cancelToken);
    debugLog('first photo delay elapsed, starting photo loop');
    for (let i = 0; i < activeSlots.length; i++) {
      if (cancelToken.cancelled) throw new Error('cancelled');
      const scanDir = (i % 2 === 0) ? 'down' : 'up';
      await scanPhoto(activeSlots[i], scanDir, cancelToken);
    }
    debugLog('runSequence done');
  }

  // ── Public lifecycle ────────────────────────────────────────────────
  // Held state for the active session.
  let _activeStage = null;
  let _activeCancelToken = null;
  // S14: saved scroll Y for the body-scroll-lock. Null when not locked.
  let _scrollLockY = null;

  function lockBodyScroll() {
    if (_scrollLockY !== null) return;  // already locked
    _scrollLockY = window.scrollY || window.pageYOffset || 0;
    // S17 (skip-to-top fix, June 13 — diagnostic-proven):
    // The on-device probe showed scrollY collapses 459 -> 0 the instant
    // overflow:hidden is set (the page becomes non-scrollable, so the browser
    // zeroes the offset). Because the scan stage is intentionally TRANSPARENT,
    // that collapse is VISIBLE as the Edit view skipping to top behind the
    // overlay — on BOTH PWA and iOS. Re-asserting scrollY via scrollTo() does
    // nothing while overflow is hidden (nothing to scroll).
    //
    // The correct lock that PRESERVES visual position is position:fixed with a
    // negative top equal to the scroll offset: the body shifts up by scrollY
    // and is pinned, so the content stays exactly where the user left it.
    //
    // IMPORTANT (corrects the old "FINAL" comment): the same probe showed the
    // 49px innerHeight shrink (the separate PWA-only JUMP bug) happens with the
    // overflow-only lock too — i.e. position:fixed is NOT what causes that
    // shrink. So using position:fixed here fixes the skip WITHOUT being
    // responsible for the jump. The jump remains a separate, open issue.
    const b = document.body;
    const html = document.documentElement;
    b.style.position = 'fixed';
    b.style.top = `-${_scrollLockY}px`;
    b.style.left = '0';
    b.style.right = '0';
    b.style.width = '100%';
    html.style.overflow = 'hidden';
    b.style.touchAction = 'none';
  }

  function unlockBodyScroll() {
    if (_scrollLockY === null) return;  // not locked
    const b = document.body;
    const html = document.documentElement;
    // Clear EVERYTHING lockBodyScroll set. The overflow lock now sets overflow
    // on BOTH html and body plus touchAction — all three must be cleared or
    // the page stays unscrollable until app restart (the leak bug).
    b.style.overflow = '';
    html.style.overflow = '';
    b.style.touchAction = '';
    // Legacy clears (harmless if already empty) in case an older lock path set
    // position:fixed offsets on body.
    b.style.position = '';
    b.style.top = '';
    b.style.left = '';
    b.style.right = '';
    b.style.width = '';
    // Restore the exact pre-lock scroll position.
    window.scrollTo(0, _scrollLockY);
    _scrollLockY = null;
  }

  function teardown() {
    // S13 v18: stop animation timers BEFORE removing DOM so they don't
    // run against a torn-down tree.
    stopGridCycle();
    stopNeedlePulse();
    if (_activeStage && _activeStage.parentNode) {
      _activeStage.parentNode.removeChild(_activeStage);
    }
    // S14: always release the scroll lock on teardown, even if the stage
    // was already gone — defends against the lock leaking and freezing
    // the whole app's scroll (which is exactly the "broken until restart"
    // class of bug we're fixing).
    unlockBodyScroll();
    _activeStage = null;
    _activeCancelToken = null;
  }

  function dismiss() {
    debugLog('dismiss called');
    teardown();
  }

  // Slide a step-tracker overlay into the cavity from the left. Replaces
  // (visually) the laser-scan display, which fades out as the tracker
  // covers it. Returns the element so the caller can update its contents.
  function slideTrackerIntoCavity(html) {
    if (!_activeStage) return null;
    const shell = _activeStage.querySelector('.rg-scan-shell');
    if (!shell) return null;

    // Remove any existing tracker (safety; this should be called once)
    const existing = shell.querySelector('.rg-scan-tracker');
    if (existing) existing.remove();

    const tracker = document.createElement('div');
    tracker.className = 'rg-scan-tracker';
    tracker.id = 'rg-scan-tracker';
    tracker.innerHTML = html;
    shell.appendChild(tracker);

    // Force reflow so the initial off-screen transform is applied before
    // we add the in-view class (which triggers the slide-in transition).
    tracker.offsetHeight;
    requestAnimationFrame(() => {
      tracker.classList.add('in-view');
    });

    // Fade out the laser-scan display under the tracker.
    const display = shell.querySelector('.rg-scan-display');
    if (display) {
      display.style.transition = 'opacity 300ms ease-out';
      display.style.opacity = '0';
    }

    return tracker;
  }

  // Slide a results panel up from the bottom into the brushed-steel area.
  // Returns the element so the caller can populate or update it.
  // S13 v13: uses @keyframes animation (slide-in class) for iOS
  // reliability; same reason as the overlay change.
  // S13 v18: was slideResultsIntoPanel; the results panel is now
  // pre-mounted by buildDom and rides up with the chest, so there's
  // no separate slide. This function is the in-place update hook
  // used by mountResults (when final values are ready) and
  // showGateTerminatedPreview. Name retained for backward compat.
  function slideResultsIntoPanel(html) {
    debugLog(`slideResultsIntoPanel (in-place update) called, htmlLen=${(html||'').length}`);
    if (!_activeStage) {
      debugLog('  ⚠ no active stage');
      return null;
    }
    const results = _activeStage.querySelector('.rg-scan-results');
    if (!results) {
      debugLog('  ⚠ no results panel');
      return null;
    }
    results.innerHTML = html;
    return results;
  }

  // Slide the Progress_Overlay artwork in from the left, positioned at
  // chest-image (X=46, Y=684) per Matt's spec. Mount also includes a
  // step-boxes layer that sits BEHIND the overlay (lower z-index).
  //
  // The caller passes html (the overlay's inner HTML) and an optional
  // boxesHtml (the inner HTML of the boxes layer). The boxes are
  // siblings of the overlay (peer DOM elements in the shell), not
  // children. Both share the same bounding box (OVERLAY coordinates),
  // and both slide-in together via the same @keyframes animation
  // applied to both elements simultaneously.
  //
  // S13 v13: switched from class-toggle CSS transition to @keyframes
  // animation. The previous approach was unreliable on iOS Safari —
  // the transform transition wouldn't fire when the element was added
  // to the DOM and the in-view class added in the same paint frame,
  // even with a forced reflow + rAF. @keyframes runs reliably because
  // the animation is triggered when the class is present at attachment
  // time, not when the class transitions.
  function slideOverlayIntoChest(html, boxesHtml) {
    debugLog(`slideOverlayIntoChest called, htmlLen=${(html||'').length}, boxesLen=${(boxesHtml||'').length}`);
    if (!_activeStage) {
      debugLog('  ⚠ no active stage, aborting');
      return null;
    }
    const shell = _activeStage.querySelector('.rg-scan-shell');
    if (!shell) {
      debugLog('  ⚠ no shell element, aborting');
      return null;
    }

    const existingOverlay = shell.querySelector('.rg-scan-overlay');
    if (existingOverlay) existingOverlay.remove();
    const existingBoxes = shell.querySelector('.rg-scan-boxes');
    if (existingBoxes) existingBoxes.remove();

    // S13 v18: defensive — stop any prior grid cycle / needle pulse.
    // The overlay can be remounted (e.g. if assess errors and retries);
    // those timers must not survive across remounts.
    stopGridCycle();
    stopNeedlePulse();

    // Boxes layer FIRST (lower z-index) — opaque step boxes show through
    // alpha-carved holes in the overlay.
    const boxes = document.createElement('div');
    boxes.className = 'rg-scan-boxes';
    boxes.id = 'rg-scan-boxes';
    if (boxesHtml) boxes.innerHTML = boxesHtml;
    shell.appendChild(boxes);
    debugLog(`  boxes appended, transform=${debugTransform(boxes).substring(0,30)}`);

    // Overlay layer SECOND (higher z-index) — the artwork PNG with
    // baked-in step text. S13 v18: we also inject the cycling grid
    // (8 frame imgs, all initially opacity:0) and the needle as
    // children of the overlay so they ride along with the slide-in
    // and are part of the same alpha-positioned region.
    const overlay = document.createElement('div');
    overlay.className = 'rg-scan-overlay';
    overlay.id = 'rg-scan-overlay';
    overlay.innerHTML = html + buildGridHtml() + buildNeedleHtml();
    shell.appendChild(overlay);
    debugLog(`  overlay appended, transform=${debugTransform(overlay).substring(0,30)}`);

    // Trigger the slide-in @keyframes animation by adding the slide-in
    // class to BOTH elements. They animate in lockstep because they
    // share the same keyframes definition.
    // Basic: the overlay slides in (and later out) in 1.0s instead of 2.0s.
    // Inline duration overrides the class animation for both directions.
    if (_lastKind === 'basic') {
      boxes.style.animationDuration = BASIC_OVERLAY_SLIDE_TIME + 'ms';
      overlay.style.animationDuration = BASIC_OVERLAY_SLIDE_TIME + 'ms';
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        boxes.classList.add('slide-in');
        overlay.classList.add('slide-in');
        debugLog('  slide-in class added (rAF×2)');
        setTimeout(() => {
          debugLog(`  overlay transform @+50ms: ${debugTransform(overlay).substring(0,40)}`);
        }, 50);
        setTimeout(() => {
          debugLog(`  overlay transform @+700ms: ${debugTransform(overlay).substring(0,40)}`);
        }, 700);
      });
    });

    // Fade out the laser-scan display under the overlay.
    const display = shell.querySelector('.rg-scan-display');
    if (display) {
      display.style.transition = 'opacity 300ms ease-out';
      display.style.opacity = '0';
    }

    return overlay;
  }

  // ── S13 v18: cycling light grid (8 frames, 250ms each) ─────────────
  // Built as 8 stacked <img> elements, all opacity:0 until activated.
  // startGridCycle adds .active to one image at a time, rotating
  // every 250ms. stopGridCycle clears all .active so the grid goes
  // dark (no frame visible).
  function buildGridHtml() {
    let html = '<div class="rg-scan-grid" id="rg-scan-grid">';
    for (let i = 1; i <= 8; i++) {
      const idx = String(i).padStart(2, '0');
      // Filename casing matches the repo: frame_01.PNG ... frame_08.PNG.
      html += `<img src="assets/modal/frame_${idx}.PNG" alt="" />`;
    }
    html += '</div>';
    return html;
  }
  let _gridCycleTimer = null;
  let _gridCycleIdx = 0;
  function startGridCycle() {
    if (_gridCycleTimer) return; // already running
    const grid = document.getElementById('rg-scan-grid');
    if (!grid) {
      debugLog('  ⚠ startGridCycle: grid element not found');
      return;
    }
    const imgs = grid.querySelectorAll('img');
    if (imgs.length === 0) return;
    debugLog('grid cycle started');
    _gridCycleIdx = 0;
    imgs[0].classList.add('active');
    _gridCycleTimer = setInterval(() => {
      imgs.forEach(img => img.classList.remove('active'));
      _gridCycleIdx = (_gridCycleIdx + 1) % imgs.length;
      imgs[_gridCycleIdx].classList.add('active');
    }, 250);
  }
  function stopGridCycle() {
    if (_gridCycleTimer) {
      clearInterval(_gridCycleTimer);
      _gridCycleTimer = null;
    }
    // S13 v18: also clear all .active so no frame is visible — matches
    // frame-35 spec (grid returns to off state when results appear).
    const grid = document.getElementById('rg-scan-grid');
    if (grid) {
      grid.querySelectorAll('img').forEach(img => img.classList.remove('active'));
    }
    debugLog('grid cycle stopped');
  }

  // ── S13 v18: red needle ────────────────────────────────────────────
  // Single PNG, CSS-rotated. Pulses during Phase D, sweeps to final
  // score angle during Phase E.
  function buildNeedleHtml() {
    return `<div class="rg-scan-needle-wrap" id="rg-scan-needle">
      <img src="assets/modal/Red_Needle.png" alt="" />
    </div>`;
  }
  function _scoreToAngle(score) {
    const s = Math.max(0, Math.min(100, Number(score) || 0));
    return -48 + (s / 100) * 96;
  }
  function setNeedleAngle(degrees) {
    const el = document.getElementById('rg-scan-needle');
    if (!el) return;
    el.style.setProperty('--rg-needle-rot', `${degrees}deg`);
  }
  let _needlePulseTimer = null;
  let _needlePulseStart = 0;
  let _needleCurrentAmp = 25;
  function startNeedlePulse() {
    if (_needlePulseTimer) return;
    const el = document.getElementById('rg-scan-needle');
    if (!el) {
      debugLog('  ⚠ startNeedlePulse: needle element not found');
      return;
    }
    debugLog('needle pulse started');
    _needlePulseStart = performance.now();
    _needleCurrentAmp = 25 + Math.random() * 20;
    _needlePulseTimer = setInterval(() => {
      const now = performance.now();
      const phase = ((now - _needlePulseStart) % 1000) / 1000;
      if (phase < 0.05 && (now - _needlePulseStart) > 100) {
        _needleCurrentAmp = 15 + Math.random() * 35;
      }
      const angle = Math.sin(phase * 2 * Math.PI) * _needleCurrentAmp;
      el.style.setProperty('--rg-needle-rot', `${angle}deg`);
    }, 33);
  }
  function stopNeedlePulse() {
    if (_needlePulseTimer) {
      clearInterval(_needlePulseTimer);
      _needlePulseTimer = null;
      debugLog('needle pulse stopped');
    }
  }
  function sweepNeedleToScore(score) {
    const el = document.getElementById('rg-scan-needle');
    if (!el) return;
    const angle = _scoreToAngle(score);
    // S13 v20: add .final-sweep class FIRST so the CSS transition is
    // registered. Then in the next paint frame, set the angle so the
    // browser interpolates from the current angle to the new one.
    // Doing both in the same tick caused the browser to apply both
    // changes simultaneously and snap to the new angle (no visible
    // sweep). The pulse setInterval has been stopped before this is
    // called, so the angle written before this is whatever the last
    // pulse tick set — which is a real angle the browser can
    // transition from.
    el.classList.add('final-sweep');
    requestAnimationFrame(() => {
      el.style.setProperty('--rg-needle-rot', `${angle}deg`);
      debugLog(`needle sweep → score ${score} → ${angle.toFixed(1)}deg`);
    });
  }

  // ── Public API ─────────────────────────────────────────────────────
  // ── Coin drop (S16) ──────────────────────────────────────────────────
  // Creates the coin element inside the shell. The CSS animation handles
  // timing: fade in 0.5s → hold 0.5s → drop+rotate 0.5s into the slot.
  // Auto-cleans after 1600ms. The coin is clipped by a container whose
  // bottom edge is at the coin-slot Y-line.
  function playCoinDrop(cancelToken) {
    const shell = document.querySelector('.rg-scan-shell');
    if (!shell) return;
    const clip = document.createElement('div');
    clip.className = 'rg-coin-clip';
    const coin = document.createElement('img');
    coin.className = 'rg-coin';
    // Gate the fade/drop until the coin image is decoded so it can NEVER pop in
    // half-loaded — the card run sometimes hits the coin webp uncached, which
    // showed as a pop instead of the comic's smooth fade. Pause the CSS
    // animation, then start it on load (instant when preloaded).
    coin.style.animationPlayState = 'paused';
    const _startCoin = () => { coin.style.animationPlayState = 'running'; };
    coin.addEventListener('load', _startCoin, { once: true });
    coin.src = 'assets/robocoin2.webp';
    if (coin.complete && coin.naturalWidth) _startCoin();
    clip.appendChild(coin);
    shell.appendChild(clip);
    // Auto-cleanup after animation completes (1.5s + 100ms buffer)
    const t = setTimeout(() => { if (clip.parentNode) clip.remove(); }, 1600);
    if (cancelToken) cancelToken._timers.add(t);
    debugLog('coin drop started');
  }

  // S22 batch coin stack: fade in N coins on top of each other (each sitting a
  // little higher than the one below, so the pile reads as N distinct coins),
  // hold, then drop them from the BOTTOM of the pile upward.
  const COIN_FADE_MS = 450, COIN_FADE_GAP = 220, COIN_HOLD_MS = 420;
  const COIN_DROP_MS = 500, COIN_DROP_GAP = 380;
  // The top coin of a 3-stack has roughly twice the distance to travel as the
  // bottom one (it starts 16.8 percentage-points higher and still has to clear
  // the same slot). Holding every drop to COIN_DROP_MS would make it fall at
  // twice the speed, which reads as the coin being yanked down. The drop
  // duration is scaled by distance instead, so all three fall at one speed —
  // and the slowest drop therefore runs longer than COIN_DROP_MS. This bound
  // covers it, and it is what the first photo waits on.
  const COIN_DROP_MS_MAX = 1100;
  const COIN_STACK_TOTAL =
    COIN_FADE_MS + 2 * COIN_FADE_GAP + COIN_HOLD_MS + 2 * COIN_DROP_GAP + COIN_DROP_MS_MAX + 150;

  function playCoinStack(cancelToken, count) {
    const shell = document.querySelector('.rg-scan-shell');
    if (!shell) return;
    const clip = document.createElement('div');
    clip.className = 'rg-coin-clip';
    const coins = [];
    for (let i = 0; i < count; i++) {
      const coin = document.createElement('img');
      coin.className = 'rg-coin rg-coin-stacked';
      // Each coin sits slightly higher than the one beneath it.
      // Lowest coin stays where a single coin sits; the two above it clear the
      // coin diameter entirely so all three read as separate coins.
      coin.style.top = (88.8 - i * 8.4) + '%';
      coin.style.opacity = '0';
      coin.style.zIndex = String(10 + (count - i));
      coin.src = 'assets/robocoin2.webp';
      clip.appendChild(coin);
      coins.push(coin);
    }
    shell.appendChild(clip);

    const at = (ms, fn) => { const t = setTimeout(() => { if (!cancelToken.cancelled) fn(); }, ms); cancelToken._timers.add(t); };
    // 1. fade them in, bottom of the pile first
    coins.forEach((c, i) => at(i * COIN_FADE_GAP, () => {
      c.style.transition = `opacity ${COIN_FADE_MS}ms ease`;
      c.style.opacity = '1';
    }));
    // 2. after they are all visible and held, drop them bottom-up.
    //
    // EACH COIN STAYS FULLY OPAQUE AND IS CLIPPED BY THE SLOT, exactly like the
    // single coin — which never touches opacity at all. Its disappearance is
    // .rg-coin-clip's overflow:hidden, whose bottom edge sits on the coin-slot
    // Y-line.
    //
    // This used to fade them out, and it had to: the coins sit at different
    // heights in the pile (top: 88.8 - i*8.4%), and the single coin's fixed
    // drop is only enough travel from the LOWEST position. Measured against the
    // production layout, the fixed 260% drop left coins 1 and 2 parked inside
    // the clip, still visible — so a fade was the only way to hide them, which
    // is what reads as the coins vanishing before they reach the slot.
    //
    // So measure instead. All three start positions are static, so one pass at
    // drop time gets every distance: from each coin's own top edge to the clip's
    // bottom edge, plus half its height to cover the corners the rotation throws
    // out. The shortest of those drops takes COIN_DROP_MS and the rest are
    // scaled to match, so all three fall at ONE speed rather than the top coin
    // being yanked down twice as fast over twice the distance.
    const dropStart = (count - 1) * COIN_FADE_GAP + COIN_FADE_MS + COIN_HOLD_MS;
    at(dropStart, () => {
      const clipBottom = clip.getBoundingClientRect().bottom;
      const plan = coins.map(c => {
        const cr = c.getBoundingClientRect();
        return { c, h: cr.height, px: Math.ceil(clipBottom - cr.top + cr.height * 0.5) + 8 };
      });
      const laidOut = plan.every(p => p.h > 0 && p.px > 0);
      const basePx = laidOut ? Math.min(...plan.map(p => p.px)) : 0;
      plan.forEach((p, i) => {
        const fire = () => {
          if (!laidOut) {
            // Shell not laid out — fall back to a percentage big enough for the
            // highest coin rather than leaving any of them stranded on screen.
            p.c.style.transition = `transform ${COIN_DROP_MS}ms ease-in`;
            p.c.style.transform = 'translate(-50%, 460%) rotate(220deg)';
            return;
          }
          const dur = Math.min(COIN_DROP_MS_MAX, Math.round(COIN_DROP_MS * (p.px / basePx)));
          p.c.style.transition = `transform ${dur}ms ease-in`;
          p.c.style.transform = `translate(-50%, ${p.px}px) rotate(220deg)`;
        };
        if (i === 0) fire(); else at(i * COIN_DROP_GAP, fire);
      });
    });
    at(COIN_STACK_TOTAL, () => { if (clip.parentNode) clip.remove(); });
    debugLog(`coin stack: ${count} coins`);
  }

  // photoUrls: flat array of up to 4 URLs in slot order.
  // kind:      'main' (default) or 'corner'. Selects which slot table.
  function runScanAnimation(photoUrls, kind) {
    debugInit();
    _revealed = false;   // S24: new run, arm the end-of-run reveal again
    debugLog(`runScanAnimation called: kind=${kind||'main'}, photos=${(photoUrls||[]).filter(Boolean).length}`);
    injectStyles();
    if (!window.__rgCoinPreloaded) { try { new Image().src = 'assets/robocoin2.webp'; window.__rgCoinPreloaded = true; } catch (e) {} }

    // Defensive: if a previous shell wasn't dismissed (e.g. error path),
    // tear it down before starting a fresh one.
    if (_activeStage) {
      debugLog('teardown previous shell');
      teardown();
    }

    const slotTable = (kind === 'card') ? SLOTS_CARD : (kind === 'corner') ? SLOTS_CORNER : (kind === 'full2') ? SLOTS_FULL2 : (kind === 'full') ? SLOTS_FULL : (kind === 'restoration') ? SLOTS_RESTORATION : (kind === 'batch' || kind === 'concierge') ? SLOTS_BATCH : SLOTS_MAIN;
    // S20 (#40): 6-image runs (Deep = 4 corners + 2 covers, Full = 6 strips) use
    // a brisker 900ms scan so the longer sequence keeps a snappy rhythm. The
    // 2-image UV run gets the full 2.0s dwell (S22: was 1.0s for 8 images — at
    // two images that made the whole scan flash by in two seconds).
    // S24: remembered so revealScannedPhoto() can tell a Batch run from every
    // other one without the caller having to say so. Both callers pass 'front'.
    _lastKind = kind;
    // Basic (free, 2 photos, 3-5s API): 1.0s per scan, no coin (Matt, 2026-12-14).
    _scanDurationMs = (kind === 'basic') ? 1000
      : (kind === 'corner' || kind === 'full' || kind === 'full2') ? 900
      : (kind === 'restoration') ? 2000
      : (kind === 'batch' || kind === 'concierge') ? 900          // S22: Deep speed, 10 images, one sweep
      : SCAN_DURATION;

    // Batch drops 3 coins back-to-back, so the first photo waits for all of them.
    // v6.78: the concierge Main + Deep is the same ten-photo sweep with TWO
    // coins (2 credits), then the ordinary reveal - it is one book, not five.
    _firstPhotoDelayMs = (kind === 'batch' || kind === 'concierge')
      ? CHEST_SLIDE_DELAY + CHEST_SLIDE_TIME + COIN_STACK_TOTAL
      : (kind === 'basic') ? CHEST_SLIDE_DELAY + CHEST_SLIDE_TIME
      : FIRST_PHOTO_DELAY;

    const activeSlots = slotTable
      .filter(s => photoUrls && photoUrls[s.idx])
      .map(s => ({ ...s, url: photoUrls[s.idx] }));

    debugLog(`activeSlots: [${activeSlots.map(s => s.slotName).join(',')}]`);

    // Edge case: no photos. Build the shell anyway so the persistent
    // mode works for callers that wanted the shell up regardless. The
    // promise resolves immediately because there's nothing to scan.
    _activeStage = buildDom(activeSlots, kind);
    debugLog('shell mounted to DOM');

    // S14: lock body scroll while the scan stage is up. Two bugs this
    // fixes, both caused by the page staying scrollable behind the fixed
    // overlay:
    //   (1) A sliver of the Edit view showed through and the user could
    //       scroll it behind the transparent stage.
    //   (2) Scrolling the Edit view mid-animation shifted the layout the
    //       slide-in transform was computed against, so the chest could
    //       slide too far and the scan animation rendered cropped off the
    //       top — and stayed broken until app restart because the scroll
    //       offset never reset.
    // iOS Safari ignores `overflow:hidden` on body for touch scrolling,
    // so we use the position:fixed + negative-top technique and restore
    // the exact scroll position on teardown.
    lockBodyScroll();

    // After mount, log what the shell's transform is. If iOS isn't
    // honoring our keyframe animation we'll see the transform stuck at
    // matrix(...,100%,...) → didn't move.
    setTimeout(() => {
      const shell = document.querySelector('.rg-scan-shell');
      debugLog(`shell transform @100ms: ${debugTransform(shell).substring(0,40)}`);
    }, 100);
    setTimeout(() => {
      const shell = document.querySelector('.rg-scan-shell');
      debugLog(`shell transform @1500ms: ${debugTransform(shell).substring(0,40)}`);
    }, 1500);
    setTimeout(() => {
      const shell = document.querySelector('.rg-scan-shell');
      debugLog(`shell transform @3500ms: ${debugTransform(shell).substring(0,40)}`);
    }, 3500);

    const cancelToken = {
      cancelled: false,
      _timers: new Set()
    };
    _activeCancelToken = cancelToken;

    // S16: Start the coin drop after the chest finishes sliding up.
    // The coin animation runs for COIN_DROP_TIME (1500ms) = POST_CHEST_PAUSE,
    // so it finishes right when FIRST_PHOTO_DELAY expires and the first
    // photo scan begins. The coin CSS animation handles all timing internally.
    // S22: a Batch costs 3 credits. All THREE coins fade in first, stacked and
    // visible together, and only then do they drop one at a time — so the user
    // sees "three credits" at a glance instead of having to count three separate
    // drops. Single-credit runs are unchanged.
    if (kind === 'batch' || kind === 'concierge') {
      const t = setTimeout(() => {
        if (cancelToken.cancelled) return;
        playCoinStack(cancelToken, kind === 'concierge' ? 2 : 3);
      }, CHEST_SLIDE_DELAY + CHEST_SLIDE_TIME);
      cancelToken._timers.add(t);
    } else if (kind !== 'basic') {   // Basic is free: no coin
      const coinTimer = setTimeout(() => {
        if (cancelToken.cancelled) return;
        playCoinDrop(cancelToken);
      }, CHEST_SLIDE_DELAY + CHEST_SLIDE_TIME);
      cancelToken._timers.add(coinTimer);
    }

    // The scan sequence (when there are photos to scan).
    let promise;
    if (activeSlots.length === 0) {
      promise = Promise.resolve();
    } else {
      promise = runSequence(activeSlots, cancelToken)
        .catch(err => {
          // S13 v9: do NOT teardown on success — the shell persists until
          // dismiss() is called. Teardown on cancel/error only.
          if (err.message === 'cancelled') {
            debugLog('scan cancelled');
            return;
          }
          // Unexpected error — tear down to avoid leaving the shell stuck.
          debugLog(`scan error: ${err.message}`);
          teardown();
          throw err;
        });
    }

    return {
      promise,
      cancel: () => {
        debugLog('cancel called externally');
        cancelToken.cancelled = true;
        cancelToken._timers.forEach(t => clearTimeout(t));
        cancelToken._timers.clear();
        teardown();
      }
    };
  }

  // Expose
  // S24 — reveal the scanned photo behind the progress panel.
  //
  // Slides the overlay + boxes layers back out to the right and brings the named
  // photo back into the cavity. The laser is a SEPARATE element that is
  // deactivated at the end of every scanPhoto() pass, so the cover comes back
  // clean - no scan line - which is what Matt mocked up.
  //
  // `slotName` is the slot to bring back: 'front' for comics and batch, 'card-0'
  // for cards. Safe to call when the element is missing (a run that was
  // cancelled, or a caller passing a slot this sequence never had) - it still
  // slides the panel away, because the panel going is the important half.
  //
  // Idempotent: a second call is ignored, so a caller that both times out and
  // completes cannot slide the panel twice.
  // Build a fresh, unrotated photo slot holding the stored front cover, in the
  // same slit-to-slit wrap the scanned photos use. Deliberately NOT a reuse of
  // an existing scanned slot: Full's first slot is a rotated capture that paints
  // through a child <img> with its own transform, and re-pointing that at a
  // portrait cover would show it sideways.
  function buildRevealPhoto(url) {
    const display = document.getElementById('rg-scan-display');
    if (!display) return null;
    const wrap = document.createElement('div');
    wrap.className = 'rg-scan-slot-wrap';
    const photo = document.createElement('div');
    photo.className = 'rg-scan-photo';
    photo.id = 'rg-scan-photo-reveal';
    photo.style.backgroundImage = 'url("' + String(url).replace(/"/g, '\\"') + '")';
    // v5.29: born in place, not off-screen left. This element exists only for the
    // end-of-scan reveal, and the reveal is not a movement.
    photo.classList.add('reveal-now');
    wrap.appendChild(photo);
    display.appendChild(wrap);
    photo.offsetHeight;   // commit the styles before the modal starts moving
    return photo;
  }

  // v5.29: put the cover where it belongs with NO animation of its own, whether
  // it is a slot the scan already drew (Main) or one built for the reveal
  // (Deep/Full, which never scan a front cover). `.in-view` is the ANIMATED
  // arrival used mid-scan and is deliberately not used here.
  function _seatRevealPhoto(slotName, coverUrl) {
    let photoEl = slotName ? document.getElementById('rg-scan-photo-' + slotName) : null;
    if (!photoEl && coverUrl) photoEl = buildRevealPhoto(coverUrl);
    if (!photoEl) photoEl = document.querySelector('.rg-scan-photo');
    if (!photoEl) { debugLog('revealScannedPhoto: no photo element at all (slot ' + slotName + ')'); return null; }
    photoEl.classList.remove('out-view', 'reset', 'in-view');
    photoEl.classList.add('reveal-now');
    photoEl.offsetHeight;   // commit before the modal moves
    return photoEl;
  }

  let _revealed = false;
  function revealScannedPhoto(slotName, delayMs, coverUrl) {
    if (_revealed) return;
    _revealed = true;
    // ── BATCH KEEPS ITS PANEL (S24, Matt, 2026-10-19) ──────────────────────
    // Every other sequence ends on the book's cover, which is the point: the
    // user tracks their own book into the chest and gets the grade with a
    // picture attached to it.
    //
    // Batch is the exception. Its overlay carries FIVE grade results — the
    // whole output of the run, and the thing the user is there to read — and
    // the boxes layer slides out with the overlay. Revealing the cover would
    // take the results off screen a beat after they arrived, to show a photo
    // the user has already seen. So Batch keeps the panel up and the cover
    // stays behind it.
    //
    // Gated on the kind recorded at run time rather than on the caller,
    // because both call sites pass slotName 'front'.
    if (_lastKind === 'batch') {
      debugLog('revealScannedPhoto: batch — keeping the panel and the five results on screen');
      return;
    }
    const go = () => {
      const overlay = document.querySelector('.rg-scan-overlay');
      const boxes   = document.querySelector('.rg-scan-boxes');
      // v5.29: seat the cover BEFORE the modal starts moving. Order matters —
      // the placement is instant, so doing it second left one frame in which the
      // modal had begun to travel and the cover had not yet arrived.
      _seatRevealPhoto(slotName, coverUrl);
      [overlay, boxes].forEach(el => {
        if (!el) return;
        el.classList.remove('slide-in');   // both are `forwards`; leaving slide-in
        el.classList.add('slide-out');     // on would fight the out animation
      });
      if (overlay) overlay.style.pointerEvents = 'none';
      // Deep and Full never SCAN a front cover - their sequences are the four
      // corner macros and the interior covers (SLOTS_DEEP / SLOTS_FULL above).
      // But they can't run at all unless the book already has a stored front
      // cover, so the caller passes that URL and we build a slot for it here.
      // Every sequence therefore ends on the same image: the book's cover.
      debugLog('revealScannedPhoto: panel out, slot=' + slotName);
    };
    if (delayMs > 0) setTimeout(go, delayMs); else go();
  }

  window.RobograderScan = {
    runScanAnimation,
    revealScannedPhoto,
    _resetReveal: () => { _revealed = false; },
    slideTrackerIntoCavity,
    slideOverlayIntoChest,
    slideResultsIntoPanel,
    dismiss,
    setDebug,
    debugLog,  // exposed so index.html can log mountStepTracker, setStep, etc.
    // S13 v18: grid + needle control
    startGridCycle,
    stopGridCycle,
    startNeedlePulse,
    stopNeedlePulse,
    sweepNeedleToScore,
    setNeedleAngle,
    // Constants exposed for caller diagnostics / testing
    _CAVITY: CAVITY,
    _OVERLAY: OVERLAY,
    _RESULTS: RESULTS,
  };
})();
