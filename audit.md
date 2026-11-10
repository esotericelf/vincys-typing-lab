# Vincy's Typing Lab — Code Audit

**Date:** 2026-11-10  
**Scope:** Live ES modules, HTML shell, CSS, service worker  
**Goal of product:** Train Traditional Chinese **倉頡 / 速成** input with drill practice and sentence-based article races, on desktop (3D keyboard) and mobile (2D keypad / native IME).

---

## 1. Product purpose & goals

| Layer | Purpose | Goal |
|-------|---------|------|
| **Drill** | Random practice characters by difficulty | Build muscle memory for radicals & codes |
| **Race (文章競速)** | Type through an article sentence-by-sentence | Measure CPM/WPM under optional time limit |
| **Reveal / 拆碼** | Show decomposition after hint or success | Teach structure without blocking flow (2.5s default; skippable) |
| **速成 candidates** | Windows-IME-style 1–9 pages | Resolve ambiguous first+last codes |
| **Mobile adaptive UI** | Hide 3D KB; dock 2D keypad + candidate zone | Playable on phones without UI covering the character |

---

## 2. Architecture (reflected in place)

```
index.html          → DOM zones, modals, settings
css/styles.css      → Theme tokens + mobile flex zones
js/main.js          → Boot: Three.js scene, HUD, settings, input routing
js/game.js          → TypingGame: buffer, race, reveal, candidates
js/keyboard3d.js    → VirtualKeyboard + FloatingScreen (Three.js)
js/mobileUi.js      → 2D keypad, native IME, mobile candidates
js/dictLoader.js    → Cangjie dict, race sentence split, samples
js/cangjieData.js   → Radical map + code helpers
js/decompose.js     → Animated 拆碼 steps
js/audio.js         → SFX (Web Audio)
js/bgm.js           → Background playlist
js/themeManager.js  → CSS + Three theme packs
js/pwa.js / sw.js   → Install prompt + offline cache
js/fallbackDict.js  → Offline baseline codes
```

**Play layout (mobile):** `zone-upper` (HUD + 3D stage) → `zone-guide` (typed buffer) → `zone-candidates` (速成 bar) → `zone-lower` (keypad).  
**Desktop:** overlays + `#candidate-panel` + bottom action toolbar.

---

## 3. Module audit — functions in place

### 3.1 `js/main.js` — Application shell

**Purpose:** Wire scene, game, mobile UI, settings, keyboard/mouse, race HUD/summary.  
**Goal:** Single entry that keeps UI and game state synchronized.

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `computeMobileCam(aspect)` | FOV/Z from canvas aspect | Fit floating panel in clipped upper zone |
| `activeCamHome` / `activeCamFocus` | Pick desktop vs mobile camera | Smooth home ↔ focus transitions |
| `resize` | Renderer size, camera, mobile metrics | Correct stage after rotate/keyboard |
| `applyViewportCamera` | Lerp camera targets | Avoid jumps when layout changes |
| `syncMobileLayoutMetrics` | Pass stage size to screen | Mobile character panel scaling |
| `updateHud` | WPM, accuracy, streak, timer, sound labels | Live stats |
| `formatRaceClock` / `updateRaceHud` | Race progress + countdown bar | Race awareness without clutter |
| `showRaceSummary` / `closeRaceSummary` | End-of-race modal | Celebrate / report EOF or timeout |
| `applyMobileScene` | Force-hide 3D KB, mobile screen layout | Adaptive UI switch |
| `unlockAudio` | Resume AudioContext + BGM unlock | Browser autoplay policy |
| `setSettingsOpen` | Portal settings panel + backdrop | Avoid overflow clipping on mobile |
| `setDifficultyButtons` / mode handlers | Diff + 速成/倉頡 | Configure drill |
| `doHint` / `doNext` / `doToggleSound` / `toggleKeyboard` | Toolbar + settings-quick actions | Same actions desktop & mobile |
| `restartSession` / menu handlers | Reset or leave play | Session control |
| `loadSample` / race setup UI | Samples, custom text, time, breakdown toggle | Prepare 文章競速 |
| Keydown / pointer / raycast handlers | Letters, Space, candidates, Ctrl shortcuts | Input path into `TypingGame` |
| Boot IIFE | `loadDictionary`, enable start | Dict readiness |

