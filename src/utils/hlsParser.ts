import type { DetectedTrack } from './types';
import { buildDetectedTrack, extractLanguageCode, formatLanguageLabel } from './trackClassifier';

export interface HlsMediaPlaylistInfo {
  isMaster: boolean;
  hasDrm: boolean;
  drmMethod?: string;
  initSegmentUrl?: string;
  segmentUrls: string[];
  fileExtension: 'm4a' | 'aac' | 'ts' | 'vtt';
  mimeType: string;
}

export function isHlsMasterPlaylist(content: string): boolean {
  return content.includes('#EXT-X-STREAM-INF') || content.includes('#EXT-X-MEDIA:');
}

function parseHlsAttributes(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(attrString)) !== null) {
    const key = match[1];
    const value = match[3] !== undefined ? match[3] : match[2];
    attrs[key] = value.trim();
  }
  return attrs;
}

function resolveHlsUrl(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

/**
 * Parses an HLS master playlist (#EXT-X-MEDIA:TYPE=AUDIO / SUBTITLES and #EXT-X-STREAM-INF)
 * into clearly labeled tracks so raw a.mp4/index.m3u8 URLs get language or resolution names.
 */
export function parseHlsMasterPlaylist(content: string, masterUrl: string): DetectedTrack[] {
  const tracks: DetectedTrack[] = [];
  const lines = content.replace(/\r\n?/g, '\n').split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const type = attrs['TYPE']?.toUpperCase();
      const uri = attrs['URI'];
      if (!uri) continue;

      const resolvedUrl = resolveHlsUrl(uri, masterUrl);
      const rawLanguage = attrs['LANGUAGE']?.toLowerCase();
      const name = attrs['NAME'];
      const language =
        rawLanguage && rawLanguage !== 'und'
          ? rawLanguage
          : extractLanguageCode(resolvedUrl, name);
      const isDefault = attrs['DEFAULT'] === 'YES';

      const langDisplay = formatLanguageLabel(language);
      let label = name || langDisplay || 'HLS Track';
      if (name && language && !name.toLowerCase().includes(language)) {
        label = `${name} (${language})`;
      }
      if (isDefault) {
        label = `${label} [default]`;
      }

      if (type === 'AUDIO') {
        const track = buildDetectedTrack(resolvedUrl, 'hls-master', {
          kind: 'audio',
          format: 'm3u8',
          label: `HLS Audio: ${label}`,
          language,
          parentUrl: masterUrl,
          isHlsMaster: false,
        });
        if (track) tracks.push(track);
      } else if (type === 'SUBTITLES') {
        const track = buildDetectedTrack(resolvedUrl, 'hls-master', {
          kind: 'subtitle',
          format: 'm3u8',
          label: `HLS Subtitles: ${label}`,
          language,
          parentUrl: masterUrl,
          isHlsMaster: false,
        });
        if (track) tracks.push(track);
      }
      continue;
    }

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      // Next non-empty, non-comment line is the variant playlist URI
      let nextIdx = i + 1;
      while (nextIdx < lines.length && (!lines[nextIdx].trim() || lines[nextIdx].trim().startsWith('#'))) {
        nextIdx++;
      }
      if (nextIdx >= lines.length) continue;
      const uri = lines[nextIdx].trim();
      if (!uri) continue;

      const resolvedUrl = resolveHlsUrl(uri, masterUrl);
      const resolution = attrs['RESOLUTION'];
      const bandwidth = attrs['BANDWIDTH'] ? Math.round(Number(attrs['BANDWIDTH']) / 1000) : null;
      const details = [resolution, bandwidth ? `${bandwidth} kbps` : null].filter(Boolean).join(' · ');
      const label = details ? `HLS Video (${details})` : 'HLS Video Stream';

      const track = buildDetectedTrack(resolvedUrl, 'hls-master', {
        kind: 'video',
        format: 'm3u8',
        label,
        parentUrl: masterUrl,
        isHlsMaster: false,
      });
      if (track) tracks.push(track);
    }
  }

  return tracks;
}

/**
 * Parses an HLS media playlist to extract segment URLs and detect DRM encryption.
 */
