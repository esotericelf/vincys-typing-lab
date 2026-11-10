import { CANGJIE_RADICALS, formatDecomposition, getRequiredCode } from './cangjieData.js';
import {
  charEntry,
  extractRaceSentences,
  analyzeText,
  loadPracticeChars,
  frequencyFromCode,
  lookupQuickCandidates,
  QUICK_PAGE_SIZE,
} from './dictLoader.js';
import { playDecomposeAnimation } from './decompose.js';
import { GameAudio } from './audio.js';

const VALID_KEYS = new Set(Object.keys(CANGJIE_RADICALS));

/**
 * Format seconds as `m:ss` for race HUD / summary.
 * @param {number} sec
 * @param {{ round?: 'floor' | 'ceil' }} [opts]
 *   - `floor` — elapsed clocks
 *   - `ceil` — remaining / goal clocks (avoid flashing 0:00 early)
 */
export function formatRaceClock(sec, { round = 'floor' } = {}) {
  const raw = Number(sec) || 0;
  const s = Math.max(0, round === 'ceil' ? Math.ceil(raw) : Math.floor(raw));
  const m = Math.floor(s / 60);
  const r = String(s % 60).padStart(2, '0');
  return `${m}:${r}`;
}

/**
 * TypingGame — drill / race state machine for 倉頡 & 速成 practice.
 *
 * Public API (call from UI / input layer):
 * - {@link TypingGame#start} — begin drill or race session
 * - {@link TypingGame#handleLetter} — radical key (A–Z)
 * - {@link TypingGame#handleSpaceSubmit} — Space: Quick pick #1 or code submit
 * - {@link TypingGame#backspace} — erase buffer / exit candidate pick
 * - {@link TypingGame#commitPageCandidate} — commit 速成 candidate by page index (0–8)
 * - {@link TypingGame#restartSession} — reset stats and re-enter current play mode
 *
 * Related: `handleNativeChar`, `showReveal`, `skipRevealToNext`, `setMode`,
 * `setDifficulty`, `loadRaceText`, `setRaceLimit`, `setRaceBreakdown`.
 */
export class TypingGame {
  constructor({ keyboard, screen, onHudUpdate, onRaceUpdate, onRaceComplete = null, mobileUi = null }) {
    this.keyboard = keyboard;
    this.screen = screen;
    this.onHudUpdate = onHudUpdate;
    this.onRaceUpdate = onRaceUpdate;
    this.onRaceComplete = onRaceComplete;
    this.mobileUi = mobileUi;
    this.audio = new GameAudio();

    this.mode = 'quick'; // quick | cangjie
    this.playMode = 'drill'; // drill | race
    this.maxFreq = 1;
    this.running = false;
    this.startedAt = 0;
    this.buffer = '';
    this.target = null;
    this.recentChars = [];
    this.practicePool = [];

    /** Race state */
    this.raceText = '';
    this.raceSeq = [];
    /** @type {Array<{ text: string, chars: object[] }>} */
    this.raceSentences = [];
    this.raceSentenceIndex = 0;
    this.raceCharInSentence = 0;
    this.raceIndex = 0;
    this.raceMetrics = null;
    this.raceLimitSec = 0; // 0 = no hard limit
    this.raceEnded = false;
    /** Race: show 2.5s 拆碼視窗 after each success (default off for speed) */
    this.raceBreakdown = false;

    /** Dynamic YouTube song session (lyrics + MIDI rhythm) */
    this.songMeta = null;
    /** @type {Array<{ text: string, start: number, end: number }>} */
    this.songLyrics = [];
    /** @type {Array<{ start: number, end: number, pitch: number, amplitude?: number }>} */
    this.midiNotes = [];
    this.midiDataB64 = '';
    this.songSyncEnabled = false;

    this.stats = {
      correctKeys: 0,
      totalKeys: 0,
      completed: 0,
      streak: 0,
      bestStreak: 0,
      charTimes: [],
    };

    this._timerId = null;
    this._advanceTimer = null;
    this._decompAbort = null;

    /** Reveal auto-advance: settings default; success breakdown uses SUCCESS_BREAKDOWN_MS */
    this.revealDelayMs = 2500;
    /** Fixed post-success 拆碼視窗 duration */
    this.SUCCESS_BREAKDOWN_MS = 2500;
    /** Skip breakdown popup after success (Fast Practice Mode) */
    this.fastPractice = false;
    this.revealOpen = false;
    this.revealFrozen = false;
    this._revealAuto = false;
    this._revealTotalMs = 0;
    this._revealRemainingMs = 0;
    this._revealStartedAt = 0;
    this._revealRaf = null;

    /** 速成 candidate picking (Windows IME: 1–9 page, Space = #1) */
    this.quickPicking = false;
    this.selectedCandidateIndex = 0; // index within current page (0–8)
    this.candidatePage = 0;
    this._candidateList = []; // full frequency-sorted list
  }

  _cancelDecompose() {
    if (this._decompAbort) {
      this._decompAbort.abort();
      this._decompAbort = null;
    }
  }

  setRevealDelay(ms) {
    const n = Number(ms);
    this.revealDelayMs = Number.isFinite(n) ? Math.max(0, n) : 1500;
  }

  setFastPractice(enabled) {
    this.fastPractice = !!enabled;
  }

  /**
   * Reset stats and re-enter the current play mode (drill or race).
   * Clears reveal/candidate UI, then calls {@link TypingGame#start}.
   */
  restartSession() {
    const mode = this.playMode || 'drill';
    this.hideReveal();
    this.hideCandidates();
    this.start(mode);
  }

  isRevealVisible() {
    return this.revealOpen;
  }

  _clearRevealCountdown() {
    if (this._revealRaf) {
      cancelAnimationFrame(this._revealRaf);
      this._revealRaf = null;
    }
    if (this._advanceTimer) {
      clearTimeout(this._advanceTimer);
      this._advanceTimer = null;
    }
  }

