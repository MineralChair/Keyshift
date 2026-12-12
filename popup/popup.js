import {
  EQ_BANDS, EQ_PRESETS, TUNING_PRESETS, ACTIONS, DEFAULT_SETTINGS, DEFAULT_PREFS,
  intervalName, mergeDeep, clamp, formatTime, formatTimePrecise, signed, shortcutLabel, totalCents,
} from '../shared.js';

const $ = (id) => document.getElementById(id);
const NOTES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const SPEED_CHIPS = [0.5, 0.75, 1, 1.25, 1.5, 2];

let tabId = null;
let tab = null;     // { settings, data, bypass, hasMedia, speedBlocked, siteKey, pageKey }
let prefs = null;
let media = null;   // last state from the page engine
let bridgeMissing = false;
let recording = null; // { action, kind, el }

/* ------------------------------------------------------------ messaging */

const send = (m) => chrome.runtime.sendMessage(m).catch(() => null);

async function pageState() {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'getState' });
    bridgeMissing = false;
    return r || null;
  } catch (e) {
    bridgeMissing = /Receiving end does not exist/i.test(String(e && e.message));
    return null;
  }
}
const pageCmd = (cmd, args) => chrome.tabs.sendMessage(tabId, { type: 'cmd', cmd, args }).catch(() => null);
const action = (a) => send({ type: 'action', tabId, action: a });

let pending = null, pendingTimer = null;
function patch(p) {
  // optimistic local update, coalesced sends
  if (p.settings) tab.settings = mergeDeep(tab.settings, p.settings);
  if (p.settings?.eq?.gains) tab.settings.eq.gains = p.settings.eq.gains.slice();
  if (p.data) {
    tab.data = mergeDeep(tab.data, p.data);
    if (p.data.markers) tab.data.markers = p.data.markers;
    if (p.data.clips) tab.data.clips = p.data.clips;
  }
  if (typeof p.bypass === 'boolean') tab.bypass = p.bypass;
  pending = mergePatch(pending, p);
  if (!pendingTimer) {
    pendingTimer = setTimeout(() => {
      const out = pending; pending = null; pendingTimer = null;
      send({ type: 'popup:patch', tabId, ...out });
    }, 35);
  }
  render();
}
function mergePatch(a, b) {
  if (!a) return structuredClone(b);
  const out = { ...a };
  for (const k of ['settings', 'data']) if (b[k]) out[k] = mergeDeep(a[k] || {}, b[k]);
  for (const k of ['markers', 'clips']) if (b.data && b.data[k]) out.data[k] = b.data[k];
  if (b.settings?.eq?.gains) out.settings.eq.gains = b.settings.eq.gains;
  if (typeof b.bypass === 'boolean') out.bypass = b.bypass;
  return out;
}

async function setPref(p) {
  prefs = mergeDeep(prefs, p);
  if (p.shortcutsPage) prefs.shortcutsPage = { ...prefs.shortcutsPage, ...p.shortcutsPage };
  if (p.shortcutsPopup) prefs.shortcutsPopup = { ...prefs.shortcutsPopup, ...p.shortcutsPopup };
  renderSettings();
  render();
  const res = await send({ type: 'popup:prefs', patch: p });
  if (res) prefs = res;
}

