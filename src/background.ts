import {
  buildDetectedTrack,
  formatLanguageLabel,
  normalizeTrackUrl,
  urlPathnameKey,
} from './utils/trackClassifier';
import {
  isHlsMasterPlaylist,
  parseHlsMasterPlaylist,
  parseHlsMediaPlaylist,
} from './utils/hlsParser';
import { isDashManifest, parseDashManifest } from './utils/dashParser';
import { probeSubtitleTrack } from './utils/subtitleProbe';
import type {
  BoothPayload,
  DetectedTrack,
  RuntimeMessage,
  SendToBoothResponse,
  TabCaptureState,
} from './utils/types';

const BOOTH_ORIGIN = 'https://www.yourinterpreter.eu';
const BOOTH_URL_PATTERNS = [
  'https://yourinterpreter.eu/booth*',
  'https://www.yourinterpreter.eu/booth*',
];
const PENDING_PAYLOAD_KEY = 'pendingBoothPayload';

function tabStorageKey(tabId: number): string {
  return `tabTracks:${tabId}`;
}

// Per-tab promise chain to serialize read-modify-write ops to chrome.storage.session
// without holding persistent state across service worker restarts.
const tabWriteQueues = new Map<number, Promise<void>>();

function enqueueTabWrite(tabId: number, task: () => Promise<void>): Promise<void> {
  const previous = tabWriteQueues.get(tabId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  tabWriteQueues.set(tabId, next);
  next.finally(() => {
    if (tabWriteQueues.get(tabId) === next) {
      tabWriteQueues.delete(tabId);
    }
  });
  return next;
}

async function getTabState(tabId: number): Promise<TabCaptureState> {
  const key = tabStorageKey(tabId);
  const stored = await chrome.storage.session.get(key);
  const existing = stored[key] as TabCaptureState | undefined;
  if (existing && Array.isArray(existing.tracks)) {
    return existing;
  }
  return {
    tabId,
    pageUrl: '',
    tracks: [],
    updatedAt: Date.now(),
  };
}

async function mergeTracksForTab(tabId: number, incoming: DetectedTrack[]): Promise<DetectedTrack[]> {
  let mergedTracks: DetectedTrack[] = [];
  await enqueueTabWrite(tabId, async () => {
    const state = await getTabState(tabId);
    const byId = new Map<string, DetectedTrack>();
    const byPathKey = new Map<string, string>();

    for (const track of state.tracks) {
      byId.set(track.id, track);
      byPathKey.set(`${track.kind}:${urlPathnameKey(track.url)}`, track.id);
    }

    let changed = false;
    for (const track of incoming) {
      const pathKey = `${track.kind}:${urlPathnameKey(track.url)}`;
      const matchedId = byId.has(track.id) ? track.id : byPathKey.get(pathKey);
      const existing = matchedId ? byId.get(matchedId) : undefined;

      // Remove stale cross-kind duplicate for the exact same URL (e.g. .m3u8 reclassified audio <-> subtitle)
      for (const [otherId, otherTrack] of byId.entries()) {
        if (
          otherId !== matchedId &&
          otherTrack.kind !== track.kind &&
          urlPathnameKey(otherTrack.url) === urlPathnameKey(track.url) &&
          otherTrack.format === 'm3u8'
        ) {
          byId.delete(otherId);
          changed = true;
        }
      }

      if (!existing) {
        byId.set(track.id, track);
        byPathKey.set(pathKey, track.id);
        changed = true;
      } else {
        const nextLanguage = track.language || existing.language;
        const nextPreview = track.preview || existing.preview;
        const nextPreviewFull = track.previewFull || existing.previewFull;
        const nextSource =
          track.source === 'hls-master' || existing.source === 'hls-master'
            ? 'hls-master'
            : track.source === 'dash-manifest' || existing.source === 'dash-manifest'
              ? 'dash-manifest'
              : existing.source;
        const nextIsMaster = Boolean(track.isHlsMaster || existing.isHlsMaster);
        const nextIsDash = Boolean(track.isDashManifest || existing.isDashManifest);
        const nextDashSegs = track.dashSegmentUrls || existing.dashSegmentUrls;

        // Never overwrite a probed preview or HLS/DASH-expanded label with a raw dom/webRequest filename
        let nextLabel = existing.label;
        if (track.preview) {
          nextLabel = track.label;
        } else if (existing.preview) {
          nextLabel = existing.label;
        } else if (track.source === 'hls-master' || track.source === 'dash-manifest') {
          nextLabel = track.label;
        } else if (existing.source === 'hls-master' || existing.source === 'dash-manifest') {
          nextLabel = existing.label;
        } else if (track.language && !existing.language) {
          nextLabel = track.label;
        } else if (track.isHlsMaster && !existing.isHlsMaster) {
          nextLabel = track.label;
        }

        const didChange =
          nextLanguage !== existing.language ||
          nextPreview !== existing.preview ||
          nextPreviewFull !== existing.previewFull ||
          nextLabel !== existing.label ||
          nextSource !== existing.source ||
          nextIsMaster !== Boolean(existing.isHlsMaster) ||
          nextIsDash !== Boolean(existing.isDashManifest) ||
          Boolean(track.dashSegmentUrls && !existing.dashSegmentUrls);

        if (didChange) {
          byId.set(existing.id, {
            ...existing,
            language: nextLanguage,
            preview: nextPreview,
            previewFull: nextPreviewFull,
            label: nextLabel,
            source: nextSource,
            isHlsMaster: nextIsMaster,
            isDashManifest: nextIsDash,
            dashSegmentUrls: nextDashSegs,
            parentUrl: track.parentUrl || existing.parentUrl,
          });
          changed = true;
        }
      }
    }

    mergedTracks = Array.from(byId.values()).sort((a, b) => b.detectedAt - a.detectedAt);
    if (changed) {
      const nextState: TabCaptureState = {
        ...state,
        tracks: mergedTracks,
        updatedAt: Date.now(),
      };
      await chrome.storage.session.set({ [tabStorageKey(tabId)]: nextState });
    }
  });
  return mergedTracks;
}

async function clearTracksForTab(tabId: number, newPageUrl = ''): Promise<void> {
  await enqueueTabWrite(tabId, async () => {
    const nextState: TabCaptureState = {
      tabId,
      pageUrl: newPageUrl,
      tracks: [],
      updatedAt: Date.now(),
    };
    await chrome.storage.session.set({ [tabStorageKey(tabId)]: nextState });
  });
}

async function fetchPlaylistText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (res.ok) return await res.text();
  } catch {
    // Fallback without cookies
  }
  try {
    const res = await fetch(url, { credentials: 'omit' });
    if (res.ok) return await res.text();
  } catch {
    // Ignore
  }
  return null;
}

