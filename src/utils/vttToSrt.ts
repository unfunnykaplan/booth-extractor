export interface SubtitleCue {
  startMs: number;
  endMs: number;
  text: string;
}

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
};

function decodeEntities(input: string): string {
  return input
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/gi, (match) => {
      return HTML_ENTITIES[match.toLowerCase()] ?? match;
    })
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

export function cleanCueText(raw: string): string {
  const withoutTags = raw
    // Strip WebVTT timestamp tags like <00:01:02.345>
    .replace(/<\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}>/g, '')
    // Strip WebVTT voice/class/ruby/HTML formatting tags
    .replace(/<\/?[a-zA-Z][^>]*>/g, '');

  const decoded = decodeEntities(withoutTags);
  return decoded
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

export function parseTimestampToMs(raw: string): number | null {
  const value = raw.trim();

  // HH:MM:SS.mmm or HH:MM:SS,mmm or MM:SS.mmm
  const hmsMatch = value.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (hmsMatch) {
    const hours = hmsMatch[1] ? parseInt(hmsMatch[1], 10) : 0;
    const minutes = parseInt(hmsMatch[2], 10);
    const seconds = parseInt(hmsMatch[3], 10);
    const millis = hmsMatch[4] ? parseInt(hmsMatch[4].padEnd(3, '0'), 10) : 0;
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
  }

  // TTML seconds / milliseconds / ticks (e.g. "12.5s", "12500ms", "125000000t")
  const unitMatch = value.match(/^(\d+(?:\.\d+)?)(h|m|s|ms|t)$/i);
  if (unitMatch) {
    const num = parseFloat(unitMatch[1]);
    const unit = unitMatch[2].toLowerCase();
    if (unit === 'h') return Math.round(num * 3_600_000);
    if (unit === 'm') return Math.round(num * 60_000);
    if (unit === 's') return Math.round(num * 1000);
    if (unit === 'ms') return Math.round(num);
    if (unit === 't') return Math.round(num / 10_000); // default 10,000,000 ticks/sec
  }

  return null;
}

export function formatMsToSrtTimestamp(totalMs: number): string {
  const safeMs = Math.max(0, Math.round(totalMs));
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1000);
  const millis = safeMs % 1000;

  return (
    String(hours).padStart(2, '0') +
    ':' +
    String(minutes).padStart(2, '0') +
    ':' +
    String(seconds).padStart(2, '0') +
    ',' +
    String(millis).padStart(3, '0')
  );
}

export function serializeCuesToSrt(cues: SubtitleCue[]): string {
  const validCues = cues
    .map((cue) => ({
      startMs: cue.startMs,
      endMs: Math.max(cue.endMs, cue.startMs + 1),
      text: cleanCueText(cue.text),
    }))
    .filter((cue) => cue.text.length > 0);

  // Deduplicate identical consecutive cues (common at HLS WebVTT segment boundaries)
  const deduped: SubtitleCue[] = [];
  for (const cue of validCues) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.startMs === cue.startMs &&
      prev.endMs === cue.endMs &&
      prev.text === cue.text
    ) {
      continue;
    }
    deduped.push(cue);
  }

  return deduped
    .map((cue, index) => {
      const start = formatMsToSrtTimestamp(cue.startMs);
      const end = formatMsToSrtTimestamp(cue.endMs);
      return `${index + 1}\n${start} --> ${end}\n${cue.text}`;
    })
    .join('\n\n');
}

/**
 * Extracts Language header from a WebVTT file if present (e.g. "Language: en").
 */
export function extractVttHeaderLanguage(rawInput: string): string | undefined {
  const head = rawInput.replace(/^\uFEFF/, '').slice(0, 512);
  const match = head.match(/^Language\s*:\s*([a-zA-Z]{2,3}(?:-[a-zA-Z0-9]+)?)/im);
  return match ? match[1].toLowerCase().split('-')[0] : undefined;
}

