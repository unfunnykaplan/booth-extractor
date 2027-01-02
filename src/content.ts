import { buildDetectedTrack, detectPageSource } from './utils/trackClassifier';
import type { BoothPayload, DetectedTrack, PageMetadata, RuntimeMessage } from './utils/types';

const BOOTH_ORIGINS = new Set([
  'https://yourinterpreter.eu',
  'https://www.yourinterpreter.eu',
]);
const PENDING_PAYLOAD_KEY = 'pendingBoothPayload';
const IMPORT_EVENT_TYPE = 'YOURINTERPRETER_BOOTH_IMPORT';
const READY_EVENT_TYPE = 'YOURINTERPRETER_BOOTH_READY';

let lastDeliveredPayload: BoothPayload | null = null;

function isTopFrame(): boolean {
  try {
    return window === window.top;
  } catch {
    return false;
  }
}

function isBoothPage(): boolean {
  return (
    isTopFrame() &&
    BOOTH_ORIGINS.has(window.location.origin) &&
    window.location.pathname.startsWith('/booth')
  );
}

function postPayloadToBooth(payload: BoothPayload): void {
  lastDeliveredPayload = payload;
  window.postMessage(
    {
      type: IMPORT_EVENT_TYPE,
      payload,
    },
    window.location.origin
  );
}

function extractPageMetadata(): PageMetadata {
  const pageUrl = window.location.href;
  const source = detectPageSource(pageUrl);

  const ogTitle = document
    .querySelector<HTMLMetaElement>('meta[property="og:title"]')
    ?.content?.trim();
  const h1Text = document.querySelector('h1')?.textContent?.trim();
  const title = h1Text || ogTitle || document.title || pageUrl;

  const metaDesc = document
    .querySelector<HTMLMetaElement>('meta[name="description"]')
    ?.content?.trim();
  const meetingInfo = metaDesc && metaDesc !== title ? metaDesc.slice(0, 200) : undefined;

  return {
    title,
    pageUrl,
    source,
    meetingInfo,
  };
}

