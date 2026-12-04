// Loads Pokémon Showdown's own client data + code (Dex, Teams) from play.pokemonshowdown.com
// and builds fuzzy-match indexes over species, abilities, items and moves.

const PS = 'https://play.pokemonshowdown.com';
const SCRIPTS = [
  '/data/pokedex.js', '/data/moves.js', '/data/items.js', '/data/abilities.js', '/data/aliases.js', '/data/learnsets.js',
  '/js/battle-dex-data.js', '/js/battle-dex.js', '/js/battle-teams.js',
];

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(s);
  });
}

/** Browser: load Showdown scripts in order and return the global scope that holds Dex/Teams. */
export async function loadShowdown() {
  // Showdown data files assign to `exports.BattleXxx`; point that at window.
  window.exports = window;
  const cacheBust = `?v=${new Date().toISOString().slice(0, 10)}`;
  for (const path of SCRIPTS) await loadScript(PS + path + cacheBust);
  return window;
}

export const toID = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

export function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

export function similarity(a, b) {
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length, 1);
}

// Japanese OCR often swaps these look-alike characters, and small kana for big ones.
// The same folding is applied to OCR text and to the dictionary, so it is safe.
const FOLD = {
  '八': 'ハ', '一': 'ー', '―': 'ー', '－': 'ー', '口': 'ロ', '力': 'カ', '工': 'エ', '夕': 'タ', '卜': 'ト', '二': 'ニ',
  'ぁ': 'あ', 'ぃ': 'い', 'ぅ': 'う', 'ぇ': 'え', 'ぉ': 'お', 'ゃ': 'や', 'ゅ': 'ゆ', 'ょ': 'よ', 'っ': 'つ',
  'ァ': 'ア', 'ィ': 'イ', 'ゥ': 'ウ', 'ェ': 'エ', 'ォ': 'オ', 'ャ': 'ヤ', 'ュ': 'ユ', 'ョ': 'ヨ', 'ッ': 'ツ',
};
const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}ー';
const CJK_GAP = new RegExp(`(?<=[${CJK}0-9])\\s+(?=[${CJK}0-9])`, 'gu');
export const hasCJK = s => new RegExp(`[${CJK}]`, 'u').test(s);

/**
 * Compare key for a name in any language: width-folded (NFKC), lower case, no accents,
 * no punctuation or spaces, with OCR look-alikes folded.
 */
export function normKey(s) {
  let t = String(s || '').normalize('NFKC').toLowerCase();
  t = t.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC');
  t = [...t].map(c => FOLD[c] || c).join('');
  return t.replace(/[^\p{L}\p{N}]+/gu, '');
}

/** OCR puts spaces between CJK characters; remove them so a name is one word again. */
export const joinCJK = s => String(s || '').replace(CJK_GAP, '');

class NameIndex {
  /** pairs: [shown name (any language), Showdown name] */
  constructor(pairs) {
    const seen = new Set();
    this.entries = [];
    for (const [local, name] of pairs) {
      const key = normKey(local);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      this.entries.push({ name, key });
    }
  }

  /**
   * Best match for OCR text. Returns the Showdown (English) name.
   * allow (optional Set of Showdown names) limits the candidates, e.g. to moves a Pokémon can learn.
   * OCR lines may carry stray characters from icons at either end, so word-trimmed variants are tried too.
   */
  match(text, allow = null) {
    const words = joinCJK(text).split(/\s+/).filter(Boolean);
    const variants = new Set();
    for (let i = 0; i < words.length; i++) {
      for (let j = words.length; j > i; j--) {
        // Only drop short junk words (icons read as 1–2 characters).
        const dropped = [...words.slice(0, i), ...words.slice(j)];
        if (dropped.some(w => normKey(w).length > 2)) continue;
        variants.add(normKey(words.slice(i, j).join(' ')));
      }
    }
    // CJK text has no spaces to split on, so also try it without one stray character at either end.
    for (const v of [...variants]) {
      if (v.length > 3 && hasCJK(v)) { variants.add(v.slice(1)); variants.add(v.slice(0, -1)); }
    }
    variants.delete('');
    let best = { name: '', score: 0 };
    let second = 0; // best score of any other name
    for (const v of variants) {
      for (const e of this.entries) {
        if (allow && !allow.has(e.name)) continue;
        if (Math.abs(e.key.length - v.length) > Math.max(3, v.length * 0.4)) continue;
        const score = similarity(v, e.key);
        if (score > best.score) {
          if (e.name !== best.name) second = Math.max(second, best.score);
          best = { name: e.name, score };
        } else if (e.name !== best.name && score > second) {
          second = score;
        }
      }
    }
    best.margin = best.score - second;
    return best;
  }
}

/**
 * Is a fuzzy match reliable? Either close to the text, or clearly ahead of every other name
 * (noisy OCR, e.g. Japanese, often scores 60–80% but still has only one plausible match).
 */
export const isSure = m => !!m?.name && (m.score >= 0.85 || (m.score >= 0.6 && m.margin >= 0.2));

/** Load the localized-name table for a language (see tools/build-i18n.mjs). English needs none. */
const i18nCache = {};
export function loadI18n(lang, version = '') {
  if (lang === 'en') return Promise.resolve(null);
  i18nCache[lang] ||= fetch(`data/i18n/${lang}.json${version}`).then(r => {
    if (!r.ok) throw new Error(`Could not load names for “${lang}” (HTTP ${r.status})`);
    return r.json();
  });
  return i18nCache[lang];
}

/**
 * Build fuzzy indexes from Showdown's data tables, plus the localized names when i18n is given.
 * English names are included by default (some new items have no translation yet);
 * language detection turns that off so English does not match every language.
 */
export function buildIndexes(ps, i18n = null, { includeEnglish = true } = {}) {
  const real = table => Object.values(table).filter(e => e && e.name && (e.num === undefined || e.num > 0));
  const english = {
    species: real(ps.BattlePokedex).filter(s => !s.forme || !s.baseSpecies).map(s => s.name),
    abilities: real(ps.BattleAbilities).map(a => a.name),
    items: real(ps.BattleItems).map(i => i.name),
    moves: Object.values(ps.BattleMovedex).filter(m => m && m.name && !m.isZ && !m.isMax).map(m => m.name),
  };
  const idx = {};
  for (const [kind, names] of Object.entries(english)) {
    const local = Object.entries(i18n?.[kind] || {});
    idx[kind] = new NameIndex([...local, ...(includeEnglish ? names.map(n => [n, n]) : [])]);
  }
  // Shown-name keys per species, used to tell a real name from a nickname.
  idx.speciesKeys = new Map();
  for (const [local, name] of [...Object.entries(i18n?.species || {}), ...english.species.map(n => [n, n])]) {
    if (!idx.speciesKeys.has(name)) idx.speciesKeys.set(name, []);
    idx.speciesKeys.get(name).push(normKey(local));
  }
  return idx;
}