  _updateCountdownBar() {
    const fill = document.getElementById('reveal-countdown-fill');
    const bar = document.getElementById('reveal-countdown');
    if (!fill || !bar) return;

    if (!this._revealAuto || !this._revealTotalMs) {
      bar.classList.add('is-manual');
      fill.style.transform = 'scaleX(0)';
      return;
    }

    bar.classList.remove('is-manual');
    const ratio = Math.max(0, Math.min(1, this._revealRemainingMs / this._revealTotalMs));
    fill.style.transform = `scaleX(${ratio})`;
    bar.classList.toggle('is-paused', this.revealFrozen);
  }

  _setFreezeUi(frozen) {
    const tag = document.getElementById('freeze-tag');
    const card = document.querySelector('.reveal-card');
    if (tag) tag.classList.toggle('hidden', !frozen);
    if (card) card.classList.toggle('is-frozen', frozen);
    const bar = document.getElementById('reveal-countdown');
    if (bar) bar.classList.toggle('is-paused', frozen);
  }

  _tickRevealCountdown = () => {
    if (!this.revealOpen || !this._revealAuto || this.revealFrozen) {
      this._revealRaf = null;
      return;
    }

    const elapsed = performance.now() - this._revealStartedAt;
    this._revealRemainingMs = Math.max(0, this._revealTotalMs - elapsed);
    this._updateCountdownBar();

    if (this._revealRemainingMs <= 0) {
      this._revealRaf = null;
      if (this.running) this.nextCharacter();
      return;
    }

    this._revealRaf = requestAnimationFrame(this._tickRevealCountdown);
  };

  startRevealCountdown(totalMs) {
    this._clearRevealCountdown();
    this._revealAuto = totalMs > 0;
    this._revealTotalMs = totalMs;
    this._revealRemainingMs = totalMs;
    this.revealFrozen = false;
    this._setFreezeUi(false);
    this._updateCountdownBar();

    if (!this._revealAuto) return;

    this._revealStartedAt = performance.now();
    this._revealRaf = requestAnimationFrame(this._tickRevealCountdown);
  }

  toggleFreeze() {
    if (!this.revealOpen) return false;

    if (!this.revealFrozen) {
      // Freeze: capture remaining time
      if (this._revealAuto && !this.revealFrozen) {
        const elapsed = performance.now() - this._revealStartedAt;
        this._revealRemainingMs = Math.max(0, this._revealTotalMs - elapsed);
      }
      this.revealFrozen = true;
      if (this._revealRaf) {
        cancelAnimationFrame(this._revealRaf);
        this._revealRaf = null;
      }
      this._setFreezeUi(true);
      this._updateCountdownBar();
      return true;
    }

    // Unfreeze: resume with remaining time (or stay manual)
    this.revealFrozen = false;
    this._setFreezeUi(false);
    if (this._revealAuto && this._revealRemainingMs > 0) {
      this._revealTotalMs = this._revealRemainingMs;
      this._revealStartedAt = performance.now();
      this._revealRaf = requestAnimationFrame(this._tickRevealCountdown);
    } else if (this._revealAuto && this._revealRemainingMs <= 0) {
      if (this.running) this.nextCharacter();
    }
    this._updateCountdownBar();
    return false;
  }

  skipRevealToNext() {
    if (!this.revealOpen) return;
    this.nextCharacter();
  }

  async initPool() {
    const chars = await loadPracticeChars();
    this.practicePool = chars
      .map((c) => charEntry(c))
      .filter(Boolean);
  }

  /**
   * Begin a session.
   * @param {'drill'|'race'} [playMode='drill']
   *   - `drill` — random pool characters by difficulty
   *   - `race` — requires {@link TypingGame#loadRaceText} first; advances by sentence
   */
  start(playMode = 'drill') {
    this.stopTimer();
    this._clearRevealCountdown();
    this.hideReveal();

    this.playMode = playMode === 'race' ? 'race' : 'drill';
    this.running = true;
    this.raceEnded = false;
    this.startedAt = performance.now();
    this.stats = {
      correctKeys: 0,
      totalKeys: 0,
      completed: 0,
      streak: 0,
      bestStreak: 0,
      charTimes: [],
    };
    this._charStartedAt = performance.now();

    if (this.playMode === 'race') {
      if (!this.raceSentences.length || !this.raceSeq.length) {
        this.running = false;
        return false;
      }
      this.raceSentenceIndex = 0;
      this.raceCharInSentence = 0;
      this.raceIndex = 0;
      this.target = this.raceSentences[0].chars[0];
      this.buffer = '';
      this.keyboard.clearHints();
      this._syncScreen('idle');
      this._emitRace();
    } else {
      this.nextCharacter();
    }

    this._tickHud();
    this._timerId = setInterval(() => {
      this._tickHud();
      if (this.playMode === 'race') {
        this._emitRace();
        this._checkRaceTime();
      }
    }, 200);
    return true;
  }

  stopTimer() {
    if (this._timerId) {
      clearInterval(this._timerId);
      this._timerId = null;
    }
  }

  setMode(mode) {
    this.mode = mode === 'cangjie' ? 'cangjie' : 'quick';
    this.buffer = '';
    this.keyboard.clearHints();
    this.hideCandidates();
    this._syncScreen('idle');
    this._tickHud();
  }

  setDifficulty(maxFreq) {
    this.maxFreq = Math.min(3, Math.max(1, Number(maxFreq) || 1));
    if (this.running && this.playMode === 'drill') this.nextCharacter();
  }

  setRaceLimit(sec) {
    this.raceLimitSec = Math.max(0, Number(sec) || 0);
  }

  setRaceBreakdown(enabled) {
    this.raceBreakdown = !!enabled;
  }

