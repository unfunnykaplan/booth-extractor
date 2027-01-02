import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { convertSubtitlesToSrt } from '../utils/vttToSrt';
import {
  downloadHlsAudioPlaylist,
  fetchHlsSubtitlePlaylist,
  isHlsMasterPlaylist,
  parseHlsMasterPlaylist,
  type HlsDownloadProgress,
} from '../utils/hlsParser';
import {
  downloadDashAudioTrack,
  isDashManifest,
  parseDashManifest,
} from '../utils/dashParser';
import {
  buildDetectedTrack,
  detectPageSource,
  extractFilename,
  extractLanguageCode,
} from '../utils/trackClassifier';
import { probeSubtitleTrack } from '../utils/subtitleProbe';
import type {
  BoothPayload,
  DetectedTrack,
  PageMetadata,
  SendToBoothResponse,
} from '../utils/types';

const LISTENER_SNIPPET = `// Paste into https://www.yourinterpreter.eu/booth client code
const ALLOWED_ORIGINS = new Set([
  "https://yourinterpreter.eu",
  "https://www.yourinterpreter.eu",
]);

window.addEventListener("message", (event) => {
  if (!ALLOWED_ORIGINS.has(event.origin)) return;
  if (event.data?.type !== "YOURINTERPRETER_BOOTH_IMPORT") return;

  const payload = event.data.payload;
  // payload: {
  //   version: 1,
  //   source: "un-web-tv" | "generic",
  //   title: string,
  //   pageUrl: string,
  //   capturedAt: string,
  //   originalSrt: string,
  //   interpretationSrt: string,
  //   interpretationAudioUrl: string | null,
  //   originalMediaUrl: string | null,
  //   sourceLang?: string,
  //   targetLang?: string,
  // }
  console.log("[Booth Extractor] Imported payload:", payload);
  // TODO: load payload into your Booth state
});

// Signal readiness so pending ?import=pending payloads deliver after SPA mount
window.postMessage({ type: "YOURINTERPRETER_BOOTH_READY" }, window.location.origin);`;

function sanitizeFilenamePart(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'booth-capture'
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function triggerBlobDownload(blob: Blob, filename: string): Promise<void> {
  const objectUrl = URL.createObjectURL(blob);
  let revoked = false;
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    URL.revokeObjectURL(objectUrl);
  };

  try {
    const downloadId = await chrome.downloads.download({
      url: objectUrl,
      filename,
      saveAs: false,
    });

    const onChanged = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
        chrome.downloads.onChanged.removeListener(onChanged);
        revoke();
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
    // Safety cap (5 min) in case the event never fires
    setTimeout(() => {
      chrome.downloads.onChanged.removeListener(onChanged);
      revoke();
    }, 300_000);
  } catch (err) {
    revoke();
    throw err;
  }
}

async function fetchSubtitleAsSrt(
  track: DetectedTrack,
  tabId: number | null
): Promise<string> {
  if (track.format === 'm3u8') {
    const rawVtt = await fetchHlsSubtitlePlaylist(track.url);
    return convertSubtitlesToSrt(rawVtt, 'vtt');
  }

  let raw: string | null = null;
  let lastStatus: number | null = null;

  try {
    const res = await fetch(track.url, { credentials: 'include' });
    lastStatus = res.status;
    if (res.ok) raw = await res.text();
  } catch {
    // Fallback without cookies
  }

  if (raw === null) {
    try {
      const res = await fetch(track.url, { credentials: 'omit' });
      lastStatus = res.status;
      if (res.ok) raw = await res.text();
    } catch {
      // Fallback to page-context fetch
    }
  }

  if (raw === null && tabId !== null) {
    try {
      const resp = (await chrome.tabs.sendMessage(
        tabId,
        {
          type: 'FETCH_SUBTITLE_SAMPLE',
          url: track.url,
        },
        { frameId: 0 }
      )) as { ok?: boolean; text?: string } | undefined;
      if (resp?.ok && resp.text) raw = resp.text;
    } catch {
      // Ignore
    }
  }

  if (raw === null) {
    throw new Error(
      `Subtitle fetch failed${lastStatus ? ` (HTTP ${lastStatus})` : ''}: ${track.label}`
    );
  }

  const srt = convertSubtitlesToSrt(raw, track.format);
  if (!srt) {
    throw new Error(`No subtitle cues parsed from ${extractFilename(track.url)}`);
  }
  return srt;
}

interface StatusBanner {
  tone: 'info' | 'success' | 'error';
  text: string;
}