async function inspectHlsMasterAndMerge(tabId: number, playlistUrl: string): Promise<void> {
  const inspectedKey = `inspectedM3u8:${tabId}`;
  const normalized = normalizeTrackUrl(playlistUrl);
  const stored = await chrome.storage.session.get(inspectedKey);
  const inspectedList: string[] = Array.isArray(stored[inspectedKey]) ? stored[inspectedKey] : [];
  if (inspectedList.includes(normalized)) return;

  await chrome.storage.session.set({
    [inspectedKey]: [...inspectedList.slice(-40), normalized],
  });

  try {
    const text = await fetchPlaylistText(normalized);
    if (!text) return;

    if (isHlsMasterPlaylist(text)) {
      const childTracks = parseHlsMasterPlaylist(text, normalized);
      // Mark the master playlist itself so UI can label it clearly
      const masterMarker = buildDetectedTrack(normalized, 'webRequest', {
        kind: 'audio',
        format: 'm3u8',
        label: 'HLS Master Playlist (contains multiple languages)',
        isHlsMaster: true,
      });
      const toMerge = masterMarker ? [masterMarker, ...childTracks] : childTracks;
      if (toMerge.length > 0) {
        await mergeTracksForTab(tabId, toMerge);
      }
      return;
    }

    // If a media .m3u8 actually contains .vtt segments, ensure it is listed under Subtitles & probed
    const mediaInfo = parseHlsMediaPlaylist(text, normalized);
    if (mediaInfo.fileExtension === 'vtt') {
      const subTrack = buildDetectedTrack(normalized, 'webRequest', {
        kind: 'subtitle',
        format: 'm3u8',
      });
      if (subTrack) {
        const probed = await probeSubtitleTrack(subTrack);
        await mergeTracksForTab(tabId, [probed]);
      }
    }
  } catch {
    // Ignore CORS/network errors during opportunistic master inspection
  }
}