/**
 * Converts WebVTT (or SRT) text into clean, sequentially numbered SRT.
 * Uses a resilient line-by-line state machine so cues without blank lines after
 * WEBVTT / X-TIMESTAMP-MAP headers are never dropped.
 */
export function vttToSrt(rawInput: string): string {
  const normalized = rawInput.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return '';

  const lines = normalized.split('\n');
  const cues: SubtitleCue[] = [];

  let i = 0;
  let inSkippedBlock = false;

  while (i < lines.length) {
    const trimmed = lines[i].trim();

    if (!trimmed) {
      inSkippedBlock = false;
      i++;
      continue;
    }

    if (
      trimmed.startsWith('STYLE') ||
      trimmed.startsWith('REGION') ||
      trimmed.startsWith('NOTE')
    ) {
      inSkippedBlock = true;
      i++;
      continue;
    }

    if (inSkippedBlock) {
      i++;
      continue;
    }

    // Skip WEBVTT header line and header metadata lines (Kind:, Language:, X-TIMESTAMP-MAP=)
    if (
      trimmed.startsWith('WEBVTT') ||
      trimmed.startsWith('X-TIMESTAMP-MAP') ||
      /^(Kind|Language)\s*:/i.test(trimmed)
    ) {
      i++;
      continue;
    }

    // Detect timing line (contains "-->")
    if (trimmed.includes('-->')) {
      const [rawStart, rawEndWithSettings] = trimmed.split('-->');
      if (rawStart && rawEndWithSettings) {
        const rawEnd = rawEndWithSettings.trim().split(/\s+/)[0];
        const startMs = parseTimestampToMs(rawStart);
        const endMs = parseTimestampToMs(rawEnd);

        i++;
        const textLines: string[] = [];
        while (i < lines.length) {
          const nextTrimmed = lines[i].trim();
          if (!nextTrimmed) break;
          // Stop if the next cue starts immediately without a blank line
          if (nextTrimmed.includes('-->')) break;
          if (
            i + 1 < lines.length &&
            lines[i + 1].includes('-->') &&
            /^[\w-]+$/.test(nextTrimmed)
          ) {
            break;
          }
          textLines.push(lines[i].trimEnd());
          i++;
        }

        if (startMs !== null && endMs !== null) {
          const text = cleanCueText(textLines.join('\n'));
          if (text) {
            cues.push({ startMs, endMs, text });
          }
        }
        continue;
      }
    }

    // Otherwise this line is likely a cue identifier/number before a timing line
    i++;
  }

  return serializeCuesToSrt(cues);
}

/**
 * Parses TTML/XML captions (<p begin="..." end="...">...</p>) into clean SRT.
 */
export function ttmlToSrt(xmlText: string): string {
  const cues: SubtitleCue[] = [];
  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;

  while ((match = pRegex.exec(xmlText)) !== null) {
    const attrs = match[1];
    const body = match[2].replace(/<br\s*\/?>/gi, '\n');

    const beginMatch = attrs.match(/\bbegin\s*=\s*["']([^"']+)["']/i);
    const endMatch = attrs.match(/\bend\s*=\s*["']([^"']+)["']/i);
    const durMatch = attrs.match(/\bdur\s*=\s*["']([^"']+)["']/i);

    if (!beginMatch) continue;
    const startMs = parseTimestampToMs(beginMatch[1]);
    if (startMs === null) continue;

    let endMs: number | null = null;
    if (endMatch) {
      endMs = parseTimestampToMs(endMatch[1]);
    } else if (durMatch) {
      const durMs = parseTimestampToMs(durMatch[1]);
      if (durMs !== null) endMs = startMs + durMs;
    }
    if (endMs === null) endMs = startMs + 2500;

    const text = cleanCueText(body);
    if (text) cues.push({ startMs, endMs, text });
  }

  return serializeCuesToSrt(cues);
}

function toMsNumber(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    // Heuristic: values > 10000 in YouTube/json3 are usually ms; smaller floats are seconds
    return val;
  }
  if (typeof val === 'string') {
    const ts = parseTimestampToMs(val);
    if (ts !== null) return ts;
    const num = Number(val);
    if (Number.isFinite(num)) return num;
  }
  return null;
}