function toast(text) {
  const t = $('toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 1800);
}

/* -------------------------------------------------------------- helpers */

function touched(el) { el._lastInput = performance.now(); }
function setVal(el, v) {
  if (el._lastInput && performance.now() - el._lastInput < 500) return;
  if (el === document.activeElement && el.type === 'number') return;
  if (el.type === 'checkbox') el.checked = !!v; else el.value = v;
}
function paint(el, origin = null) {
  const min = Number(el.min), max = Number(el.max), v = Number(el.value);
  const p = ((v - min) / (max - min)) * 100;
  const o = origin == null ? 0 : ((origin - min) / (max - min)) * 100;
  el.style.setProperty('--lo', `${Math.min(p, o)}%`);
  el.style.setProperty('--hi', `${Math.max(p, o)}%`);
}

// speed slider: logarithmic, 0.25× .. speedMax
const speedToU = (s) => Math.log(s / 0.25) / Math.log(prefs.speedMax / 0.25);
const uToSpeed = (u) => 0.25 * Math.pow(prefs.speedMax / 0.25, u);
// vocal band sliders: logarithmic Hz
const LOW = [20, 1000], HIGH = [1000, 16000];
const hzToU = (f, [a, b]) => Math.log(f / a) / Math.log(b / a);
const uToHz = (u, [a, b]) => a * Math.pow(b / a, u);
const fmtHz = (f) => (f >= 1000 ? `${(f / 1000).toFixed(f >= 10000 ? 0 : 1)} kHz` : `${Math.round(f)} Hz`);

function fmtSpeed(s) { return s.toFixed(2); }

/* --------------------------------------------------------------- render */

function render() {
  if (!tab) return;
  const s = tab.settings, d = tab.data;

  $('bypassBtn').classList.toggle('on', tab.bypass);
  $('bypassBtn').title = tab.bypass ? 'Bypassed — hearing the original. Click to turn effects back on.' : 'Hear the original (B)';

  // pitch
  const range = prefs.pitchRange;
  const semis = $('semis');
  semis.min = -range; semis.max = range;
  setVal(semis, s.semis); paint(semis, 0);
  $('semisVal').textContent = s.semis === 0 ? '0' : signed(s.semis);
  $('semisVal').parentElement.classList.toggle('changed', s.semis !== 0);
  $('intervalName').textContent = s.semis === 0 ? (s.cents ? 'Fine-tuned' : 'Original key') : `${intervalName(s.semis)} ${s.semis > 0 ? 'up' : 'down'}`;
  setVal($('cents'), s.cents); paint($('cents'), 0);
  $('centsVal').textContent = prefs.centsDisplay === 'hz'
    ? `A4 ${(440 * Math.pow(2, s.cents / 1200)).toFixed(1)}`
    : `${s.cents === 0 ? '0' : signed(s.cents)}¢`;
  const km = $('keyMap');
  if (s.semis !== 0) {
    km.hidden = false;
    km.innerHTML = NOTES.map((n) => `<span>${n}</span>`).join('') +
      NOTES.map((_, i) => `<span class="to">${NOTES[(((i + s.semis) % 12) + 12) % 12]}</span>`).join('');
  } else km.hidden = true;

  // speed
  const sp = $('speed');
  sp.min = 0; sp.max = 1; sp.step = 0.001;
  setVal(sp, speedToU(s.speed)); paint(sp, speedToU(1));
  $('speedVal').textContent = fmtSpeed(s.speed);
  $('speedVal').parentElement.classList.toggle('changed', s.speed !== 1);
  setVal($('preserve'), s.preservePitch);
  [...$('speedChips').children].forEach((c) => {
    c.hidden = Number(c.dataset.v) > prefs.speedMax;
    c.classList.toggle('on', Math.abs(Number(c.dataset.v) - s.speed) < 0.001);
  });

  // volume
  const vol = $('volume');
  vol.min = 0; vol.max = prefs.volumeMax;
  setVal(vol, s.volume); paint(vol, 0);
  $('volumeVal').textContent = s.muted ? 'Muted' : `${Math.round(s.volume * 100)}%`;
  $('muteBtn').textContent = s.muted ? 'Unmute' : 'Mute';

  // loop
  const L = d.loop;
  $('aVal').textContent = L.a == null ? '–' : formatTimePrecise(L.a);
  $('bVal').textContent = L.b == null ? '–' : formatTimePrecise(L.b);
  $('setA').classList.toggle('set', L.a != null);
  $('setB').classList.toggle('set', L.b != null);
  const hasLoop = L.a != null && L.b != null;
  $('loopOn').disabled = !hasLoop;
  setVal($('loopOn'), L.on && hasLoop);
  $('loopHint').textContent = hasLoop
    ? (L.on ? `Looping ${formatTimePrecise(L.a)} – ${formatTimePrecise(L.b)} (${(L.b - L.a).toFixed(1)} s)` : 'Loop is paused. Switch it on to repeat.')
    : L.a != null ? 'Now press B at the end of the passage.' : 'Play to the start of the passage and press A, then B at its end.';
  $('loopDot').hidden = !(L.on && hasLoop);
  setVal($('pauseSec'), d.pause || 0);
  $('jumpA').disabled = L.a == null;
  $('saveClip').disabled = !hasLoop;

  const tr = d.trainer;
  setVal($('trainerOn'), tr.on);
  setVal($('trStart'), Math.round(tr.start * 100));
  setVal($('trTarget'), Math.round(tr.target * 100));
  setVal($('trStep'), Math.round(tr.step * 100));
  setVal($('trReps'), tr.reps);
  renderTrainerStatus();

  renderList($('markerList'), $('markerEmpty'), d.markers, (m, i) => `
    <span class="key">${i < 9 ? i + 1 : ''}</span>
    <button class="t" data-jump="${m.t}">${formatTimePrecise(m.t)}</button>
    <input class="name" data-mname="${i}" value="${escapeHtml(m.label)}" spellcheck="false">
    <button class="x" data-mdel="${i}" title="Delete marker">✕</button>`);
  renderList($('clipList'), $('clipEmpty'), d.clips, (c, i) => `
    <button class="t" data-clip="${i}" title="Loop this clip">${formatTime(c.a)}–${formatTime(c.b)}</button>
    <input class="name" data-cname="${i}" value="${escapeHtml(c.label)}" spellcheck="false">
    <button class="x" data-cdel="${i}" title="Delete clip">✕</button>`,
    (c) => L.a === c.a && L.b === c.b);

  // effects
  const eq = s.eq;
  setVal($('eqOn'), eq.on);
  $('eqOn').closest('.card').classList.toggle('off-card', !eq.on);
  const presetSel = $('eqPreset');
  if (!EQ_PRESETS.some((p) => p.name === eq.preset)) ensureCustomOption(presetSel);
  setVal(presetSel, EQ_PRESETS.some((p) => p.name === eq.preset) ? eq.preset : 'Custom');
  [...$('eqBands').querySelectorAll('input')].forEach((el, i) => {
    setVal(el, eq.gains[i]); paint(el, 0);
    el.parentElement.querySelector('.db').textContent = `${eq.gains[i] > 0 ? '+' : ''}${eq.gains[i]}`;
  });

  const v = s.vocal;
  setVal($('vocalOn'), v.on);
  $('vocalOn').closest('.card').classList.toggle('off-card', !v.on);
  setVal($('vAmount'), v.amount); paint($('vAmount'));
  $('vAmountVal').textContent = `${Math.round(v.amount * 100)}%`;
  setVal($('vLow'), hzToU(v.low, LOW)); paint($('vLow'));
  $('vLowVal').textContent = fmtHz(v.low);
  setVal($('vHigh'), hzToU(v.high, HIGH)); paint($('vHigh'));
  $('vHighVal').textContent = fmtHz(v.high);

  const r = s.reverb;
  setVal($('reverbOn'), r.on);
  $('reverbOn').closest('.card').classList.toggle('off-card', !r.on);
  setVal($('rMix'), r.mix); paint($('rMix')); $('rMixVal').textContent = `${Math.round(r.mix * 100)}%`;
  setVal($('rSize'), r.size); paint($('rSize')); $('rSizeVal').textContent = `${(0.3 + r.size * 5.7).toFixed(1)} s`;
  setVal($('rDamp'), r.damping); paint($('rDamp')); $('rDampVal').textContent = `${Math.round(r.damping * 100)}%`;
  setVal($('rPre'), r.predelay); paint($('rPre')); $('rPreVal').textContent = `${Math.round(r.predelay)} ms`;

  const tu = s.tuning;
  setVal($('tuneTrack'), tu.track);
  setVal($('tuneInst'), tu.instrument);
  setVal($('tuneTrackPreset'), TUNING_PRESETS.some((p) => p.hz === tu.track) ? String(tu.track) : 'custom');
  setVal($('tuneInstPreset'), TUNING_PRESETS.some((p) => p.hz === tu.instrument) ? String(tu.instrument) : 'custom');
  const corr = 1200 * Math.log2(tu.instrument / tu.track);
  $('tuneHint').textContent = Math.abs(corr) < 0.05
    ? 'Recording and playback agree — no correction.'
    : `Shifting ${signed(corr, 1)}¢ so a recording at A4 = ${tu.track} Hz plays back at ${tu.instrument} Hz.`;

  $('fxDot').hidden = !(eq.on || v.on || r.on || Math.abs(corr) >= 0.05);
  renderNow();
}

function renderTrainerStatus() {
  const tr = tab.data.trainer, el = $('trainerStatus');
  if (!tr.on) { el.hidden = true; return; }
  el.hidden = false;
  const s = tab.settings.speed;
  const atTarget = Math.abs(s - tr.target) < 0.001;
  const rep = media && media.trainerRep != null ? media.trainerRep : 0;
  el.textContent = atTarget
    ? `At target · ${Math.round(s * 100)}% — keep it looping`
    : `Rep ${Math.min(rep + 1, tr.reps)} of ${tr.reps} at ${Math.round(s * 100)}% · next ${Math.round(Math.min(tr.target, s + tr.step) * 100)}% → target ${Math.round(tr.target * 100)}%`;
}

function renderList(ul, empty, items, row, isActive) {
  const html = items.map((it, i) => `<li class="${isActive && isActive(it) ? 'active' : ''}">${row(it, i)}</li>`).join('');
  if (ul._html !== html && !ul.contains(document.activeElement)) { ul.innerHTML = html; ul._html = html; }
  empty.hidden = items.length > 0;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function ensureCustomOption(sel) {
  if (![...sel.options].some((o) => o.value === 'Custom')) {
    const o = document.createElement('option'); o.value = 'Custom'; o.textContent = 'Custom';
    sel.appendChild(o);
  }
}

/* ---------------------------------------------------------- now playing */

let drag = null; // { kind: 'seek'|'a'|'b', t }

function renderNow() {
  const m = media;
  const title = $('nowTitle');
  const has = !!(m && m.hasMedia);
  title.textContent = has ? m.title : (bridgeMissing ? 'Keyshift isn\'t running in this tab yet' : 'Nothing playing yet — start a song or video');
  title.classList.toggle('has', has);
  title.title = has ? m.title : '';
  $('playBtn').disabled = !has; $('backBtn').disabled = !has; $('fwdBtn').disabled = !has;
  $('playBtn').classList.toggle('playing', has && m.playing);

  const dur = has ? m.duration : NaN;
  const live = has && m.live;
  const tl = $('timeline');
  tl.classList.toggle('live', !has || live || !Number.isFinite(dur));
  const t = drag && drag.kind === 'seek' ? drag.t : has ? m.time : 0;
  $('tCur').textContent = has ? formatTime(t) : '–:––';
  $('tDur').textContent = live ? 'LIVE' : has && Number.isFinite(dur) ? formatTime(dur) : '–:––';
  const pct = (x) => (Number.isFinite(dur) && dur > 0 ? clamp((x / dur) * 100, 0, 100) : 0);
  $('tlFill').style.width = `${pct(t)}%`;
  $('tlHead').style.left = `${pct(t)}%`;
  $('tlHead').hidden = !has || !Number.isFinite(dur);

  const L = tab.data.loop;
  const a = drag && drag.kind === 'a' ? drag.t : L.a;
  const b = drag && drag.kind === 'b' ? drag.t : L.b;
  const showLoop = has && Number.isFinite(dur) && a != null;
  $('tlA').hidden = !showLoop;
  $('tlB').hidden = !(showLoop && b != null);
  $('tlLoop').hidden = !(showLoop && b != null);
  if (showLoop) {
    $('tlA').style.left = `${pct(a)}%`;
    $('tlA').classList.toggle('off', !L.on);
    if (b != null) {
      $('tlB').style.left = `${pct(b)}%`;
      $('tlB').classList.toggle('off', !L.on);
      $('tlLoop').style.left = `${pct(a)}%`;
      $('tlLoop').style.width = `${pct(b) - pct(a)}%`;
      $('tlLoop').classList.toggle('off', !L.on);
    }
  }
  const mk = has && Number.isFinite(dur) ? tab.data.markers.map((x) => `<div class="m" style="left:${pct(x.t)}%" title="${escapeHtml(x.label)}"></div>`).join('') : '';
  if ($('tlMarkers')._html !== mk) { $('tlMarkers').innerHTML = mk; $('tlMarkers')._html = mk; }

  renderNotice();
  renderTrainerStatus();
}

function renderNotice() {
  const n = $('notice');
  let html = '', warn = false;
  const e = media && media.engine;
  if (tab.bypass) { html = 'Bypassed — you\'re hearing the original. <button data-n="unbypass">Turn effects back on</button>'; warn = true; }
  else if (bridgeMissing) { html = 'This tab was open before Keyshift was installed. <button data-n="reload">Reload tab</button>'; warn = true; }
  else if (e && e.gesture) { html = 'Click anywhere on the page once to start the audio engine.'; warn = true; }
  else if (e && e.cors) { html = 'This site serves its audio in a way that blocks effects. Speed still works. <button data-n="retry">Retry</button>'; warn = true; }
  else if (e && e.error === 'owned-elsewhere') { html = 'Another script or extension already controls this audio. Turn it off and reload to use effects.'; warn = true; }
  else if (tab.speedBlocked && tab.settings.speed !== 1) { html = 'This site keeps resetting the playback speed.'; warn = true; }
  else if (e && e.shifter === 'script' && e.pitchActive) { html = 'Running in compatibility mode on this page — pitch may use a little more CPU.'; }
  n.hidden = !html;
  if (n._html !== html) { n.innerHTML = html; n._html = html; }
  n.classList.toggle('warn', warn);
}

async function poll() {
  const m = await pageState();
  media = m && m.hasMedia ? m : null;
  if (!drag) renderNow();
  setTimeout(poll, media && media.playing ? 200 : 450);
}

function timelineTime(ev) {
  const r = $('timeline').getBoundingClientRect();
  const f = clamp((ev.clientX - r.left) / r.width, 0, 1);
  return f * (media ? media.duration : 0);
}

function bindTimeline() {
  const tl = $('timeline');
  tl.addEventListener('pointerdown', (ev) => {
    if (!media || !Number.isFinite(media.duration)) return;
    const kind = ev.target.id === 'tlA' ? 'a' : ev.target.id === 'tlB' ? 'b' : 'seek';
    drag = { kind, t: timelineTime(ev) };
    tl.setPointerCapture(ev.pointerId);
    renderNow();
  });
  tl.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    let t = timelineTime(ev);
    const L = tab.data.loop;
    if (drag.kind === 'a' && L.b != null) t = Math.min(t, L.b - 0.1);
    if (drag.kind === 'b' && L.a != null) t = Math.max(t, L.a + 0.1);
    drag.t = t;
    renderNow();
  });
  const end = () => {
    if (!drag) return;
    const { kind, t } = drag;
    drag = null;
    const rounded = Math.round(t * 100) / 100;
    if (kind === 'seek') { pageCmd('seek', { t: rounded }); if (media) media.time = rounded; }
    else patch({ data: { loop: { [kind]: rounded } } });
    renderNow();
  };
  tl.addEventListener('pointerup', end);
  tl.addEventListener('pointercancel', end);
}

