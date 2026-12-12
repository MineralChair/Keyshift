/*
 * Keyshift bridge — isolated-world content script in every frame.
 * Relays between the background worker and the MAIN-world engine, and handles
 * the on-page keyboard shortcuts.
 */
(() => {
  'use strict';
  if (window.__keyshiftBridge) return;
  window.__keyshiftBridge = true;

  const TAG = '__keyshift';
  const workletUrl = chrome.runtime.getURL('worklet/pitch-processor.js');
  let lastState = null;
  let hasMedia = false;
  let engineReady = false;
  let seq = 0;
  const pending = new Map();

  function toEngine(type, payload) {
    window.postMessage({ [TAG]: 'b2e', type, ...payload }, '*');
  }

  function engineCall(cmd, args, timeout = 1500) {
    const id = `${Date.now()}-${++seq}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => { pending.delete(id); resolve(null); }, timeout);
      pending.set(id, (r) => { clearTimeout(t); resolve(r); });
      toEngine('cmd', { id, cmd, args });
    });
  }

  function safeSend(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (e) {
      return Promise.resolve(null); // extension was reloaded; this script is orphaned
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d[TAG] !== 'e2b') return;
    switch (d.type) {
      case 'ready':
        engineReady = true;
        toEngine('init', { workletUrl });
        if (lastState) toEngine('state', lastState);
        break;
      case 'reply': {
        const fn = pending.get(d.id);
        if (fn) { pending.delete(d.id); fn(d.result); }
        break;
      }
      case 'event':
        if (d.name === 'mediaFound' || d.name === 'playing') {
          if (!hasMedia || d.name === 'playing') safeSend({ type: 'mediaFound', playing: d.name === 'playing' });
          hasMedia = true;
        } else if (d.name === 'trainerSpeed') {
          safeSend({ type: 'trainerSpeed', speed: d.speed });
        } else if (d.name === 'speedBlocked') {
          safeSend({ type: 'speedBlocked' });
        }
        break;
    }
  });

  toEngine('init', { workletUrl });

  function applyState(st) {
    lastState = st;
    toEngine('state', st);
  }

  safeSend({ type: 'hello', top: window === window.top }).then((st) => { if (st) applyState(st); });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'state') {
      applyState(msg.state);
      return false;
    }
    if (msg.type === 'getState' || msg.type === 'cmd') {
      if (!hasMedia) return false;
      const cmd = msg.type === 'getState' ? 'getState' : msg.cmd;
      engineCall(cmd, msg.args).then((res) => {
        if (!res || !res.hasMedia) {
          // let a frame that does have media answer first
          setTimeout(() => sendResponse(res && res.hasMedia ? res : null), 400);
        } else if (res.playing) {
          sendResponse(res);
        } else {
          setTimeout(() => sendResponse(res), 120); // a playing frame wins over a paused one
        }
      });
      return true;
    }
    return false;
  });

  /* ---------------------------------------------------- on-page shortcuts */

  function isTyping(t) {
    if (!t) return false;
    if (t.isContentEditable) return true;
    const tag = (t.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (tag === 'input') {
      const type = (t.type || '').toLowerCase();
      return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file', 'image'].includes(type);
    }
    return false;
  }

  window.addEventListener('keydown', (e) => {
    const st = lastState;
    if (!st || !st.prefs || !st.prefs.pageShortcuts || !st.tabHasMedia) return;
    if (e.ctrlKey || e.metaKey || e.isComposing) return;
    const target = e.composedPath ? e.composedPath()[0] : e.target;
    if (isTyping(target) || isTyping(document.activeElement)) return;
    const map = st.prefs.shortcutsPage || {};
    for (const [action, binds] of Object.entries(map)) {
      for (const b of binds || []) {
        if (b.code === e.code && !!b.alt === e.altKey && !!b.shift === e.shiftKey) {
          e.preventDefault();
          e.stopImmediatePropagation();
          safeSend({ type: 'action', action, source: 'page' });
          return;
        }
      }
    }
  }, true);
})();