export function parseHlsMediaPlaylist(content: string, playlistUrl: string): HlsMediaPlaylistInfo {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const isMaster = isHlsMasterPlaylist(content);

  let hasDrm = false;
  let drmMethod: string | undefined;
  let initSegmentUrl: string | undefined;
  const segmentUrls: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = attrs['METHOD']?.toUpperCase();
      if (method && method !== 'NONE') {
        hasDrm = true;
        drmMethod = method;
      }
      continue;
    }

    if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs['URI']) {
        initSegmentUrl = resolveHlsUrl(attrs['URI'], playlistUrl);
      }
      continue;
    }

    if (line.startsWith('#')) continue;
    segmentUrls.push(resolveHlsUrl(line, playlistUrl));
  }

  const firstSeg = (segmentUrls[0] || '').toLowerCase();
  let fileExtension: HlsMediaPlaylistInfo['fileExtension'] = 'ts';
  let mimeType = 'video/mp2t';

  if (firstSeg.includes('.vtt')) {
    fileExtension = 'vtt';
    mimeType = 'text/vtt';
  } else if (initSegmentUrl || firstSeg.includes('.m4s') || firstSeg.includes('.mp4') || firstSeg.includes('.m4a')) {
    fileExtension = 'm4a';
    mimeType = 'audio/mp4';
  } else if (firstSeg.includes('.aac')) {
    fileExtension = 'aac';
    mimeType = 'audio/aac';
  }

  return {
    isMaster,
    hasDrm,
    drmMethod,
    initSegmentUrl,
    segmentUrls,
    fileExtension,
    mimeType,
  };
}

async function fetchWithCredentialsFallback(
  url: string,
  signal?: AbortSignal
): Promise<Response> {
  try {
    const res = await fetch(url, { credentials: 'include', signal });
    if (res.ok) return res;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
  }
  return fetch(url, { credentials: 'omit', signal });
}

/**
 * Fetches an HLS subtitle playlist (.m3u8) and stitches all WebVTT segments into one raw VTT text.
 */
export async function fetchHlsSubtitlePlaylist(playlistUrl: string): Promise<string> {
  const res = await fetchWithCredentialsFallback(playlistUrl);
  if (!res.ok) {
    throw new Error(`Failed to fetch HLS subtitle playlist (HTTP ${res.status})`);
  }
  const text = await res.text();
  const info = parseHlsMediaPlaylist(text, playlistUrl);
  if (info.hasDrm) {
    throw new Error(`Subtitle playlist is encrypted (${info.drmMethod}).`);
  }
  if (info.segmentUrls.length === 0) {
    return text;
  }

  const parts: string[] = [];
  for (const segUrl of info.segmentUrls) {
    const segRes = await fetchWithCredentialsFallback(segUrl);
    if (!segRes.ok) continue;
    parts.push(await segRes.text());
  }
  return parts.join('\n\n');
}

export interface HlsDownloadProgress {
  completed: number;
  total: number;
  bytes: number;
}

export interface HlsDownloadResult {
  blob: Blob;
  extension: string;
  mimeType: string;
}

/**
 * Fetches segments concurrently (6 workers, preserving order) for a non-DRM HLS audio playlist
 * and concatenates them into a single Blob.
 */