---

### 3.2 `js/game.js` — `TypingGame` + `buildRefSheet`

**Purpose:** Core rules for typing, success, reveal, race sentences, Quick IME.  
**Goal:** Correct practice loop and fair race completion (including last character / EOF).

| Method / export | Description | Purpose / goal |
|-----------------|-------------|----------------|
| `constructor` | State: mode, race, reveal, candidates, stats, audio | Own session |
| `_cancelDecompose` | Abort reveal animation | Clean transitions |
| `setRevealDelay` / `setFastPractice` | Options → timing / skip popup | User pacing |
| `restartSession` | Hide UI, `start(mode)` | Fresh stats same mode |
| `isRevealVisible` | Modal open? | Gate input in main |
| `_clearRevealCountdown` / `_updateCountdownBar` / `_tickRevealCountdown` / `startRevealCountdown` | RAF countdown bar | Auto-advance 拆碼 |
| `_setFreezeUi` / `toggleFreeze` | Pause auto-advance (F) | Study without rush |
| `skipRevealToNext` | Close + next char | Space / tap skip |
| `initPool` | Load practice chars | Drill pool |
| `start` / `stopTimer` | Drill or race run loop | Session lifecycle |
| `setMode` / `setDifficulty` | Quick vs Cangjie; freq band | Drill config |
| `setRaceLimit` / `setRaceBreakdown` | Time cap; optional 拆碼 in race | Race UX (continuous by default) |
| `getRaceTimeRemainingSec` / `getRaceTimeProgress` | Countdown metrics | HUD bars |
| `loadRaceText` | Sentences via `extractRaceSentences` | Article → playable race |
| `getRaceSentenceView` | Current sentence + char index | 3D highlight |
| `getPool` / `nextCharacter` | Pick next drill/race target | Advance |
| `isLastRaceCharacter` | EOF guard | Prevent OOB / lock on last glyph |
| `_advanceRace` | Sentence/char cursor | Safe race progression |
| `getRaceSummary` / `_finishRace` / `_checkRaceTime` | Summary + fanfare + time-up | Clean race end |
| `getRequired` | Required code for mode | Validate buffer |
| `handleNativeChar` | Native IME CJK commit | Mobile system keyboard |
| `handleLetter` | Radical key path | Main typing |
| `handleSpaceSubmit` | Space: Quick pick #1 or submit | IME parity |
| `_isMobileUi` | Mobile flag | Layout-aware screen sync |
| `formatBufferDisplay` / `formatPanelBuffer` | Buffer string for HUD/panel | Feedback |
| `enterQuickPick` / candidate page APIs | Page, highlight, commit 1–9 | 速成 resolution |
| `showCandidates` / `hideCandidates` | Reveal list / clear panels | Same-code peers |
| `_onSuccess` | Stats, skip breakdown, or reveal; race EOF | Heart of scoring |
| `backspace` | Buffer / exit pick | Correction |
| `showReveal` / `hideReveal` | 拆碼 modal + animation | Teaching window |
| `toggleSound` | Delegate to `GameAudio.toggle` | Mute SFX |
| `_syncScreen` / `_flashDom` | FloatingScreen + DOM flash | Visual feedback |
| `getCpm` / `getWpm` / `getAccuracy` / `getElapsedLabel` | Metrics | HUD / summary |
| `_emitRace` / `_tickHud` | Callbacks to main | Decouple UI |
| `buildRefSheet` | Fill radical ref grid | Settings cheat sheet |

---

### 3.3 `js/keyboard3d.js` — `VirtualKeyboard` + `FloatingScreen`

**Purpose:** 3D keyboard feedback and floating character / sentence panel.  
**Goal:** Readable target + tactile key feedback on desktop; mobile-safe layout when KB hidden.

