# Keyshift – Pitch, Speed & Volume

A Chrome / Edge extension (Manifest V3) that changes the pitch, key, speed and
volume of any audio or video on the web, with practice tools: A–B loops, a
speed trainer, markers, saved clips, a 6-band EQ, a vocal reducer, reverb and
reference tuning (A = 432 Hz and friends).

## Install (unpacked)

1. Unzip this folder somewhere permanent.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and pick the `keyshift` folder (the one with `manifest.json`).
4. Pin the icon. Tabs that were already open need one reload.
5. For local files (`file://`), switch on **Allow access to file URLs** in the extension's details.

## Features

| Area | What it does |
| --- | --- |
| Pitch | ±12 semitones by default (±24/36/48 in Settings), fine tune ±50 cents (shown as cents or A4 Hz), interval name and a note-map (C→D…) |
| Speed | 0.25× up to 3×/4×/8×, presets, **Preserve pitch** on (time-stretch) or off (varispeed, pitch follows speed); re-applied if the site resets it |
| Volume | 0–300 % or 0–600 %, mute, a limiter engages automatically when boosting |
| Loop | Set A/B at the playhead, drag A/B on the timeline, ±0.1 s nudges, pause before each repeat, jump to A |
| Speed trainer | Start %, target %, step % and reps per step; speeds up after every N passes of the loop |
| Markers & clips | Markers at the playhead (jump with 1–9), save loops as named clips |
| Effects | 6-band EQ with 15 presets, vocal reducer (centre-channel removal in an adjustable band), reverb (mix/size/damping/pre-delay) |
| Reference tuning | Correct a recording tuned to e.g. A=432/415/442 to your instrument's tuning |
| Hear original | One click bypasses everything for A/B comparison |
| Memory | Remember settings per site or per page (song), or not at all; loops, markers and clips are saved per page |
| Shortcuts | On-page and in-popup shortcuts, all rebindable in Settings; `Alt+Shift+K` opens the popup |
| Other | Right-click menu (pitch & speed presets, loop points, reset), toolbar badge with the current pitch/speed, saved-sites list |

### Default on-page shortcuts

| Action | Keys |
| --- | --- |
| Transpose up / down | `Alt+↑` / `Alt+↓` |
| Fine tune ±5¢ | `Alt+Shift+↑` / `Alt+Shift+↓` |
| Reset pitch / speed | `Alt+0` / `Alt+Shift+0` |
| Speed down / up | `Alt+,` / `Alt+.` |
| Volume down / up | `Alt+-` / `Alt+=` |
| Loop start / end / on-off / jump to A | `Alt+[` / `Alt+]` / `Alt+L` / `Alt+J` |
| Add marker / jump to marker n | `Alt+K` / `Alt+Shift+1…9` |
| Hear original | `Alt+B` |

## How it works

- `content/engine.js` runs in the page (MAIN world, every frame). It finds
  `<audio>`/`<video>` elements, including detached `new Audio()` players and
  ones in shadow DOM, sets `playbackRate`/`preservesPitch`, and, only when an
  audio effect is actually needed, routes the element through a Web Audio chain:
  pitch shifter → vocal reducer → EQ → reverb → volume → limiter.
  If the page already built its own Web Audio graph for the element, the chain
  is spliced into the page's graph instead.
- The pitch shifter (`content/dsp-core.js`) is written for this
  extension: a phase-locked frequency-domain shifter (peak regions are moved and
  phase-rotated, after Laroche & Dolson). Latency is constant (≈16/32/64 ms for
  Low/Med/High quality at 48 kHz) and the dry path is used when pitch is 0, so
  there's no added delay when you only change speed or volume.
  It runs in an AudioWorklet (`worklet/pitch-processor.js`); on pages whose
  security policy blocks worklets it falls back to a ScriptProcessor.
- `content/bridge.js` (isolated world) relays messages and handles on-page shortcuts.
- `background.js` keeps per-tab state, saves to `chrome.storage`, updates the
  badge and handles the context menu and SPA navigation (e.g. the next YouTube video).

## Known limits

- **Cross-origin audio without CORS** goes silent in Web Audio. Keyshift tries
  to reload it in CORS mode and, if the server refuses, puts it back untouched
  and tells you; speed still works there.
- **Autoplay**: if a page plays sound before you've interacted with it, the
  audio engine starts on your first click on the page.
- **DRM-protected streams** on some services may refuse Web Audio processing.
- Players that decode audio themselves into Web Audio buffers (some games, a few
  custom players) aren't `<audio>`/`<video>` elements and aren't affected.

Not included compared with the extension it's modelled on: accounts, payments
and "Pro" slots, the side-panel workspace, automatic chord/key detection,
formant shifting, share links, the popup visualizer and translations
(English only).
