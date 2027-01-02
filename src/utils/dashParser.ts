import type { DetectedTrack } from './types';
import type { HlsDownloadProgress, HlsDownloadResult } from './hlsParser';
import { buildDetectedTrack, extractLanguageCode, formatLanguageLabel } from './trackClassifier';

export function isDashManifest(content: string): boolean {
  return /<MPD[\s>]/i.test(content) && /<AdaptationSet[\s>]/i.test(content);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseXmlAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2]);
  }
  return attrs;
}

function parseIsoDurationSec(raw?: string): number {
  if (!raw) return 0;
  const m = raw.match(/PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?/i);
  if (!m) return 0;
  return (Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0);
}

function resolveDashUrl(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

function extractFirstTagText(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}[^>]*>([^<]+)</${tagName}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1].trim()) : undefined;
}

function expandTemplate(
  template: string,
  vars: { repId?: string; bandwidth?: string; number?: number; time?: number }
): string {
  return template
    .replace(/\$RepresentationID\$/g, vars.repId ?? '')
    .replace(/\$Bandwidth\$/g, vars.bandwidth ?? '')
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, pad) => {
      const n = String(vars.number ?? 1);
      return pad ? n.padStart(Number(pad), '0') : n;
    })
    .replace(/\$Time(?:%0(\d+)d)?\$/g, (_m, pad) => {
      const t = String(vars.time ?? 0);
      return pad ? t.padStart(Number(pad), '0') : t;
    });
}

function buildSegmentTemplateUrls(
  tplBlock: string,
  tplAttrs: Record<string, string>,
  baseUrl: string,
  repId: string,
  bandwidth: string,
  periodDurationSec: number
): string[] {
  const urls: string[] = [];
  const initTpl = tplAttrs.initialization;
  const mediaTpl = tplAttrs.media;
  if (!mediaTpl) return urls;

  if (initTpl) {
    urls.push(resolveDashUrl(expandTemplate(initTpl, { repId, bandwidth }), baseUrl));
  }

  const startNumber = Number(tplAttrs.startNumber ?? 1);
  const timescale = Number(tplAttrs.timescale ?? 1) || 1;
  const segDuration = Number(tplAttrs.duration ?? 0);

  // Case 1: <SegmentTimeline> with <S t="..." d="..." r="..."/>
  const timelineMatch = tplBlock.match(/<SegmentTimeline[^>]*>([\s\S]*?)<\/SegmentTimeline>/i);
  if (timelineMatch) {
    const sTags = timelineMatch[1].match(/<S\b[^>]*\/?>/gi) || [];
    let currentTime = 0;
    let segNum = startNumber;
    const maxSegs = 2500;
    for (const sTag of sTags) {
      const a = parseXmlAttrs(sTag);
      if (a.t !== undefined) currentTime = Number(a.t);
      const d = Number(a.d ?? 0);
      const r = Number(a.r ?? 0);
      const count = r < 0 ? 1 : r + 1;
      for (let i = 0; i < count && urls.length < maxSegs; i++) {
        urls.push(
          resolveDashUrl(
            expandTemplate(mediaTpl, { repId, bandwidth, number: segNum, time: currentTime }),
            baseUrl
          )
        );
        currentTime += d;
        segNum++;
      }
    }
    return urls;
  }

  // Case 2: Fixed duration + Period/MPD duration
  if (segDuration > 0 && periodDurationSec > 0) {
    const segLenSec = segDuration / timescale;
    const totalCount = Math.min(2500, Math.ceil(periodDurationSec / segLenSec));
    for (let i = 0; i < totalCount; i++) {
      const num = startNumber + i;
      urls.push(
        resolveDashUrl(
          expandTemplate(mediaTpl, { repId, bandwidth, number: num, time: i * segDuration }),
          baseUrl
        )
      );
    }
  }

  return urls;
}

/**
 * Parses an MPEG-DASH (.mpd) manifest into labeled audio & subtitle tracks.
 * Works in both MV3 Service Worker (no DOMParser) and Side Panel.
 */
