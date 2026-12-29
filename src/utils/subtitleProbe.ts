import type { DetectedTrack } from './types';
import { convertSubtitlesToSrt, extractVttHeaderLanguage } from './vttToSrt';
import { parseHlsMediaPlaylist } from './hlsParser';
import { detectLanguageFromText, extractSrtPreviews } from './languageDetect';
import { formatLanguageLabel } from './trackClassifier';

async function fetchTextSafe(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { credentials: 'include' });
    if (res.ok) return await res.text();
  } catch {
    // Fallback without cookies (some CDNs reject credentials with wildcard CORS)
  }
  try {
    const res = await fetch(url, { credentials: 'omit' });
    if (res.ok) return await res.text();
  } catch {
    // Unreachable
  }
  return null;
}

/**
 * Fetches a lightweight sample of a subtitle track (full VTT/SRT/JSON, or sampled
 * segments of an HLS .m3u8 subtitle playlist) to detect its language and extract
 * a readable text preview for the dropdown.
 */
export async function probeSubtitleTrack(
  track: DetectedTrack,
  preFetchedText?: string
): Promise<DetectedTrack> {
  if (track.kind !== 'subtitle') return track;

  try {
    let rawSample = '';

    if (preFetchedText) {
      rawSample = preFetchedText.slice(0, 32_768);
    } else if (track.format === 'm3u8') {
      const playlistText = await fetchTextSafe(track.url);
      if (!playlistText) return track;

      const info = parseHlsMediaPlaylist(playlistText, track.url);
      if (info.hasDrm || info.isMaster || info.segmentUrls.length === 0) {
        return track;
      }

      // If this .m3u8 actually holds binary audio/video segments (.ts/.m4s), do not probe as text
      if (info.fileExtension !== 'vtt') {
        return {
          ...track,
          kind: 'audio',
        };
      }

      // Sample across the beginning and middle in case the opening minutes are silent
      const total = info.segmentUrls.length;
      const sampleIndices = Array.from(
        new Set([
          0,
          1,
          2,
          Math.min(5, total - 1),
          Math.min(10, total - 1),
          Math.floor(total * 0.25),
          Math.floor(total * 0.5),
        ])
      ).filter((idx) => idx >= 0 && idx < total);

      const chunks: string[] = [];
      for (const idx of sampleIndices) {
        const segText = await fetchTextSafe(info.segmentUrls[idx]);
        if (!segText) continue;
        chunks.push(segText);
        if (segText.includes('-->')) {
          const checkSrt = convertSubtitlesToSrt(chunks.join('\n\n'), 'vtt');
          if (checkSrt.length >= 120) break;
        }
      }
      rawSample = chunks.join('\n\n');
    } else {
      const text = await fetchTextSafe(track.url);
      if (!text) return track;
      rawSample = text.slice(0, 32_768);
    }

    const headerLang = extractVttHeaderLanguage(rawSample);
    const srtSample = convertSubtitlesToSrt(
      rawSample,
      track.format === 'm3u8' ? 'vtt' : track.format
    );
    const { preview, previewFull, sampleForDetect } = extractSrtPreviews(srtSample);

    const detectedLang = track.language || headerLang || detectLanguageFromText(sampleForDetect);
    const langDisplay = formatLanguageLabel(detectedLang);

    if (!preview && !detectedLang) return track;

    const label =
      langDisplay && preview
        ? `${langDisplay} — "${preview}"`
        : preview
          ? `"${preview}"`
          : langDisplay
            ? `${langDisplay} — ${track.label}`
            : track.label;

    return {
      ...track,
      language: detectedLang,
      preview: preview || track.preview,
      previewFull: previewFull || track.previewFull,
      label,
    };
  } catch {
    return track;
  }
}