  getRaceTimeRemainingSec() {
    if (this.playMode !== 'race' || !this.raceLimitSec) return null;
    const elapsed = (performance.now() - this.startedAt) / 1000;
    return Math.max(0, this.raceLimitSec - elapsed);
  }

  getRaceTimeProgress() {
    if (!this.raceLimitSec) return 0;
    const elapsed = (performance.now() - (this.startedAt || performance.now())) / 1000;
    return Math.min(1, Math.max(0, elapsed / this.raceLimitSec));
  }

  loadRaceText(text, title = '自訂文章') {
    this.raceText = text || '';
    this.raceSentences = extractRaceSentences(this.raceText);
    this.raceSeq = this.raceSentences.flatMap((s) => s.chars);
    this.raceMetrics = analyzeText(this.raceText);
    this.raceMetrics.title = title;
    this.raceMetrics.sentenceCount = this.raceSentences.length;
    this.raceIndex = 0;
    this.raceSentenceIndex = 0;
    this.raceCharInSentence = 0;
    this.raceEnded = false;
    // Clear prior song sync unless loadSongMedia follows
    if (!this.songMeta || this.songMeta.title !== title) {
      this.songSyncEnabled = false;
    }
    return {
      sequenceLength: this.raceSeq.length,
      sentenceCount: this.raceSentences.length,
      metrics: this.raceMetrics,
    };
  }

  /**
   * Hook API song payload into the race state machine.
   * Lyrics become the typed race passage; MIDI note timings drive sync helpers.
   * @param {{
   *   title?: string,
   *   lyrics?: Array<{ text: string, start?: number, end?: number }>,
   *   midiData?: string,
   *   midiNotes?: Array<{ start: number, end: number, pitch: number, amplitude?: number }>,
   *   videoId?: string,
   *   duration?: number,
   *   url?: string,
   * }} media
   */
  loadSongMedia(media) {
    const lyrics = Array.isArray(media?.lyrics) ? media.lyrics : [];
    const text = lyrics
      .map((b) => String(b?.text || '').trim())
      .filter(Boolean)
      .join('\n');

    const title = media?.title || '動態歌曲';
    const loaded = this.loadRaceText(text, title);

    this.songLyrics = lyrics.map((b) => ({
      text: String(b?.text || '').trim(),
      start: Number(b?.start) || 0,
      end: Number(b?.end) || 0,
    }));
    this.midiNotes = Array.isArray(media?.midiNotes)
      ? media.midiNotes
          .map((n) => ({
            start: Number(n?.start) || 0,
            end: Number(n?.end) || 0,
            pitch: Number(n?.pitch) || 0,
            amplitude: Number(n?.amplitude) || 0,
          }))
          .filter((n) => n.end > n.start)
          .sort((a, b) => a.start - b.start || a.pitch - b.pitch)
      : [];
    this.midiDataB64 = typeof media?.midiData === 'string' ? media.midiData : '';
    this.songMeta = {
      title,
      videoId: media?.videoId || '',
      duration: Number(media?.duration) || 0,
      url: media?.url || '',
      lyricCount: this.songLyrics.length,
      noteCount: this.midiNotes.length,
    };
    this.songSyncEnabled = this.midiNotes.length > 0 || this.songLyrics.length > 0;

    if (this.raceMetrics) {
      this.raceMetrics.song = this.songMeta;
    }

    return {
      ...loaded,
      songMeta: this.songMeta,
      lyricCount: this.songLyrics.length,
      noteCount: this.midiNotes.length,
    };
  }

  /** Elapsed seconds since race/song session start. */
  getSongElapsedSec() {
    if (!this.startedAt) return 0;
    return Math.max(0, (performance.now() - this.startedAt) / 1000);
  }

  /**
   * Active lyric line for the current song clock (null if none).
   * @param {number} [atSec]
   */
  getActiveLyric(atSec = this.getSongElapsedSec()) {
    if (!this.songLyrics.length) return null;
    const t = Number(atSec) || 0;
    let current = this.songLyrics[0];
    for (const line of this.songLyrics) {
      if (t >= line.start) current = line;
      if (t >= line.start && t < line.end) return line;
    }
    return current || null;
  }

  /**
   * MIDI notes sounding at (or nearest after) the given time — drives rhythm UI.
   * @param {number} [atSec]
   * @param {number} [windowSec=0.12]
   */
  getActiveMidiNotes(atSec = this.getSongElapsedSec(), windowSec = 0.12) {
    if (!this.midiNotes.length) return [];
    const t = Number(atSec) || 0;
    const w = Math.max(0.02, Number(windowSec) || 0.12);
    return this.midiNotes.filter((n) => t + w >= n.start && t <= n.end + w);
  }

  /**
   * Suggested race time limit from song duration (0 if unknown).
   */
  getSuggestedSongLimitSec() {
    const d = Number(this.songMeta?.duration) || 0;
    if (d > 0) return Math.min(3600, Math.ceil(d) + 5);
    if (!this.songLyrics.length) return 0;
    const last = this.songLyrics[this.songLyrics.length - 1];
    return Math.min(3600, Math.ceil((last?.end || 0) + 5));
  }

  /** Current sentence view for the 3D panel (race mode). */
  getRaceSentenceView() {
    if (this.playMode !== 'race' || !this.raceSentences.length) return null;
    const sent = this.raceSentences[this.raceSentenceIndex];
    if (!sent) return null;
    return {
      text: sent.text,
      charIndex: this.raceCharInSentence,
      chars: sent.chars,
      sentenceIndex: this.raceSentenceIndex,
      sentenceCount: this.raceSentences.length,
    };
  }

  getPool() {
    return this.practicePool.filter((c) => c.frequency <= this.maxFreq);
  }

