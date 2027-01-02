# Booth Extractor — Chrome Extension for Conference Interpreters

Lightweight Manifest V3 Chrome Side Panel extension that extracts **original subtitles**, **interpretation subtitles** (with optional **AI transcription**), and **multi-language audio streams** from **EU institutional portals** and **[UN Web TV](https://webtv.un.org)**, converts captions to clean `.srt`, and sends the package directly to **[yourinterpreter.eu/booth](https://www.yourinterpreter.eu/booth)**.

## Supported Platforms

- **European Commission Audiovisual Service** (`audiovisual.ec.europa.eu`) — auto-extracts all 24+ direct audio tracks & available subtitles
- **European Parliament Multimedia Centre** (`multimedia.europarl.europa.eu`) — HLS/DASH multi-language streams
- **Council of the EU Newsroom** (`newsroom.consilium.europa.eu`) — press conferences & doorsteps
- **DG SCIC Speech Repository** (`speech-repository.webcloud.ec.europa.eu`) — interpreter training speeches
- **UN Web TV** (`webtv.un.org`) — 6 UN languages + Floor audio & WebVTT captions

---

## Install in Chrome (No coding required)

1. Click the green **Code** button above → **Download ZIP**, then unzip the folder.
2. Open Chrome and go to `chrome://extensions`.
3. Turn on **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the **`dist`** folder inside the unzipped `booth-extractor` folder.
5. Pin **Booth Extractor** to your Chrome toolbar and click its icon on any supported EU or UN video page to open the Side Panel.

---

## How to Use on EU Sites & UN Web TV

1. Open a speech on [audiovisual.ec.europa.eu](https://audiovisual.ec.europa.eu/en/), [multimedia.europarl.europa.eu](https://multimedia.europarl.europa.eu/en), [newsroom.consilium.europa.eu](https://newsroom.consilium.europa.eu/events), [speech-repository.webcloud.ec.europa.eu](https://speech-repository.webcloud.ec.europa.eu/), or [webtv.un.org](https://webtv.un.org) and start playback.
2. Click the **Booth Extractor** icon to open the Side Panel.
   - On **EC Audiovisual**, all available subtitles and direct audio tracks appear automatically.
   - On **UN Web TV**, switch the audio/CC language in the player once if you want to capture an additional language track, then click **Refresh**.
3. Pick:
   - **Source / Original Subtitle** (with live language detection & text preview)
   - **Interpretation Subtitle** *(optional — if official subtitles aren't available in your target language, tick **Auto-transcribe interpretation (AI)** to generate a timestamped transcript in ~15 seconds; AI transcripts are tagged with an **AI subtitles** badge)*
   - **Interpretation Audio Track** & **Original / Floor Audio Track** *(auto-selected when available to power `Hear original`)*
4. Click **Send to yourinterpreter.eu/booth** (or opt in to **Share to Community Library** so other interpreters can practice with it too).

---

## Tip: How to Find Videos with All 24 EU Languages

- **EC Audiovisual (`audiovisual.ec.europa.eu`)**: Search for **State of the Union**, **Plenary debate**, **European Council press conference**, or **College readout**. Full-regime events carry all 24 official EU languages + Floor (`INT`), and major speeches often include Ukrainian (`UK`) as well.
- **European Parliament (`multimedia.europarl.europa.eu`)**: Go to **Plenary sessions** — plenary debates are interpreted into all 24 EU languages (whereas smaller committee meetings typically have 6–12 booths).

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
