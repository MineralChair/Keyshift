/*
 * Keyshift page engine — runs in the page's MAIN world in every frame.
 *
 * - Finds <audio>/<video> elements (including detached `new Audio()` players and
 *   ones inside shadow roots).
 * - Applies speed with playbackRate / preservesPitch.
 * - When an audio effect is needed, routes the element through a Web Audio
 *   chain: pitch shifter -> vocal reducer -> 6-band EQ -> reverb -> volume -> limiter.
 *   If the page already owns the element's MediaElementSource, the chain is
 *   spliced into the page's own graph instead.
 * - Runs A–B looping, the speed trainer and pause-before-repeat.
 *
 * Talks only to the extension's isolated-world bridge via window.postMessage.
 */
(() => {
  'use strict';
  if (window.__keyshiftEngineLoaded) return;
  Object.defineProperty(window, '__keyshiftEngineLoaded', { value: true });

  const DSP = globalThis.KeyshiftDSP;
  const TAG = '__keyshift';
  const EQ_BANDS = [
    ['lowshelf', 60, 0.7], ['peaking', 170, 1], ['peaking', 450, 1],
    ['peaking', 1200, 1], ['peaking', 3500, 1], ['highshelf', 10000, 0.7],
  ];
  const FFT_BY_QUALITY = { low: 1024, med: 2048, high: 4096 };

  const DEFAULT_SETTINGS = {
    semis: 0, cents: 0, speed: 1, preservePitch: true, volume: 1, muted: false,
    eq: { on: false, gains: [0, 0, 0, 0, 0, 0] },
    vocal: { on: false, amount: 0.8, low: 150, high: 7000 },
    reverb: { on: false, mix: 0.25, size: 0.5, damping: 0.5, predelay: 20 },
    tuning: { track: 440, instrument: 440 },
  };

  const S = {
    settings: DEFAULT_SETTINGS,
    prefs: { quality: 'med' },
    data: { loop: { a: null, b: null, on: false }, pause: 0, trainer: { on: false }, markers: [] },
    bypass: false,
    workletUrl: null,
    ready: false, // got state from the extension at least once
  };

  const origCreateMES = window.AudioContext && AudioContext.prototype.createMediaElementSource;
  const origConnect = window.AudioNode && AudioNode.prototype.connect;
  const origDisconnect = window.AudioNode && AudioNode.prototype.disconnect;
  const origPlay = HTMLMediaElement.prototype.play;

  /* ------------------------------------------------------------ messaging */

  function post(type, payload) {
    try { window.postMessage({ [TAG]: 'e2b', type, ...payload }, '*'); } catch (e) { /* ignore */ }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[TAG] !== 'b2e') return;
    switch (d.type) {
      case 'init':
        S.workletUrl = d.workletUrl;
        urlWaiters.forEach((r) => r(true)); urlWaiters = [];
        break;
      case 'state':
        applyState(d);
        break;
      case 'cmd':
        Promise.resolve(runCommand(d.cmd, d.args || {}))
          .then((result) => post('reply', { id: d.id, result }))
          .catch((err) => post('reply', { id: d.id, result: { error: String(err && err.message || err) } }));
        break;
    }
  });

  /* ------------------------------------------------------ media discovery */

  const media = new Set();
  let lastPlayed = null;
  let announced = false;

  function register(el) {
    if (!(el instanceof HTMLMediaElement) || media.has(el)) return;
    media.add(el);
    el.addEventListener('play', () => { lastPlayed = el; onPlay(el); });
    el.addEventListener('playing', () => { lastPlayed = el; onPlay(el); });
    el.addEventListener('loadedmetadata', () => applySpeedTo(el, true));
    el.addEventListener('loadstart', () => { el.__ksRateFights = 0; });
    el.addEventListener('ratechange', () => onRateChange(el));
    applySpeedTo(el, true);
    if (!announced) { announced = true; post('event', { name: 'mediaFound' }); }
  }

  function onPlay(el) {
    applySpeedTo(el, true);
    if (needGraph()) connectElement(el);
    post('event', { name: 'playing' });
  }

  HTMLMediaElement.prototype.play = function () {
    try { register(this); } catch (e) { /* ignore */ }
    return origPlay.apply(this, arguments);
  };

  const mediaEvents = ['play', 'playing', 'loadedmetadata', 'canplay'];
  function listenRoot(root) {
    for (const t of mediaEvents) root.addEventListener(t, (e) => register(e.target), true);
  }
  listenRoot(document);

  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function () {
    const root = origAttachShadow.apply(this, arguments);
    try { listenRoot(root); } catch (e) { /* ignore */ }
    return root;
  };

  function scan(root) {
    try { root.querySelectorAll('video,audio').forEach(register); } catch (e) { /* ignore */ }
  }
  document.addEventListener('DOMContentLoaded', () => scan(document));
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n instanceof HTMLMediaElement) register(n);
      else if (n.nodeType === 1 && n.firstElementChild) scan(n);
    }
  }).observe(document, { childList: true, subtree: true });

  function pickCurrent() {
    let best = null, bestScore = -1;
    for (const el of media) {
      if (!el.isConnected && el.paused && el !== lastPlayed) continue;
      let score = 0;
      if (!el.paused && !el.ended) score += 100;
      if (el === lastPlayed) score += 50;
      if (el.readyState > 0) score += 10;
      if (Number.isFinite(el.duration) && el.duration > 1) score += 5;
      if (el instanceof HTMLVideoElement && el.videoWidth) score += 2;
      if (el.isConnected) score += 1;
      if (el.muted || el.volume === 0) score -= 60; // hover previews, muted ads
      if (score > bestScore) { best = el; bestScore = score; }
    }
    return best;
  }

  /* ---------------------------------------------------------------- speed */

  function desiredRate() { return S.bypass ? 1 : S.settings.speed; }

  function setPreserve(el, v) {
    try {
      if ('preservesPitch' in el) el.preservesPitch = v;
      if ('webkitPreservesPitch' in el) el.webkitPreservesPitch = v;
    } catch (e) { /* ignore */ }
  }

  function applySpeedTo(el, force) {
    const r = desiredRate();
    setPreserve(el, S.bypass ? true : S.settings.preservePitch);
    const managed = r !== 1 || el.__ksRate !== undefined;
    if (!managed) return;
    if (force || Math.abs(el.playbackRate - r) > 1e-3) {
      el.__ksRate = r;
      try { el.playbackRate = r; } catch (e) { /* out of range */ }
      if (r === 1) el.__ksRate = undefined; // hand control back to the site
    }
  }

  function onRateChange(el) {
    const r = desiredRate();
    if (el.__ksRate === undefined) return;
    if (Math.abs(el.playbackRate - r) < 1e-3) return;
    // The site changed the speed behind our back: put it back, but don't fight forever.
    const now = performance.now();
    if (!el.__ksFightStart || now - el.__ksFightStart > 3000) { el.__ksFightStart = now; el.__ksRateFights = 0; }
    el.__ksRateFights = (el.__ksRateFights || 0) + 1;
    if (el.__ksRateFights > 15) {
      post('event', { name: 'speedBlocked' });
      return;
    }
    setTimeout(() => applySpeedTo(el, false), 0);
  }

  function applySpeedAll() { for (const el of media) applySpeedTo(el, false); }

  /* ---------------------------------------------------------- audio graph */

  let ownCtx = null;
  let ownChain = null;
  const chains = new Set();          // every live chain (own + adopted)
  const workletLoads = new WeakMap(); // AudioContext -> Promise<boolean>
  const status = { graph: 'off', shifter: null, cors: false, gesture: false, error: null };

  function pitchRatio() {
    if (S.bypass) return 1;
    const s = S.settings;
    const t = s.tuning || DEFAULT_SETTINGS.tuning;
    const cents = s.semis * 100 + s.cents + 1200 * Math.log2((t.instrument || 440) / (t.track || 440));
    return Math.abs(cents) < 0.05 ? 1 : Math.pow(2, cents / 1200);
  }

  function needGraph() {
    if (S.bypass) return false;
    const s = S.settings;
    return pitchRatio() !== 1 || s.volume !== 1 || s.muted || s.eq.on || s.vocal.on || s.reverb.on;
  }

  function fftSize() { return FFT_BY_QUALITY[S.prefs.quality] || 2048; }

  function gainNode(ac, v) { const g = ac.createGain(); g.gain.value = v; return g; }
  function link(a, b, out, inp) { origConnect.call(a, b, out || 0, inp || 0); return b; }
  function smooth(param, v, ac, tc = 0.015) {
    try { param.setTargetAtTime(v, ac.currentTime, tc); } catch (e) { param.value = v; }
  }

  function buildChain(ac) {
    const c = { ac, shifterActive: false, shifter: null, irKey: '' };
    c.input = gainNode(ac, 1);
    c.input.channelCount = 2; c.input.channelCountMode = 'explicit'; c.input.channelInterpretation = 'speakers';

    // --- pitch shifter with a dry bypass path (zero latency when the pitch is untouched)
    c.dry = gainNode(ac, 1);
    c.wet = gainNode(ac, 0);
    c.post = gainNode(ac, 1);
    link(c.input, c.dry); link(c.dry, c.post);
    link(c.wet, c.post);

    // --- vocal reducer: remove centre (mid) content inside a frequency band
    c.vIn = c.post;
    c.vDry = gainNode(ac, 1); c.vWet = gainNode(ac, 0); c.vOut = gainNode(ac, 1);
    link(c.vIn, c.vDry); link(c.vDry, c.vOut);
    const split = ac.createChannelSplitter(2);
    const merge = ac.createChannelMerger(2);
    const mid = gainNode(ac, 1), side = gainNode(ac, 1);
    const hL = gainNode(ac, 0.5), hR = gainNode(ac, 0.5), sL = gainNode(ac, 0.5), sR = gainNode(ac, -0.5);
    link(c.vIn, split);
    link(split, hL, 0); link(split, hR, 1); link(hL, mid); link(hR, mid);
    link(split, sL, 0); link(split, sR, 1); link(sL, side); link(sR, side);
    c.hp1 = ac.createBiquadFilter(); c.hp1.type = 'highpass';
    c.hp2 = ac.createBiquadFilter(); c.hp2.type = 'highpass';
    c.lp1 = ac.createBiquadFilter(); c.lp1.type = 'lowpass';
    c.lp2 = ac.createBiquadFilter(); c.lp2.type = 'lowpass';
    c.cut = gainNode(ac, -0.8);
    const midOut = gainNode(ac, 1);
    link(mid, midOut);
    link(mid, c.hp1); link(c.hp1, c.hp2); link(c.hp2, c.lp1); link(c.lp1, c.lp2); link(c.lp2, c.cut); link(c.cut, midOut);
    const sideInv = gainNode(ac, -1);
    link(midOut, merge, 0, 0); link(midOut, merge, 0, 1);
    link(side, merge, 0, 0); link(side, sideInv); link(sideInv, merge, 0, 1);
    link(merge, c.vWet); link(c.vWet, c.vOut);

    // --- equaliser
    c.eqDry = gainNode(ac, 1); c.eqWet = gainNode(ac, 0); c.eqOut = gainNode(ac, 1);
    link(c.vOut, c.eqDry); link(c.eqDry, c.eqOut);
    c.bands = EQ_BANDS.map(([type, f, q]) => {
      const b = ac.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; b.gain.value = 0; return b;
    });
    let prev = c.vOut;
    for (const b of c.bands) { link(prev, b); prev = b; }
    link(prev, c.eqWet); link(c.eqWet, c.eqOut);

    // --- reverb
    c.rDry = gainNode(ac, 1); c.rWet = gainNode(ac, 0); c.rOut = gainNode(ac, 1);
    link(c.eqOut, c.rDry); link(c.rDry, c.rOut);
    c.predelay = ac.createDelay(0.5);
    c.convolver = ac.createConvolver();
    link(c.eqOut, c.predelay); link(c.predelay, c.convolver); link(c.convolver, c.rWet); link(c.rWet, c.rOut);

    // --- volume + limiter
    c.volume = gainNode(ac, 1);
    link(c.rOut, c.volume);
    c.limDry = gainNode(ac, 1); c.limWet = gainNode(ac, 0);
    c.limiter = ac.createDynamicsCompressor();
    c.limiter.threshold.value = -1; c.limiter.knee.value = 0; c.limiter.ratio.value = 20;
    c.limiter.attack.value = 0.002; c.limiter.release.value = 0.15;
    c.output = gainNode(ac, 1);
    link(c.volume, c.limDry); link(c.limDry, c.output);
    link(c.volume, c.limiter); link(c.limiter, c.limWet); link(c.limWet, c.output);

    chains.add(c);
    createShifter(c);
    updateChain(c);
    return c;
  }

  let urlWaiters = [];
  function workletUrlReady() {
    if (S.workletUrl) return Promise.resolve(true);
    return new Promise((resolve) => {
      urlWaiters.push(resolve);
      setTimeout(() => resolve(false), 3000);
    });
  }

  async function loadWorklet(ac) {
    await workletUrlReady();
    if (!S.workletUrl || !ac.audioWorklet || typeof AudioWorkletNode === 'undefined') return false;
    if (!workletLoads.has(ac)) {
      workletLoads.set(ac, ac.audioWorklet.addModule(S.workletUrl).then(() => true, (e) => {
        console.info('[Keyshift] AudioWorklet blocked on this page, using fallback engine:', e && e.message);
        return false;
      }));
    }
    return workletLoads.get(ac);
  }

  async function createShifter(c) {
    const ac = c.ac;
    let node = null, ctl = null, kind = null;
    if (await loadWorklet(ac)) {
      try {
        node = new AudioWorkletNode(ac, 'keyshift-pitch', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
          channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
          processorOptions: { fftSize: fftSize(), ratio: 1, active: false },
        });
        ctl = { post: (m) => node.port.postMessage(m) };
        kind = 'worklet';
      } catch (e) { node = null; }
    }
    if (!node && DSP && ac.createScriptProcessor) {
      // Fallback for pages whose CSP blocks the worklet module, or insecure (http) pages.
      const core = new DSP.PitchShifterCore(2, fftSize());
      let active = false;
      node = ac.createScriptProcessor(2048, 2, 2);
      node.onaudioprocess = (e) => {
        const ib = e.inputBuffer, ob = e.outputBuffer;
        const outs = [ob.getChannelData(0), ob.getChannelData(1)];
        if (!active) { outs[0].fill(0); outs[1].fill(0); return; }
        const ins = [ib.getChannelData(0), ib.numberOfChannels > 1 ? ib.getChannelData(1) : ib.getChannelData(0)];
        core.process(ins, outs, ob.length);
      };
      ctl = {
        post(m) {
          if (m.fftSize && m.fftSize !== core.N) core.configure(m.fftSize);
          if (typeof m.ratio === 'number') core.setRatio(m.ratio);
          if (typeof m.active === 'boolean') { if (m.active && !active) core.reset(); active = m.active; }
        },
      };
      kind = 'script';
    }
    if (!node) { status.error = 'no-shifter'; return; }
    link(c.input, node); link(node, c.wet);
    c.shifter = { node, ctl, kind, fft: fftSize() };
    status.shifter = kind;
    updateChain(c);
  }

  function latencySeconds(c) {
    if (!c.shifter) return 0;
    const N = c.shifter.fft;
    return (N - N / 4 + (c.shifter.kind === 'script' ? 4096 : 0)) / c.ac.sampleRate;
  }

  function updateShifter(c) {
    const ac = c.ac, ratio = pitchRatio();
    if (!c.shifter) return;
    const sh = c.shifter;
    if (sh.fft !== fftSize()) { sh.fft = fftSize(); sh.ctl.post({ fftSize: sh.fft }); }
    const now = ac.currentTime;
    if (ratio !== 1) {
      sh.ctl.post({ ratio });
      if (!c.shifterActive) {
        c.shifterActive = true;
        clearTimeout(c.idleTimer);
        sh.ctl.post({ active: true, ratio });
        // wait for the shifter's buffers to fill, then crossfade dry -> wet
        const t = now + latencySeconds(c) + 0.01;
        for (const [g, a, b] of [[c.dry.gain, 1, 0], [c.wet.gain, 0, 1]]) {
          g.cancelScheduledValues(now); g.setValueAtTime(a, now); g.setValueAtTime(a, t); g.linearRampToValueAtTime(b, t + 0.03);
        }
      }
    } else if (c.shifterActive) {
      c.shifterActive = false;
      for (const [g, b] of [[c.dry.gain, 1], [c.wet.gain, 0]]) {
        g.cancelScheduledValues(now); g.setValueAtTime(g.value, now); g.linearRampToValueAtTime(b, now + 0.03);
      }
      c.idleTimer = setTimeout(() => { if (!c.shifterActive) sh.ctl.post({ active: false }); }, 200);
    }
  }

  function makeImpulse(ac, size, damping) {
    const seconds = 0.3 + size * 5.7;
    const len = Math.max(1, Math.floor(ac.sampleRate * seconds));
    const buf = ac.createBuffer(2, len, ac.sampleRate);
    const fade = Math.floor(ac.sampleRate * 0.004);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const x = i / len;
        const env = Math.pow(1 - x, 2) * Math.exp(-x * 5);
        // damping: the low-pass closes as the tail decays
        const fc = 300 + 14000 * Math.pow(1 - damping * 0.97, x * 6);
        const a = 1 - Math.exp((-2 * Math.PI * fc) / ac.sampleRate);
        lp += a * ((Math.random() * 2 - 1) - lp);
        d[i] = lp * env * (i < fade ? i / fade : 1);
      }
    }
    return buf;
  }

  function updateChain(c) {
    const ac = c.ac, s = S.settings, off = S.bypass;
    updateShifter(c);

    // vocal reducer
    const v = s.vocal;
    const vOn = !off && v.on;
    smooth(c.vDry.gain, vOn ? 0 : 1, ac); smooth(c.vWet.gain, vOn ? 1 : 0, ac);
    smooth(c.cut.gain, -Math.min(1, Math.max(0, v.amount)), ac);
    for (const f of [c.hp1, c.hp2]) smooth(f.frequency, Math.max(20, v.low), ac);
    for (const f of [c.lp1, c.lp2]) smooth(f.frequency, Math.min(ac.sampleRate / 2 - 100, Math.max(v.low + 50, v.high)), ac);

    // equaliser
    const eOn = !off && s.eq.on;
    smooth(c.eqDry.gain, eOn ? 0 : 1, ac); smooth(c.eqWet.gain, eOn ? 1 : 0, ac);
    c.bands.forEach((b, i) => smooth(b.gain, eOn ? (s.eq.gains[i] || 0) : 0, ac));

    // reverb
    const r = s.reverb;
    const rOn = !off && r.on;
    const key = `${r.size.toFixed(2)}|${r.damping.toFixed(2)}`;
    if (rOn && key !== c.irKey) {
      c.irKey = key;
      try { c.convolver.buffer = makeImpulse(ac, r.size, r.damping); } catch (e) { /* ignore */ }
    }
    const mix = Math.min(1, Math.max(0, r.mix));
    smooth(c.rDry.gain, rOn ? Math.cos(mix * Math.PI / 2) : 1, ac);
    smooth(c.rWet.gain, rOn ? Math.sin(mix * Math.PI / 2) * 1.4 : 0, ac);
    smooth(c.predelay.delayTime, Math.min(0.5, Math.max(0, r.predelay / 1000)), ac);

    // volume + limiter (limiter only engages when boosting)
    const vol = off ? 1 : (s.muted ? 0 : s.volume);
    smooth(c.volume.gain, vol, ac, 0.01);
    const boosting = !off && (vol > 1 || (eOn && s.eq.gains.some((g) => g > 0)));
    smooth(c.limDry.gain, boosting ? 0 : 1, ac); smooth(c.limWet.gain, boosting ? 1 : 0, ac);
  }

  function updateAllChains() { for (const c of chains) updateChain(c); }

  function isTainted(el) {
    if (el.srcObject) return false;
    const src = el.currentSrc || el.src;
    if (!src || /^(blob|data|mediasource|mediastream|filesystem):/i.test(src)) return false;
    if (el.crossOrigin) return false;
    try { return new URL(src, location.href).origin !== location.origin; } catch (e) { return false; }
  }

  function waitFor(el, okEvents, failEvents, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; cleanup(); resolve(v); };
      const ok = () => finish(true), fail = () => finish(false);
      const cleanup = () => {
        okEvents.forEach((t) => el.removeEventListener(t, ok));
        failEvents.forEach((t) => el.removeEventListener(t, fail));
      };
      okEvents.forEach((t) => el.addEventListener(t, ok));
      failEvents.forEach((t) => el.addEventListener(t, fail));
      setTimeout(fail, ms);
    });
  }

  // Cross-origin media without CORS would go silent inside Web Audio. Try
  // re-loading it in CORS mode; if the server refuses, restore it untouched.
  async function corsUpgrade(el) {
    const src = el.currentSrc || el.src;
    if (el.__ksCorsTried === src) return false;
    el.__ksCorsTried = src;
    const t = el.currentTime, wasPaused = el.paused, hadAttr = el.hasAttribute('src');
    el.crossOrigin = 'anonymous';
    el.src = src;
    const ok = await waitFor(el, ['loadedmetadata'], ['error'], 8000);
    if (ok) {
      try { el.currentTime = t; } catch (e) { /* ignore */ }
      if (!wasPaused) origPlay.call(el).catch(() => {});
      el.__ksCorsTried = el.currentSrc;
      return true;
    }
    el.removeAttribute('crossorigin');
    if (hadAttr) el.src = src; else { el.removeAttribute('src'); el.load(); }
    await waitFor(el, ['loadedmetadata'], ['error'], 8000);
    try { el.currentTime = t; } catch (e) { /* ignore */ }
    if (!wasPaused) origPlay.call(el).catch(() => {});
    status.cors = true;
    post('event', { name: 'status' });
    return false;
  }

  let gestureHooked = false;
  function waitForGesture() {
    status.gesture = true;
    if (gestureHooked) return;
    gestureHooked = true;
    const go = () => {
      window.removeEventListener('pointerdown', go, true);
      window.removeEventListener('keydown', go, true);
      gestureHooked = false;
      if (ownCtx) ownCtx.resume().then(() => { status.gesture = false; attachAll(); });
    };
    window.addEventListener('pointerdown', go, true);
    window.addEventListener('keydown', go, true);
  }

  async function ensureOwnContext() {
    if (!ownCtx) {
      try { ownCtx = new AudioContext({ latencyHint: 'interactive' }); } catch (e) { status.error = 'no-audiocontext'; return false; }
      ownChain = buildChain(ownCtx);
      origConnect.call(ownChain.output, ownCtx.destination);
    }
    if (ownCtx.state !== 'running') {
      try { await Promise.race([ownCtx.resume(), new Promise((r) => setTimeout(r, 300))]); } catch (e) { /* ignore */ }
    }
    if (ownCtx.state !== 'running') { waitForGesture(); return false; }
    status.gesture = false;
    return true;
  }

  const connecting = new WeakSet();
  async function connectElement(el) {
    if (el.__ksSource || el.__ksAdopted || connecting.has(el) || !origCreateMES) return;
    if (!S.workletUrl) return; // wait for the bridge
    connecting.add(el);
    try {
      if (isTainted(el)) {
        if (!(await corsUpgrade(el))) return;
      }
      if (!(await ensureOwnContext())) return;
      if (el.__ksSource || el.__ksAdopted) return;
      const src = origCreateMES.call(ownCtx, el);
      origConnect.call(src, ownChain.input);
      el.__ksSource = src;
      status.graph = 'on';
      post('event', { name: 'status' });
    } catch (e) {
      // Usually: another script (or extension) already owns this element.
      status.error = 'owned-elsewhere';
      post('event', { name: 'status' });
    } finally {
      connecting.delete(el);
    }
  }

  function attachAll() {
    if (!needGraph()) return;
    for (const el of media) {
      if (!el.paused || el === lastPlayed || el.readyState > 0) connectElement(el);
    }
  }

  // If the page builds its own Web Audio graph for an element, splice our chain
  // into it so the page keeps working and the effects still apply.
  if (origCreateMES) {
    AudioContext.prototype.createMediaElementSource = function (el) {
      const node = origCreateMES.call(this, el);
      if (this === ownCtx) return node;
      try {
        register(el);
        const chain = buildChain(this);
        origConnect.call(node, chain.input);
        node.connect = function () { return chain.output.connect.apply(chain.output, arguments); };
        node.disconnect = function () {
          try { return origDisconnect.apply(chain.output, arguments); } catch (e) { return undefined; }
        };
        el.__ksAdopted = true;
        status.graph = 'on';
      } catch (e) { /* leave the page's node untouched */ }
      return node;
    };
  }

  /* ------------------------------------------------------- loop & trainer */

  let loopTimer = null;
  let pausing = false;
  const trainerState = { rep: 0 };

  function loopActive() {
    const L = S.data.loop;
    return L && L.on && L.a != null && L.b != null && L.b - L.a > 0.05;
  }

  function updateLoopTimer() {
    const want = loopActive();
    if (want && !loopTimer) loopTimer = setInterval(loopTick, 25);
    if (!want && loopTimer) { clearInterval(loopTimer); loopTimer = null; }
  }

  function loopTick() {
    if (pausing || !loopActive()) return;
    const el = pickCurrent();
    if (!el || el.paused || el.seeking) return;
    const { a, b } = S.data.loop;
    if (el.currentTime >= b || el.ended) wrapLoop(el, a);
  }

  function wrapLoop(el, a) {
    try { el.currentTime = a; } catch (e) { return; }
    const tr = S.data.trainer;
    if (tr && tr.on) {
      trainerState.rep++;
      if (trainerState.rep >= Math.max(1, tr.reps)) {
        trainerState.rep = 0;
        const cur = S.settings.speed;
        const dir = tr.target >= tr.start ? 1 : -1;
        let next = Math.round((cur + dir * Math.abs(tr.step)) * 100) / 100;
        next = dir > 0 ? Math.min(tr.target, next) : Math.max(tr.target, next);
        if (Math.abs(next - cur) > 1e-6) post('event', { name: 'trainerSpeed', speed: next });
      }
    }
    if (el.ended) origPlay.call(el).catch(() => {});
    const pause = S.data.pause || 0;
    if (pause > 0) {
      pausing = true;
      el.pause();
      setTimeout(() => { pausing = false; origPlay.call(el).catch(() => {}); }, pause * 1000);
    }
  }

  /* ------------------------------------------------------------ commands */

  function mediaTitle() {
    try {
      const md = navigator.mediaSession && navigator.mediaSession.metadata;
      if (md && md.title) return md.artist ? `${md.title} — ${md.artist}` : md.title;
    } catch (e) { /* ignore */ }
    return document.title || location.hostname;
  }

  function stateSnapshot() {
    const el = pickCurrent();
    if (!el) return { hasMedia: false };
    const c = ownChain || [...chains][0];
    return {
      hasMedia: true,
      playing: !el.paused && !el.ended,
      time: el.currentTime,
      duration: el.duration,
      live: el.duration === Infinity,
      title: mediaTitle(),
      isVideo: el instanceof HTMLVideoElement,
      rate: el.playbackRate,
      engine: {
        graph: status.graph,
        shifter: status.shifter,
        cors: status.cors,
        gesture: status.gesture,
        error: status.error,
        latencyMs: c ? Math.round(latencySeconds(c) * 1000) : 0,
        pitchActive: !!(c && c.shifterActive),
      },
      trainerRep: trainerState.rep,
    };
  }

  function runCommand(cmd, args) {
    const el = pickCurrent();
    switch (cmd) {
      case 'getState': return stateSnapshot();
      case 'play': if (el) return origPlay.call(el).then(() => stateSnapshot(), () => stateSnapshot()); break;
      case 'pause': if (el) el.pause(); break;
      case 'toggle':
        if (el) {
          if (el.paused) return origPlay.call(el).then(() => stateSnapshot(), () => stateSnapshot());
          el.pause();
        }
        break;
      case 'seek': if (el && Number.isFinite(args.t)) el.currentTime = Math.max(0, args.t); break;
      case 'seekBy':
        if (el) {
          const d = Number.isFinite(el.duration) ? el.duration : Infinity;
          el.currentTime = Math.min(d, Math.max(0, el.currentTime + args.d));
        }
        break;
      case 'resetTrainer': trainerState.rep = 0; break;
      case 'retryEngine': status.cors = false; status.error = null; attachAll(); break;
    }
    return stateSnapshot();
  }

  /* ----------------------------------------------------------- apply */

  function applyState(d) {
    const prevBypass = S.bypass;
    if (d.settings) S.settings = d.settings;
    if (d.prefs) S.prefs = d.prefs;
    if (d.data) {
      const oldTr = S.data.trainer || {};
      S.data = d.data;
      const tr = S.data.trainer || {};
      if (tr.on !== oldTr.on) trainerState.rep = 0;
    }
    if (typeof d.bypass === 'boolean') S.bypass = d.bypass;
    S.ready = true;
    applySpeedAll();
    if (prevBypass !== S.bypass) for (const el of media) applySpeedTo(el, true);
    if (needGraph()) attachAll();
    updateAllChains();
    updateLoopTimer();
  }

  post('ready', {});
})();