export function App() {
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [metadata, setMetadata] = useState<PageMetadata>({
    title: 'No active tab',
    pageUrl: '',
    source: 'generic',
  });
  const [tracks, setTracks] = useState<DetectedTrack[]>([]);

  const [originalSubUrl, setOriginalSubUrl] = useState('');
  const [interpSubUrl, setInterpSubUrl] = useState('');
  const [interpAudioUrl, setInterpAudioUrl] = useState('');
  const [originalMediaUrl, setOriginalMediaUrl] = useState('');

  const [isScanning, setIsScanning] = useState(false);
  const [isProbing, setIsProbing] = useState(false);
  const [isWorking, setIsWorking] = useState(false);
  const [status, setStatus] = useState<StatusBanner | null>(null);

  const [muxProgress, setMuxProgress] = useState<HlsDownloadProgress | null>(null);
  const [isMuxing, setIsMuxing] = useState(false);
  const muxAbortRef = useRef<AbortController | null>(null);

  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [autoTranscribeInterp, setAutoTranscribeInterp] = useState(false);
  const [shareToCommunity, setShareToCommunity] = useState(false);
  const [communityCategory, setCommunityCategory] = useState<'speech' | 'qa'>('speech');
  const [contributorName, setContributorName] = useState('');
  const [isPublishingCommunity, setIsPublishingCommunity] = useState(false);
  const [communityProgress, setCommunityProgress] = useState<{
    label: string;
    completed: number;
    total: number;
    bytes: number;
  } | null>(null);
  const communityAbortRef = useRef<AbortController | null>(null);
  const [bugOpen, setBugOpen] = useState(false);
  const [bugText, setBugText] = useState('');
  const [bugEmail, setBugEmail] = useState('');
  const [bugIncludeDiag, setBugIncludeDiag] = useState(true);
  const [bugSending, setBugSending] = useState(false);
  const [bugResult, setBugResult] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const activeTabIdRef = useRef<number | null>(null);
  const probedIdsRef = useRef<Set<string>>(new Set());

  const subtitleTracks = useMemo(
    () => tracks.filter((t) => t.kind === 'subtitle'),
    [tracks]
  );

  // Audio tracks: prefer dedicated audio tracks; hide raw master manifests once language tracks are expanded
  const audioTracks = useMemo(() => {
    const expandedParents = new Set(
      tracks
        .filter(
          (t) =>
            (t.source === 'hls-master' || t.source === 'dash-manifest') &&
            t.kind === 'audio' &&
            t.parentUrl
        )
        .map((t) => t.parentUrl as string)
    );
    const hasLabeledMultiAudio = tracks.some(
      (t) => (t.source === 'hls-master' || t.source === 'dash-manifest') && t.kind === 'audio'
    );

    const hasDirectMultiAudio = tracks.some(
      (t) =>
        t.source === 'hls-master' &&
        t.kind === 'audio' &&
        (t.format === 'm4a' || t.format === 'mp3' || t.format === 'aac')
    );

    return tracks
      .filter((t) => {
        if (t.kind !== 'audio' && t.kind !== 'video') return false;
        if ((t.isHlsMaster || t.isDashManifest) && expandedParents.has(t.url)) return false;
        // Hide video-only HLS variants from the Interpretation Audio dropdown once language audio tracks exist
        if (hasLabeledMultiAudio && t.kind === 'video' && t.format === 'm3u8') return false;
        // When direct single-file audio tracks exist (e.g. EC Audiovisual), hide duplicate HLS/DASH audio streams
        if (hasDirectMultiAudio && (t.format === 'm3u8' || t.format === 'mpd')) return false;
        return true;
      })
      .sort((a, b) => {
        const aDirect = a.kind === 'audio' && a.format !== 'm3u8' && a.format !== 'mpd';
        const bDirect = b.kind === 'audio' && b.format !== 'm3u8' && b.format !== 'mpd';
        if (aDirect && !bDirect) return -1;
        if (bDirect && !aDirect) return 1;
        const aExpanded = a.source === 'hls-master' || a.source === 'dash-manifest';
        const bExpanded = b.source === 'hls-master' || b.source === 'dash-manifest';
        if (aExpanded && !bExpanded) return -1;
        if (bExpanded && !aExpanded) return 1;
        if (a.kind === 'audio' && b.kind !== 'audio') return -1;
        if (b.kind === 'audio' && a.kind !== 'audio') return 1;
        return b.detectedAt - a.detectedAt;
      });
  }, [tracks]);

  const allMediaTracks = useMemo(
    () => tracks.filter((t) => t.kind === 'video' || t.kind === 'audio'),
    [tracks]
  );

  const selectedOriginalSub = useMemo(
    () => subtitleTracks.find((t) => t.url === originalSubUrl) ?? null,
    [subtitleTracks, originalSubUrl]
  );
  const selectedInterpSub = useMemo(
    () => subtitleTracks.find((t) => t.url === interpSubUrl) ?? null,
    [subtitleTracks, interpSubUrl]
  );
  const selectedInterpAudio = useMemo(
    () => audioTracks.find((t) => t.url === interpAudioUrl) ?? null,
    [audioTracks, interpAudioUrl]
  );
  const selectedOriginalMedia = useMemo(
    () => allMediaTracks.find((t) => t.url === originalMediaUrl) ?? null,
    [allMediaTracks, originalMediaUrl]
  );

  const scanActiveTab = useCallback(async (expandHlsMasters = false) => {
    setIsScanning(true);
    if (expandHlsMasters) {
      probedIdsRef.current.clear();
    }
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || typeof tab.id !== 'number') {
        setActiveTabId(null);
        setTracks([]);
        return;
      }

      const tabId = tab.id;
      activeTabIdRef.current = tabId;
      setActiveTabId(tabId);

      const fallbackUrl = tab.url ?? '';
      let nextMeta: PageMetadata = {
        title: tab.title || fallbackUrl || 'Untitled tab',
        pageUrl: fallbackUrl,
        source: detectPageSource(fallbackUrl),
      };

      // 1. Read network-captured tracks from background session storage
      const bgResp = (await chrome.runtime.sendMessage({
        type: 'GET_TAB_TRACKS',
        tabId,
      })) as { ok: boolean; tracks?: DetectedTrack[] };
      let currentTracks: DetectedTrack[] = bgResp?.tracks ?? [];

      // 2. Scan active tab DOM & Performance resource entries across all frames
      //    (works even right after extension reload without refreshing the video tab)
      if (fallbackUrl.startsWith('http://') || fallbackUrl.startsWith('https://')) {
        let domResp: { ok?: boolean; metadata?: PageMetadata; tracks?: DetectedTrack[] } | null = null;
        try {
          domResp = (await chrome.tabs.sendMessage(
            tabId,
            { type: 'SCAN_DOM_MEDIA' },
            { frameId: 0 }
          )) as { ok: boolean; metadata?: PageMetadata; tracks?: DetectedTrack[] };
        } catch {
          // Tab predated extension reload — inject content.js into top frame and retry
          try {
            await chrome.scripting.executeScript({
              target: { tabId, frameIds: [0] },
              files: ['content.js'],
            });
            domResp = (await chrome.tabs.sendMessage(
              tabId,
              { type: 'SCAN_DOM_MEDIA' },
              { frameId: 0 }
            )) as { ok: boolean; metadata?: PageMetadata; tracks?: DetectedTrack[] };
          } catch {
            // Restricted page (chrome://, Web Store, etc.)
          }
        }

        const discoveredTracks: DetectedTrack[] = [];
        if (domResp?.metadata) {
          nextMeta = domResp.metadata;
        }
        if (domResp?.tracks) {
          discoveredTracks.push(...domResp.tracks);
        }

        // Also pull resource URLs from all iframes (e.g. embedded Kaltura/UN players)
        try {
          const frameResults = await chrome.scripting.executeScript({
            target: { tabId, allFrames: true },
            func: () => {
              const urls: string[] = [];
              try {
                for (const e of performance.getEntriesByType('resource')) {
                  if (e.name && !e.name.startsWith('blob:')) urls.push(e.name);
                }
              } catch {
                // ignore
              }
              for (const el of document.querySelectorAll('track[src], video[src], audio[src], source[src]')) {
                const raw = el.getAttribute('src');
                if (raw && !raw.startsWith('blob:')) {
                  try {
                    urls.push(new URL(raw, window.location.href).href);
                  } catch {
                    // ignore
                  }
                }
              }
              return urls;
            },
          });
          for (const frame of frameResults) {
            if (!Array.isArray(frame.result)) continue;
            for (const url of frame.result) {
              const t = buildDetectedTrack(url, 'dom');
              if (t) discoveredTracks.push(t);
            }
          }
        } catch {
          // Ignore if scripting is blocked on this page
        }

        if (discoveredTracks.length > 0) {
          const mergeResp = (await chrome.runtime.sendMessage({
            type: 'MERGE_TRACKS',
            tabId,
            tracks: discoveredTracks,
          })) as { ok: boolean; tracks?: DetectedTrack[] };
          if (mergeResp?.tracks) {
            currentTracks = mergeResp.tracks;
          }
        }
      }

      // 3. Optionally expand any captured .m3u8 (HLS) and .mpd (DASH) manifests into labeled language tracks
      if (expandHlsMasters) {
        const manifestsToExpand = currentTracks.filter(
          (t) =>
            (t.format === 'm3u8' && t.source !== 'hls-master') ||
            (t.format === 'mpd' && t.source !== 'dash-manifest')
        );
        const expanded: DetectedTrack[] = [];
        for (const mf of manifestsToExpand) {
          let text: string | null = null;
          try {
            const res = await fetch(mf.url, { credentials: 'include' });
            if (res.ok) text = await res.text();
          } catch {
            // fallback
          }
          if (!text) {
            try {
              const res = await fetch(mf.url, { credentials: 'omit' });
              if (res.ok) text = await res.text();
            } catch {
              // fallback
            }
          }
          if (!text) {
            try {
              const resp = (await chrome.tabs.sendMessage(
                tabId,
                {
                  type: 'FETCH_SUBTITLE_SAMPLE',
                  url: mf.url,
                },
                { frameId: 0 }
              )) as { ok?: boolean; text?: string } | undefined;
              if (resp?.ok && resp.text) text = resp.text;
            } catch {
              // skip
            }
          }
          if (!text) continue;
          if (mf.format === 'm3u8' && isHlsMasterPlaylist(text)) {
            expanded.push(...parseHlsMasterPlaylist(text, mf.url));
          } else if (mf.format === 'mpd' && isDashManifest(text)) {
            expanded.push(...parseDashManifest(text, mf.url));
          }
        }
        if (expanded.length > 0) {
          const mergeResp = (await chrome.runtime.sendMessage({
            type: 'MERGE_TRACKS',
            tabId,
            tracks: expanded,
          })) as { ok: boolean; tracks?: DetectedTrack[] };
          if (mergeResp?.tracks) {
            currentTracks = mergeResp.tracks;
          }
        }
      }

      setMetadata(nextMeta);
      setTracks(currentTracks);
    } catch (err) {
      setStatus({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to scan tab.',
      });
    } finally {
      setIsScanning(false);
    }
  }, []);

  // Load remembered contributor handle (optional)
  useEffect(() => {
    chrome.storage.local
      .get('boothContributorName')
      .then((res) => {
        if (typeof res.boothContributorName === 'string') {
          setContributorName(res.boothContributorName);
        }
      })
      .catch(() => {});
  }, []);

  // Initial scan + react to tab switches & live webRequest captures
  useEffect(() => {
    scanActiveTab(true);

    const onActivated = () => {
      probedIdsRef.current.clear();
      setOriginalSubUrl('');
      setInterpSubUrl('');
      setInterpAudioUrl('');
      setOriginalMediaUrl('');
      setStatus(null);
      scanActiveTab(false);
    };

    const onUpdated = (tabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
      if (tabId === activeTabIdRef.current && (changeInfo.status === 'complete' || changeInfo.url)) {
        if (changeInfo.url) probedIdsRef.current.clear();
        scanActiveTab(false);
      }
    };

    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ) => {
      const currentTabId = activeTabIdRef.current;
      if (areaName !== 'session' || currentTabId === null) return;
      const key = `tabTracks:${currentTabId}`;
      if (changes[key]?.newValue?.tracks) {
        setTracks(changes[key].newValue.tracks as DetectedTrack[]);
      }
    };

    chrome.tabs.onActivated.addListener(onActivated);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.storage.onChanged.addListener(onStorageChanged);

    return () => {
      chrome.tabs.onActivated.removeListener(onActivated);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.storage.onChanged.removeListener(onStorageChanged);
    };
  }, [scanActiveTab]);

  // Automatically probe subtitle tracks that don't have a text preview yet
  useEffect(() => {
    const tabId = activeTabId;
    if (tabId === null) return;
    const unprobed = subtitleTracks.filter(
      (t) => !t.preview && !probedIdsRef.current.has(t.id)
    );
    if (unprobed.length === 0) return;

    for (const t of unprobed) {
      probedIdsRef.current.add(t.id);
    }

    setIsProbing(true);
    (async () => {
      const enriched = await Promise.all(
        unprobed.map(async (t) => {
          const direct = await probeSubtitleTrack(t);
          if (direct.preview || direct.language || direct.kind !== t.kind) {
            return direct;
          }
          // Fallback: fetch from the active tab's content script (keeps page Referer/cookies)
          try {
            const resp = (await chrome.tabs.sendMessage(
              tabId,
              {
                type: 'FETCH_SUBTITLE_SAMPLE',
                url: t.url,
                maxBytes: 32_768,
              },
              { frameId: 0 }
            )) as { ok?: boolean; text?: string } | undefined;
            if (resp?.ok && resp.text) {
              return probeSubtitleTrack(t, resp.text);
            }
          } catch {
            // Ignore if content script unavailable
          }
          return direct;
        })
      );

      if (activeTabIdRef.current !== tabId) return;

      const updated = enriched.filter((t, idx) => {
        const orig = unprobed[idx];
        return Boolean(t.preview || t.language || t.kind !== orig.kind);
      });

      if (updated.length > 0) {
        const mergeResp = (await chrome.runtime.sendMessage({
          type: 'MERGE_TRACKS',
          tabId,
          tracks: updated,
        })) as { ok?: boolean; tracks?: DetectedTrack[] };
        if (mergeResp?.tracks && activeTabIdRef.current === tabId) {
          setTracks(mergeResp.tracks);
        }
      }
    })()
      .catch(() => {})
      .finally(() => {
        setIsProbing(false);
      });
  }, [activeTabId, subtitleTracks]);

  // Auto-select Original Audio Track when a matching source-language audio track is detected
  useEffect(() => {
    if (originalMediaUrl || audioTracks.length < 2) return;
    const srcLang = (
      selectedOriginalSub?.language ||
      extractLanguageCode(selectedOriginalSub?.url || '', selectedOriginalSub?.label) ||
      ''
    ).toLowerCase();
    const candidates = audioTracks.filter((t) => t.url !== interpAudioUrl && !t.isHlsMaster);
    if (candidates.length === 0) return;

    let match: DetectedTrack | undefined;
    if (srcLang) {
      match = candidates.find(
        (t) =>
          (t.language || '').toLowerCase() === srcLang ||
          (extractLanguageCode(t.url, t.label) || '').toLowerCase() === srcLang
      );
    }
    if (!match) {
      match = candidates.find((t) => /\b(floor|orig|original)\b/i.test(t.label));
    }
    if (match) {
      setOriginalMediaUrl(match.url);
    }
  }, [audioTracks, selectedOriginalSub, interpAudioUrl, originalMediaUrl]);

  // Clear selections if a selected URL is no longer in the list
  useEffect(() => {
    if (originalSubUrl && !subtitleTracks.some((t) => t.url === originalSubUrl)) {
      setOriginalSubUrl('');
    }
    if (interpSubUrl && !subtitleTracks.some((t) => t.url === interpSubUrl)) {
      setInterpSubUrl('');
    }
    if (interpAudioUrl && !audioTracks.some((t) => t.url === interpAudioUrl)) {
      setInterpAudioUrl('');
    }
    if (originalMediaUrl && !allMediaTracks.some((t) => t.url === originalMediaUrl)) {
      setOriginalMediaUrl('');
    }
  }, [subtitleTracks, audioTracks, allMediaTracks, originalSubUrl, interpSubUrl, interpAudioUrl, originalMediaUrl]);

  const buildPayload = async (): Promise<BoothPayload> => {
    let originalSrt = '';
    let interpretationSrt = '';
    let aiSubtitles = false;

    if (selectedOriginalSub) {
      originalSrt = await fetchSubtitleAsSrt(selectedOriginalSub, activeTabId);
    }
    if (selectedInterpSub) {
      interpretationSrt = await fetchSubtitleAsSrt(selectedInterpSub, activeTabId);
    }

    const sourceLang = (
      selectedOriginalSub?.language ||
      extractLanguageCode(selectedOriginalSub?.url || '', selectedOriginalSub?.label) ||
      selectedOriginalMedia?.language ||
      extractLanguageCode(selectedOriginalMedia?.url || '', selectedOriginalMedia?.label) ||
      ''
    ).toUpperCase() || undefined;

    const targetLang = (
      selectedInterpSub?.language ||
      extractLanguageCode(selectedInterpSub?.url || '', selectedInterpSub?.label) ||
      selectedInterpAudio?.language ||
      extractLanguageCode(selectedInterpAudio?.url || '', selectedInterpAudio?.label) ||
      ''
    ).toUpperCase() || undefined;

    if (
      !interpretationSrt &&
      autoTranscribeInterp &&
      selectedInterpAudio &&
      selectedInterpAudio.format !== 'm3u8' &&
      selectedInterpAudio.format !== 'mpd'
    ) {
      setStatus({
        tone: 'info',
        text: `Transcribing ${targetLang || 'interpretation'} audio with AI (Deepgram)… usually takes 10–20s.`,
      });
      const trRes = await fetch('https://www.yourinterpreter.eu/api/booth-pl-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'transcribe-audio',
          audioUrl: selectedInterpAudio.url,
          language: targetLang,
        }),
      });
      const trData = (await trRes.json().catch(() => ({}))) as {
        ok?: boolean;
        srt?: string;
        error?: string;
      };
      if (!trRes.ok || !trData.ok || !trData.srt) {
        throw new Error(trData.error || `AI transcription failed (HTTP ${trRes.status})`);
      }
      interpretationSrt = trData.srt;
      aiSubtitles = true;
    }

    return {
      version: 1,
      source: metadata.source,
      title: metadata.title,
      pageUrl: metadata.pageUrl,
      capturedAt: new Date().toISOString(),
      originalSrt,
      interpretationSrt,
      ...(aiSubtitles ? { aiSubtitles: true } : {}),
      interpretationAudioUrl: selectedInterpAudio ? selectedInterpAudio.url : null,
      originalMediaUrl: selectedOriginalMedia ? selectedOriginalMedia.url : null,
      ...(sourceLang ? { sourceLang } : {}),
      ...(targetLang ? { targetLang } : {}),
      ...(shareToCommunity
        ? {
            shareToCommunity: true,
            category: communityCategory,
            ...(contributorName.trim() ? { contributor: contributorName.trim() } : {}),
          }
        : {}),
    };
  };

  const fetchTrackBlobForR2 = async (
    track: DetectedTrack,
    label: string,
    signal: AbortSignal
  ): Promise<{ blob: Blob; ext: string; contentType: string } | null> => {
    if (track.format === 'm3u8') {
      const result = await downloadHlsAudioPlaylist(
        track.url,
        (prog) =>
          setCommunityProgress({
            label,
            completed: prog.completed,
            total: prog.total,
            bytes: prog.bytes,
          }),
        signal,
        95 * 1024 * 1024
      );
      return {
        blob: result.blob,
        ext: result.extension,
        contentType: result.mimeType,
      };
    }

    if (track.format === 'mpd' && track.dashSegmentUrls && track.dashSegmentUrls.length > 0) {
      const result = await downloadDashAudioTrack(
        track.dashSegmentUrls,
        (prog) =>
          setCommunityProgress({
            label,
            completed: prog.completed,
            total: prog.total,
            bytes: prog.bytes,
          }),
        signal,
        95 * 1024 * 1024
      );
      return {
        blob: result.blob,
        ext: result.extension,
        contentType: result.mimeType,
      };
    }

    setCommunityProgress({ label, completed: 0, total: 1, bytes: 0 });
    const res = await fetch(track.url, { credentials: 'include', signal }).catch(() =>
      fetch(track.url, { credentials: 'omit', signal })
    );
    if (!res.ok) throw new Error(`Could not download ${label} (HTTP ${res.status})`);
    const blob = await res.blob();
    if (blob.size > 95 * 1024 * 1024) {
      throw new Error(`${label} exceeds 95 MB upload limit.`);
    }
    setCommunityProgress({ label, completed: 1, total: 1, bytes: blob.size });
    const ext = track.format !== 'unknown' ? track.format : 'm4a';
    return {
      blob,
      ext,
      contentType: blob.type || 'audio/mp4',
    };
  };

  const handleCancelCommunityPublish = () => {
    communityAbortRef.current?.abort();
  };

  const handlePublishToCommunity = async () => {
    if (!hasAnySelection) return;
    const controller = new AbortController();
    communityAbortRef.current = controller;
    setIsPublishingCommunity(true);
    setCommunityProgress(null);
    setStatus({ tone: 'info', text: 'Preparing subtitles & permanent audio for Community Library…' });

    try {
      const payload = await buildPayload();
      const trimmedContributor = contributorName.trim();
      if (trimmedContributor) {
        chrome.storage.local.set({ boothContributorName: trimmedContributor }).catch(() => {});
      }

      // Download & mux audio tracks so they are stored permanently in Cloudflare R2 (never expire!)
      let primaryAudioBlob: { blob: Blob; ext: string; contentType: string } | null = null;
      let secondaryAudioBlob: { blob: Blob; ext: string; contentType: string } | null = null;
      let fallbackWarning = '';

      const primaryTrack = selectedInterpAudio || selectedOriginalMedia;
      const secondaryTrack =
        selectedInterpAudio &&
        selectedOriginalMedia &&
        selectedOriginalMedia.url !== selectedInterpAudio.url
          ? selectedOriginalMedia
          : null;

      if (primaryTrack && !primaryTrack.isHlsMaster) {
        setStatus({ tone: 'info', text: 'Downloading Interpretation Audio for permanent R2 storage…' });
        try {
          primaryAudioBlob = await fetchTrackBlobForR2(
            primaryTrack,
            'Interpretation Audio',
            controller.signal
          );
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          fallbackWarning = err instanceof Error ? err.message : 'Audio download skipped';
        }
      }

      if (secondaryTrack && !secondaryTrack.isHlsMaster) {
        setStatus({ tone: 'info', text: 'Downloading Original Audio for permanent R2 storage…' });
        try {
          secondaryAudioBlob = await fetchTrackBlobForR2(
            secondaryTrack,
            'Original Audio',
            controller.signal
          );
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          // Non-fatal: keep stream URL fallback for secondary audio
        }
      }

      setCommunityProgress(null);
      setStatus({ tone: 'info', text: 'Registering entry & requesting permanent R2 upload slots…' });

      const res = await fetch('https://www.yourinterpreter.eu/api/booth-pl-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          action: 'community-submit',
          title: payload.title,
          sourceLang: payload.sourceLang || 'EN',
          targetLang: payload.targetLang || 'UK',
          category: communityCategory,
          contributor: trimmedContributor || undefined,
          pageUrl: payload.pageUrl,
          source: payload.source,
          originalSrt: payload.originalSrt,
          interpretationSrt: payload.interpretationSrt,
          ...(payload.aiSubtitles ? { aiSubtitles: true } : {}),
          audioUrl: primaryAudioBlob ? null : (payload.interpretationAudioUrl || payload.originalMediaUrl || null),
          secondaryAudioUrl: secondaryAudioBlob
            ? null
            : payload.interpretationAudioUrl &&
                payload.originalMediaUrl &&
                payload.originalMediaUrl !== payload.interpretationAudioUrl
              ? payload.originalMediaUrl
              : null,
          ...(primaryAudioBlob
            ? {
                uploadAudio: {
                  ext: primaryAudioBlob.ext,
                  contentType: primaryAudioBlob.contentType,
                  sizeBytes: primaryAudioBlob.blob.size,
                },
              }
            : {}),
          ...(secondaryAudioBlob
            ? {
                uploadSecondaryAudio: {
                  ext: secondaryAudioBlob.ext,
                  contentType: secondaryAudioBlob.contentType,
                  sizeBytes: secondaryAudioBlob.blob.size,
                },
              }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        uploadUrls?: { audio?: string; secondaryAudio?: string };
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      if (primaryAudioBlob && data.uploadUrls?.audio) {
        setStatus({
          tone: 'info',
          text: `Uploading Interpretation Audio (${formatBytes(primaryAudioBlob.blob.size)}) to R2…`,
        });
        const put1 = await fetch(data.uploadUrls.audio, {
          method: 'PUT',
          body: primaryAudioBlob.blob,
          signal: controller.signal,
        });
        if (!put1.ok) throw new Error(`R2 audio upload failed (HTTP ${put1.status})`);
      }

      if (secondaryAudioBlob && data.uploadUrls?.secondaryAudio) {
        setStatus({
          tone: 'info',
          text: `Uploading Original Audio (${formatBytes(secondaryAudioBlob.blob.size)}) to R2…`,
        });
        const put2 = await fetch(data.uploadUrls.secondaryAudio, {
          method: 'PUT',
          body: secondaryAudioBlob.blob,
          signal: controller.signal,
        });
        if (!put2.ok) throw new Error(`R2 original audio upload failed (HTTP ${put2.status})`);
      }

      const storedCount = (primaryAudioBlob ? 1 : 0) + (secondaryAudioBlob ? 1 : 0);
      setStatus({
        tone: 'success',
        text:
          storedCount === 2
            ? 'Published to Community Library (User-added) with BOTH audio tracks stored permanently in R2!'
            : storedCount === 1
              ? 'Published to Community Library (User-added) with audio stored permanently in R2!'
              : fallbackWarning
                ? `Published with stream URL (${fallbackWarning}).`
                : 'Published to Community Library (User-added)! Now live on yourinterpreter.eu/booth.',
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStatus({ tone: 'info', text: 'Community publish cancelled.' });
      } else {
        setStatus({
          tone: 'error',
          text: err instanceof Error ? `Publish failed: ${err.message}` : 'Failed to publish to Community Library.',
        });
      }
    } finally {
      setIsPublishingCommunity(false);
      setCommunityProgress(null);
      communityAbortRef.current = null;
    }
  };

  const hasAnySelection = Boolean(
    selectedOriginalSub || selectedInterpSub || selectedInterpAudio || selectedOriginalMedia
  );

  const handleSendToBooth = async (targetPath: '/booth' | '/booth-dev') => {
    if (!hasAnySelection) return;
    setIsWorking(true);
    setStatus({ tone: 'info', text: `Fetching selected tracks and sending to ${targetPath}…` });

    try {
      const payload = await buildPayload();
      const response = (await chrome.runtime.sendMessage({
        type: 'SEND_TO_BOOTH',
        payload,
        targetPath,
      })) as SendToBoothResponse;

      if (!response?.ok) {
        throw new Error(response?.error || `Could not deliver payload to yourinterpreter.eu${targetPath}.`);
      }

      setStatus({
        tone: 'success',
        text:
          response.mode === 'existing-tab'
            ? `Sent to open yourinterpreter.eu${targetPath} tab.`
            : `Opened yourinterpreter.eu${targetPath} and queued payload for import.`,
      });
    } catch (err) {
      setStatus({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to send to Booth.',
      });
    } finally {
      setIsWorking(false);
    }
  };

  const handleDownloadSrts = async () => {
    if (!selectedOriginalSub && !selectedInterpSub) {
      setStatus({ tone: 'error', text: 'Select at least one subtitle track to download.' });
      return;
    }

    setIsWorking(true);
    setStatus({ tone: 'info', text: 'Converting subtitles to .srt…' });

    try {
      const slug = sanitizeFilenamePart(metadata.title);
      const saved: string[] = [];

      if (selectedOriginalSub) {
        const srt = await fetchSubtitleAsSrt(selectedOriginalSub, activeTabId);
        const lang = selectedOriginalSub.language ? `-${selectedOriginalSub.language}` : '';
        const name = `${slug}-original${lang}.srt`;
        await triggerBlobDownload(new Blob([srt], { type: 'application/x-subrip;charset=utf-8' }), name);
        saved.push(name);
      }

      if (selectedInterpSub) {
        const srt = await fetchSubtitleAsSrt(selectedInterpSub, activeTabId);
        const lang = selectedInterpSub.language ? `-${selectedInterpSub.language}` : '';
        const name = `${slug}-interpretation${lang}.srt`;
        await triggerBlobDownload(new Blob([srt], { type: 'application/x-subrip;charset=utf-8' }), name);
        saved.push(name);
      }

      setStatus({
        tone: 'success',
        text: `Saved ${saved.join(' & ')}.`,
      });
    } catch (err) {
      setStatus({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to download SRT files.',
      });
    } finally {
      setIsWorking(false);
    }
  };

  const handleExportJson = async () => {
    if (!hasAnySelection) return;
    setIsWorking(true);
    setStatus({ tone: 'info', text: 'Building JSON pack…' });

    try {
      const payload = await buildPayload();
      const slug = sanitizeFilenamePart(metadata.title);
      const filename = `${slug}-booth-pack.json`;
      const jsonBlob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      await triggerBlobDownload(jsonBlob, filename);
      setStatus({ tone: 'success', text: `Exported ${filename}.` });
    } catch (err) {
      setStatus({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to export JSON pack.',
      });
    } finally {
      setIsWorking(false);
    }
  };

  const handleDownloadAudio = async () => {
    if (!selectedInterpAudio) return;

    const slug = sanitizeFilenamePart(metadata.title);
    const lang = selectedInterpAudio.language ? `-${selectedInterpAudio.language}` : '';

    // Direct non-HLS / non-DASH audio/video download
    if (selectedInterpAudio.format !== 'm3u8' && !(selectedInterpAudio.format === 'mpd' && selectedInterpAudio.dashSegmentUrls?.length)) {
      try {
        const ext = selectedInterpAudio.format !== 'unknown' ? selectedInterpAudio.format : 'mp4';
        await chrome.downloads.download({
          url: selectedInterpAudio.url,
          filename: `${slug}-interpretation${lang}.${ext}`,
          saveAs: false,
        });
        setStatus({ tone: 'success', text: 'Started direct audio download.' });
      } catch (err) {
        setStatus({
          tone: 'error',
          text:
            err instanceof Error
              ? `${err.message} — use URL mode instead.`
              : 'Direct download failed — use URL mode instead.',
        });
      }
      return;
    }

    // HLS .m3u8 or DASH .mpd segment mux download
    const controller = new AbortController();
    muxAbortRef.current = controller;
    setIsMuxing(true);
    setMuxProgress({ completed: 0, total: 0, bytes: 0 });
    setStatus({
      tone: 'info',
      text: selectedInterpAudio.format === 'mpd' ? 'Fetching DASH audio segments…' : 'Fetching HLS audio segments…',
    });

    try {
      const result =
        selectedInterpAudio.format === 'mpd' && selectedInterpAudio.dashSegmentUrls?.length
          ? await downloadDashAudioTrack(
              selectedInterpAudio.dashSegmentUrls,
              (progress) => setMuxProgress(progress),
              controller.signal
            )
          : await downloadHlsAudioPlaylist(
              selectedInterpAudio.url,
              (progress) => setMuxProgress(progress),
              controller.signal
            );
      const filename = `${slug}-interpretation${lang}.${result.extension}`;
      await triggerBlobDownload(result.blob, filename);
      setStatus({
        tone: 'success',
        text: `Downloaded combined audio (${filename}).`,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStatus({ tone: 'info', text: 'Audio download cancelled. URL mode remains ready.' });
      } else {
        setStatus({
          tone: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'HLS download blocked by DRM/CORS. Fall back to URL mode.',
        });
      }
    } finally {
      setIsMuxing(false);
      muxAbortRef.current = null;
    }
  };

  const handleCancelMux = () => {
    muxAbortRef.current?.abort();
  };

  const handleClearTracks = async () => {
    if (activeTabId === null) return;
    probedIdsRef.current.clear();
    await chrome.runtime.sendMessage({ type: 'CLEAR_TAB_TRACKS', tabId: activeTabId });
    setTracks([]);
    setOriginalSubUrl('');
    setInterpSubUrl('');
    setInterpAudioUrl('');
    setOriginalMediaUrl('');
    setStatus({ tone: 'info', text: 'Cleared captured tracks for this tab.' });
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(LISTENER_SNIPPET);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      setStatus({ tone: 'error', text: 'Clipboard write failed.' });
    }
  };

  const handleSendBugReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bugText.trim()) {
      setBugResult({ tone: 'error', text: 'Please describe the issue.' });
      return;
    }

    setBugSending(true);
    setBugResult(null);
    try {
      const res = await fetch('https://www.yourinterpreter.eu/api/booth-pl-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'bug-report',
          source: 'booth-extractor',
          description: bugText.trim(),
          replyEmail: bugEmail.trim() || undefined,
          pageUrl: metadata.pageUrl,
          userAgent: navigator.userAgent,
          diagnostics: bugIncludeDiag
            ? {
                extensionVersion: chrome.runtime.getManifest().version,
                tabTitle: metadata.title,
                detectedSubtitles: subtitleTracks.length,
                detectedAudioStreams: audioTracks.length,
                selectedOriginalSub: selectedOriginalSub?.label ?? null,
                selectedInterpSub: selectedInterpSub?.label ?? null,
                selectedInterpAudio: selectedInterpAudio?.label ?? null,
              }
            : undefined,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      setBugText('');
      setBugResult({ tone: 'success', text: 'Sent to mykhailo@yourinterpreter.eu. Thank you.' });
    } catch (err) {
      setBugResult({
        tone: 'error',
        text: err instanceof Error ? `Failed: ${err.message}` : 'Failed to send report.',
      });
    } finally {
      setBugSending(false);
    }
  };

  const hostLabel = useMemo(() => {
    if (metadata.source === 'un-web-tv') return 'UN Web TV';
    if (metadata.source === 'eu-parliament') return 'EU Parliament';
    if (metadata.source === 'eu-commission') return 'EC Audiovisual';
    if (metadata.source === 'eu-council') return 'EU Council';
    try {
      return new URL(metadata.pageUrl).hostname;
    } catch {
      return 'Page';
    }
  }, [metadata]);

  return (
    <div className="min-h-screen p-3 flex flex-col gap-3">
      {/* Header */}
      <header className="panel-card p-3 flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider px-1.5 py-0.5 panel-subtle">
                {hostLabel}
              </span>
            </div>
            <h1 className="text-sm font-semibold mt-1 truncate" title={metadata.title}>
              {metadata.title}
            </h1>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => scanActiveTab(true)}
              disabled={isScanning}
              className="px-2.5 py-1 text-xs font-medium panel-subtle cursor-pointer disabled:opacity-50"
            >
              {isScanning ? 'Scanning…' : 'Refresh'}
            </button>
            <button
              type="button"
              onClick={handleClearTracks}
              disabled={tracks.length === 0}
              className="px-2 py-1 text-xs text-muted panel-subtle cursor-pointer disabled:opacity-40"
              title="Clear captured tracks for this tab"
            >
              Clear
            </button>
          </div>
        </div>

        {/* Status badge */}
        <div className="flex items-center gap-2 text-xs">
          <span
            className={`inline-block w-2 h-2 rounded-full shrink-0 ${
              subtitleTracks.length > 0 || audioTracks.length > 0
                ? 'bg-emerald-500'
                : 'bg-slate-400'
            }`}
            aria-hidden="true"
          />
          <span>
            Found <strong>{subtitleTracks.length}</strong> subtitle{' '}
            {subtitleTracks.length === 1 ? 'track' : 'tracks'},{' '}
            <strong>{audioTracks.length}</strong> audio/media{' '}
            {audioTracks.length === 1 ? 'stream' : 'streams'}
            {isProbing && <span className="text-muted"> · detecting languages…</span>}
          </span>
        </div>

        <p className="text-[11px] text-muted m-0">
          Tip: Switch the language in the video player once to capture its stream.
        </p>
      </header>

      {/* Track Selectors */}
      <section className="panel-card p-3 flex flex-col gap-3" aria-label="Track selection">
        <TrackSelectField
          id="original-sub"
          label="Source / Original Subtitle"
          tracks={subtitleTracks}
          value={originalSubUrl}
          onChange={setOriginalSubUrl}
          emptyOptionLabel="(None — skip)"
        />

        <TrackSelectField
          id="interp-sub"
          label="Interpretation Subtitle"
          optional
          tracks={subtitleTracks}
          value={interpSubUrl}
          onChange={(val) => {
            setInterpSubUrl(val);
            if (val) setAutoTranscribeInterp(false);
          }}
          emptyOptionLabel="(None — skip if unavailable)"
        />

        {!selectedInterpSub && selectedInterpAudio && (
          <div className="px-2.5 py-2 text-[11px] border border-violet-500/45 bg-violet-500/10 flex flex-col gap-1">
            {selectedInterpAudio.format !== 'm3u8' && selectedInterpAudio.format !== 'mpd' ? (
              <label className="flex items-start gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoTranscribeInterp}
                  onChange={(e) => setAutoTranscribeInterp(e.target.checked)}
                  className="mt-0.5 shrink-0"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="font-semibold text-violet-900 dark:text-violet-200">
                    Auto-transcribe interpretation (AI)
                  </span>
                  <span className="text-muted leading-snug">
                    No official subtitles for this language. AI will transcribe the audio (~15s) so
                    Glossary and Dual Transcripts work. May contain minor errors — marked with an{' '}
                    <strong>AI subtitles</strong> badge.
                  </span>
                </span>
              </label>
            ) : (
              <span className="text-muted leading-snug">
                No official subtitles for this language. AI auto-transcription works on direct audio
                tracks (like EU Commission videos), not segmented live streams yet.
              </span>
            )}
          </div>
        )}

        {originalSubUrl && interpSubUrl && originalSubUrl === interpSubUrl && (
          <div className="px-2 py-1.5 text-[11px] border border-amber-500/60 bg-amber-500/10 text-amber-800 dark:text-amber-300">
            Original and Interpretation point to the same subtitle track.
          </div>
        )}

        <TrackSelectField
          id="interp-audio"
          label="Interpretation Audio Track"
          tracks={audioTracks}
          value={interpAudioUrl}
          onChange={setInterpAudioUrl}
          emptyOptionLabel="(None — skip)"
        />

        {selectedInterpAudio && (
          <div className="panel-subtle p-2 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-muted">
                Send uses <strong>URL mode</strong> (fast).
              </span>
              {!isMuxing ? (
                <button
                  type="button"
                  onClick={handleDownloadAudio}
                  className="px-2 py-0.5 text-[11px] font-medium panel-card cursor-pointer"
                >
                  {selectedInterpAudio.format === 'm3u8'
                    ? 'Download / Mux HLS Audio'
                    : 'Download Audio File'}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleCancelMux}
                  className="px-2 py-0.5 text-[11px] font-medium text-red-600 dark:text-red-400 panel-card cursor-pointer"
                >
                  Cancel
                </button>
              )}
            </div>

            {isMuxing && muxProgress && (
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-[11px] text-muted">
                  <span>
                    Segments: {muxProgress.completed} / {muxProgress.total || '?'}
                  </span>
                  <span>{formatBytes(muxProgress.bytes)}</span>
                </div>
                <progress
                  className="w-full h-1.5"
                  value={muxProgress.completed}
                  max={muxProgress.total || 1}
                />
              </div>
            )}
          </div>
        )}

        <TrackSelectField
          id="original-media"
          label="Original / Floor Audio Track"
          optional
          tracks={audioTracks.length > 0 ? audioTracks : allMediaTracks}
          value={originalMediaUrl}
          onChange={setOriginalMediaUrl}
          emptyOptionLabel="(None — pick for dual-track playback)"
        />

        {selectedInterpAudio && !selectedOriginalMedia && audioTracks.length >= 2 && (
          <div className="px-2 py-1.5 text-[11px] border border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300">
            Select an <strong>Original / Floor Audio Track</strong> above to enable the{' '}
            <strong>Hear original</strong> button in Booth Trainer.
          </div>
        )}
      </section>

      {/* Opt-in Community Library */}
      <section className="panel-card p-2.5 flex flex-col gap-2" aria-label="Community Library sharing">
        <label className="flex items-start gap-2 text-xs cursor-pointer select-none">
          <input
            type="checkbox"
            checked={shareToCommunity}
            onChange={(e) => setShareToCommunity(e.target.checked)}
            className="mt-0.5 shrink-0"
          />
          <span className="flex flex-col gap-0.5">
            <span className="font-medium">Share to Community Library (opt-in)</span>
            <span className="text-[11px] text-muted">
              Appears right away in Booth Trainer with a <strong>User-added</strong> badge.
            </span>
          </span>
        </label>

        {shareToCommunity && (
          <div className="flex flex-col gap-2 pt-2 border-t border-slate-500/20">
            <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Material format">
              <button
                type="button"
                onClick={() => setCommunityCategory('speech')}
                className={`py-1 px-2 text-[11px] font-medium cursor-pointer border ${
                  communityCategory === 'speech'
                    ? 'bg-teal-700 text-white border-teal-700'
                    : 'panel-subtle'
                }`}
              >
                Speech
              </button>
              <button
                type="button"
                onClick={() => setCommunityCategory('qa')}
                className={`py-1 px-2 text-[11px] font-medium cursor-pointer border ${
                  communityCategory === 'qa'
                    ? 'bg-teal-700 text-white border-teal-700'
                    : 'panel-subtle'
                }`}
              >
                Press Q&amp;A
              </button>
            </div>

            <input
              type="text"
              value={contributorName}
              onChange={(e) => setContributorName(e.target.value)}
              maxLength={60}
              placeholder="Your name or handle (optional)"
              className="w-full px-2 py-1 text-xs panel-select"
            />

            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => void handlePublishToCommunity()}
                disabled={!hasAnySelection || isWorking || isPublishingCommunity}
                className="flex-1 py-1.5 px-2.5 text-xs font-medium bg-amber-600 hover:bg-amber-700 text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {isPublishingCommunity
                  ? 'Uploading to R2…'
                  : 'Publish to Community Library (permanent R2)'}
              </button>
              {isPublishingCommunity && (
                <button
                  type="button"
                  onClick={handleCancelCommunityPublish}
                  className="px-2 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 panel-card cursor-pointer"
                >
                  Cancel
                </button>
              )}
            </div>

            {isPublishingCommunity && communityProgress && (
              <div className="flex flex-col gap-1">
                <div className="flex justify-between text-[11px] text-muted">
                  <span>
                    {communityProgress.label}: {communityProgress.completed} /{' '}
                    {communityProgress.total || '?'}
                  </span>
                  <span>{formatBytes(communityProgress.bytes)}</span>
                </div>
                <progress
                  className="w-full h-1.5"
                  value={communityProgress.completed}
                  max={communityProgress.total || 1}
                />
              </div>
            )}
          </div>
        )}
      </section>

      {/* Action Buttons */}
      <section className="flex flex-col gap-2" aria-label="Actions">
        <button
          type="button"
          onClick={() => handleSendToBooth('/booth')}
          disabled={!hasAnySelection || isWorking}
          className="w-full py-2 px-3 text-xs font-semibold bg-teal-700 hover:bg-teal-800 text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          {isWorking ? 'Working…' : 'Send to yourinterpreter.eu/booth'}
        </button>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleDownloadSrts}
            disabled={(!selectedOriginalSub && !selectedInterpSub) || isWorking}
            className="py-1.5 px-2.5 text-xs font-medium panel-card cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Download SRTs
          </button>

          <button
            type="button"
            onClick={handleExportJson}
            disabled={!hasAnySelection || isWorking}
            className="py-1.5 px-2.5 text-xs font-medium panel-card cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Export JSON Pack
          </button>
        </div>
      </section>

      {/* Status Message */}
      {status && (
        <div
          role="status"
          className={`p-2.5 text-xs border ${
            status.tone === 'error'
              ? 'border-red-500/60 bg-red-500/10 text-red-700 dark:text-red-300'
              : status.tone === 'success'
                ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                : 'panel-subtle'
          }`}
        >
          {status.text}
        </div>
      )}

      {/* Report Bug */}
      <section className="mt-auto flex flex-col gap-2">
        {!bugOpen ? (
          <button
            type="button"
            onClick={() => {
              setBugOpen(true);
              setBugResult(null);
            }}
            className="w-full py-1.5 px-2.5 text-xs font-medium panel-card cursor-pointer text-muted hover:opacity-90"
          >
            Report a bug
          </button>
        ) : (
          <form onSubmit={(e) => void handleSendBugReport(e)} className="panel-card p-2.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">Report a bug</span>
              <button
                type="button"
                onClick={() => {
                  setBugOpen(false);
                  setBugResult(null);
                }}
                className="px-2 py-0.5 text-[11px] panel-subtle cursor-pointer"
              >
                Close
              </button>
            </div>
            <textarea
              rows={3}
              autoFocus
              value={bugText}
              onChange={(e) => setBugText(e.target.value)}
              placeholder="What went wrong? (e.g. missing track, wrong language…)"
              required
              className="w-full p-2 text-xs panel-select"
            />
            <input
              type="email"
              value={bugEmail}
              onChange={(e) => setBugEmail(e.target.value)}
              placeholder="Your email (optional, for a reply)"
              className="w-full px-2 py-1 text-xs panel-select"
            />
            <label className="flex items-center gap-1.5 text-[11px] text-muted cursor-pointer">
              <input
                type="checkbox"
                checked={bugIncludeDiag}
                onChange={(e) => setBugIncludeDiag(e.target.checked)}
              />
              <span>Include current page URL &amp; detected track info</span>
            </label>
            <button
              type="submit"
              disabled={bugSending}
              className="py-1.5 px-2.5 text-xs font-medium bg-teal-700 hover:bg-teal-800 text-white cursor-pointer disabled:opacity-40"
            >
              {bugSending ? 'Sending…' : 'Send bug report'}
            </button>
            {bugResult && (
              <div
                className={`p-2 text-[11px] border ${
                  bugResult.tone === 'error'
                    ? 'border-red-500/60 bg-red-500/10 text-red-700 dark:text-red-300'
                    : 'border-emerald-500/60 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300'
                }`}
              >
                {bugResult.text}
              </div>
            )}
          </form>
        )}
      </section>

      {/* Collapsible Dev Section */}
      <details className="panel-card p-2.5">
        <summary className="text-xs font-medium cursor-pointer select-none">
          Dev — Booth Payload Listener Snippet
        </summary>
        <div className="mt-2 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted">Staging preview:</span>
            <button
              type="button"
              onClick={() => handleSendToBooth('/booth-dev')}
              disabled={!hasAnySelection || isWorking}
              className="px-2 py-1 text-[11px] font-medium panel-subtle cursor-pointer disabled:opacity-40 shrink-0"
            >
              Send to /booth-dev
            </button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted">
              Wire up <code>window.addEventListener(&quot;message&quot;)</code> on{' '}
              <code>/booth</code>:
            </span>
            <button
              type="button"
              onClick={handleCopySnippet}
              className="px-2 py-1 text-[11px] font-medium panel-subtle cursor-pointer shrink-0"
            >
              {copiedSnippet ? 'Copied' : 'Copy Payload Listener Snippet'}
            </button>
          </div>
          <pre className="p-2 text-[11px] overflow-x-auto panel-subtle m-0 font-mono whitespace-pre">
            {LISTENER_SNIPPET}
          </pre>
        </div>
      </details>
    </div>
  );
}