/* ---------------------------------------------------------------- build */

function buildStatic() {
  $('speedChips').innerHTML = SPEED_CHIPS.map((v) => `<button class="chip" data-v="${v}">${v}×</button>`).join('');

  const groups = [...new Set(EQ_PRESETS.map((p) => p.group))];
  $('eqPreset').innerHTML = groups.map((g) => `<optgroup label="${g}">${EQ_PRESETS.filter((p) => p.group === g)
    .map((p) => `<option value="${p.name}">${p.name}</option>`).join('')}</optgroup>`).join('');
  $('eqBands').innerHTML = EQ_BANDS.map((b, i) => `
    <div class="band"><span class="db">0</span>
      <input type="range" min="-12" max="12" step="0.5" data-band="${i}" aria-label="${b.label} Hz">
      <span class="hz">${b.label}</span></div>`).join('');

  const tuneOpts = TUNING_PRESETS.map((p) => `<option value="${p.hz}">${p.hz} · ${p.name}</option>`).join('') + '<option value="custom">Custom</option>';
  $('tuneTrackPreset').innerHTML = tuneOpts;
  $('tuneInstPreset').innerHTML = tuneOpts;
  $('about').textContent = `Keyshift ${chrome.runtime.getManifest().version}`;
}

/* ----------------------------------------------------------------- bind */

