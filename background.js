// Keyshift background service worker: per-tab state, memory, badge, menus, shortcuts.
import {
  DEFAULT_SETTINGS, DEFAULT_DATA, DEFAULT_PREFS, clone, mergeDeep, clamp,
  settingsPatchForAction, isDefaultAudio, totalCents,
} from './shared.js';

/* ------------------------------------------------------------------ keys */

const TRACKING = /^(utm_\w+|fbclid|gclid|si|feature|pp|ab_channel|ref|ref_src|igshid|mc_\w+|t|start)$/i;

function parseUrl(url) {
  try { return new URL(url); } catch (e) { return null; }
}

export function siteKeyFor(url) {
  const u = parseUrl(url);
  if (!u) return null;
  if (u.protocol === 'file:') return 'local files';
  if (!/^https?:$/.test(u.protocol)) return null;
  return u.hostname.replace(/^www\./, '');
}

export function pageKeyFor(url) {
  const u = parseUrl(url);
  if (!u) return null;
  if (u.protocol === 'file:') return `file:${u.pathname}`;
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (/(^|\.)youtube\.com$/.test(host) && u.searchParams.get('v')) return `youtube.com/watch?v=${u.searchParams.get('v')}`;
  if (host === 'youtu.be') return `youtube.com/watch?v=${u.pathname.slice(1)}`;
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k)).sort(([a], [b]) => a.localeCompare(b));
  const qs = params.length ? '?' + params.map(([k, v]) => `${k}=${v}`).join('&') : '';
  return `${host}${u.pathname.replace(/\/$/, '') || '/'}${qs}`;
}

/* ----------------------------------------------------------------- prefs */

let prefsCache = null;
async function getPrefs() {
  if (prefsCache) return prefsCache;
  const { prefs } = await chrome.storage.local.get('prefs');
  prefsCache = mergeDeep(DEFAULT_PREFS, prefs || {});
  return prefsCache;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.prefs) prefsCache = null;
});

async function setPrefs(patch) {
  const prefs = mergeDeep(await getPrefs(), patch);
  // shortcut maps replace per action rather than merging arrays
  if (patch.shortcutsPage) prefs.shortcutsPage = { ...prefs.shortcutsPage, ...patch.shortcutsPage };
  if (patch.shortcutsPopup) prefs.shortcutsPopup = { ...prefs.shortcutsPopup, ...patch.shortcutsPopup };
  await chrome.storage.local.set({ prefs });
  prefsCache = prefs;
  await broadcastAll();
  return prefs;
}

/* ------------------------------------------------------------- tab state */

const tabCache = new Map();
const locks = new Map();

function withLock(tabId, fn) {
  const prev = locks.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(tabId, next.catch(() => {}));
  return next;
}

function settingsKey(prefs, tab) {
  if (prefs.remember === 'site' && tab.siteKey) return `s:site:${tab.siteKey}`;
  if (prefs.remember === 'page' && tab.pageKey) return `s:page:${tab.pageKey}`;
  return null;
}
const dataKey = (tab) => (tab.pageKey ? `d:${tab.pageKey}` : null);

async function readTab(tabId) {
  if (tabCache.has(tabId)) return tabCache.get(tabId);
  const k = `tab:${tabId}`;
  const got = await chrome.storage.session.get(k);
  const t = got[k] || null;
  if (t) tabCache.set(tabId, t);
  return t;
}

async function writeTab(tabId, tab) {
  tabCache.set(tabId, tab);
  await chrome.storage.session.set({ [`tab:${tabId}`]: tab });
}

async function loadStored(prefs, tab) {
  const sk = settingsKey(prefs, tab), dk = dataKey(tab);
  const keys = [sk, dk].filter(Boolean);
  const got = keys.length ? await chrome.storage.local.get(keys) : {};
  return {
    settings: sk && got[sk] ? mergeDeep(DEFAULT_SETTINGS, got[sk].settings) : null,
    data: dk && got[dk] && prefs.remember !== 'off' ? mergeDeep(DEFAULT_DATA, got[dk]) : null,
  };
}

/** Get (or build) the state for a tab, re-keying it if the URL changed. */
async function ensureTab(tabId, url) {
  const prefs = await getPrefs();
  let tab = await readTab(tabId);
  const siteKey = siteKeyFor(url), pageKey = pageKeyFor(url);
  if (tab && tab.pageKey === pageKey && tab.siteKey === siteKey) return tab;
  flushPersist(tabId);

  const fresh = { siteKey, pageKey, url, settings: null, data: null, bypass: false, hasMedia: false, speedBlocked: false };
  const stored = await loadStored(prefs, fresh);
  if (stored.settings) fresh.settings = stored.settings;
  else if (tab && tab.siteKey === siteKey && prefs.remember !== 'page') fresh.settings = tab.settings; // same site, keep going
  else fresh.settings = clone(DEFAULT_SETTINGS);
  fresh.data = stored.data || clone(DEFAULT_DATA);
  if (tab && tab.siteKey === siteKey) { fresh.bypass = tab.bypass; fresh.hasMedia = tab.hasMedia; }
  await writeTab(tabId, fresh);
  return fresh;
}