  nextCharacter() {
    if (this.playMode === 'race') {
      this._advanceRace();
      return;
    }

    this._cancelDecompose();
    this.hideReveal();
    const pool = this.getPool().filter((c) => !this.recentChars.includes(c.char));
    const pickFrom = pool.length ? pool : this.getPool();
    if (!pickFrom.length) {
      this.target = charEntry('明') || { char: '明', cangjieCode: 'AB', quickCode: 'AB', roots: ['日', '月'], frequency: 1, pinyin: '', meaning: '' };
    } else {
      this.target = pickFrom[Math.floor(Math.random() * pickFrom.length)];
    }
    this.recentChars.push(this.target.char);
    if (this.recentChars.length > 8) this.recentChars.shift();

    this.buffer = '';
    this._charStartedAt = performance.now();
    this.keyboard.clearHints();
    this.hideCandidates();
    this._syncScreen('idle');
    this._tickHud();
  }

  /** True when the current target is the last typeable char of the passage. */
  isLastRaceCharacter() {
    if (this.playMode !== 'race' || !this.raceSentences.length) return false;
    const si = this.raceSentenceIndex;
    const ci = this.raceCharInSentence;
    if (si < 0 || si >= this.raceSentences.length) return true;
    const sent = this.raceSentences[si];
    if (!sent?.chars?.length) return si >= this.raceSentences.length - 1;
    return si >= this.raceSentences.length - 1 && ci >= sent.chars.length - 1;
  }

  _advanceRace() {
    this.hideReveal();
    this.hideCandidates();

    if (this.raceEnded) return;

    const sent = this.raceSentences[this.raceSentenceIndex];
    if (!sent?.chars?.length) {
      this._finishRace(true);
      return;
    }

    this.raceCharInSentence += 1;
    this.raceIndex += 1;

    // End of current sentence → next sentence
    if (this.raceCharInSentence >= sent.chars.length) {
      this.raceSentenceIndex += 1;
      this.raceCharInSentence = 0;
      if (this.raceSentenceIndex >= this.raceSentences.length) {
        this._finishRace(true);
        return;
      }
    }

    const nextTarget =
      this.raceSentences[this.raceSentenceIndex]?.chars?.[this.raceCharInSentence];
    if (!nextTarget) {
      // Guard: never assign undefined target (locks input / OOB)
      this._finishRace(true);
      return;
    }

    this.target = nextTarget;
    this.buffer = '';
    this.quickPicking = false;
    this._charStartedAt = performance.now();
    this.keyboard.clearHints();
    this._syncScreen('idle');
    this._emitRace();
    this._tickHud();
  }

  getRaceSummary(completed) {
    const elapsedMs = Math.max(0, performance.now() - (this.startedAt || performance.now()));
    const elapsedSec = elapsedMs / 1000;
    const total = this.raceSeq.length || 0;
    const done = Math.min(this.stats.completed, total);
    return {
      completed: !!completed,
      title: this.raceMetrics?.title || '文章競速',
      totalChars: total,
      typedChars: done,
      elapsedSec,
      elapsedLabel: formatRaceClock(elapsedSec),
      cpm: this.getCpm(),
      wpm: this.getWpm(),
      accuracy: this.getAccuracy(),
      streakBest: this.stats.bestStreak,
      raceLimitSec: this.raceLimitSec,
    };
  }

  _finishRace(completed) {
    if (this.raceEnded) return;
    this.raceEnded = true;
    this.running = false;
    this.stopTimer();
    this.hideCandidates();
    this.hideReveal();
    this.quickPicking = false;
    if (this._advanceTimer) {
      clearTimeout(this._advanceTimer);
      this._advanceTimer = null;
    }
    this.audio.finish();
    const summary = this.getRaceSummary(completed);
    this._emitRace({ finished: true, completed: !!completed, summary });
    this._tickHud();
    if (typeof this.onRaceComplete === 'function') {
      try {
        this.onRaceComplete(summary);
      } catch {
        /* ignore */
      }
    }
  }

  _checkRaceTime() {
    if (this.playMode !== 'race' || !this.raceLimitSec || this.raceEnded) return;
    const elapsed = (performance.now() - this.startedAt) / 1000;
    if (elapsed >= this.raceLimitSec) {
      this._finishRace(false);
    }
  }

  getRequired() {
    return getRequiredCode(this.target, this.mode);
  }

  /**
   * Native OS IME: user commits a Chinese character via system Cangjie/Quick.
   * Treat as a direct answer check against the target.
   */
  handleNativeChar(char) {
    if (!this.running || !this.target || this.raceEnded || this.revealOpen) return false;
    if (!char || !/[\u4e00-\u9fff]/.test(char)) return false;

    this.stats.totalKeys += 1;
    this.audio.keypress();

    if (char === this.target.char) {
      this.stats.correctKeys += 1;
      this.quickPicking = false;
      this.hideCandidates();
      this.buffer = '';
      this._onSuccess();
      this._tickHud();
      return true;
    }

    this.stats.streak = 0;
    this.audio.error();
    this._flashDom('bad');
    this._syncScreen('err');
    setTimeout(() => {
      if (this.revealOpen) return;
      this._syncScreen(this.buffer.length ? 'typing' : 'idle');
    }, 220);
    this._tickHud();
    return false;
  }