function bind() {
  // tabs
  document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.pane').forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
    sessionStorage.setItem('ks-tab', b.dataset.tab);
  }));
  const lastTab = sessionStorage.getItem('ks-tab');
  if (lastTab) document.querySelector(`.tabs button[data-tab="${lastTab}"]`)?.click();

  $('settingsBtn').addEventListener('click', () => showSettings(true));
  $('closeSettings').addEventListener('click', () => showSettings(false));
  $('bypassBtn').addEventListener('click', () => patch({ bypass: !tab.bypass }));
  $('notice').addEventListener('click', (e) => {
    const n = e.target.dataset && e.target.dataset.n;
    if (n === 'unbypass') patch({ bypass: false });
    if (n === 'reload') { chrome.tabs.reload(tabId); window.close(); }
    if (n === 'retry') pageCmd('retryEngine');
  });

  // transport
  $('playBtn').addEventListener('click', async () => { const r = await pageCmd('toggle'); if (r) { media = r; renderNow(); } });
  $('backBtn').addEventListener('click', () => pageCmd('seekBy', { d: -prefs.skip }));
  $('fwdBtn').addEventListener('click', () => pageCmd('seekBy', { d: prefs.skip }));
  bindTimeline();

  // pitch / speed / volume
  const onRange = (id, fn) => $(id).addEventListener('input', (e) => { touched(e.target); fn(Number(e.target.value)); });
  onRange('semis', (v) => patch({ settings: { semis: Math.round(v) } }));
  onRange('cents', (v) => patch({ settings: { cents: Math.round(v) } }));
  onRange('speed', (u) => {
    let s = Math.round(uToSpeed(u) * 100) / 100;
    if (Math.abs(s - 1) < 0.025) s = 1; // gentle snap to normal speed
    patch({ settings: { speed: s } });
  });
  onRange('volume', (v) => patch({ settings: { volume: Math.round(v * 100) / 100, muted: false } }));
  $('centsVal').addEventListener('click', () => patch({ settings: { cents: 0 } }));
  $('resetPitch').addEventListener('click', () => patch({ settings: { semis: 0, cents: 0 } }));
  $('preserve').addEventListener('change', (e) => patch({ settings: { preservePitch: e.target.checked } }));
  $('muteBtn').addEventListener('click', () => patch({ settings: { muted: !tab.settings.muted } }));
  $('speedChips').addEventListener('click', (e) => { if (e.target.dataset.v) patch({ settings: { speed: Number(e.target.dataset.v) } }); });
  document.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
    const [what, dir] = b.dataset.step.split(':');
    const s = tab.settings;
    if (what === 'semis') patch({ settings: { semis: clamp(s.semis + Number(dir), -prefs.pitchRange, prefs.pitchRange) } });
    else patch({ settings: { speed: clamp(Math.round((s.speed + Number(dir) * prefs.speedStep) * 100) / 100, 0.25, prefs.speedMax) } });
  }));
  // scroll wheel on sliders
  document.addEventListener('wheel', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || el.type !== 'range') return;
    e.preventDefault();
    const step = Number(el.step) || 1;
    const k = el.id === 'speed' ? 0.01 : el.id === 'volume' ? 0.05 : step;
    el.value = clamp(Number(el.value) + (e.deltaY < 0 ? k : -k), Number(el.min), Number(el.max));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, { passive: false });

  // loop
  $('setA').addEventListener('click', () => action('setA'));
  $('setB').addEventListener('click', () => action('setB'));
  $('jumpA').addEventListener('click', () => action('jumpA'));
  $('clearLoop').addEventListener('click', () => action('clearLoop'));
  $('loopOn').addEventListener('change', (e) => patch({ data: { loop: { on: e.target.checked } } }));
  document.querySelectorAll('[data-nudge]').forEach((b) => b.addEventListener('click', () => {
    const [k, d] = b.dataset.nudge.split(':');
    const L = tab.data.loop;
    if (L[k] == null) return;
    let t = Math.max(0, Math.round((L[k] + Number(d)) * 100) / 100);
    if (k === 'a' && L.b != null) t = Math.min(t, L.b - 0.05);
    if (k === 'b') t = Math.max(t, L.a + 0.05);
    patch({ data: { loop: { [k]: t } } });
  }));
  $('pauseSec').addEventListener('change', (e) => patch({ data: { pause: clamp(Number(e.target.value) || 0, 0, 10) } }));
  $('saveClip').addEventListener('click', () => {
    const { a, b } = tab.data.loop;
    if (a == null || b == null) return;
    if (tab.data.clips.some((c) => c.a === a && c.b === b)) { toast('Already saved'); return; }
    patch({ data: { clips: [...tab.data.clips, { a, b, label: `Clip ${tab.data.clips.length + 1}` }] } });
    toast('Loop saved as a clip');
  });

  // trainer
  $('trainerOn').addEventListener('change', (e) => {
    const tr = tab.data.trainer, L = tab.data.loop;
    if (e.target.checked) {
      if (L.a == null || L.b == null) { e.target.checked = false; toast('Set an A–B loop first'); return; }
      pageCmd('resetTrainer');
      patch({ data: { trainer: { on: true }, loop: { on: true } }, settings: { speed: tr.start } });
    } else {
      patch({ data: { trainer: { on: false } } });
    }
  });
  const trField = (id, key, scale) => $(id).addEventListener('change', (e) => {
    const v = Number(e.target.value);
    if (!Number.isFinite(v)) return;
    const val = key === 'reps' ? clamp(Math.round(v), 1, 20) : clamp(v / scale, key === 'step' ? 0.01 : 0.25, key === 'step' ? 0.5 : prefs.speedMax);
    const p = { data: { trainer: { [key]: val } } };
    if (key === 'start' && tab.data.trainer.on) p.settings = { speed: val };
    patch(p);
  });
  trField('trStart', 'start', 100); trField('trTarget', 'target', 100); trField('trStep', 'step', 100); trField('trReps', 'reps', 1);

  // markers & clips
  $('addMarker').addEventListener('click', () => action('addMarker'));
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-jump],[data-mdel],[data-clip],[data-cdel]');
    if (!t) return;
    const d = tab.data;
    if (t.dataset.jump) pageCmd('seek', { t: Number(t.dataset.jump) });
    if (t.dataset.mdel) patch({ data: { markers: d.markers.filter((_, i) => i !== Number(t.dataset.mdel)) } });
    if (t.dataset.cdel) patch({ data: { clips: d.clips.filter((_, i) => i !== Number(t.dataset.cdel)) } });
    if (t.dataset.clip) {
      const c = d.clips[Number(t.dataset.clip)];
      patch({ data: { loop: { a: c.a, b: c.b, on: true } } });
      pageCmd('seek', { t: c.a });
    }
  });
  document.addEventListener('change', (e) => {
    const t = e.target, d = tab.data;
    if (t.dataset.mname != null) {
      const markers = d.markers.map((m, i) => (i === Number(t.dataset.mname) ? { ...m, label: t.value.trim() || m.label } : m));
      patch({ data: { markers } });
    }
    if (t.dataset.cname != null) {
      const clips = d.clips.map((c, i) => (i === Number(t.dataset.cname) ? { ...c, label: t.value.trim() || c.label } : c));
      patch({ data: { clips } });
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('name')) e.target.blur();
  });

  // effects
  $('eqOn').addEventListener('change', (e) => patch({ settings: { eq: { on: e.target.checked } } }));
  $('eqPreset').addEventListener('change', (e) => {
    const p = EQ_PRESETS.find((x) => x.name === e.target.value);
    if (p) patch({ settings: { eq: { on: true, preset: p.name, gains: p.gains.slice() } } });
  });
  $('eqBands').addEventListener('input', (e) => {
    const i = Number(e.target.dataset.band);
    touched(e.target);
    const gains = tab.settings.eq.gains.slice();
    gains[i] = Number(e.target.value);
    patch({ settings: { eq: { on: true, preset: 'Custom', gains } } });
  });
  $('eqBands').addEventListener('dblclick', (e) => {
    if (e.target.dataset.band == null) return;
    const gains = tab.settings.eq.gains.slice(); gains[Number(e.target.dataset.band)] = 0;
    patch({ settings: { eq: { preset: 'Custom', gains } } });
  });
  $('vocalOn').addEventListener('change', (e) => patch({ settings: { vocal: { on: e.target.checked } } }));
  onRange('vAmount', (v) => patch({ settings: { vocal: { on: true, amount: v } } }));
  onRange('vLow', (u) => patch({ settings: { vocal: { on: true, low: Math.round(uToHz(u, LOW)) } } }));
  onRange('vHigh', (u) => patch({ settings: { vocal: { on: true, high: Math.round(uToHz(u, HIGH) / 10) * 10 } } }));
  $('reverbOn').addEventListener('change', (e) => patch({ settings: { reverb: { on: e.target.checked } } }));
  onRange('rMix', (v) => patch({ settings: { reverb: { on: true, mix: v } } }));
  onRange('rSize', (v) => patch({ settings: { reverb: { on: true, size: v } } }));
  onRange('rDamp', (v) => patch({ settings: { reverb: { on: true, damping: v } } }));
  onRange('rPre', (v) => patch({ settings: { reverb: { on: true, predelay: v } } }));

  const tune = (key, v) => {
    v = Number(v);
    if (!Number.isFinite(v) || v < 380 || v > 480) return;
    patch({ settings: { tuning: { [key]: Math.round(v * 10) / 10 } } });
  };
  $('tuneTrack').addEventListener('change', (e) => tune('track', e.target.value));
  $('tuneInst').addEventListener('change', (e) => tune('instrument', e.target.value));
  $('tuneTrackPreset').addEventListener('change', (e) => { if (e.target.value !== 'custom') tune('track', e.target.value); });
  $('tuneInstPreset').addEventListener('change', (e) => { if (e.target.value !== 'custom') tune('instrument', e.target.value); });
  $('resetTuning').addEventListener('click', () => patch({ settings: { tuning: { track: 440, instrument: 440 } } }));

  // settings view
  document.querySelectorAll('.seg[data-pref]').forEach((seg) => seg.addEventListener('click', (e) => {
    const v = e.target.dataset.v;
    if (v == null) return;
    setPref({ [seg.dataset.pref]: seg.hasAttribute('data-num') ? Number(v) : v });
  }));
  document.querySelectorAll('[data-pref-bool]').forEach((el) => el.addEventListener('change', () => setPref({ [el.dataset.prefBool]: el.checked })));
  $('skipSec').addEventListener('change', (e) => setPref({ skip: clamp(Math.round(Number(e.target.value) || 5), 1, 60) }));
  $('resetShortcuts').addEventListener('click', () => setPref({ shortcutsPage: DEFAULT_PREFS.shortcutsPage, shortcutsPopup: DEFAULT_PREFS.shortcutsPopup }));
  $('chromeShortcuts').addEventListener('click', (e) => { e.preventDefault(); chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }); });
  $('clearHistory').addEventListener('click', async () => {
    if (!confirm('Forget every saved site and song (pitch, speed, loops and markers)?')) return;
    await send({ type: 'popup:clearHistory' });
    renderHistory();
  });
  $('historyList').addEventListener('click', async (e) => {
    const x = e.target.closest('[data-forget]');
    if (x) { await send({ type: 'popup:forget', key: x.dataset.forget }); renderHistory(); return; }
    const open = e.target.closest('[data-open]');
    if (open) chrome.tabs.create({ url: open.dataset.open });
  });
  $('resetPrefs').addEventListener('click', async () => {
    if (!confirm('Restore all settings and shortcuts to their defaults?')) return;
    prefs = await send({ type: 'popup:resetPrefs' }) || prefs;
    renderSettings(); render();
  });
  $('shortcutList').addEventListener('click', (e) => {
    const k = e.target.closest('.kbd');
    if (!k) return;
    startRecording(k.dataset.action, k.dataset.kind, k);
  });

  document.addEventListener('keydown', onKey, true);
}