async function getTab(tabId) {
  let tab = await readTab(tabId);
  if (!tab) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return null;
    tab = await ensureTab(tabId, t.url || t.pendingUrl || '');
  }
  return tab;
}

/* -------------------------------------------------------------- persist */

const persistTimers = new Map(); // tabId -> { timer, snapshot }

// Snapshot the state now and write it shortly after, even if the tab closes meanwhile.
function schedulePersist(tabId, tab) {
  const prev = persistTimers.get(tabId);
  if (prev) clearTimeout(prev.timer);
  const snapshot = clone(tab);
  const timer = setTimeout(() => { persistTimers.delete(tabId); persist(tabId, snapshot); }, 400);
  persistTimers.set(tabId, { timer, snapshot });
}

function flushPersist(tabId) {
  const p = persistTimers.get(tabId);
  if (!p) return;
  clearTimeout(p.timer);
  persistTimers.delete(tabId);
  persist(tabId, p.snapshot);
}

async function persist(tabId, tab) {
  const prefs = await getPrefs();
  if (!tab || prefs.remember === 'off') return;
  const sk = settingsKey(prefs, tab), dk = dataKey(tab);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  const title = (t && t.url === tab.url && t.title) || tab.title || tab.siteKey;
  if (sk) {
    if (isDefaultAudio(tab.settings)) {
      await chrome.storage.local.remove(sk);
    } else {
      await chrome.storage.local.set({
        [sk]: { settings: tab.settings, meta: { title, url: tab.url, site: tab.siteKey, savedAt: Date.now() } },
      });
    }
  }
  if (dk) {
    const d = tab.data;
    const empty = d.loop.a == null && d.loop.b == null && !d.markers.length && !d.clips.length && !d.trainer.on && !d.pause;
    if (empty) await chrome.storage.local.remove(dk);
    else await chrome.storage.local.set({ [dk]: d });
  }
}

/* ------------------------------------------------------------ broadcast */

function statePayload(tab, prefs) {
  return { settings: tab.settings, data: tab.data, bypass: tab.bypass, tabHasMedia: tab.hasMedia, prefs };
}

async function broadcast(tabId, tab) {
  const prefs = await getPrefs();
  chrome.tabs.sendMessage(tabId, { type: 'state', state: statePayload(tab, prefs) }).catch(() => {});
  updateBadge(tabId, tab, prefs);
}

async function broadcastAll() {
  const all = await chrome.storage.session.get(null);
  for (const k of Object.keys(all)) {
    if (!k.startsWith('tab:')) continue;
    const id = Number(k.slice(4));
    tabCache.set(id, all[k]);
    await broadcast(id, all[k]);
  }
}

function badgeText(tab) {
  if (tab.bypass) return 'off';
  const s = tab.settings;
  const c = totalCents(s);
  if (Math.abs(c) >= 0.5) {
    const st = c / 100;
    const r = Math.abs(st - Math.round(st)) < 0.05 ? Math.round(st).toString() : st.toFixed(1);
    return (st > 0 ? '+' : '') + r.replace('-', '−');
  }
  if (s.speed !== 1) return `${Number(s.speed.toFixed(2))}×`.replace(/^0\./, '.');
  if (s.muted) return 'mute';
  if (s.volume !== 1) return `${Math.round(s.volume * 100)}`;
  return '';
}

function updateBadge(tabId, tab, prefs) {
  const text = prefs.badge ? badgeText(tab) : '';
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: tab.bypass ? '#6b6f76' : '#e0a030' }).catch(() => {});
  if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ tabId, color: '#16171a' }).catch(() => {});
}

/* -------------------------------------------------------------- updates */

async function patchTab(tabId, { settings, data, bypass }) {
  return withLock(tabId, async () => {
    const tab = await getTab(tabId);
    if (!tab) return null;
    const prefs = await getPrefs();
    if (settings) {
      tab.settings = mergeDeep(tab.settings, settings);
      const s = tab.settings;
      s.semis = clamp(Math.round(s.semis), -48, 48);
      s.cents = clamp(s.cents, -50, 50);
      s.speed = clamp(s.speed, 0.25, prefs.speedMax);
      s.volume = clamp(s.volume, 0, prefs.volumeMax);
      if (settings.eq && settings.eq.gains) tab.settings.eq.gains = settings.eq.gains.slice(0, 6);
    }
    if (data) {
      tab.data = mergeDeep(tab.data, data);
      if (data.markers) tab.data.markers = data.markers;
      if (data.clips) tab.data.clips = data.clips;
    }
    if (typeof bypass === 'boolean') tab.bypass = bypass;
    await writeTab(tabId, tab);
    await broadcast(tabId, tab);
    schedulePersist(tabId, tab);
    return tab;
  });
}