| Class / method | Description | Purpose / goal |
|----------------|-------------|----------------|
| **VirtualKeyboard** | | |
| `setVisible` / `setForceHidden` | Soft hide vs hard GPU hide | Desktop toggle vs mobile replace |
| `applyTheme` | Materials from palette | Theme sync |
| `_buildBase` / `_buildKeys` | Mesh construction | Scene content |
| `getIntersectable` | Raycast targets | Click keys |
| `press` / `flashCorrect` / `flashError` / `pulseKey` | Key animations | Feedback |
| `setHints` / `clearHints` / `_restoreKey` / `_applyEmissive` | Hint glow during 拆碼 | Teaching |
| **FloatingScreen** | | |
| `applyTheme` / `setMobileLayout` / `fitMobileStage` / `setKeyboardVisible` | Layout & theme | Fit upper zone |
| `_applyLayout` | Position/scale | KB on/off |
| `_fitCharFontSize` | Auto font for single char | Legibility |
| `setContent` | Char, buffer, status, sentence | Game → canvas |
| `_sentenceUnits` / `_wrapSentenceLines` / `_drawSentence` | Sentence highlight draw | Race context |
| `redraw` / `update` | Texture refresh / idle motion | Presence |

---

### 3.4 `js/mobileUi.js` — `isMobileViewport` + `MobileUi`

**Purpose:** Phone/tablet play surface without 3D keyboard.  
**Goal:** Reliable radical input + optional native IME + reachable candidate pages.

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `isMobileViewport` | Width / portrait / coarse pointer heuristics | Adaptive switch |
| `_loadImePref` / `_saveImePref` | localStorage IME mode | Persist choice |
| `_buildKeypad` / `_makeKey` / `_makeActionKey` | 2D radical rows + space/BS/page | Touch input |
| `_flashKey` / `_tapLetter` / `_tapAction` | Tap → game | Parity with desktop keys |
| `_bind` | IME toggle, composition, native keys | Wire DOM |
| `_consumeNativeText` | Commit CJK from system IME | Native path |
| `setNativeIme` / `_applyImeMode` | Toggle virtual vs native | User preference |
| `focusNativeIfNeeded` / `refresh` / `syncPlayVisibility` | Focus + show/hide UI | Session UX |
| `_setCandidateZoneVisible` / `renderCandidates` / `hideCandidates` | Flex candidate strip + swipe/nav | Pages not blocked by keypad |

---

### 3.5 `js/dictLoader.js`

**Purpose:** Load Cangjie codes; index Quick; analyze & split race text.  
**Goal:** Never hang boot (timeout → fallback → background upgrade).

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `codeMap` / `freqMap` / `quickIndex` | Runtime dict state | Lookups |
| `QUICK_PAGE_SIZE` | 9 | IME page size |
| `dictSource` | `'full' \| 'fallback'` | HUD note |
| `charFreq` / `rebuildQuickIndex` / `lookupQuickCandidates` | Frequency-sorted Quick lists | Candidate order |
| `quickFromCangjie` / `rootsFromCode` / `lookupCode` / `charEntry` / `frequencyFromCode` | Code transforms | Game targets |
| `parseRimeDictText` | YAML → map | CDN upgrade |
| `loadDictionary` | Local JSON → fallback → upgrade | Reliable dict |
| `isCjkChar` | Unicode ranges | Filter typeables |
| `analyzeText` | Avg key len → Easy/Med/Hard | Race metrics |
| `extractTypeableSequence` | CJK with codes only | Race/drill seq |
| `extractRaceSentences` | Split on 。！？；\\n | Sentence race display |
| `loadPracticeChars` | Drill pool JSON | Practice set |
| `SAMPLE_TEXTS` | Built-in articles | Race samples |

---

### 3.6 `js/cangjieData.js`

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `CANGJIE_RADICALS` | A–Z → radical glyph | Labels / keys |
| `formatDecomposition` | Human-readable 拆碼 string | Reveal card |
| `getRequiredCode` | Full vs Quick code | Validation |

---

### 3.7 `js/decompose.js`

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `describeStructure` | Heuristic structure tag | Reveal meta |
| `buildStepData` | Step list from code | Animation input |
| `playDecomposeAnimation` | Timed steps + key pulses | Teach order |

---

### 3.8 `js/audio.js` — `GameAudio`