export async function downloadHlsAudioPlaylist(
  playlistUrl: string,
  onProgress?: (progress: HlsDownloadProgress) => void,
  signal?: AbortSignal,
  maxBytes = 95 * 1024 * 1024
): Promise<HlsDownloadResult> {
  const res = await fetchWithCredentialsFallback(playlistUrl, signal);
  if (!res.ok) {
    throw new Error(`Could not fetch playlist (HTTP ${res.status}). Use URL mode instead.`);
  }
  const playlistText = await res.text();

  if (isHlsMasterPlaylist(playlistText)) {
    throw new Error(
      'Selected URL is an HLS master playlist. Pick a specific language audio track from the dropdown or use URL mode.'
    );
  }

  const info = parseHlsMediaPlaylist(playlistText, playlistUrl);
  if (info.hasDrm) {
    throw new Error(
      `Stream is encrypted (${info.drmMethod}). Direct audio muxing is blocked — use URL mode instead.`
    );
  }

  const urlsToFetch: string[] = [];
  if (info.initSegmentUrl) urlsToFetch.push(info.initSegmentUrl);
  urlsToFetch.push(...info.segmentUrls);

  if (urlsToFetch.length === 0) {
    throw new Error('No audio segments found in HLS playlist. Use URL mode instead.');
  }

  const total = urlsToFetch.length;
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
        const segRes = await fetchWithCredentialsFallback(urlsToFetch[i], signal);
        if (!segRes.ok) {
          throw new Error(`Segment ${i + 1}/${total} failed (HTTP ${segRes.status}).`);
        }
        const buf = await segRes.arrayBuffer();
        const bytes = new Uint8Array(buf);
        chunks[i] = bytes;
        totalBytes += bytes.byteLength;
        completed++;

        if (totalBytes > maxBytes) {
          throw new Error(`Audio exceeds ${Math.round(maxBytes / (1024 * 1024))} MB upload limit.`);
        }

        onProgress?.({
          completed,
          total,
          bytes: totalBytes,
        });
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (firstError) throw firstError;

  // Detect MPEG-TS (0x47 sync byte) and demux raw ADTS AAC so <audio> plays natively in all browsers
  const firstChunk = chunks[0];
  if (firstChunk && firstChunk.length >= 188 && firstChunk[0] === 0x47) {
    const aacBytes = demuxMpegTsChunksToAac(chunks);
    if (aacBytes.length > 16 && aacBytes[0] === 0xff && (aacBytes[1] & 0xf0) === 0xf0) {
      return {
        blob: new Blob([aacBytes], { type: 'audio/aac' }),
        extension: 'aac',
        mimeType: 'audio/aac',
      };
    }
  }

  return {
    blob: new Blob(chunks, { type: info.mimeType }),
    extension: info.fileExtension,
    mimeType: info.mimeType,
  };
}

/**
 * Demuxes elementary audio stream (ADTS AAC / MP3) from MPEG-TS 188-byte packets.
 */
function demuxMpegTsChunksToAac(chunks: Uint8Array<ArrayBuffer>[]): Uint8Array<ArrayBuffer> {
  const out: Uint8Array[] = [];
  let totalOut = 0;
  let audioPid = -1;

  for (const buf of chunks) {
    let offset = 0;
    while (offset + 188 <= buf.length) {
      if (buf[offset] !== 0x47) {
        offset++;
        continue;
      }
      const pusi = (buf[offset + 1] & 0x40) !== 0;
      const pid = ((buf[offset + 1] & 0x1f) << 8) | buf[offset + 2];
      const afc = (buf[offset + 3] >> 4) & 0x03;
      const hasPayload = (afc & 0x01) !== 0;

      if (hasPayload && pid !== 0 && pid !== 0x1fff) {
        let pos = offset + 4;
        if ((afc & 0x02) !== 0) {
          pos += 1 + buf[pos];
        }
        const pktEnd = offset + 188;
        if (pos < pktEnd) {
          if (pusi) {
            if (
              pos + 9 <= pktEnd &&
              buf[pos] === 0x00 &&
              buf[pos + 1] === 0x00 &&
              buf[pos + 2] === 0x01
            ) {
              const streamId = buf[pos + 3];
              if (streamId >= 0xc0 && streamId <= 0xdf) {
                audioPid = pid;
                const pesHeaderLen = buf[pos + 8];
                pos += 9 + pesHeaderLen;
                if (pos < pktEnd) {
                  const slice = buf.subarray(pos, pktEnd);
                  out.push(slice);
                  totalOut += slice.byteLength;
                }
              }
            }
          } else if (pid === audioPid) {
            const slice = buf.subarray(pos, pktEnd);
            out.push(slice);
            totalOut += slice.byteLength;
          }
        }
      }
      offset += 188;
    }
  }

  const merged = new Uint8Array(new ArrayBuffer(totalOut));
  let cursor = 0;
  for (const s of out) {
    merged.set(s, cursor);
    cursor += s.byteLength;
  }
  return merged;
}