  /**
   * Process one Cangjie radical key (A–Z).
   * In 速成 mode, completing the required code opens candidate pick when ambiguous.
   * @param {string} letter
   * @returns {boolean} whether the key was accepted into the buffer
   */
  handleLetter(letter) {
    if (!this.running || !this.target || this.raceEnded) return;
    if (this.revealOpen) return;
    // While picking candidates, use 1–9 to highlight · Space to submit
    if (this.quickPicking) return;

    const L = letter.toUpperCase();
    if (!VALID_KEYS.has(L)) return;

    const required = this.getRequired();
    // Empty code = invalid target; skip forward in race instead of locking input
    if (!required) {
      if (this.playMode === 'race') this._advanceRace();
      return;
    }
    // Don't accept more keys once sequence is complete — wait for Space
    if (this.buffer.length >= required.length) {
      this._syncScreen('await-space');
      return;
    }

    this.audio.keypress();
    this.keyboard.press(L);
    this.stats.totalKeys += 1;

    const nextExpected = required[this.buffer.length];

    if (L !== nextExpected) {
      this.stats.streak = 0;
      this.audio.error();
      this.keyboard.flashError(L);
      this.buffer += L;
      this._syncScreen('err');
      this._flashDom('bad');
      this.hideCandidates();
      setTimeout(() => {
        if (this.revealOpen || this.quickPicking) return;
        this.buffer = this.buffer.slice(0, -1);
        this._syncScreen(this.buffer.length ? 'typing' : 'idle');
        this._tickHud();
      }, 220);
      this._tickHud();
      return;
    }

    this.stats.correctKeys += 1;
    this.keyboard.flashCorrect(L);
    this.buffer += L;

    if (this.buffer === required) {
      if (this.mode === 'quick') {
        // 速成: show candidates — Space submits selected
        this.enterQuickPick();
      } else {
        // 倉頡: buffer complete — must press Space to submit
        this._syncScreen('await-space');
      }
    } else {
      this.hideCandidates();
      this._syncScreen('typing');
    }
    this._tickHud();
  }

  /**
   * Mandatory Spacebar confirmation for all modes.
   * 倉頡: evaluate buffered radical sequence.
   * 速成: submit currently highlighted candidate.
   */
  /**
   * Space / submit: in Quick pick, commits highlighted (#1) candidate;
   * otherwise validates the current buffer against the required code.
   * @returns {boolean}
   */
  handleSpaceSubmit() {
    if (!this.running || !this.target || this.raceEnded || this.revealOpen) return false;

    if (this.mode === 'quick' && this.quickPicking) {
      return this.confirmQuickSelection();
    }

    // 倉頡 (or quick before pick — ignore empty)
    if (this.mode === 'cangjie' || (this.mode === 'quick' && !this.quickPicking)) {
      if (!this.buffer) return false;

      this.stats.totalKeys += 1;
      const required = this.getRequired();

      if (this.buffer === required) {
        this.stats.correctKeys += 1;
        this._onSuccess();
        this._tickHud();
        return true;
      }

      this.stats.streak = 0;
      this.audio.error();
      this._flashDom('bad');
      this._syncScreen('err');
      setTimeout(() => {
        if (this.revealOpen) return;
        this.buffer = '';
        this.hideCandidates();
        this._syncScreen('idle');
        this._tickHud();
      }, 280);
      this._tickHud();
      return false;
    }

    return false;
  }

  _isMobileUi() {
    return typeof document !== 'undefined' && document.body.classList.contains('is-mobile');
  }

  formatBufferDisplay(status) {
    const spaced = this.buffer ? [...this.buffer].join(' ') : '';
    const bracket = spaced ? `[ ${spaced} ]` : '[ ]';
    const mobile = this._isMobileUi();
    if (status === 'await-space' || (this.buffer && this.buffer === this.getRequired() && this.mode === 'cangjie')) {
      return mobile ? `${bracket} → 按空白鍵提交` : `${bracket} → Press [Space] to submit`;
    }
    if (status === 'pick' || this.quickPicking) {
      const pageItems = this.getPageCandidates?.() || [];
      const entry = pageItems[this.selectedCandidateIndex];
      const sel = entry ? ` (${this.selectedCandidateIndex + 1}.${entry.char})` : '';
      return mobile
        ? `${bracket} → 點選候選或按空白${sel}`
        : `${bracket} → Press [1-9] or [Space] to select${sel}`;
    }
    if (status === 'typing' && this.buffer) {
      return `${bracket} …`;
    }
    return this.buffer || '_';
  }

  /** Short radical buffer only — never instruction prose on the 3D panel. */
  formatPanelBuffer(status) {
    if (this._isMobileUi()) {
      return this.buffer ? [...this.buffer].join(' ') : '·';
    }
    return this.formatBufferDisplay(status);
  }

  /** After first+last keys: open Windows-IME style paginated candidates. */
  enterQuickPick() {
    const q = this.buffer.toUpperCase();
    this._candidateList = lookupQuickCandidates(q);
    // Ensure practice target exists in list (keep frequency order otherwise)
    if (this.target && !this._candidateList.some((e) => e.char === this.target.char)) {
      const tEntry = charEntry(this.target.char);
      if (tEntry && tEntry.quickCode === q) {
        this._candidateList = [...this._candidateList, tEntry];
      }
    }

    this.quickPicking = true;
    this.candidatePage = 0;
    this.selectedCandidateIndex = 0; // Windows default highlight = #1

    this.renderCandidatePage();
    this._syncScreen('pick');
  }

  getCandidatePageCount() {
    const n = this._candidateList?.length || 0;
    return Math.max(1, Math.ceil(n / QUICK_PAGE_SIZE));
  }

  getPageCandidates() {
    const start = this.candidatePage * QUICK_PAGE_SIZE;
    return (this._candidateList || []).slice(start, start + QUICK_PAGE_SIZE);
  }

