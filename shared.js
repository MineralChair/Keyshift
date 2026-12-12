// Shared constants and pure helpers for the background worker and the popup.

export const EQ_BANDS = [
  { type: 'lowshelf', freq: 60, q: 0.7, label: '60' },
  { type: 'peaking', freq: 170, q: 1.0, label: '170' },
  { type: 'peaking', freq: 450, q: 1.0, label: '450' },
  { type: 'peaking', freq: 1200, q: 1.0, label: '1.2k' },
  { type: 'peaking', freq: 3500, q: 1.0, label: '3.5k' },
  { type: 'highshelf', freq: 10000, q: 0.7, label: '10k' },
];

// Gains in dB for the six bands above.
export const EQ_PRESETS = [
  { group: 'Tone', name: 'Flat', gains: [0, 0, 0, 0, 0, 0] },
  { group: 'Tone', name: 'Bass boost', gains: [7, 4, 1, 0, 0, 0] },
  { group: 'Tone', name: 'Bass cut', gains: [-10, -6, -2, 0, 0, 0] },
  { group: 'Tone', name: 'Treble boost', gains: [0, 0, 0, 1, 4, 7] },
  { group: 'Tone', name: 'Treble cut', gains: [0, 0, 0, -1, -5, -9] },
  { group: 'Tone', name: 'Loudness', gains: [6, 3, -1, -1, 2, 5] },
  { group: 'Tone', name: 'Warm', gains: [3, 3, 1, -1, -2, -3] },
  { group: 'Tone', name: 'Bright', gains: [-1, -1, 0, 2, 4, 5] },
  { group: 'Voice', name: 'Speech clarity', gains: [-6, -4, -2, 3, 5, 1] },
  { group: 'Voice', name: 'Vocal presence', gains: [-1, -1, -1, 3, 4, 1] },
  { group: 'Voice', name: 'De-mud', gains: [0, -2, -5, 0, 1, 1] },
  { group: 'Voice', name: 'Harshness cut', gains: [0, 0, 0, -2, -5, -2] },
  { group: 'Practice', name: 'Bass focus', gains: [6, 5, 0, -4, -6, -8] },
  { group: 'Practice', name: 'Guitar focus', gains: [-8, -4, 2, 4, 3, -3] },
  { group: 'Practice', name: 'Mid scoop', gains: [3, 1, -4, -5, 1, 3] },
];

export const TUNING_PRESETS = [
  { hz: 440, name: 'Concert' },
  { hz: 432, name: 'Verdi' },
  { hz: 442, name: 'Orchestral' },
  { hz: 443, name: 'Orchestral (high)' },
  { hz: 415, name: 'Baroque' },
  { hz: 392, name: 'French baroque' },
  { hz: 466, name: 'Chorton' },
];

export const INTERVALS = ['Unison', 'Minor 2nd', 'Major 2nd', 'Minor 3rd', 'Major 3rd', 'Perfect 4th',
  'Tritone', 'Perfect 5th', 'Minor 6th', 'Major 6th', 'Minor 7th', 'Major 7th'];

export function intervalName(semis) {
  const a = Math.abs(Math.round(semis));
  const oct = Math.floor(a / 12), rem = a % 12;
  if (a === 0) return 'Unison';
  if (rem === 0) return oct === 1 ? 'Octave' : `${oct} octaves`;
  return oct ? `${oct} oct + ${INTERVALS[rem]}` : INTERVALS[rem];
}

export const DEFAULT_SETTINGS = {
  semis: 0,
  cents: 0,
  speed: 1,
  preservePitch: true,
  volume: 1,
  muted: false,
  eq: { on: false, preset: 'Flat', gains: [0, 0, 0, 0, 0, 0] },
  vocal: { on: false, amount: 0.8, low: 150, high: 7000 },
  reverb: { on: false, mix: 0.25, size: 0.5, damping: 0.5, predelay: 20 },
  tuning: { track: 440, instrument: 440 },
};

export const DEFAULT_DATA = {
  loop: { a: null, b: null, on: false },
  pause: 0, // seconds to wait at the start of each repeat
  trainer: { on: false, start: 0.7, target: 1, step: 0.05, reps: 2 },
  markers: [], // { t, label }
  clips: [],   // { a, b, label }
};

