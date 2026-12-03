/**
 * Song media API client — YouTube search → lyrics + MIDI for TypingGame.
 *
 * Auth: sends `X-API-Key` (and `Authorization: Bearer`) from:
 *   1. window.SONG_API_SECRET / window.SONG_API_KEY
 *   2. localStorage `vincy-song-api-secret`
 *   3. Netlify-injected `js/apiConfig.generated.js` (SONG_API_SECRET env)
 *
 * Base URL override:
 *   window.SONG_API_BASE or localStorage `vincy-song-api-base` or generated config.
 */

import {
  SONG_API_SECRET as DEFAULT_SECRET,
  SONG_API_BASE as DEFAULT_BASE,
} from './apiConfig.defaults.js';

const STORAGE_BASE_KEY = 'vincy-song-api-base';
const STORAGE_SECRET_KEY = 'vincy-song-api-secret';
const STORAGE_YT_COOKIES_KEY = 'vincy-youtube-cookies';

/** @type {string} */
let generatedSecret = DEFAULT_SECRET;
/** @type {string} */
let generatedBase = DEFAULT_BASE;

try {
  const mod = await import('./apiConfig.generated.js');
  if (mod?.SONG_API_SECRET) generatedSecret = String(mod.SONG_API_SECRET);
  if (mod?.SONG_API_BASE) generatedBase = String(mod.SONG_API_BASE);
} catch {
  /* generated file missing until Netlify/local write-api-config runs */
}

/**
 * @returns {string} Cloud Run / Functions base URL (no trailing slash)
 */
export function getSongApiBase() {
  try {
    if (typeof window !== 'undefined' && window.SONG_API_BASE) {
      return String(window.SONG_API_BASE).replace(/\/$/, '');
    }
    const stored = localStorage.getItem(STORAGE_BASE_KEY);
    if (stored) return stored.replace(/\/$/, '');
  } catch {
    /* ignore */
  }
  return String(generatedBase || DEFAULT_BASE).replace(/\/$/, '');
}

/**
 * @param {string} base
 */
export function setSongApiBase(base) {
  const cleaned = String(base || '').trim().replace(/\/$/, '');
  try {
    if (cleaned) localStorage.setItem(STORAGE_BASE_KEY, cleaned);
    else localStorage.removeItem(STORAGE_BASE_KEY);
  } catch {
    /* ignore */
  }
  return cleaned || getSongApiBase();
}

/**
 * Shared secret for Cloud Run Flask gate.
 * @returns {string}
 */
export function getSongApiSecret() {
  try {
    if (typeof window !== 'undefined') {
      const w = window.SONG_API_SECRET || window.SONG_API_KEY;
      if (w) return String(w).trim();
    }
    const stored = localStorage.getItem(STORAGE_SECRET_KEY);
    if (stored) return stored.trim();
  } catch {
    /* ignore */
  }
  return String(generatedSecret || DEFAULT_SECRET || '').trim();
}

/**
 * @param {string} secret
 */
export function setSongApiSecret(secret) {
  const cleaned = String(secret || '').trim();
  try {
    if (cleaned) localStorage.setItem(STORAGE_SECRET_KEY, cleaned);
    else localStorage.removeItem(STORAGE_SECRET_KEY);
  } catch {
    /* ignore */
  }
  return cleaned || getSongApiSecret();
}

/**
 * Headers for authenticated song API calls.
 * @returns {Record<string, string>}
 */
export function songApiAuthHeaders() {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  const secret = getSongApiSecret();
  if (secret) {
    headers['X-API-Key'] = secret;
    headers.Authorization = `Bearer ${secret}`;
  }
  return headers;
}

/**
 * Netscape cookies.txt text used to pass YouTube's bot check from Cloud Run.
 * @returns {string}
 */
export function getYoutubeCookies() {
  try {
    if (typeof window !== 'undefined' && window.YOUTUBE_COOKIES) {
      return String(window.YOUTUBE_COOKIES);
    }
    return localStorage.getItem(STORAGE_YT_COOKIES_KEY) || '';
  } catch {
    return '';
  }
}

/**
 * @param {string} text Netscape cookies.txt contents
 */