  renderCandidatePage() {
    const pageItems = this.getPageCandidates();
    const pages = this.getCandidatePageCount();
    const panel = document.getElementById('candidate-panel');
    const listEl = document.getElementById('candidate-list');
    const codeLabel = document.getElementById('candidate-code-label');
    const pageLabel = document.getElementById('candidate-page-label');
    const pageText = `${this.candidatePage + 1} / ${pages}`;
    const codeText = this.buffer || '—';

    if (this.mobileUi) {
      this.mobileUi.renderCandidates({
        items: pageItems,
        selectedIndex: this.selectedCandidateIndex,
        code: codeText,
        pageLabel: pageText,
        page: this.candidatePage,
        pages,
        total: this._candidateList?.length || 0,
      });
    }

    if (codeLabel) codeLabel.textContent = this.buffer.toUpperCase() || '—';
    if (pageLabel) {
      pageLabel.textContent = `${this.candidatePage + 1} / ${pages}`;
    }

    if (listEl) {
      listEl.innerHTML = '';
      if (!pageItems.length) {
        listEl.innerHTML = '<span class="candidate-empty">無候選</span>';
      } else {
        pageItems.forEach((entry, i) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'candidate-item';
          btn.dataset.pageIndex = String(i);
          btn.setAttribute('role', 'option');
          if (this.target && entry.char === this.target.char) btn.classList.add('is-target');
          if (i === this.selectedCandidateIndex) btn.classList.add('is-selected');
          btn.innerHTML = `<span class="candidate-num">${i + 1}.</span><span class="candidate-char">${entry.char}</span>`;
          btn.title = `${i + 1}. ${entry.char} · 倉頡 ${entry.cangjieCode}`;
          btn.addEventListener('click', () => this.commitPageCandidate(i));
          listEl.appendChild(btn);
        });
      }
    }

