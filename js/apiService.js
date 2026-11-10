/**
 * Song media API client — YouTube search → lyrics + MIDI for TypingGame.
 *
 * Configure override via:
 *   window.SONG_API_BASE = 'https://process-song-media-....run.app'
 * or localStorage key `vincy-song-api-base`.
 */

const DEFAULT_API_BASE =
  'https://process-song-media-933297714207.asia-east1.run.app';

const STORAGE_KEY = 'vincy-song-api-base';

/**
 * @returns {string} Cloud Run / Functions base URL (no trailing slash)
 */
export function getSongApiBase() {
  try {
    if (typeof window !== 'undefined' && window.SONG_API_BASE) {
      return String(window.SONG_API_BASE).replace(/\/$/, '');
    }
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return stored.replace(/\/$/, '');
  } catch {
    /* ignore */
  }
  return DEFAULT_API_BASE.replace(/\/$/, '');
}

/**
 * @param {string} base
 */
export function setSongApiBase(base) {
  const cleaned = String(base || '').trim().replace(/\/$/, '');
  try {
    if (cleaned) localStorage.setItem(STORAGE_KEY, cleaned);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  return cleaned || getSongApiBase();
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

  const base = getSongApiBase();
  const url = `${base}/process-song-media`;
  const timeoutMs = opts.timeoutMs ?? 600_000; // basic-pitch can be slow

  const ctrl = opts.signal ? null : new AbortController();
  const signal = opts.signal || ctrl.signal;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: q }),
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