/* -------------------------------------------------------------- settings */

function showSettings(on) {
  $('mainView').hidden = on;
  $('settingsView').hidden = !on;
  if (on) { renderSettings(); renderHistory(); }
}

function renderSettings() {
  document.querySelectorAll('.seg[data-pref]').forEach((seg) => {
    const cur = String(prefs[seg.dataset.pref]);
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === cur));
  });
  document.querySelectorAll('[data-pref-bool]').forEach((el) => { el.checked = !!prefs[el.dataset.prefBool]; });
  setVal($('skipSec'), prefs.skip);
  const lat = { low: 1024, med: 2048, high: 4096 }[prefs.quality];
  $('qualityHint').textContent = `Higher quality sounds smoother but adds delay (now ≈${Math.round((lat * 0.75) / 48)} ms).`;

  let html = '', group = '';
  for (const a of ACTIONS) {
    if (a.group !== group) { group = a.group; html += `<div class="sc-group">${group}</div>`; }
    const cell = (kind) => {
      const map = kind === 'page' ? prefs.shortcutsPage : prefs.shortcutsPopup;
      const b = (map[a.id] || [])[0];
      const rec = recording && recording.action === a.id && recording.kind === kind;
      return `<button class="kbd ${b ? '' : 'none'} ${rec ? 'rec' : ''}" data-action="${a.id}" data-kind="${kind}">${rec ? 'Press keys…' : b ? escapeHtml(shortcutLabel(b)) : '—'}</button>`;
    };
    html += `<div class="sc-row"><span>${a.label}</span>${cell('page')}${cell('popup')}</div>`;
  }
  $('shortcutList').innerHTML = html;
}