export function parseDashManifest(content: string, manifestUrl: string): DetectedTrack[] {
  const tracks: DetectedTrack[] = [];
  if (!isDashManifest(content)) return tracks;

  const mpdTag = content.match(/<MPD\b[^>]*>/i)?.[0] ?? '';
  const mpdAttrs = parseXmlAttrs(mpdTag);
  const mpdDurationSec = parseIsoDurationSec(mpdAttrs.mediaPresentationDuration);

  // Top-level BaseURL (before first Period)
  const beforePeriod = content.split(/<Period\b/i)[0] ?? '';
  const topBaseText = extractFirstTagText(beforePeriod, 'BaseURL');
  const mpdBase = topBaseText ? resolveDashUrl(topBaseText, manifestUrl) : manifestUrl;

  const periodMatch = content.match(/<Period\b([^>]*)>([\s\S]*?)<\/Period>/i);
  const periodAttrs = parseXmlAttrs(periodMatch?.[1] ?? '');
  const periodBody = periodMatch?.[2] ?? content;
  const periodDurationSec = parseIsoDurationSec(periodAttrs.duration) || mpdDurationSec;

  const beforeAdapt = periodBody.split(/<AdaptationSet\b/i)[0] ?? '';
  const periodBaseText = extractFirstTagText(beforeAdapt, 'BaseURL');
  const periodBase = periodBaseText ? resolveDashUrl(periodBaseText, mpdBase) : mpdBase;

  const adaptRegex = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let adaptMatch: RegExpExecArray | null;
  let adaptIdx = 0;

  while ((adaptMatch = adaptRegex.exec(periodBody)) !== null) {
    adaptIdx++;
    const adaptAttrs = parseXmlAttrs(adaptMatch[1]);
    const adaptBody = adaptMatch[2];

    const mimeType = (adaptAttrs.mimeType || '').toLowerCase();
    const contentType = (adaptAttrs.contentType || '').toLowerCase();
    const isAudio = contentType === 'audio' || mimeType.startsWith('audio/');
    const isSub =
      contentType === 'text' ||
      mimeType.includes('vtt') ||
      mimeType.includes('ttml') ||
      mimeType.includes('xml');

    if (!isAudio && !isSub) continue;

    const rawLang = (adaptAttrs.lang || '').toLowerCase().trim();
    const labelText = extractFirstTagText(adaptBody, 'Label');
    const roleMatch = adaptBody.match(/<Role\b[^>]*>/i)?.[0];
    const roleVal = roleMatch ? (parseXmlAttrs(roleMatch).value || '').toLowerCase() : '';

    const language =
      rawLang && rawLang !== 'und'
        ? rawLang.split(/[-_]/)[0]
        : extractLanguageCode(manifestUrl, labelText || roleVal);

    const langDisplay = formatLanguageLabel(language);
    let displayLabel = labelText || langDisplay || (isAudio ? `Audio #${adaptIdx}` : `Subtitles #${adaptIdx}`);
    if (roleVal === 'original' || roleVal === 'main' || rawLang === 'qaa' || rawLang === 'vo' || rawLang === 'or') {
      if (!/orig|floor/i.test(displayLabel)) {
        displayLabel = `${displayLabel} [original]`;
      }
    }

    const adaptBaseText = extractFirstTagText(adaptBody.split(/<Representation\b/i)[0] ?? '', 'BaseURL');
    const adaptBase = adaptBaseText ? resolveDashUrl(adaptBaseText, periodBase) : periodBase;

    const adaptTplMatch = adaptBody
      .split(/<Representation\b/i)[0]
      ?.match(/<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i);

    // Find best Representation (highest bandwidth for audio, first for subtitles)
    const repRegex = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
    let bestRep: { attrs: Record<string, string>; body: string; bw: number } | null = null;
    let repMatch: RegExpExecArray | null;
    while ((repMatch = repRegex.exec(adaptBody)) !== null) {
      const rAttrs = parseXmlAttrs(repMatch[1]);
      const rBody = repMatch[2] ?? '';
      const bw = Number(rAttrs.bandwidth ?? 0);
      if (!bestRep || bw > bestRep.bw) {
        bestRep = { attrs: rAttrs, body: rBody, bw };
      }
    }

    if (!bestRep) continue;

    const repMime = (bestRep.attrs.mimeType || mimeType).toLowerCase();
    const repBaseText = extractFirstTagText(bestRep.body, 'BaseURL');
    const directUrl = repBaseText ? resolveDashUrl(repBaseText, adaptBase) : null;

    if (isSub) {
      if (!directUrl) continue;
      const fmt = repMime.includes('ttml') || /\.ttml(\?|$)/i.test(directUrl) ? 'ttml' : 'vtt';
      const track = buildDetectedTrack(directUrl, 'dash-manifest', {
        kind: 'subtitle',
        format: fmt,
        label: `DASH Subtitles: ${displayLabel}`,
        language,
        parentUrl: manifestUrl,
      });
      if (track) tracks.push(track);
      continue;
    }

    // Audio track: either direct <BaseURL> or <SegmentTemplate>
    const repTplMatch = bestRep.body.match(/<SegmentTemplate\b([^>]*)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/i);
    const tplMatch = repTplMatch || adaptTplMatch;

    if (directUrl && !tplMatch) {
      const fmt = /\.mp3(\?|$)/i.test(directUrl)
        ? 'mp3'
        : /\.aac(\?|$)/i.test(directUrl)
          ? 'aac'
          : 'm4a';
      const track = buildDetectedTrack(directUrl, 'dash-manifest', {
        kind: 'audio',
        format: fmt,
        label: `DASH Audio: ${displayLabel}`,
        language,
        parentUrl: manifestUrl,
      });
      if (track) tracks.push(track);
      continue;
    }

    if (tplMatch) {
      const tplAttrs = parseXmlAttrs(tplMatch[1]);
      const tplInner = tplMatch[2] ?? '';
      const segBase = directUrl || adaptBase;
      const repId = bestRep.attrs.id || String(adaptIdx);
      const segUrls = buildSegmentTemplateUrls(
        tplInner,
        tplAttrs,
        segBase,
        repId,
        String(bestRep.bw || ''),
        periodDurationSec
      );
      if (segUrls.length > 0) {
        const syntheticUrl = `${manifestUrl}#dash-audio=${encodeURIComponent(language || repId)}-${adaptIdx}`;
        const track = buildDetectedTrack(syntheticUrl, 'dash-manifest', {
          kind: 'audio',
          format: 'mpd',
          label: `DASH Audio: ${displayLabel}`,
          language,
          parentUrl: manifestUrl,
        });
        if (track) {
          track.dashSegmentUrls = segUrls;
          tracks.push(track);
        }
      }
    }
  }

  return tracks;
}

