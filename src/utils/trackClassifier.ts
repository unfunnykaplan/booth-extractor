import type { DetectedTrack, PageSourceKind, TrackFormat, TrackKind } from './types';

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  eng: 'English',
  fr: 'French',
  fra: 'French',
  fre: 'French',
  de: 'German',
  deu: 'German',
  ger: 'German',
  uk: 'Ukrainian',
  ukr: 'Ukrainian',
  ua: 'Ukrainian',
  ru: 'Russian',
  rus: 'Russian',
  pl: 'Polish',
  pol: 'Polish',
  es: 'Spanish',
  spa: 'Spanish',
  it: 'Italian',
  ita: 'Italian',
  pt: 'Portuguese',
  por: 'Portuguese',
  nl: 'Dutch',
  nld: 'Dutch',
  dut: 'Dutch',
  bg: 'Bulgarian',
  bul: 'Bulgarian',
  cs: 'Czech',
  ces: 'Czech',
  cze: 'Czech',
  da: 'Danish',
  dan: 'Danish',
  el: 'Greek',
  ell: 'Greek',
  gre: 'Greek',
  et: 'Estonian',
  est: 'Estonian',
  fi: 'Finnish',
  fin: 'Finnish',
  ga: 'Irish',
  gle: 'Irish',
  hr: 'Croatian',
  hrv: 'Croatian',
  hu: 'Hungarian',
  hun: 'Hungarian',
  lt: 'Lithuanian',
  lit: 'Lithuanian',
  lv: 'Latvian',
  lav: 'Latvian',
  mt: 'Maltese',
  mlt: 'Maltese',
  ro: 'Romanian',
  ron: 'Romanian',
  rum: 'Romanian',
  sk: 'Slovak',
  slk: 'Slovak',
  slo: 'Slovak',
  sl: 'Slovenian',
  slv: 'Slovenian',
  sv: 'Swedish',
  swe: 'Swedish',
  ar: 'Arabic',
  ara: 'Arabic',
  zh: 'Chinese',
  zho: 'Chinese',
  chi: 'Chinese',
  floor: 'Floor / Original',
  orig: 'Original',
  original: 'Original',
  vo: 'Original (VO)',
  or: 'Original (OR)',
  int: 'Floor / Original',
  qaa: 'Original / Floor',
  und: 'Original / Undetermined',
};

const IGNORED_EXTENSIONS = /\.(ts|m4s|cmfa|cmfv|cmft|key|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|css|map|wasm)(\?|$)/i;

const SUBTITLE_QUERY_HINT = /(?:^|[/._?&=-])(caption|captions|subtitle|subtitles|timedtext|transcript|sub_lang|vtt|srt|ttml)(?:$|[/._?&=-])/i;
const SUBTITLE_PLAYLIST_HINT = /(?:^|[/._?&=-])(sub|subs|subtitle|subtitles|caption|captions|vtt|cc)(?:$|[/._?&=-])/i;

export function normalizeTrackUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return rawUrl.trim();
  }
}

const FULL_NAME_TO_CODE: Record<string, string> = {
  english: 'en',
  french: 'fr',
  français: 'fr',
  francais: 'fr',
  ukrainian: 'uk',
  українська: 'uk',
  russian: 'ru',
  русский: 'ru',
  polish: 'pl',
  polski: 'pl',
  spanish: 'es',
  español: 'es',
  espanol: 'es',
  arabic: 'ar',
  العربية: 'ar',
  chinese: 'zh',
  中文: 'zh',
  mandarin: 'zh',
  german: 'de',
  deutsch: 'de',
  italian: 'it',
  italiano: 'it',
  portuguese: 'pt',
  português: 'pt',
  portugues: 'pt',
  dutch: 'nl',
  nederlands: 'nl',
  bulgarian: 'bg',
  czech: 'cs',
  danish: 'da',
  greek: 'el',
  estonian: 'et',
  finnish: 'fi',
  irish: 'ga',
  croatian: 'hr',
  hungarian: 'hu',
  lithuanian: 'lt',
  latvian: 'lv',
  maltese: 'mt',
  romanian: 'ro',
  slovak: 'sk',
  slovenian: 'sl',
  swedish: 'sv',
  floor: 'floor',
  original: 'orig',
};