async function renderHistory() {
  const items = (await send({ type: 'popup:history' })) || [];
  $('historyEmpty').hidden = items.length > 0;
  $('historyList').innerHTML = items.map((it) => `
    <li>
      <div class="meta"><b title="${escapeHtml(it.title || '')}">${escapeHtml(it.key.startsWith('s:site:') ? it.site : (it.title || it.site))}</b>
        <span>${escapeHtml(summary(it.settings))}${it.key.startsWith('s:page:') ? ' · this page' : ' · whole site'}</span></div>
      ${it.url ? `<button class="x" data-open="${escapeHtml(it.url)}" title="Open">↗</button>` : ''}
      <button class="x" data-forget="${escapeHtml(it.key)}" title="Forget">✕</button>
    </li>`).join('');
}

function summary(s) {
  if (!s) return '';
  s = mergeDeep(DEFAULT_SETTINGS, s);
  const parts = [];
  const c = totalCents(s);
  if (Math.abs(c) >= 0.5) parts.push(`${signed(c / 100, Number.isInteger(Math.round(c) / 100) ? 0 : 2)} st`);
  if (s.speed !== 1) parts.push(`${s.speed}×`);
  if (s.volume !== 1) parts.push(`${Math.round(s.volume * 100)}%`);
  if (s.eq.on) parts.push('EQ');
  if (s.vocal.on) parts.push('vocals −');
  if (s.reverb.on) parts.push('reverb');
  return parts.join(' · ') || 'default';
}