| Method | Description | Purpose / goal |
|--------|-------------|----------------|
| `ensureCtx` / `setEnabled` / `toggle` / `setVolume` | Context + prefs | SFX control |
| `playTone` | Oscillator blip | Primitive |
| `keypress` / `success` / `error` / `finish` | Event cues | Feedback + race fanfare |

---

### 3.9 `js/bgm.js` — `BgmManager` / `bgm`

| Method | Description | Purpose / goal |
|--------|-------------|----------------|
| `onTrackChange` / `loadPlaylist` / `_emitTrack` | Playlist + UI label | Track info |
| `unlock` / `start` / `_safePlay` / `playNextRandom` | Autoplay-safe play | Ambient music |
| `setEnabled` / `setVolume` | Prefs | User control |

---

### 3.10 `js/themeManager.js`

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `THEMES` / `THEME_ORDER` | cyberpunk, light, matrix, sunset | Packs |
| `list` / `bindScene` / `setTheme` / `init` | Apply CSS + Three | Cohesive look |
| `_isMobileViewport` / `_mobileCssOverrides` | Reduce blur/glow on small screens | Readability / perf |
| `applyCss` / `applyThree` | Tokens + lights/materials | Sync 2D/3D |

---

### 3.11 `js/pwa.js` + `sw.js`

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `registerServiceWorker` | Register `sw.js` | Offline shell |
| `setupInstallPrompt` | beforeinstallprompt → install btn | PWA install |
| SW precache + network-first dict | Cache app; refresh large JSON | Fast load, fresh dict |

---

### 3.12 `js/fallbackDict.js`

| Symbol | Description | Purpose / goal |
|--------|-------------|----------------|
| `FALLBACK_DICT` | Compact char→code/freq | Instant offline baseline |

---

## 4. Orphan cleanup (this audit)

Removed dead / unused symbols after cross-reference (`rg` occurrence ≤ definition only):

| Removed | File | Reason |
|---------|------|--------|
| `getEffectiveRevealDelay()` | `game.js` | Never called (stale +200ms helper) |
| Empty no-op `if` in `restartSession` | `game.js` | Dead branch |
| `selectCandidateByIndex()` | `game.js` | Deprecated alias; callers use `commitPageCandidate` |
| `toggleVisible()` | `keyboard3d.js` | Never called (`setVisible` / `setForceHidden` used) |
| `ThemeManager.onChange` + `_listeners` | `themeManager.js` | No subscribers |
| `BgmManager.toggle()` | `bgm.js` | UI uses `setEnabled` via checkbox |
| `body.mobile-virtual-kb` toggle | `mobileUi.js` | Class never styled/consumed |
| Unused ids `mode-quick`, `mode-cangjie`, `settings-sound-btn` | `index.html` | Wired via `.mode-btn` / `data-quick` |
| SW cache bump | `sw.js` | `v16` → **`v17`** after cleanup |

**Not removed (intentional keep):**

- `MobileUi` optional `onImeModeChange` — unused hook, valid extension API  
- Desktop `#candidate-panel` alongside mobile strip — dual layout  
- Untracked `青花瓷.txt` at repo root — user asset, not wired into `SAMPLE_TEXTS`

---

## 5. Health summary

| Check | Result |
|-------|--------|
| Entry modules reachable from `main.js` | Yes |
| Race EOF / last-char path | Live (`isLastRaceCharacter`, `_finishRace`, summary modal) |
| Mobile zones vs 3D overlap | Addressed via flex zones + `setForceHidden` |
| Orphan methods after cleanup | None found at “definition-only” level |
| Known loose file | `青花瓷.txt` (untracked; add to `texts/` + `SAMPLE_TEXTS` if desired) |

---

## 6. Suggested follow-ups (non-blocking)

1. Wire `青花瓷.txt` as a race sample if intended for shipping.  
2. Deduplicate `formatRaceClock` / `formatRaceClockStatic` (main vs game) into one shared helper.  
3. Consider exporting a thin `public API` comment block on `TypingGame` for future contributors.

---

*Audit generated from static cross-reference of `js/`, `index.html`, `css/styles.css`, `sw.js`. No runtime coverage tooling was used.*