export function setYoutubeCookies(text) {
  const cleaned = String(text || '').trim();
  try {
    if (cleaned) localStorage.setItem(STORAGE_YT_COOKIES_KEY, cleaned);
    else localStorage.removeItem(STORAGE_YT_COOKIES_KEY);
  } catch {
    /* ignore quota */
  }
  return cleaned;
}

export function clearYoutubeCookies() {
  return setYoutubeCookies('');
}

export function hasYoutubeCookies() {
  const t = getYoutubeCookies();
  return t.includes('youtube.com') || t.includes('\t');
}

/**
 * @typedef {{ text: string, start: number, end: number }} LyricBlock
 * @typedef {{ start: number, end: number, pitch: number, amplitude?: number }} MidiNote
 * @typedef {{
 *   title: string,
 *   videoId?: string,
 *   duration?: number,
 *   url?: string,
 *   lyrics: LyricBlock[],
 *   midiData: string,
 *   midiNotes: MidiNote[],
 *   midiMime?: string,
 * }} SongMediaResponse
 */

/**
 * POST /process-song-media with a YouTube search query.
 * @param {string} query
 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<SongMediaResponse>}
 */
export async function processSongMedia(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) throw new Error('請輸入歌曲名稱或關鍵字');

  if (!getSongApiSecret()) {
    throw new Error(
      '缺少 API 金鑰：請在 Netlify 設定 SONG_API_SECRET，或於主控台執行 localStorage.setItem("vincy-song-api-secret", "…")'
    );
  }

  const youtubeCookies = (opts.youtubeCookies || getYoutubeCookies() || '').trim();
  if (!youtubeCookies) {
    throw new Error(
      '需要 YouTube cookies：請先上傳 cookies.txt（擴充功能 Get cookies.txt LOCALLY，在 youtube.com 登入後匯出）'
    );
  }

  const base = getSongApiBase();
  const url = `${base}/process-song-media`;
  const timeoutMs = opts.timeoutMs ?? 600_000; // basic-pitch can be slow

  const ctrl = opts.signal ? null : new AbortController();
  const signal = opts.signal || ctrl.signal;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: songApiAuthHeaders(),
      body: JSON.stringify({ query: q, youtubeCookies }),
      signal,
    });

    let body = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      body = await res.json();
    } else {
      const text = await res.text();
      throw new Error(text || `HTTP ${res.status}`);
    }

    if (res.status === 401) {
      throw new Error('API 金鑰無效或未授權（401）');
    }
    if (!res.ok) {
      throw new Error(body?.error || `API error ${res.status}`);
    }

    return normalizeSongMedia(body);
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('歌曲處理逾時，請稍後再試或換一首較短的歌');
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {any} raw
 * @returns {SongMediaResponse}
 */
export function normalizeSongMedia(raw) {
  const lyrics = Array.isArray(raw?.lyrics)
    ? raw.lyrics
        .map((b) => ({
          text: String(b?.text || '').trim(),
          start: Number(b?.start) || 0,
          end: Number(b?.end) || 0,
        }))
        .filter((b) => b.text)
    : [];

  const midiNotes = Array.isArray(raw?.midiNotes)
    ? raw.midiNotes
        .map((n) => ({
          start: Number(n?.start) || 0,
          end: Number(n?.end) || 0,
          pitch: Number(n?.pitch) || 0,
          amplitude: Number(n?.amplitude) || 0,
        }))
        .filter((n) => n.end > n.start)
    : [];

  return {
    title: String(raw?.title || '未知歌曲'),
    videoId: raw?.videoId ? String(raw.videoId) : '',
    duration: Number(raw?.duration) || 0,
    url: raw?.url ? String(raw.url) : '',
    lyrics,
    midiData: typeof raw?.midiData === 'string' ? raw.midiData : '',
    midiNotes,
    midiMime: raw?.midiMime || 'audio/midi',
  };
}

/**
 * Join lyric blocks into race passage text (newline between timed lines).
 * @param {LyricBlock[]} lyrics
 */
export function lyricsToRaceText(lyrics) {
  return (lyrics || [])
    .map((b) => b.text)
    .filter(Boolean)
    .join('\n');
}

/**
 * Decode base64 MIDI into a Blob URL for optional playback / inspection.
 * @param {string} b64
 * @param {string} [mime='audio/midi']
 */
export function midiDataToObjectUrl(b64, mime = 'audio/midi') {
  if (!b64) return null;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime });
  return URL.createObjectURL(blob);
}