/**
 * Parses common JSON caption payloads (YouTube json3, Kaltura/generic cue arrays) into clean SRT.
 */
export function jsonCaptionsToSrt(jsonText: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return '';
  }

  const cues: SubtitleCue[] = [];

  // YouTube json3 format: { events: [{ tStartMs, dDurationMs, segs: [{ utf8 }] }] }
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).events)) {
    const events = (parsed as { events: Array<Record<string, unknown>> }).events;
    for (const ev of events) {
      if (typeof ev.tStartMs !== 'number' || !Array.isArray(ev.segs)) continue;
      const text = cleanCueText(
        ev.segs
          .map((s) => (s && typeof s === 'object' && typeof (s as Record<string, unknown>).utf8 === 'string' ? (s as { utf8: string }).utf8 : ''))
          .join('')
      );
      if (!text) continue;
      const startMs = ev.tStartMs;
      const durMs = typeof ev.dDurationMs === 'number' ? ev.dDurationMs : 2500;
      cues.push({ startMs, endMs: startMs + durMs, text });
    }
    if (cues.length > 0) return serializeCuesToSrt(cues);
  }

  // Generic arrays or wrapper objects: { cues | captions | subtitles | segments | transcript: [...] }
  let items: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const key of ['cues', 'captions', 'subtitles', 'segments', 'transcript', 'items']) {
      if (Array.isArray(obj[key])) {
        items = obj[key] as unknown[];
        break;
      }
    }
  }

  if (items) {
    // Detect whether numeric timestamps are in seconds or milliseconds
    const rawStarts = items
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const r = item as Record<string, unknown>;
        return toMsNumber(r.startMs ?? r.start_ms ?? r.start ?? r.startTime ?? r.begin ?? r.from);
      })
      .filter((v): v is number => v !== null);

    const hasExplicitMsKey = items.some(
      (item) => item && typeof item === 'object' && ('startMs' in item || 'start_ms' in item)
    );
    const maxVal = rawStarts.length > 0 ? Math.max(...rawStarts) : 0;
    const assumeSeconds = !hasExplicitMsKey && maxVal > 0 && maxVal < 86_400;

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const rawText = r.text ?? r.content ?? r.caption ?? r.line ?? '';
      if (typeof rawText !== 'string') continue;

      const rawStart = toMsNumber(r.startMs ?? r.start_ms ?? r.start ?? r.startTime ?? r.begin ?? r.from);
      if (rawStart === null) continue;

      const rawEnd = toMsNumber(r.endMs ?? r.end_ms ?? r.end ?? r.endTime ?? r.to);
      const rawDur = toMsNumber(r.durationMs ?? r.dur ?? r.duration);

      const factor = assumeSeconds ? 1000 : 1;
      const startMs = Math.round(rawStart * factor);
      const endMs =
        rawEnd !== null
          ? Math.round(rawEnd * factor)
          : rawDur !== null
            ? Math.round((rawStart + rawDur) * factor)
            : startMs + 2500;

      const text = cleanCueText(rawText);
      if (text) cues.push({ startMs, endMs, text });
    }
  }

  return serializeCuesToSrt(cues);
}

/**
 * Auto-detects subtitle format (VTT, SRT, TTML/XML, or JSON) and converts to clean SRT.
 */
export function convertSubtitlesToSrt(rawText: string, formatHint?: string): string {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return '';

  const hint = formatHint?.toLowerCase();
  if (hint === 'json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const converted = jsonCaptionsToSrt(trimmed);
    if (converted) return converted;
  }

  if (hint === 'ttml' || trimmed.startsWith('<?xml') || trimmed.includes('<tt') || trimmed.includes('<p ')) {
    const converted = ttmlToSrt(trimmed);
    if (converted) return converted;
  }

  // Both WebVTT and plain SRT are handled cleanly by vttToSrt
  return vttToSrt(trimmed);
}