// Shortcut bindings: { code, alt, shift } (KeyboardEvent.code). Ctrl/Cmd are never used.
export const ACTIONS = [
  { id: 'pitchUp', label: 'Transpose up', group: 'Pitch', page: [{ code: 'ArrowUp', alt: true }], popup: [{ code: 'ArrowUp' }] },
  { id: 'pitchDown', label: 'Transpose down', group: 'Pitch', page: [{ code: 'ArrowDown', alt: true }], popup: [{ code: 'ArrowDown' }] },
  { id: 'finePitchUp', label: 'Fine tune up (+5¢)', group: 'Pitch', page: [{ code: 'ArrowUp', alt: true, shift: true }], popup: [{ code: 'ArrowUp', shift: true }] },
  { id: 'finePitchDown', label: 'Fine tune down (−5¢)', group: 'Pitch', page: [{ code: 'ArrowDown', alt: true, shift: true }], popup: [{ code: 'ArrowDown', shift: true }] },
  { id: 'resetPitch', label: 'Reset pitch', group: 'Pitch', page: [{ code: 'Digit0', alt: true }], popup: [{ code: 'Digit0' }] },
  { id: 'speedUp', label: 'Speed up', group: 'Speed', page: [{ code: 'Period', alt: true }], popup: [{ code: 'Period' }] },
  { id: 'speedDown', label: 'Speed down', group: 'Speed', page: [{ code: 'Comma', alt: true }], popup: [{ code: 'Comma' }] },
  { id: 'resetSpeed', label: 'Reset speed', group: 'Speed', page: [{ code: 'Digit0', alt: true, shift: true }], popup: [{ code: 'Backspace' }] },
  { id: 'togglePreserve', label: 'Preserve pitch on/off', group: 'Speed', page: [], popup: [{ code: 'KeyV' }] },
  { id: 'volumeUp', label: 'Volume up', group: 'Volume', page: [{ code: 'Equal', alt: true }], popup: [{ code: 'Equal' }] },
  { id: 'volumeDown', label: 'Volume down', group: 'Volume', page: [{ code: 'Minus', alt: true }], popup: [{ code: 'Minus' }] },
  { id: 'toggleMute', label: 'Mute / unmute', group: 'Volume', page: [], popup: [{ code: 'KeyM' }] },
  { id: 'playPause', label: 'Play / pause', group: 'Playback', page: [], popup: [{ code: 'Space' }] },
  { id: 'seekBack', label: 'Skip back', group: 'Playback', page: [], popup: [{ code: 'ArrowLeft' }] },
  { id: 'seekForward', label: 'Skip forward', group: 'Playback', page: [], popup: [{ code: 'ArrowRight' }] },
  { id: 'setA', label: 'Set loop start (A)', group: 'Loop', page: [{ code: 'BracketLeft', alt: true }], popup: [{ code: 'BracketLeft' }] },
  { id: 'setB', label: 'Set loop end (B)', group: 'Loop', page: [{ code: 'BracketRight', alt: true }], popup: [{ code: 'BracketRight' }] },
  { id: 'toggleLoop', label: 'Loop on/off', group: 'Loop', page: [{ code: 'KeyL', alt: true }], popup: [{ code: 'KeyL' }] },
  { id: 'clearLoop', label: 'Clear loop', group: 'Loop', page: [], popup: [{ code: 'Backslash' }] },
  { id: 'jumpA', label: 'Jump to loop start', group: 'Loop', page: [{ code: 'KeyJ', alt: true }], popup: [{ code: 'KeyJ' }] },
  { id: 'addMarker', label: 'Add marker', group: 'Markers', page: [{ code: 'KeyK', alt: true }], popup: [{ code: 'KeyK' }] },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
    id: `marker${n}`, label: `Jump to marker ${n}`, group: 'Markers',
    page: [{ code: `Digit${n}`, alt: true, shift: true }], popup: [{ code: `Digit${n}` }],
  })),
  { id: 'toggleBypass', label: 'Hear original (bypass)', group: 'General', page: [{ code: 'KeyB', alt: true }], popup: [{ code: 'KeyB' }] },
];

export function defaultShortcuts(kind) {
  const out = {};
  for (const a of ACTIONS) out[a.id] = (a[kind] || []).map(({ code, alt, shift }) => ({ code, alt: !!alt, shift: !!shift }));
  return out;
}