/* ------------------------------------------------------------- keyboard */

function startRecording(actionId, kind, el) {
  recording = { action: actionId, kind };
  renderSettings();
}

function bindingFrom(e) { return { code: e.code, alt: e.altKey, shift: e.shiftKey }; }
const sameBinding = (a, b) => a && b && a.code === b.code && !!a.alt === !!b.alt && !!a.shift === !!b.shift;

function onKey(e) {
  if (recording) {
    e.preventDefault(); e.stopPropagation();
    if (['Shift', 'Alt', 'Control', 'Meta', 'AltGraph'].includes(e.key)) return;
    const { action: id, kind } = recording;
    const key = kind === 'page' ? 'shortcutsPage' : 'shortcutsPopup';
    if (e.key === 'Escape') { recording = null; renderSettings(); return; }
    if (e.key === 'Backspace' || e.key === 'Delete') {
      recording = null; setPref({ [key]: { [id]: [] } }); return;
    }
    if (e.ctrlKey || e.metaKey) { toast('Ctrl and Cmd are reserved — use Alt or Shift'); return; }
    if (kind === 'page' && !e.altKey && !e.shiftKey) { toast('Page shortcuts need Alt or Shift'); return; }
    const b = bindingFrom(e);
    const clash = Object.entries(prefs[key]).find(([other, list]) => other !== id && (list || []).some((x) => sameBinding(x, b)));
    if (clash) { toast(`Already used by “${ACTIONS.find((a) => a.id === clash[0])?.label}”`); return; }
    recording = null;
    setPref({ [key]: { [id]: [b] } });
    return;
  }
  if (!prefs || !prefs.popupShortcuts || !tab) return;
  if (e.ctrlKey || e.metaKey) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA')) {
    if (!(t.type === 'checkbox' || (t.type === 'range' && !e.key.startsWith('Arrow')))) return;
  }
  if (!$('settingsView').hidden) return;
  for (const [id, list] of Object.entries(prefs.shortcutsPopup)) {
    if ((list || []).some((b) => b.code === e.code && !!b.alt === e.altKey && !!b.shift === e.shiftKey)) {
      e.preventDefault();
      if (id === 'toggleBypass') patch({ bypass: !tab.bypass });
      else action(id);
      return;
    }
  }
}