async function fetchWithFallback(url: string, signal?: AbortSignal): Promise<Response> {
  try {
    const res = await fetch(url, { credentials: 'include', signal });
    if (res.ok) return res;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
  }
  return fetch(url, { credentials: 'omit', signal });
}

/**
 * Downloads all init + media fMP4 segments for a DASH audio track in 6 concurrent workers
 * and concatenates them into a browser-playable .m4a Blob.
 */
export async function downloadDashAudioTrack(
  segmentUrls: string[],
  onProgress?: (progress: HlsDownloadProgress) => void,
  signal?: AbortSignal,
  maxBytes = 95 * 1024 * 1024
): Promise<HlsDownloadResult> {
  if (segmentUrls.length === 0) {
    throw new Error('No DASH segments found for this audio track.');
  }

  const total = segmentUrls.length;
  const chunks = new Array<Uint8Array<ArrayBuffer>>(total);
  let totalBytes = 0;
  let completed = 0;
  let nextIdx = 0;
  let firstError: unknown = null;

  const workerCount = Math.min(6, total);
  const worker = async () => {
    while (true) {
      if (firstError) return;
      if (signal?.aborted) {
        firstError = new DOMException('Download cancelled', 'AbortError');
        return;
      }
      const i = nextIdx++;
      if (i >= total) return;

      try {
        const segRes = await fetchWithFallback(segmentUrls[i], signal);
        if (!segRes.ok) {
          throw new Error(`DASH segment ${i + 1}/${total} failed (HTTP ${segRes.status}).`);
        }
        const buf = await segRes.arrayBuffer();
        const bytes = new Uint8Array(buf);
        chunks[i] = bytes;
        totalBytes += bytes.byteLength;
        completed++;

        if (totalBytes > maxBytes) {
          throw new Error(`Audio exceeds ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`);
        }

        onProgress?.({ completed, total, bytes: totalBytes });
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (firstError) throw firstError;

  return {
    blob: new Blob(chunks, { type: 'audio/mp4' }),
    extension: 'm4a',
    mimeType: 'audio/mp4',
  };
}