async function mediaState(tabId) {
  return chrome.tabs.sendMessage(tabId, { type: 'getState' }).catch(() => null);
}
async function mediaCmd(tabId, cmd, args) {
  return chrome.tabs.sendMessage(tabId, { type: 'cmd', cmd, args }).catch(() => null);
}

async function handleAction(tabId, action, extra = {}) {
  const tab = await getTab(tabId);
  if (!tab) return null;
  const prefs = await getPrefs();
  const sp = settingsPatchForAction(action, tab.settings, prefs);
  if (sp) return patchTab(tabId, { settings: sp });

  const d = tab.data;
  switch (action) {
    case 'toggleBypass': return patchTab(tabId, { bypass: !tab.bypass });
    case 'playPause': return mediaCmd(tabId, 'toggle');
    case 'seekBack': return mediaCmd(tabId, 'seekBy', { d: -prefs.skip });
    case 'seekForward': return mediaCmd(tabId, 'seekBy', { d: prefs.skip });
    case 'setA': case 'setB': case 'addMarker': {
      const st = extra.time != null ? { time: extra.time } : await mediaState(tabId);
      if (!st || st.time == null) return null;
      const t = Math.round(st.time * 100) / 100;
      if (action === 'addMarker') {
        if (d.markers.some((m) => Math.abs(m.t - t) < 0.25)) return tab;
        const n = d.markers.length + 1;
        const markers = [...d.markers, { t, label: `Marker ${n}` }].sort((x, y) => x.t - y.t).slice(0, 30);
        return patchTab(tabId, { data: { markers } });
      }
      const loop = { ...d.loop };
      if (action === 'setA') {
        loop.a = t;
        if (loop.b != null && loop.b <= t + 0.05) loop.b = null;
      } else {
        if (loop.a == null) loop.a = 0;
        if (t <= loop.a + 0.05) return tab;
        loop.b = t;
      }
      loop.on = loop.a != null && loop.b != null;
      return patchTab(tabId, { data: { loop } });
    }
    case 'toggleLoop':
      if (d.loop.a == null || d.loop.b == null) return tab;
      return patchTab(tabId, { data: { loop: { on: !d.loop.on } } });
    case 'clearLoop': return patchTab(tabId, { data: { loop: { a: null, b: null, on: false } } });
    case 'jumpA': return d.loop.a != null ? mediaCmd(tabId, 'seek', { t: d.loop.a }) : null;
    default: {
      const m = /^marker(\d)$/.exec(action);
      if (m) {
        const mk = d.markers[Number(m[1]) - 1];
        if (mk) return mediaCmd(tabId, 'seek', { t: mk.t });
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const fromTab = sender.tab && sender.tab.id;
  (async () => {
    switch (msg.type) {
      // ---- from content scripts
      case 'hello': {
        const tab = await withLock(fromTab, () => ensureTab(fromTab, sender.tab.url || ''));
        const prefs = await getPrefs();
        if (sender.frameId === 0) updateBadge(fromTab, tab, prefs);
        return statePayload(tab, prefs);
      }
      case 'mediaFound': {
        const tab = await getTab(fromTab);
        if (tab && !tab.hasMedia) {
          tab.hasMedia = true;
          await writeTab(fromTab, tab);
          await broadcast(fromTab, tab);
        }
        return true;
      }
      case 'trainerSpeed':
        await patchTab(fromTab, { settings: { speed: msg.speed } });
        return true;
      case 'speedBlocked': {
        const tab = await getTab(fromTab);
        if (tab) { tab.speedBlocked = true; await writeTab(fromTab, tab); }
        return true;
      }
      case 'action':
        await handleAction(msg.tabId ?? fromTab, msg.action, msg);
        return true;

      // ---- from the popup
      case 'popup:get': {
        const t = await chrome.tabs.get(msg.tabId).catch(() => null);
        if (!t) return null;
        const tab = await withLock(msg.tabId, () => ensureTab(msg.tabId, t.url || ''));
        return { tab, prefs: await getPrefs(), url: t.url, title: t.title, favIconUrl: t.favIconUrl };
      }
      case 'popup:patch': return patchTab(msg.tabId, msg);
      case 'popup:prefs': return setPrefs(msg.patch);
      case 'popup:resetPrefs':
        await chrome.storage.local.set({ prefs: clone(DEFAULT_PREFS) });
        prefsCache = null;
        await broadcastAll();
        return getPrefs();
      case 'popup:history': {
        const all = await chrome.storage.local.get(null);
        return Object.entries(all)
          .filter(([k]) => k.startsWith('s:'))
          .map(([key, v]) => ({ key, ...v.meta, settings: v.settings }))
          .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
      }
      case 'popup:forget': await chrome.storage.local.remove(msg.key); return true;
      case 'popup:clearHistory': {
        const all = await chrome.storage.local.get(null);
        await chrome.storage.local.remove(Object.keys(all).filter((k) => k.startsWith('s:') || k.startsWith('d:')));
        return true;
      }
    }
    return null;
  })().then(sendResponse, (e) => { console.error(e); sendResponse(null); });
  return true;
});

/* ---------------------------------------------------------- tab events */

chrome.tabs.onUpdated.addListener((tabId, info, t) => {
  if (!info.url && info.status !== 'loading') return;
  withLock(tabId, async () => {
    const before = await readTab(tabId);
    if (!before) return;
    const url = info.url || t.url;
    const tab = await ensureTab(tabId, url);
    if (info.status === 'loading') {
      // a (re)load: media has to be found again before page shortcuts kick in
      tab.hasMedia = false; tab.speedBlocked = false;
      await writeTab(tabId, tab);
    }
    if (tab !== before) await broadcast(tabId, tab); // SPA navigation to another song/page
    else updateBadge(tabId, tab, await getPrefs());
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  flushPersist(tabId);
  tabCache.delete(tabId);
  locks.delete(tabId);
  chrome.storage.session.remove(`tab:${tabId}`);
});

/* -------------------------------------------------------- context menu */

const PITCH_PRESETS = [-12, -7, -5, -2, -1, 0, 1, 2, 5, 7, 12];
const SPEED_PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function buildMenus() {
  chrome.contextMenus.removeAll(() => {
    const ctx = ['page', 'video', 'audio'];
    chrome.contextMenus.create({ id: 'ks', title: 'Keyshift', contexts: ctx });
    chrome.contextMenus.create({ id: 'ks-pitch', parentId: 'ks', title: 'Pitch', contexts: ctx });
    for (const p of PITCH_PRESETS) {
      chrome.contextMenus.create({
        id: `ks-pitch:${p}`, parentId: 'ks-pitch', contexts: ctx,
        title: p === 0 ? 'Original key (0)' : `${p > 0 ? '+' : '−'}${Math.abs(p)} semitone${Math.abs(p) > 1 ? 's' : ''}`,
      });
    }
    chrome.contextMenus.create({ id: 'ks-speed', parentId: 'ks', title: 'Speed', contexts: ctx });
    for (const s of SPEED_PRESETS) {
      chrome.contextMenus.create({ id: `ks-speed:${s}`, parentId: 'ks-speed', title: `${s}×${s === 1 ? ' (normal)' : ''}`, contexts: ctx });
    }
    chrome.contextMenus.create({ id: 'ks-sep', parentId: 'ks', type: 'separator', contexts: ctx });
    chrome.contextMenus.create({ id: 'ks-loopA', parentId: 'ks', title: 'Set loop start here', contexts: ctx });
    chrome.contextMenus.create({ id: 'ks-loopB', parentId: 'ks', title: 'Set loop end here', contexts: ctx });
    chrome.contextMenus.create({ id: 'ks-bypass', parentId: 'ks', title: 'Hear original (toggle)', contexts: ctx });
    chrome.contextMenus.create({ id: 'ks-reset', parentId: 'ks', title: 'Reset pitch & speed', contexts: ctx });
  });
}

chrome.contextMenus.onClicked.addListener((info, t) => {
  if (!t || t.id == null) return;
  const id = String(info.menuItemId);
  if (id.startsWith('ks-pitch:')) patchTab(t.id, { settings: { semis: Number(id.split(':')[1]), cents: 0 } });
  else if (id.startsWith('ks-speed:')) patchTab(t.id, { settings: { speed: Number(id.split(':')[1]) } });
  else if (id === 'ks-reset') handleAction(t.id, 'resetPitchSpeed');
  else if (id === 'ks-bypass') handleAction(t.id, 'toggleBypass');
  else if (id === 'ks-loopA') handleAction(t.id, 'setA');
  else if (id === 'ks-loopB') handleAction(t.id, 'setB');
});

chrome.runtime.onInstalled.addListener(() => buildMenus());
chrome.runtime.onStartup.addListener(() => buildMenus());