/* ----------------------------------------------------------------- init */

function showBlocked(title, text, reload) {
  $('mainView').hidden = true;
  $('blockedView').hidden = false;
  $('blockedTitle').textContent = title;
  $('blockedText').textContent = text;
  $('reloadBtn').hidden = !reload;
  $('reloadBtn').onclick = () => { chrome.tabs.reload(tabId); window.close(); };
}

async function init() {
  const qs = new URLSearchParams(location.search);
  tabId = Number(qs.get('tab')) || null;
  if (!tabId) {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = t && t.id;
  }
  const res = tabId != null ? await send({ type: 'popup:get', tabId }) : null;
  if (!res || !/^(https?|file):/i.test(res.url || '')) {
    showBlocked('Keyshift can\'t run on this page', 'Browser pages and extension stores are off limits. Open a site with music or video.', false);
    return;
  }
  tab = res.tab; prefs = res.prefs;
  $('site').textContent = res.tab.siteKey || '';
  $('site').title = res.url;
  buildStatic();
  bind();
  render();

  // first contact: is the content script there at all?
  await pageState();
  if (bridgeMissing) {
    const file = /^file:/i.test(res.url);
    showBlocked(file ? 'Allow access to file URLs' : 'Reload this tab to start',
      file ? 'To use Keyshift on local files, turn on “Allow access to file URLs” for Keyshift in chrome://extensions, then reload.'
           : 'This tab was open before Keyshift was installed or updated. Reload it once and Keyshift will take over.', !file);
    return;
  }
  poll();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[`tab:${tabId}`] && changes[`tab:${tabId}`].newValue) {
      if (pendingTimer) return; // our own patch is in flight; the next echo will catch up
      tab = changes[`tab:${tabId}`].newValue;
      render();
    }
    if (area === 'local' && changes.prefs && changes.prefs.newValue) {
      prefs = mergeDeep(DEFAULT_PREFS, changes.prefs.newValue);
      render();
      if (!$('settingsView').hidden) renderSettings();
    }
  });
}

init();