async function inspectDashAndMerge(tabId: number, manifestUrl: string): Promise<void> {
  const inspectedKey = `inspectedMpd:${tabId}`;
  const normalized = normalizeTrackUrl(manifestUrl);
  const stored = await chrome.storage.session.get(inspectedKey);
  const inspectedList: string[] = Array.isArray(stored[inspectedKey]) ? stored[inspectedKey] : [];
  if (inspectedList.includes(normalized)) return;

  await chrome.storage.session.set({
    [inspectedKey]: [...inspectedList.slice(-40), normalized],
  });

  try {
    const text = await fetchPlaylistText(normalized);
    if (!text || !isDashManifest(text)) return;

    const childTracks = parseDashManifest(text, normalized);
    const manifestMarker = buildDetectedTrack(normalized, 'webRequest', {
      kind: 'audio',
      format: 'mpd',
      label: 'DASH Manifest (contains multiple languages)',
      isDashManifest: true,
    });
    const toMerge = manifestMarker ? [manifestMarker, ...childTracks] : childTracks;
    if (toMerge.length > 0) {
      await mergeTracksForTab(tabId, toMerge);
    }
  } catch {
    // Ignore CORS/network errors during opportunistic DASH inspection
  }
}

const EC_PARROTFISH_API = 'https://8hwk2cyeyb.execute-api.eu-west-1.amazonaws.com/parrotfish-prod/media';

function extractEcReference(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('audiovisual.ec.europa.eu')) {
      const m = parsed.pathname.match(/\/([IMA]-\d{4,8})(?:\/|$)/i);
      if (m) return m[1].toUpperCase();
    }
    if (parsed.hostname.includes('execute-api') && parsed.pathname.includes('parrotfish')) {
      const ref = parsed.searchParams.get('reference');
      if (ref && /^[IMA]-\d{4,8}$/i.test(ref)) return ref.toUpperCase();
    }
  } catch {
    // Ignore
  }
  return null;
}

async function inspectEcAudiovisualAndMerge(tabId: number, reference: string): Promise<void> {
  const inspectedKey = `inspectedEc:${tabId}`;
  const stored = await chrome.storage.session.get(inspectedKey);
  const inspectedList: string[] = Array.isArray(stored[inspectedKey]) ? stored[inspectedKey] : [];
  if (inspectedList.includes(reference)) return;

  try {
    const apiUrl = `${EC_PARROTFISH_API}?reference=${encodeURIComponent(reference)}`;
    let rawJson: string | null = null;

    // 1. Try direct fetch from service worker
    try {
      const res = await fetch(apiUrl, { credentials: 'omit' });
      if (res.ok) rawJson = await res.text();
    } catch {
      // Fall through to page-context fetch (matches Access-Control-Allow-Origin: audiovisual.ec.europa.eu)
    }

    // 2. Fallback: fetch inside the audiovisual.ec.europa.eu page context
    if (!rawJson) {
      try {
        const resp = (await chrome.tabs.sendMessage(
          tabId,
          { type: 'FETCH_SUBTITLE_SAMPLE', url: apiUrl },
          { frameId: 0 }
        )) as { ok?: boolean; text?: string } | undefined;
        if (resp?.ok && resp.text) rawJson = resp.text;
      } catch {
        // Content script might not be injected yet; inject and retry once
        try {
          await chrome.scripting.executeScript({
            target: { tabId, frameIds: [0] },
            files: ['content.js'],
          });
          const resp = (await chrome.tabs.sendMessage(
            tabId,
            { type: 'FETCH_SUBTITLE_SAMPLE', url: apiUrl },
            { frameId: 0 }
          )) as { ok?: boolean; text?: string } | undefined;
          if (resp?.ok && resp.text) rawJson = resp.text;
        } catch {
          // Give up for now; don't cache as inspected so Rescan can retry
        }
      }
    }

    if (!rawJson) return;

    const data = JSON.parse(rawJson) as {
      subtitles?: Array<{
        language?: string;
        vtt?: string;
        srt?: string;
        workflow?: string;
        stashed?: boolean;
      }>;
      hls?: Array<{
        audios?: Array<{
          url?: string;
          language?: string;
          stashed?: boolean;
        }>;
      }>;
    };

    const incoming: DetectedTrack[] = [];

    if (Array.isArray(data.subtitles)) {
      for (const sub of data.subtitles) {
        if (!sub || sub.stashed) continue;
        const subUrl = sub.vtt || sub.srt;
        if (!subUrl) continue;
        const rawLang = (sub.language || '').toLowerCase().trim();
        const langCode = rawLang === 'int' ? 'floor' : rawLang || undefined;
        const langLabel = formatLanguageLabel(langCode) || sub.language || 'Subtitles';
        const autoTag = sub.workflow && /auto|ai|asr/i.test(sub.workflow) ? ' [auto]' : '';
        const track = buildDetectedTrack(subUrl, 'hls-master', {
          kind: 'subtitle',
          format: sub.vtt ? 'vtt' : 'srt',
          language: langCode,
          label: `EC Subtitles: ${langLabel}${autoTag}`,
        });
        if (track) {
          const probed = await probeSubtitleTrack(track);
          incoming.push(probed);
        }
      }
    }

    if (Array.isArray(data.hls)) {
      for (const entry of data.hls) {
        if (!entry || !Array.isArray(entry.audios)) continue;
        for (const aud of entry.audios) {
          if (!aud || aud.stashed || !aud.url) continue;
          const rawLang = (aud.language || '').toLowerCase().trim();
          const isOrig = rawLang === 'int' || rawLang === 'qaa' || rawLang === 'vo' || rawLang === 'or';
          const langCode = isOrig ? 'floor' : rawLang || undefined;
          const langLabel = formatLanguageLabel(langCode) || aud.language || 'Audio';
          const track = buildDetectedTrack(aud.url, 'hls-master', {
            kind: 'audio',
            format: 'm4a',
            language: langCode,
            label: `EC Audio: ${langLabel}${isOrig ? ' [original]' : ''}`,
          });
          if (track) incoming.push(track);
        }
      }
    }

    if (incoming.length > 0) {
      await mergeTracksForTab(tabId, incoming);
      await chrome.storage.session.set({
        [inspectedKey]: [...inspectedList.slice(-20), reference],
      });
    }
  } catch {
    // Ignore network errors; don't cache as inspected so Rescan retries
  }
}