export const DEFAULT_PREFS = {
  remember: 'site',       // 'site' | 'page' | 'off'
  quality: 'med',         // 'low' | 'med' | 'high'  -> FFT 1024 / 2048 / 4096
  pitchRange: 12,         // ±12 | ±24 | ±36 | ±48
  speedMax: 3,            // 3 | 4 | 8
  volumeMax: 3,           // 3 (300 %) | 6 (600 %)
  skip: 5,                // seconds for skip buttons
  centsDisplay: 'cents',  // 'cents' | 'hz'
  speedStep: 0.05,
  pageShortcuts: true,
  popupShortcuts: true,
  badge: true,
  shortcutsPage: defaultShortcuts('page'),
  shortcutsPopup: defaultShortcuts('popup'),
};

export const clone = (o) => JSON.parse(JSON.stringify(o));

export function mergeDeep(base, patch) {
  if (patch === undefined) return clone(base);
  const out = clone(base);
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = mergeDeep(out[k], v);
    } else {
      out[k] = clone(v);
    }
  }
  return out;
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const round = (v, step) => Math.round(v / step) * step;

export function totalCents(s) {
  const tuning = 1200 * Math.log2((s.tuning?.instrument || 440) / (s.tuning?.track || 440));
  return s.semis * 100 + s.cents + tuning;
}

export function isDefaultAudio(s) {
  return s.semis === 0 && s.cents === 0 && s.speed === 1 && s.volume === 1 && !s.muted &&
    !s.eq.on && !s.vocal.on && !s.reverb.on && s.tuning.track === s.tuning.instrument;
}

export function formatTime(t) {
  if (t == null || !Number.isFinite(t)) return '–:––';
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? h + ':' : ''}${mm}:${String(s).padStart(2, '0')}`;
}

export function formatTimePrecise(t) {
  if (t == null || !Number.isFinite(t)) return '–';
  const base = formatTime(t);
  const tenths = Math.floor((t % 1) * 10);
  return `${base}.${tenths}`;
}

export function signed(n, digits = 0) {
  const v = Number(n.toFixed(digits));
  return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(digits);
}

export function shortcutLabel(b) {
  if (!b) return '';
  const names = {
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Space: 'Space', Equal: '=', Minus: '−',
    BracketLeft: '[', BracketRight: ']', Backslash: '\\', Backspace: '⌫', Comma: ',', Period: '.', Slash: '/',
    Semicolon: ';', Quote: "'", Backquote: '`', Enter: '↵', Escape: 'Esc', Tab: 'Tab',
  };
  let key = names[b.code] || b.code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Numpad/, 'Num ');
  const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
  const parts = [];
  if (b.alt) parts.push(isMac ? '⌥' : 'Alt');
  if (b.shift) parts.push(isMac ? '⇧' : 'Shift');
  parts.push(key);
  return parts.join(isMac ? '' : '+');
}

/** Pure settings changes for the shortcut / context-menu actions. Returns a patch or null. */
export function settingsPatchForAction(action, s, prefs) {
  const range = prefs.pitchRange;
  switch (action) {
    case 'pitchUp': return { semis: clamp(s.semis + 1, -range, range) };
    case 'pitchDown': return { semis: clamp(s.semis - 1, -range, range) };
    case 'finePitchUp': return { cents: clamp(s.cents + 5, -50, 50) };
    case 'finePitchDown': return { cents: clamp(s.cents - 5, -50, 50) };
    case 'resetPitch': return { semis: 0, cents: 0 };
    case 'speedUp': return { speed: clamp(round(s.speed + prefs.speedStep, 0.01), 0.25, prefs.speedMax) };
    case 'speedDown': return { speed: clamp(round(s.speed - prefs.speedStep, 0.01), 0.25, prefs.speedMax) };
    case 'resetSpeed': return { speed: 1 };
    case 'togglePreserve': return { preservePitch: !s.preservePitch };
    case 'volumeUp': return { volume: clamp(round(s.volume + 0.1, 0.01), 0, prefs.volumeMax), muted: false };
    case 'volumeDown': return { volume: clamp(round(s.volume - 0.1, 0.01), 0, prefs.volumeMax) };
    case 'toggleMute': return { muted: !s.muted };
    case 'resetPitchSpeed': return { semis: 0, cents: 0, speed: 1 };
    default: return null;
  }
}