interface TrackSelectFieldProps {
  id: string;
  label: string;
  optional?: boolean;
  tracks: DetectedTrack[];
  value: string;
  onChange: (value: string) => void;
  emptyOptionLabel: string;
}

function TrackSelectField({
  id,
  label,
  optional,
  tracks,
  value,
  onChange,
  emptyOptionLabel,
}: TrackSelectFieldProps) {
  const selected = tracks.find((t) => t.url === value) ?? null;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium flex items-center gap-1.5">
          <span
            className={`inline-block w-2 h-2 rounded-full shrink-0 ${
              selected ? 'bg-emerald-500' : 'bg-slate-400/50'
            }`}
            aria-hidden="true"
          />
          <span>{label}</span>
          {optional && <span className="text-[11px] text-muted font-normal">(optional)</span>}
        </label>
        {selected && (
          <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono truncate max-w-[140px]">
            {selected.language ? `[${selected.language}] ` : ''}
            {extractFilename(selected.url)}
          </span>
        )}
      </div>

      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-2 py-1.5 text-xs panel-select"
      >
        <option value="">{emptyOptionLabel}</option>
        {tracks.map((track) => (
          <option key={track.id} value={track.url}>
            [{track.format.toUpperCase()}] {track.label}
          </option>
        ))}
      </select>

      {selected && (
        <div className="flex flex-col gap-1">
          {selected.previewFull && (
            <div className="panel-subtle px-2 py-1.5 text-[11px] leading-snug whitespace-pre-line">
              {selected.previewFull}
            </div>
          )}
          <div
            className="text-[11px] text-muted font-mono truncate"
            title={selected.url}
          >
            {selected.url}
          </div>
        </div>
      )}
    </div>
  );
}