    if (panel) panel.classList.remove('hidden');
    this._updatePickOverlay();
  }

  _updatePickOverlay() {
    const pages = this.getCandidatePageCount();
    const label = this.formatBufferDisplay('pick');
    const bufEl = document.getElementById('typed-buffer');
    if (bufEl) {
      bufEl.textContent = label;
      bufEl.classList.remove('error', 'success');
      bufEl.classList.add('picking');
    }
    const mobile = this._isMobileUi();
    this.screen.setContent({
      char: this.target?.char || '—',
      buffer: this.formatPanelBuffer('pick'),
      modeLabel: '速成',
      status: 'idle',
      // Keep instruction off the 3D card on mobile — guidance lives in zone-guide / candidates
      context: mobile ? '' : `1–9 選字 · Space=#1 · ${this.candidatePage + 1}/${pages}頁`,
    });
  }

  /** Highlight slot 0–8 on current page (visual only). */
  setCandidateHighlight(pageIndex) {
    const pageItems = this.getPageCandidates();
    if (!pageItems.length) return;
    const i = Math.max(0, Math.min(pageIndex, pageItems.length - 1));
    this.selectedCandidateIndex = i;
    const listEl = document.getElementById('candidate-list');
    if (listEl) {
      listEl.querySelectorAll('.candidate-item').forEach((el) => {
        const idx = Number(el.dataset.pageIndex);
        el.classList.toggle('is-selected', idx === i);
      });
    }
    this.mobileUi?.renderCandidates({
      items: pageItems,
      selectedIndex: this.selectedCandidateIndex,
      code: this.buffer || '—',
      pageLabel: `${this.candidatePage + 1} / ${this.getCandidatePageCount()}`,
      page: this.candidatePage,
      pages: this.getCandidatePageCount(),
      total: this._candidateList?.length || 0,
    });
    this._updatePickOverlay();
    this.audio.keypress();
  }

  nextCandidatePage() {
    if (!this.quickPicking) return;
    const pages = this.getCandidatePageCount();
    if (this.candidatePage >= pages - 1) return;
    this.candidatePage += 1;
    this.selectedCandidateIndex = 0;
    this.renderCandidatePage();
    this.audio.keypress();
  }

  prevCandidatePage() {
    if (!this.quickPicking) return;
    if (this.candidatePage <= 0) return;
    this.candidatePage -= 1;
    this.selectedCandidateIndex = 0;
    this.renderCandidatePage();
    this.audio.keypress();
  }

  /**
   * Number key 1–9: immediately select & submit that candidate (速成).
   */
  /**
   * Commit a 速成 candidate from the current page (index 0–8 → keys 1–9).
   * @param {number} pageIndex
   * @returns {boolean}
   */
  commitPageCandidate(pageIndex) {
    if (this.raceEnded || this.revealOpen) return false;
    if (!this.quickPicking) return false;
    const pageItems = this.getPageCandidates();
    const entry = pageItems[pageIndex];
    if (!entry) return false;
    this.selectedCandidateIndex = pageIndex;
    this.setCandidateHighlight(pageIndex);
    return this._commitEntry(entry);
  }

  /** Space = fallback confirm Candidate #1 (or current highlight if changed by click). */
  confirmQuickSelection() {
    if (!this.quickPicking || this.revealOpen) return false;
    const pageItems = this.getPageCandidates();
    // Space defaults to #1 unless user clicked another slot (still prefer #1 per rule)
    const entry = pageItems[0] || pageItems[this.selectedCandidateIndex];
    if (!entry) return false;
    this.selectedCandidateIndex = 0;
    return this._commitEntry(entry);
  }

  _commitEntry(entry) {
    if (!this.running || !this.target || !entry) return false;
    this.stats.totalKeys += 1;

    if (entry.char === this.target.char) {
      this.stats.correctKeys += 1;
      this.quickPicking = false;
      this.hideCandidates();
      this._onSuccess();
      this._tickHud();
      return true;
    }

    this.stats.streak = 0;
    this.audio.error();
    this._flashDom('bad');
    this._tickHud();
    return false;
  }

  showCandidates(quickCode, { intoReveal = false } = {}) {
    const list = lookupQuickCandidates(quickCode, { limit: 27 });
    if (intoReveal) {
      const block = document.getElementById('reveal-candidates');
      const listEl = document.getElementById('reveal-candidate-list');
      if (block) block.classList.remove('hidden');
      if (listEl) {
        listEl.innerHTML = '';
        list.forEach((entry, i) => {
          const span = document.createElement('span');
          span.className = 'candidate-item';
          if (this.target && entry.char === this.target.char) span.classList.add('is-target');
          span.innerHTML = `<span class="candidate-num">${(i % QUICK_PAGE_SIZE) + 1}.</span><span class="candidate-char">${entry.char}</span>`;
          listEl.appendChild(span);
        });
      }
    }
    return list;
  }

  hideCandidates() {
    const panel = document.getElementById('candidate-panel');
    if (panel) panel.classList.add('hidden');
    this.mobileUi?.hideCandidates();
    this._candidateList = [];
    this.quickPicking = false;
    this.selectedCandidateIndex = 0;
    this.candidatePage = 0;
    const bufEl = document.getElementById('typed-buffer');
    if (bufEl) bufEl.classList.remove('picking');
  }

  _onSuccess() {
    const elapsed = performance.now() - this._charStartedAt;
    this.stats.charTimes.push(elapsed);
    this.stats.completed += 1;
    this.stats.streak += 1;
    this.stats.bestStreak = Math.max(this.stats.bestStreak, this.stats.streak);

    const raceFinished = this.playMode === 'race' && this.isLastRaceCharacter();

    this.audio.success();
    this._syncScreen('ok');
    this._flashDom('ok');

    if (this.playMode === 'race') this._emitRace();

    // Passage complete — stop immediately (no OOB next-char advance)
    if (raceFinished) {
      if (this._advanceTimer) {
        clearTimeout(this._advanceTimer);
        this._advanceTimer = null;
      }
      // Brief beat so the last glyph flash / candidate tap can settle
      this._advanceTimer = setTimeout(() => {
        this._finishRace(true);
      }, 80);
      return;
    }

    // Fast Practice, or race without breakdown: continuous flow
    const skipBreakdown =
      this.fastPractice || (this.playMode === 'race' && !this.raceBreakdown);
    if (skipBreakdown) {
      const code = [...(this.target?.cangjieCode || '')];
      code.forEach((letter, i) => {
        setTimeout(() => this.keyboard.pulseKey(letter, 220), i * 70);
      });
      if (this._advanceTimer) clearTimeout(this._advanceTimer);
      this._advanceTimer = setTimeout(() => {
        if (this.running && !this.raceEnded) this.nextCharacter();
      }, this.playMode === 'race' ? 120 : 180);
      return;
    }

    // 拆碼解析視窗 2.5s (drill, or race with toggle on)
    const delay =
      this.revealDelayMs === 0 ? 0 : this.SUCCESS_BREAKDOWN_MS || 2500;
    this.showReveal(false, {
      autoAdvance: delay > 0,
      durationMs: delay,
    });
  }

  /**
   * Backspace: exit candidate pick (clear buffer) or delete the last radical.
   * No-op while the reveal modal is open.
   */
  backspace() {
    if (this.revealOpen) return;
    if (this.quickPicking) {
      this.hideCandidates();
      this.buffer = '';
      this._syncScreen('idle');
      this._tickHud();
      return;
    }
    if (!this.buffer) return;
    this.buffer = this.buffer.slice(0, -1);
    this._syncScreen('idle');
    this._tickHud();
  }

  showReveal(fromHint = true, { autoAdvance = false, durationMs = 0 } = {}) {
    if (!this.target) return;
    this._cancelDecompose();
    this._clearRevealCountdown();
    this.revealFrozen = false;
    this._setFreezeUi(false);

    const t = this.target;
    const modal = document.getElementById('reveal-modal');
    document.getElementById('reveal-char').textContent = t.char;
    document.getElementById('reveal-pinyin').textContent = fromHint
      ? '拆碼提示'
      : '拆碼解析 · 輸入完成';
    const meaningBits = [];
    if (t.pinyin) meaningBits.push(t.pinyin);
    if (t.meaning) meaningBits.push(t.meaning);
    meaningBits.push(`碼長 ${t.cangjieCode.length} · 難度 ${frequencyFromCode(t.cangjieCode)}`);
    document.getElementById('reveal-meaning').textContent = meaningBits.join(' · ');
    document.getElementById('reveal-decomp').textContent = formatDecomposition(t);
    document.getElementById('reveal-cangjie').textContent = t.cangjieCode;
    document.getElementById('reveal-quick').textContent = t.quickCode;

    const radicalRow = document.getElementById('reveal-radicals');
    if (radicalRow) {
      radicalRow.innerHTML = '';
      const letters = [...(t.cangjieCode || '').toUpperCase()];
      letters.forEach((letter, i) => {
        if (i) {
          const plus = document.createElement('span');
          plus.className = 'reveal-radical-plus';
          plus.textContent = '+';
          radicalRow.appendChild(plus);
        }
        const chip = document.createElement('span');
        chip.className = 'reveal-radical-chip';
        chip.innerHTML = `<strong>${CANGJIE_RADICALS[letter] || '·'}</strong><em>${letter}</em>`;
        radicalRow.appendChild(chip);
      });
    }

    modal.classList.remove('hidden');
    document.body.classList.add('reveal-open');
    this.revealOpen = true;
    this.hideCandidates();

    // Always show same 速成-code neighbours on breakdown
    this.showCandidates(t.quickCode, { intoReveal: true });

    // Close options dropdown so it cannot overlap the modal
    const settings = document.getElementById('settings-panel');
    if (settings) settings.classList.add('hidden');
    const gear = document.getElementById('btn-settings');
    if (gear) gear.setAttribute('aria-expanded', 'false');

    if (autoAdvance) {
      this.startRevealCountdown(durationMs);
    } else {
      this.startRevealCountdown(0);
    }

    this._decompAbort = new AbortController();
    playDecomposeAnimation({
      charObj: t,
      keyboard: this.keyboard,
      stepsContainer: document.getElementById('decomp-steps'),
      structureEl: document.getElementById('structure-tag'),
      stepDelay: 400,
      signal: this._decompAbort.signal,
      onStep: (step) => {
        if (fromHint) this.audio.keypress();
        this.screen.setContent({
          char: t.char,
          buffer: `${step.radical} · ${step.letter}`,
          modeLabel: this.mode === 'quick' ? '速成' : '倉頡',
          status: 'idle',
          context: step.label,
          sentence: this.getRaceSentenceView(),
        });
      },
    }).then(() => {
      if (!this._decompAbort?.signal.aborted) {
        this._syncScreen(fromHint ? 'idle' : 'ok');
      }
    });

    if (fromHint) this.audio.keypress();
  }

  hideReveal() {
    this._cancelDecompose();
    this._clearRevealCountdown();
    this.revealOpen = false;
    this.revealFrozen = false;
    this._revealAuto = false;
    this._setFreezeUi(false);
    document.body.classList.remove('reveal-open');
    const modal = document.getElementById('reveal-modal');
    if (modal) modal.classList.add('hidden');
  }

  toggleSound() {
    return this.audio.toggle();
  }

  _syncScreen(status) {
    const mobile = this._isMobileUi();
    const sentenceView = this.getRaceSentenceView();
    const raceCtx = sentenceView
      ? `句 ${sentenceView.sentenceIndex + 1}/${sentenceView.sentenceCount}`
      : this.playMode === 'race' && this.raceSeq.length
        ? `${this.raceIndex + 1}/${this.raceSeq.length}`
        : null;

    const displayBuf = this.formatBufferDisplay(status);
    let context = raceCtx;
    if (!mobile) {
      if (status === 'await-space') context = 'Press [Space] to submit';
      if (status === 'pick' || this.quickPicking) context = 'Press [1-9] or [Space]';
      if (status === 'typing' && this.buffer) context = '繼續輸入…';
      if (sentenceView && status !== 'await-space' && status !== 'pick') {
        context = raceCtx;
      }
    } else {
      context = raceCtx || '';
    }

    this.screen.setContent({
      char: this.target?.char || '—',
      buffer: this.formatPanelBuffer(status),
      modeLabel: this.mode === 'quick' ? '速成' : '倉頡',
      status: status === 'err' ? 'err' : status === 'ok' ? 'ok' : 'idle',
      context,
      sentence: sentenceView,
    });

    const bufEl = document.getElementById('typed-buffer');
    if (bufEl) {
      bufEl.textContent = displayBuf;
      bufEl.classList.remove('error', 'success', 'picking', 'await-space');
      if (status === 'err') bufEl.classList.add('error');
      if (status === 'ok') bufEl.classList.add('success');
      if (status === 'pick' || this.quickPicking) bufEl.classList.add('picking');
      if (status === 'await-space') bufEl.classList.add('await-space');
    }
  }

  _flashDom(kind) {
    const el = document.getElementById('flash');
    if (!el) return;
    el.classList.remove('ok', 'bad');
    void el.offsetWidth;
    el.classList.add(kind === 'ok' ? 'ok' : 'bad');
    setTimeout(() => el.classList.remove('ok', 'bad'), 280);
  }

  getCpm() {
    const elapsedMin = Math.max((performance.now() - this.startedAt) / 60000, 1 / 60);
    return Math.round(this.stats.completed / elapsedMin);
  }

  getWpm() {
    return this.getCpm();
  }

  getAccuracy() {
    if (this.stats.totalKeys === 0) return 100;
    return Math.round((this.stats.correctKeys / this.stats.totalKeys) * 100);
  }

  getElapsedLabel() {
    let sec = Math.floor((performance.now() - this.startedAt) / 1000);
    if (this.playMode === 'race' && this.raceLimitSec > 0) {
      sec = Math.max(0, this.raceLimitSec - sec);
    }
    return formatRaceClock(sec);
  }

  _emitRace(extra = {}) {
    if (typeof this.onRaceUpdate !== 'function') return;
    const total = this.raceSeq.length || 1;
    const done = Math.min(this.stats.completed, total);
    const remain = this.getRaceTimeRemainingSec();
    const songElapsed = this.songSyncEnabled ? this.getSongElapsedSec() : 0;
    const activeLyric = this.songSyncEnabled ? this.getActiveLyric(songElapsed) : null;
    const activeNotes = this.songSyncEnabled ? this.getActiveMidiNotes(songElapsed) : [];
    this.onRaceUpdate({
      progress: done / total,
      done,
      total: this.raceSeq.length,
      cpm: this.running || this.raceEnded ? this.getCpm() : 0,
      wpm: this.running || this.raceEnded ? this.getWpm() : 0,
      metrics: this.raceMetrics,
      raceLimitSec: this.raceLimitSec,
      timeProgress: this.raceLimitSec ? this.getRaceTimeProgress() : 0,
      timeRemainingSec: remain,
      timerLabel: this.getElapsedLabel(),
      songSync: this.songSyncEnabled,
      songElapsed,
      activeLyric,
      activeNotes,
      songMeta: this.songMeta,
      ...extra,
    });
  }

  _tickHud() {
    if (typeof this.onHudUpdate === 'function') {
      this.onHudUpdate({
        wpm: this.running || this.raceEnded ? this.getWpm() : 0,
        cpm: this.running || this.raceEnded ? this.getCpm() : 0,
        accuracy: this.getAccuracy(),
        streak: this.stats.streak,
        timer: this.running || this.raceEnded ? this.getElapsedLabel() : '0:00',
        mode: this.mode,
        playMode: this.playMode,
        sound: this.audio.enabled,
        raceLimit: this.raceLimitSec,
      });
    }
  }
}

export function buildRefSheet() {
  const grid = document.getElementById('ref-grid');
  if (!grid) return;
  grid.innerHTML = '';
  const order = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter((k) => CANGJIE_RADICALS[k]);
  order.forEach((letter) => {
    const cell = document.createElement('div');
    cell.className = 'ref-cell';
    cell.innerHTML = `<span class="letter">${letter}</span><span class="radical">${CANGJIE_RADICALS[letter]}</span>`;
    grid.appendChild(cell);
  });
}