export function extractLanguageCode(url: string, labelHint?: string): string | undefined {
  const combinedHint = labelHint?.toLowerCase().trim();
  if (combinedHint) {
    if (LANGUAGE_NAMES[combinedHint] && combinedHint !== 'und') return combinedHint;
    if (FULL_NAME_TO_CODE[combinedHint]) return FULL_NAME_TO_CODE[combinedHint];
    // Check full language names anywhere in the label (e.g. "HLS Audio: Russian [default]")
    for (const [name, code] of Object.entries(FULL_NAME_TO_CODE)) {
      if (combinedHint.includes(name)) return code;
    }
    const parenMatch = combinedHint.match(/\b([a-z]{2,3}|floor|orig(?:inal)?)\b/);
    if (parenMatch && LANGUAGE_NAMES[parenMatch[1]] && parenMatch[1] !== 'und') {
      return parenMatch[1];
    }
  }

  try {
    const parsed = new URL(url);
    const paramKeys = ['lang', 'language', 'locale', 'tlang', 'hl', 'captionLang', 'audioLang', 'cc_lang'];
    for (const key of paramKeys) {
      const val = parsed.searchParams.get(key)?.toLowerCase().split(/[-_]/)[0];
      if (val && LANGUAGE_NAMES[val]) return val;
    }

    const segments = parsed.pathname.toLowerCase().split(/[/_.-]+/).filter(Boolean);
    for (const seg of segments) {
      if (LANGUAGE_NAMES[seg]) return seg;
    }
  } catch {
    // Ignore malformed URLs
  }

  return undefined;
}

export function formatLanguageLabel(code?: string): string | undefined {
  if (!code) return undefined;
  const normalized = code.toLowerCase().split(/[-_]/)[0];
  const name = LANGUAGE_NAMES[normalized];
  return name ? `${name} (${normalized})` : code.toUpperCase();
}

