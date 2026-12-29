/**
 * Lightweight, zero-dependency language detector for conference/UN subtitle text.
 * Covers UN 6 official languages (en, fr, es, ru, ar, zh) plus uk, pl, de, it, pt.
 */

const STOPWORDS: Record<string, Set<string>> = {
  en: new Set([
    'the', 'and', 'that', 'this', 'with', 'from', 'have', 'which', 'their', 'will',
    'would', 'about', 'there', 'they', 'been', 'were', 'also', 'more', 'thank', 'president',
    'united', 'nations', 'council', 'members', 'security', 'human', 'rights',
  ]),
  fr: new Set([
    'les', 'des', 'que', 'qui', 'dans', 'pour', 'une', 'sur', 'avec', 'plus',
    'nous', 'vous', 'sont', 'cette', 'mais', 'comme', 'tout', 'fait', 'être', 'aussi',
    'merci', 'monsieur', 'madame', 'président', 'conseil', 'nations', 'unies',
  ]),
  es: new Set([
    'los', 'las', 'que', 'del', 'por', 'para', 'con', 'una', 'como', 'más',
    'pero', 'sus', 'sobre', 'este', 'esta', 'también', 'entre', 'todos', 'gracias',
    'señor', 'señora', 'presidente', 'consejo', 'naciones', 'unidas',
  ]),
  pl: new Set([
    'się', 'nie', 'jest', 'oraz', 'przez', 'który', 'która', 'które', 'jako', 'tego',
    'tylko', 'może', 'bardzo', 'będzie', 'także', 'wszystkich', 'panie', 'pani', 'dziękuję',
  ]),
  de: new Set([
    'der', 'die', 'das', 'und', 'ist', 'nicht', 'mit', 'für', 'auf', 'den',
    'von', 'dem', 'ein', 'eine', 'sich', 'auch', 'sind', 'wird', 'haben', 'danke',
    'herr', 'frau', 'präsident', 'rat',
  ]),
  pt: new Set([
    'que', 'não', 'com', 'uma', 'para', 'por', 'mais', 'como', 'mas', 'dos',
    'das', 'pelo', 'pela', 'também', 'muito', 'obrigado', 'senhor', 'senhora', 'presidente',
  ]),
  it: new Set([
    'che', 'non', 'per', 'con', 'una', 'sono', 'della', 'delle', 'degli', 'anche',
    'come', 'questo', 'questa', 'grazie', 'signor', 'signora', 'presidente', 'consiglio',
  ]),
};

export function detectLanguageFromText(sampleText: string): string | undefined {
  const text = sampleText.trim();
  if (text.length < 4) return undefined;

  // 1. Non-Latin scripts (deterministic)
  const arabicCount = (text.match(/[\u0600-\u06FF]/g) || []).length;
  if (arabicCount >= 4) return 'ar';

  const cjkCount = (text.match(/[\u4E00-\u9FFF]/g) || []).length;
  if (cjkCount >= 3) return 'zh';

  const cyrillicCount = (text.match(/[\u0400-\u04FF]/g) || []).length;
  if (cyrillicCount >= 4) {
    // Ukrainian-specific characters: є, і, ї, ґ
    if (/[єіїґЄІЇҐ]/.test(text)) return 'uk';
    // Russian-specific characters: ы, э, ъ, ё
    if (/[ыэъёЫЭЪЁ]/.test(text)) return 'ru';

    const lower = text.toLowerCase();
    const ukHits = (lower.match(/\b(що|це|від|та|які|але|вже|дуже|дякую)\b/g) || []).length;
    const ruHits = (lower.match(/\b(что|это|как|или|при|уже|очень|спасибо)\b/g) || []).length;
    return ukHits > ruHits ? 'uk' : 'ru';
  }

  // 2. Latin-script languages via stopword + diacritic scoring
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\s']/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  if (words.length === 0) return undefined;

  const scores: Record<string, number> = {
    en: 0,
    fr: 0,
    es: 0,
    pl: 0,
    de: 0,
    pt: 0,
    it: 0,
  };

  for (const word of words) {
    for (const [lang, set] of Object.entries(STOPWORDS)) {
      if (set.has(word)) scores[lang] += 2;
    }
  }

  // Distinctive diacritic boosts
  if (/[ąćęłńśźż]/i.test(text)) scores.pl += 4;
  if (/[äöüß]/i.test(text)) scores.de += 3;
  if (/[¿¡ñ]/i.test(text)) scores.es += 4;
  if (/[çœ]|(?:l'|d'|qu'|c'|n')/i.test(text)) scores.fr += 3;
  if (/[ãõ]/i.test(text)) scores.pt += 4;

  let bestLang: string | undefined;
  let bestScore = 0;
  for (const [lang, score] of Object.entries(scores)) {
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    }
  }

  return bestScore >= 2 ? bestLang : undefined;
}

/**
 * Extracts a short 1-line preview and a 3-cue multi-line preview from converted SRT text.
 */
export function extractSrtPreviews(srtText: string): {
  preview?: string;
  previewFull?: string;
  sampleForDetect: string;
} {
  if (!srtText.trim()) return { sampleForDetect: '' };

  const blocks = srtText.split(/\n{2,}/);
  const cueTexts: string[] = [];

  for (const block of blocks) {
    const lines = block.split('\n');
    // SRT block: [index, timestamp, ...textLines]
    if (lines.length < 3) continue;
    const text = lines.slice(2).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    cueTexts.push(text);
    if (cueTexts.length >= 6) break;
  }

  if (cueTexts.length === 0) return { sampleForDetect: '' };

  const joined = cueTexts.join(' ');
  const preview = joined.length > 56 ? `${joined.slice(0, 55).trimEnd()}…` : joined;
  const previewFull = cueTexts.slice(0, 3).join('\n');

  return {
    preview,
    previewFull,
    sampleForDetect: joined.slice(0, 400),
  };
}