async function handleCapturedRequest(
  tabId: number,
  url: string,
  contentType?: string,
  shouldInspect = false
): Promise<void> {
  if (tabId < 0) return;
  if (
    url.startsWith('chrome-extension://') ||
    url.startsWith('https://yourinterpreter.eu') ||
    url.startsWith('https://www.yourinterpreter.eu')
  ) {
    return;
  }

  const ecRef = extractEcReference(url);
  if (shouldInspect && ecRef) {
    await inspectEcAudiovisualAndMerge(tabId, ecRef);
  }

  const track = buildDetectedTrack(url, 'webRequest', { contentType });
  if (!track) return;

  await mergeTracksForTab(tabId, [track]);

  if (shouldInspect && track.format === 'm3u8') {
    await inspectHlsMasterAndMerge(tabId, track.url);
  } else if (shouldInspect && track.format === 'mpd') {
    await inspectDashAndMerge(tabId, track.url);
  } else if (shouldInspect && track.kind === 'subtitle') {
    const probed = await probeSubtitleTrack(track);
    if (probed.preview || probed.language || probed.kind !== track.kind) {
      await mergeTracksForTab(tabId, [probed]);
    }
  }
}

async function sendPayloadToBooth(
  payload: BoothPayload,
  targetPath: '/booth' | '/booth-dev' = '/booth'
): Promise<SendToBoothResponse> {
  try {
    const exactPrefix = `${BOOTH_ORIGIN}${targetPath}`;
    const pendingUrl = `${exactPrefix}?import=pending`;
    const matchingTabs = await chrome.tabs.query({ url: BOOTH_URL_PATTERNS });
    const existingTab =
      matchingTabs.find((t) => {
        if (typeof t.id !== 'number' || !t.url) return false;
        const path = new URL(t.url).pathname;
        return targetPath === '/booth-dev'
          ? path.startsWith('/booth-dev')
          : path === '/booth' || path.startsWith('/booth/');
      }) ?? null;

    if (existingTab && typeof existingTab.id === 'number') {
      if (typeof existingTab.windowId === 'number') {
        await chrome.windows.update(existingTab.windowId, { focused: true });
      }
      await chrome.tabs.update(existingTab.id, { active: true });

      try {
        await chrome.tabs.sendMessage(existingTab.id, {
          type: 'DELIVER_BOOTH_PAYLOAD',
          payload,
        });
      } catch {
        // Content script may not be loaded if the tab predated extension install/reload
        await chrome.scripting.executeScript({
          target: { tabId: existingTab.id },
          files: ['content.js'],
        });
        await chrome.tabs.sendMessage(existingTab.id, {
          type: 'DELIVER_BOOTH_PAYLOAD',
          payload,
        });
      }

      return { ok: true, mode: 'existing-tab', tabId: existingTab.id };
    }

    await chrome.storage.local.set({ [PENDING_PAYLOAD_KEY]: payload });
    const createdTab = await chrome.tabs.create({ url: pendingUrl, active: true });
    return { ok: true, mode: 'new-tab', tabId: createdTab.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

// --- Top-level synchronous MV3 listener registration ---

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error('Failed to set sidePanel behavior:', err));

chrome.runtime.onInstalled.addListener(async () => {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.error('Failed to set sidePanel behavior onInstalled:', err);
  }
});

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    handleCapturedRequest(details.tabId, details.url, undefined, false).catch(() => {});
  },
  { urls: ['<all_urls>'] }
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const contentTypeHeader = details.responseHeaders?.find(
      (h) => h.name.toLowerCase() === 'content-type'
    );
    handleCapturedRequest(details.tabId, details.url, contentTypeHeader?.value, true).catch(() => {});
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  const nextUrl = changeInfo.url;
  if (!nextUrl) return;
  (async () => {
    const state = await getTabState(tabId);
    // Clear captured tracks when navigating to a different page (ignore hash-only changes)
    const prevBase = state.pageUrl.split('#')[0];
    const nextBase = nextUrl.split('#')[0];
    if (prevBase && prevBase !== nextBase) {
      await clearTracksForTab(tabId, nextUrl);
      await chrome.storage.session.remove([
        `inspectedM3u8:${tabId}`,
        `inspectedMpd:${tabId}`,
        `inspectedEc:${tabId}`,
      ]);
    } else if (!state.pageUrl) {
      await enqueueTabWrite(tabId, async () => {
        const current = await getTabState(tabId);
        await chrome.storage.session.set({
          [tabStorageKey(tabId)]: { ...current, pageUrl: nextUrl },
        });
      });
    }
  })().catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.session
    .remove([
      tabStorageKey(tabId),
      `inspectedM3u8:${tabId}`,
      `inspectedMpd:${tabId}`,
      `inspectedEc:${tabId}`,
    ])
    .catch(() => {});
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'GET_TAB_TRACKS') {
    (async () => {
      try {
        const tab = await chrome.tabs.get(message.tabId);
        const ecRef = tab.url ? extractEcReference(tab.url) : null;
        if (ecRef) {
          await inspectEcAudiovisualAndMerge(message.tabId, ecRef);
        }
      } catch {
        // Ignore if tab lookup fails
      }
      const state = await getTabState(message.tabId);
      sendResponse({ ok: true, tracks: state.tracks });
    })().catch((err) => sendResponse({ ok: false, error: String(err), tracks: [] }));
    return true;
  }

  if (message.type === 'CLEAR_TAB_TRACKS') {
    (async () => {
      await clearTracksForTab(message.tabId);
      await chrome.storage.session.remove([
        `inspectedM3u8:${message.tabId}`,
        `inspectedMpd:${message.tabId}`,
        `inspectedEc:${message.tabId}`,
      ]);
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'MERGE_TRACKS') {
    (async () => {
      let tracks = await mergeTracksForTab(message.tabId, message.tracks);
      const m3u8ToInspect = message.tracks.filter(
        (t) => t.format === 'm3u8' && t.source !== 'hls-master'
      );
      const mpdToInspect = message.tracks.filter(
        (t) => t.format === 'mpd' && t.source !== 'dash-manifest'
      );
      if (m3u8ToInspect.length > 0 || mpdToInspect.length > 0) {
        await Promise.all([
          ...m3u8ToInspect.map((t) => inspectHlsMasterAndMerge(message.tabId, t.url)),
          ...mpdToInspect.map((t) => inspectDashAndMerge(message.tabId, t.url)),
        ]);
        const refreshed = await getTabState(message.tabId);
        tracks = refreshed.tracks;
      }
      sendResponse({ ok: true, tracks });
    })().catch((err) => sendResponse({ ok: false, error: String(err), tracks: [] }));
    return true;
  }

  if (message.type === 'SEND_TO_BOOTH') {
    (async () => {
      const result = await sendPayloadToBooth(message.payload, message.targetPath);
      sendResponse(result);
    })().catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  return false;
});
