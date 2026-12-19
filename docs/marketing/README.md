# Listing images

The icon, cover and screenshots in `images/` are made from the real panel code with made-up
sample data. No real history, workspace names or paths appear in them.

| File | What it shows |
| --- | --- |
| `images/icon.png` | Plugin icon, from `logo/bot-waves-no-ear-app.svg` |
| `images/cover.png` | "Hear your agents.": the player up close, light panel on a dark canvas |
| `images/screenshot-1-player.png` | "Follow every word.": transcript and player up close |
| `images/screenshot-2-controls.png` | "Change voice live.": voice popup, light theme |
| `images/screenshot-3-history.png` | "Replay any reply.": History page |
| `images/screenshot-4-voices.png` | "Voices, even offline.": voice picker, light theme |
| `images/screenshot-5-themes.png` | "Fits your theme.": light and dark side by side |

All are 1600 x 1000 lossless PNG (icon 512 x 512), within Orca's limits: cover 1024 KB,
screenshots 1536 KB each and 8 MB together, icon 256 KB.

## Logo

The official mark is `bot-waves-no-ear`: the Lucide `bot` icon (its exact head, antenna, left ear
and eyes, 2 px stroke, no mouth) without the right ear, with the sound waves of the Lucide `speech`
icon outside the head on that side, centred at mouth level. Both are ISC licensed, Copyright (c)
2026 Lucide Icons and Contributors; see `logo/LICENSE-lucide.txt`. The mark is drawn in a 30 x 30
grid so the bot keeps its 24 px proportions with room for the waves.

- `logo/bot-waves-no-ear.svg`: monochrome stroke icon (`currentColor`).
- `logo/bot-waves-no-ear-app.svg` and `.png`: the 512 px app icon, used as `images/icon.png`.
- `logo/legibility.png`: both at 256, 128, 64, 32 and 16 px on light and dark.

The panel header uses the same mark, inlined as `agent-voice` in `panel/icons.ts` with a slightly
heavier stroke to match the other icons at 18 px. The sidebar tab icon in `orca-plugin.json` stays
Lucide `volume-2`.

## How to regenerate

The tooling lives outside the plugin, in
`~/Work/00-09-system/02-scratch/2026-12-19-agent-voice-marketing/`:

- `harness/`: the panel's own `index.html` and `style.css`, the bundled `panel.ts`, a mocked
  `window.orca` with sample replies (`mock.js`) and two Orca-like palettes (`theme.css`).
- `build.sh`: copies the current panel into the harness and bundles it with Bun.
- `serve.py`: static server on `127.0.0.1:8765` with caching off.
- `shoot.sh <pageId> <scene> <theme> <out>`: renders a scene (`idle`, `reading`, `history`,
  `settings`) at 2x in Orca's built-in browser and saves it to `shots/`.
- `compose.html` and `compose.sh <pageId>`: lays out the 1600 x 1000 canvases (`cover`, `s1` to
  `s5`) and saves them to `out/`. Each has a huge headline of two or three words and a window on the live
  harness, scaled up so it stays sharp. Check the cover at 320 px wide: it must read instantly.
- `logo5/make.py` writes the logo SVGs; `logo5/render.sh` renders an SVG with a transparent background (shot on black and white,
  alpha recovered by `matte.py`); `logo5/sheet2.py` makes the legibility sheet.

Steps: `./build.sh`, `python3 serve.py &`, open a tab with
`orca tab create --url http://127.0.0.1:8765/compose.html --json`, then `compose.sh`, then copy `out/*.raw.png` into `images/` with
`magick <in> -strip -define png:compression-level=9 <out>`.
