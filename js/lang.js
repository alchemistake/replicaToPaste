// Screenshot languages: OCR model, name tables, and automatic detection.

export const LANGS = {
  en: { label: 'English', tess: 'eng', latin: true },
  es: { label: 'Español', tess: 'spa', latin: true },
  fr: { label: 'Français', tess: 'fra', latin: true },
  de: { label: 'Deutsch', tess: 'deu', latin: true },
  it: { label: 'Italiano', tess: 'ita', latin: true },
  ja: { label: '日本語', tess: 'jpn' },
  ko: { label: '한국어', tess: 'kor' },
  'zh-Hans': { label: '简体中文', tess: 'chi_sim' },
  'zh-Hant': { label: '繁體中文', tess: 'chi_tra' },
};

const LATIN = ['en', 'es', 'fr', 'de', 'it'];
const CJK = ['ja', 'ko', 'zh-Hans', 'zh-Hant'];
const SURE = 0.75; // average match score that settles the language

/**
 * Find the screenshot language from a few text lines (abilities, items, moves).
 * crops: [{ kind: 'abilities' | 'items' | 'moves', image }]
 * ocrFor(lang): OCR function using that language's model.
 * indexFor(lang): name indexes with only that language's names (no English fallback).
 * Latin languages share one OCR pass (the English model reads them well enough to compare);
 * CJK languages each need their own model, so they are tried one by one, the likely one first.
 */
export async function detectLanguage(crops, { ocrFor, indexFor, preferred, onStep }) {
  const score = async (lines, lang) => {
    const idx = await indexFor(lang);
    const s = lines.map((l, i) => idx[crops[i].kind].match(l.text).score);
    return s.reduce((a, b) => a + b, 0) / s.length;
  };
  const read = lang => Promise.all(crops.map(c => ocrFor(lang).then(ocr => ocr(c.image, 'text'))));
  const results = [];

  // The language used last time is the most likely one.
  if (preferred && LANGS[preferred]) {
    onStep?.(LANGS[preferred].label);
    const s = await score(await read(preferred), preferred);
    if (s >= SURE) return { lang: preferred, score: s, sure: true };
    results.push({ lang: preferred, score: s });
  }

  onStep?.('Latin-script languages');
  const latinLines = await read('en');
  for (const lang of LATIN) results.push({ lang, score: await score(latinLines, lang) });
  let best = results.sort((a, b) => b.score - a.score)[0];
  if (best.score >= SURE) return { ...best, sure: true };

  for (const lang of CJK) {
    if (lang === preferred) continue;
    onStep?.(LANGS[lang].label);
    const s = await score(await read(lang), lang);
    results.push({ lang, score: s });
    if (s >= SURE - 0.1) return { lang, score: s, sure: true };
  }
  best = results.sort((a, b) => b.score - a.score)[0];
  return { ...best, sure: false };
}
