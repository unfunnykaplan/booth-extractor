# Booth Extractor — Chrome Extension for Conference Interpreters

Lightweight Manifest V3 Chrome Side Panel extension that extracts **original subtitles**, **interpretation subtitles**, and **interpretation audio streams** from [UN Web TV](https://webtv.un.org) (and other HLS/MP4/WebVTT video pages), converts captions to clean `.srt`, and sends the package directly to **[yourinterpreter.eu/booth](https://www.yourinterpreter.eu/booth)**.

---

## Install in Chrome (No coding required)

1. Click the green **Code** button above → **Download ZIP**, then unzip the folder.
2. Open Chrome and go to `chrome://extensions`.
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the **`dist`** folder inside the unzipped `booth-extractor` folder.
5. Pin **Booth Extractor** to your Chrome toolbar and click its icon on any UN Web TV video page to open the Side Panel.

---

## How to Use on UN Web TV

1. Open a speech on [webtv.un.org](https://webtv.un.org) and start playback.
2. Click the **Booth Extractor** icon to open the Side Panel.
3. Switch the audio/CC language in the UN player once if you want to capture an additional language track, then click **Refresh**.
4. Pick:
   - **Source / Original Subtitle** (with live language detection & text preview)
   - **Interpretation Subtitle** *(optional — powers glossary matching & timestamps)*
   - **Interpretation Audio Track**
5. Click **Send to yourinterpreter.eu/booth** (or **Download SRTs** / **Export JSON Pack** locally).

---

## Build from Source (Developers)

Requires [Bun](https://bun.sh):

```bash
bun install
bun run typecheck
bun test
bun run build
```

Output is written to `dist/`.