export function urlPathnameKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`.toLowerCase();
  } catch {
    return rawUrl.split('?')[0].toLowerCase();
  }
}

const GENERIC_FILENAMES = new Set([
  'index.m3u8',
  'playlist.m3u8',
  'master.m3u8',
  'manifest.m3u8',
  'prog_index.m3u8',
  'a.m3u8',
  'chunklist.m3u8',
]);

export function extractFilename(url: string): string {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length === 0) return parsed.hostname;

    let last = decodeURIComponent(parts[parts.length - 1]);
    if (GENERIC_FILENAMES.has(last.toLowerCase()) && parts.length >= 2) {
      const parent = decodeURIComponent(parts[parts.length - 2]);
      last = `${parent}/${last}`;
    }

    // Shorten opaque hash/base64 tokens (e.g. Kaltura/UN Web TV caption IDs)
    if (last.length > 32 && !last.includes(' ')) {
      return `${last.slice(0, 14)}…${last.slice(-10)}`;
    }
    return last.slice(0, 56);
  } catch {
    return url.slice(0, 48);
  }
}

export interface ClassificationResult {
  kind: TrackKind;
  format: TrackFormat;
  isHlsMaster?: boolean;
  isDashManifest?: boolean;
}

export function classifyMediaUrl(rawUrl: string, contentType?: string): ClassificationResult | null {
  const url = rawUrl.trim();
  if (!url || (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('blob:'))) {
    return null;
  }
  if (IGNORED_EXTENSIONS.test(url)) {
    return null;
  }

  const lowerUrl = url.toLowerCase();
  const lowerType = (contentType || '').toLowerCase();

  // Subtitles by extension or content-type
  if (/\.vtt(\?|$)/i.test(lowerUrl) || /\.webvtt(\?|$)/i.test(lowerUrl) || lowerType.includes('text/vtt')) {
    return { kind: 'subtitle', format: 'vtt' };
  }
  if (/\.srt(\?|$)/i.test(lowerUrl) || lowerType.includes('subrip')) {
    return { kind: 'subtitle', format: 'srt' };
  }
  if (/\.(ttml|dfxp)(\?|$)/i.test(lowerUrl) || lowerType.includes('ttml')) {
    return { kind: 'subtitle', format: 'ttml' };
  }
  if (
    (/\.json(\?|$)/i.test(lowerUrl) || lowerType.includes('application/json') || lowerUrl.includes('timedtext')) &&
    SUBTITLE_QUERY_HINT.test(lowerUrl)
  ) {
    return { kind: 'subtitle', format: 'json' };
  }
  // Kaltura / UN Web TV caption asset download endpoints (often no .vtt extension)
  if (
    (lowerUrl.includes('captionasset') || lowerUrl.includes('/caption/') || lowerUrl.includes('getcaption')) &&
    !lowerUrl.includes('.js')
  ) {
    return { kind: 'subtitle', format: 'vtt' };
  }

  // MPEG-DASH manifests (European Parliament, EC Audiovisual, Council of the EU)
  if (
    /\.mpd(\?|$)/i.test(lowerUrl) ||
    lowerType.includes('dash+xml')
  ) {
    return {
      kind: 'audio',
      format: 'mpd',
      isDashManifest: true,
    };
  }

  // HLS playlists
  if (
    /\.m3u8(\?|$)/i.test(lowerUrl) ||
    lowerType.includes('mpegurl') ||
    lowerType.includes('vnd.apple.mpegurl')
  ) {
    if (SUBTITLE_PLAYLIST_HINT.test(lowerUrl)) {
      return { kind: 'subtitle', format: 'm3u8' };
    }
    const looksLikeMaster = /(?:^|[/._-])(master|manifest|playlist|a\.m3u8)(?:$|[/._?-])/i.test(lowerUrl);
    return {
      kind: 'audio',
      format: 'm3u8',
      isHlsMaster: looksLikeMaster,
    };
  }

  // Direct audio formats
  if (/\.m4a(\?|$)/i.test(lowerUrl) || lowerType.includes('audio/mp4')) {
    return { kind: 'audio', format: 'm4a' };
  }
  if (/\.aac(\?|$)/i.test(lowerUrl) || lowerType.includes('audio/aac')) {
    return { kind: 'audio', format: 'aac' };
  }
  if (/\.mp3(\?|$)/i.test(lowerUrl) || lowerType.includes('audio/mpeg')) {
    return { kind: 'audio', format: 'mp3' };
  }
  if (/\.(ogg|opus)(\?|$)/i.test(lowerUrl) || lowerType.includes('audio/ogg')) {
    return { kind: 'audio', format: 'ogg' };
  }

  // Direct video/container formats (often carry audio streams as well)
  if (/\.mp4(\?|$)/i.test(lowerUrl) || lowerType.includes('video/mp4')) {
    return { kind: 'video', format: 'mp4' };
  }
  if (/\.webm(\?|$)/i.test(lowerUrl) || lowerType.includes('video/webm')) {
    return { kind: 'video', format: 'webm' };
  }

  return null;
}

export function buildDetectedTrack(
  rawUrl: string,
  source: DetectedTrack['source'],
  options?: {
    kind?: TrackKind;
    format?: TrackFormat;
    label?: string;
    language?: string;
    parentUrl?: string;
    isHlsMaster?: boolean;
    isDashManifest?: boolean;
    contentType?: string;
  }
): DetectedTrack | null {
  const normalizedUrl = normalizeTrackUrl(rawUrl);
  const classified =
    options?.kind && options?.format
      ? {
          kind: options.kind,
          format: options.format,
          isHlsMaster: options.isHlsMaster,
          isDashManifest: options.isDashManifest,
        }
      : classifyMediaUrl(normalizedUrl, options?.contentType);

  if (!classified) return null;

  const language = options?.language || extractLanguageCode(normalizedUrl, options?.label);
  const langDisplay = formatLanguageLabel(language);
  const filename = extractFilename(normalizedUrl);
  const label = options?.label
    ? langDisplay && !options.label.toLowerCase().includes(language || '')
      ? `${options.label} (${language})`
      : options.label
    : langDisplay
      ? `${langDisplay} — ${filename}`
      : filename;

  return {
    id: `${classified.kind}:${normalizedUrl}`,
    url: normalizedUrl,
    kind: classified.kind,
    format: classified.format,
    label,
    language,
    source,
    parentUrl: options?.parentUrl,
    isHlsMaster: options?.isHlsMaster ?? classified.isHlsMaster,
    isDashManifest: options?.isDashManifest ?? classified.isDashManifest,
    detectedAt: Date.now(),
  };
}

export function detectPageSource(url: string): PageSourceKind {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host.includes('webtv.un.org') || host.includes('media.un.org') || host.endsWith('.un.org')) {
      return 'un-web-tv';
    }
    if (host.includes('europarl.europa.eu')) {
      return 'eu-parliament';
    }
    if (
      host.includes('audiovisual.ec.europa.eu') ||
      host.includes('speech-repository.webcloud.ec.europa.eu') ||
      host.includes('ec.europa.eu')
    ) {
      return 'eu-commission';
    }
    if (host.includes('consilium.europa.eu')) {
      return 'eu-council';
    }
  } catch {
    // ignore
  }
  return 'generic';
}