function scanDomMedia(): { metadata: PageMetadata; tracks: DetectedTrack[] } {
  const tracks: DetectedTrack[] = [];
  const seen = new Set<string>();

  const pushTrack = (track: DetectedTrack | null) => {
    if (!track || seen.has(track.id)) return;
    seen.add(track.id);
    tracks.push(track);
  };

  // Scan <track> elements for subtitles/captions
  const trackEls = document.querySelectorAll<HTMLTrackElement>('track');
  for (const el of trackEls) {
    const kindAttr = (el.kind || 'subtitles').toLowerCase();
    if (kindAttr !== 'subtitles' && kindAttr !== 'captions' && kindAttr !== 'descriptions') {
      continue;
    }
    const src = el.src || el.getAttribute('src');
    if (!src) continue;

    let absUrl = src;
    try {
      absUrl = new URL(src, window.location.href).href;
    } catch {
      continue;
    }

    const labelParts = [el.label?.trim(), el.srclang?.trim()].filter(Boolean);
    const label = labelParts.length > 0 ? labelParts.join(' — ') : undefined;

    pushTrack(
      buildDetectedTrack(absUrl, 'dom', {
        kind: 'subtitle',
        format: absUrl.toLowerCase().includes('.srt') ? 'srt' : 'vtt',
        label,
        language: el.srclang?.trim().toLowerCase() || undefined,
      })
    );
  }

  // Scan <video>, <audio>, and child <source> elements
  const mediaEls = document.querySelectorAll<HTMLMediaElement>('video, audio');
  for (const media of mediaEls) {
    const isAudio = media.tagName.toLowerCase() === 'audio';
    const candidateUrls = [media.currentSrc, media.src, media.getAttribute('src')].filter(
      (u): u is string => Boolean(u && !u.startsWith('blob:'))
    );

    for (const rawUrl of candidateUrls) {
      let absUrl = rawUrl;
      try {
        absUrl = new URL(rawUrl, window.location.href).href;
      } catch {
        continue;
      }
      pushTrack(
        buildDetectedTrack(absUrl, 'dom', {
          kind: isAudio ? 'audio' : undefined,
        })
      );
    }

    const sources = media.querySelectorAll<HTMLSourceElement>('source');
    for (const srcEl of sources) {
      const rawUrl = srcEl.src || srcEl.getAttribute('src');
      if (!rawUrl || rawUrl.startsWith('blob:')) continue;
      let absUrl = rawUrl;
      try {
        absUrl = new URL(rawUrl, window.location.href).href;
      } catch {
        continue;
      }
      pushTrack(
        buildDetectedTrack(absUrl, 'dom', {
          kind: isAudio ? 'audio' : undefined,
          contentType: srcEl.type || undefined,
        })
      );
    }
  }

  // Scan download links (EU Parliament, EC Audiovisual, Council of the EU expose direct MP3/MP4/VTT links)
  const linkEls = document.querySelectorAll<HTMLAnchorElement>('a[href]');
  for (const link of linkEls) {
    const rawHref = link.getAttribute('href');
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;
    if (!/\.(mp3|m4a|aac|mp4|webm|vtt|srt|ttml|m3u8|mpd)(\?|$)/i.test(rawHref)) continue;
    let absUrl = rawHref;
    try {
      absUrl = new URL(rawHref, window.location.href).href;
    } catch {
      continue;
    }
    const hint = (
      link.getAttribute('aria-label') ||
      link.getAttribute('title') ||
      link.textContent ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    pushTrack(
      buildDetectedTrack(absUrl, 'dom', {
        label: hint || undefined,
      })
    );
  }

  // Scan data-* attributes and JSON config scripts for HLS/DASH/subtitle URLs (common in EU players)
  const dataEls = document.querySelectorAll<HTMLElement>(
    '[data-src], [data-url], [data-stream], [data-media-url], [data-manifest]'
  );
  for (const el of dataEls) {
    for (const attr of ['data-src', 'data-url', 'data-stream', 'data-media-url', 'data-manifest']) {
      const val = el.getAttribute(attr);
      if (!val || val.startsWith('blob:')) continue;
      if (!/\.(m3u8|mpd|mp3|m4a|mp4|vtt|srt|ttml)(\?|$)/i.test(val)) continue;
      try {
        const absUrl = new URL(val, window.location.href).href;
        pushTrack(buildDetectedTrack(absUrl, 'dom'));
      } catch {
        // ignore
      }
    }
  }

  const jsonScripts = document.querySelectorAll<HTMLScriptElement>(
    'script[type="application/json"], script[type="application/ld+json"]'
  );
  const urlRe = /https?:\/\/[^"'\\\s<>]+\.(?:m3u8|mpd|mp3|m4a|vtt|srt|ttml)(?:\?[^"'\\\s<>]*)?/gi;
  for (const sc of jsonScripts) {
    const raw = sc.textContent || '';
    if (!raw || raw.length > 500_000) continue;
    const unescaped = raw.replace(/\\\//g, '/');
    let m: RegExpExecArray | null;
    while ((m = urlRe.exec(unescaped)) !== null) {
      pushTrack(buildDetectedTrack(m[0], 'dom'));
    }
  }

  // Also check Performance Resource Timing entries to recover streams loaded before extension opened
  try {
    const perfEntries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
    for (const entry of perfEntries) {
      if (!entry.name || entry.name.startsWith('blob:')) continue;
      pushTrack(buildDetectedTrack(entry.name, 'dom'));
    }
  } catch {
    // Ignore if Performance API is restricted
  }

  return {
    metadata: extractPageMetadata(),
    tracks,
  };
}

// Listen for messages from Side Panel / Background
chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'SCAN_DOM_MEDIA') {
    // Only top frame answers with page metadata so iframes never shadow document.title
    if (!isTopFrame()) return false;
    const result = scanDomMedia();
    sendResponse({ ok: true, ...result });
    return false;
  }

  if (message.type === 'FETCH_SUBTITLE_SAMPLE') {
    if (!isTopFrame()) return false;
    (async () => {
      try {
        let res = await fetch(message.url, { credentials: 'include' });
        if (!res.ok) {
          res = await fetch(message.url, { credentials: 'omit' });
        }
        if (!res.ok) {
          sendResponse({ ok: false });
          return;
        }
        const text = await res.text();
        const clipped =
          typeof message.maxBytes === 'number' && message.maxBytes > 0
            ? text.slice(0, message.maxBytes)
            : text;
        sendResponse({ ok: true, text: clipped });
      } catch {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (message.type === 'DELIVER_BOOTH_PAYLOAD') {
    if (!isTopFrame()) return false;
    if (isBoothPage()) {
      postPayloadToBooth(message.payload);
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false, error: 'Current page is not yourinterpreter.eu/booth' });
    }
    return false;
  }

  return false;
});

// Booth page handoff: check pending payload on load & support READY handshake
if (isBoothPage()) {
  window.addEventListener('message', (event: MessageEvent) => {
    if (!BOOTH_ORIGINS.has(event.origin)) return;
    if (event.data?.type === READY_EVENT_TYPE && lastDeliveredPayload) {
      postPayloadToBooth(lastDeliveredPayload);
    }
  });

  (async () => {
    try {
      const stored = await chrome.storage.local.get(PENDING_PAYLOAD_KEY);
      const pending = stored[PENDING_PAYLOAD_KEY] as BoothPayload | undefined;
      if (pending) {
        await chrome.storage.local.remove(PENDING_PAYLOAD_KEY);
        postPayloadToBooth(pending);
      }
    } catch (err) {
      console.error('Booth Extractor: failed to deliver pending payload:', err);
    }
  })();
}
