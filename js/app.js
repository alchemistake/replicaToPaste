import { findPanels, isStatsScreen } from './layout.js';
import { extractMovesScreen, extractStatsScreen, extractTeamId, probeCrops } from './extract.js';
import { loadShowdown, buildIndexes, loadI18n, isSure } from './showdown.js';
import { LANGS, detectLanguage } from './lang.js';
import { buildTeam, teamToPaste, validatePaste, compareTeams, STATS, STAT_LABELS } from './team.js';

const $ = sel => document.querySelector(sel);
const zones = { moves: $('#drop-moves'), stats: $('#drop-stats') };
const shots = { moves: null, stats: null }; // { canvas, img, panels }
let built = null;
let psPromise = null;
let runId = 0;
let teamMismatch = null; // reason text when the two screenshots show different teams
let inputProblem = null;
let langUnsure = false; // auto-detection could not settle the language // e.g. two screenshots of the same screen in one upload

// ---------- Showdown + OCR setup ----------

function getShowdown() {
  psPromise ||= loadShowdown();
  return psPromise;
}

// Name indexes per language. "pure" ones hold only that language's names (for detection).
const indexCache = {};
function getIndexes(lang, pure = false) {
  const key = `${lang}|${pure}`;
  indexCache[key] ||= Promise.all([getShowdown(), loadI18n(lang, ASSET_VERSION)])
    .then(([ps, i18n]) => buildIndexes(ps, i18n, { includeEnglish: !pure || lang === 'en' }));
  return indexCache[key];
}
// Same version as the module import map, so data and code never mix releases.
const ASSET_VERSION = new URL(import.meta.url).search;

const LATIN_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'’-. :" +
  'éÉáÁíÍóÓúÚñÑüÜàÀèÈìÌòÒùÙâÂêÊîÎôÔûÛçÇëËïÏäÄöÖßœŒ';
const WORKERS = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));

async function makeScheduler(tessLang, params, workers = WORKERS) {
  const scheduler = Tesseract.createScheduler();
  await Promise.all(Array.from({ length: workers }, async () => {
    const w = await Tesseract.createWorker(tessLang);
    await w.setParameters(params);
    scheduler.addWorker(w);
  }));
  return scheduler;
}

// Digits and the Team ID are always read with the English model; text uses the screenshot language.
let shared = null;
function sharedSchedulers() {
  shared ||= Promise.all([
    makeScheduler('eng', { tessedit_pageseg_mode: '6', tessedit_char_whitelist: '0123456789' }),
    makeScheduler('eng', { tessedit_pageseg_mode: '7', tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789:' }, 1),
  ]);
  return shared;
}
const textSchedulers = {};
function textScheduler(lang) {
  const { tess, latin } = LANGS[lang];
  textSchedulers[tess] ||= makeScheduler(tess, latin
    ? { tessedit_pageseg_mode: '7', tessedit_char_whitelist: LATIN_CHARS, preserve_interword_spaces: '1' }
    : { tessedit_pageseg_mode: '7' });
  return textSchedulers[tess];
}

/** OCR function for a screenshot language: ocr(image, 'text' | 'digits' | 'digits-id'). */
const ocrCache = {};
function getOcr(lang) {
  ocrCache[lang] ||= Promise.all([sharedSchedulers(), textScheduler(lang)]).then(([[digits, ids], text]) =>
    async (image, kind) => {
      const c = document.createElement('canvas');
      c.width = image.width;
      c.height = image.height;
      c.getContext('2d').putImageData(new ImageData(image.data, image.width, image.height), 0, 0);
      const sched = kind === 'digits' ? digits : kind === 'digits-id' ? ids : text;
      const r = await sched.addJob('recognize', c);
      return { text: r.data.text.trim(), confidence: r.data.confidence };
    });
  return ocrCache[lang];
}

// ---------- Language choice ----------

const store = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const langSelect = $('#lang');
for (const [code, { label }] of Object.entries(LANGS)) langSelect.append(new Option(label, code));
langSelect.value = store.get('replica.lang') || 'auto';
let detectedLang = null; // result of the last auto-detection, shown in the selector
langSelect.addEventListener('change', () => {
  store.set('replica.lang', langSelect.value);
  if (shots.moves) convert();
});
function showDetected(lang) {
  langSelect.options[0].textContent = lang ? `Auto (${LANGS[lang].label})` : 'Auto-detect';
}

async function chooseLanguage(img) {
  if (langSelect.value !== 'auto') return { lang: langSelect.value, sure: true };
  const det = await detectLanguage(probeCrops(img), {
    ocrFor: getOcr,
    indexFor: lang => getIndexes(lang, true),
    preferred: store.get('replica.detected'),
    onStep: label => setStatus(`Finding the screenshot language (${label})…`, 0.05),
  });
  console.info('[replica] language', det);
  store.set('replica.detected', det.lang);
  return det;
}

// ---------- Image input ----------

async function decode(file) {
  const bmp = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
  return { canvas, img, url: URL.createObjectURL(file) };
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i;
const isImage = f => f && (f.type?.startsWith('image/') || IMAGE_EXT.test(f.name || ''));

/** Image files from a paste/drop DataTransfer. Reads both .files and .items; browsers fill different ones. */
function imagesFrom(dt) {
  if (!dt) return [];
  const out = [...(dt.files || [])];
  for (const item of dt.items || []) {
    if (item.kind !== 'file') continue;
    const f = item.getAsFile();
    if (f && !out.some(o => o.name === f.name && o.size === f.size)) out.push(f);
  }
  return out.filter(isImage);
}

/** http(s) links in a block of text (one per line or space-separated). */
function linksIn(text) {
  return (String(text || '').match(/https?:\/\/[^\s"'<>]+/g) || []);
}

/** Download images from links. Needs the host to allow cross-origin reads (CORS). */
async function addFromLinks(urls) {
  const files = [];
  for (const url of urls) {
    showBanner(null);
    setStatus('Downloading image…', 0.02);
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'image');
      const file = new File([blob], name, { type: blob.type });
      if (!isImage(file)) throw new Error(`not an image (${blob.type || 'unknown type'})`);
      files.push(file);
    } catch (e) {
      setStatus(null);
      const cors = e instanceof TypeError; // fetch() reports blocked cross-origin reads as TypeError
      showBanner('err', cors
        ? `Could not download ${url}. The site does not allow other pages to read its images (CORS). Save the image and drop it here instead.`
        : `Could not use ${url}: ${e.message}.`);
      return;
    }
  }
  setStatus(null);
  addImages(files);
}

const NO_IMAGE ='No image found. Copy the screenshot image itself (for example “Copy Image”, or a screenshot taken to the clipboard), then paste again.';

async function addImages(files, preferredKind) {
  files = [...files].filter(isImage);
  if (!files.length) {
    showBanner('warn', NO_IMAGE);
    return;
  }
  const kinds = [];
  for (const file of files) {
    let shot;
    try {
      shot = await decode(file);
      shot.panels = findPanels(shot.img);
    } catch (e) {
      showBanner('err', `${file.name || 'Image'}: ${e.message}`);
      return;
    }
    const kind = isStatsScreen(shot.img, shot.panels) ? 'stats' : 'moves';
    kinds.push(kind);
    if (preferredKind && kind !== preferredKind && files.length === 1) {
      showBanner('warn', `That looks like the “${kind === 'stats' ? 'Stats' : 'Moves & More'}” screen, so it went into that slot.`);
    }
    shots[kind] = shot;
    const zone = zones[kind];
    const im = zone.querySelector('img');
    im.src = shot.url;
    im.hidden = false;
    zone.classList.add('filled');
    zone.querySelector('.clear').hidden = false;
  }
  const dup = ['moves', 'stats'].find(k => kinds.filter(x => x === k).length > 1);
  inputProblem = dup
    ? `You added ${kinds.filter(x => x === dup).length} “${dup === 'stats' ? 'Stats' : 'Moves & More'}” screenshots. Only the last one is used. Add one of each screen from the same team.`
    : null;
  if (inputProblem) showBanner('err', inputProblem);
  convert(dup ? 'keep-banner' : undefined);
}

function clearShot(kind) {
  shots[kind] = null;
  const zone = zones[kind];
  const im = zone.querySelector('img');
  im.hidden = true;
  im.removeAttribute('src');
  zone.classList.remove('filled', 'mismatch');
  zone.querySelector('.clear').hidden = true;
  teamMismatch = null;
  inputProblem = null;
  if (shots.moves) convert();
  else {
    built = null;
    $('#results').hidden = true;
    showBanner(null);
  }
}

for (const [kind, zone] of Object.entries(zones)) {
  zone.querySelector('.clear').addEventListener('click', e => {
    e.preventDefault(); // do not open the file picker of the surrounding label
    e.stopPropagation();
    clearShot(kind);
  });
  const input = zone.querySelector('input');
  input.addEventListener('change', () => { addImages(input.files, kind); input.value = ''; });
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', e => {
    e.preventDefault();
    e.stopPropagation(); // the document drop handler would add the same files again
    zone.classList.remove('over');
    handleTransfer(e.dataTransfer, kind);
  });
}

/** Files first; else links (an image dragged from another page, or a copied URL). */
function handleTransfer(dt, kind) {
  const files = imagesFrom(dt);
  if (files.length) return addImages(files, kind);
  const links = linksIn(dt?.getData('text/uri-list') || dt?.getData('text/plain'));
  if (links.length) return addFromLinks(links);
  addImages([], kind);
}

document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => { e.preventDefault(); handleTransfer(e.dataTransfer); });
const isEditable = t => t instanceof Element && !!t.closest('input, textarea, [contenteditable]');
let pasteEventSeen = false;

document.addEventListener('paste', e => {
  pasteEventSeen = true;
  const dt = e.clipboardData;
  console.info('[replica] paste event', { target: e.target, types: [...(dt?.types || [])], files: [...(dt?.files || [])].map(f => `${f.name} (${f.type || 'no type'}, ${f.size} B)`) });
  // Normal text paste into the Showdown paste box and the link field.
  if (isEditable(e.target) && !imagesFrom(dt).length) return;
  e.preventDefault();
  handleTransfer(dt);
});

// Some browsers (Safari) do not send a paste event when no text field has focus.
// If ⌘/Ctrl+V gives no paste event, read the clipboard with the Async Clipboard API.
document.addEventListener('keydown', e => {
  if (e.key.toLowerCase() !== 'v' || !(e.metaKey || e.ctrlKey) || isEditable(e.target)) return;
  pasteEventSeen = false;
  setTimeout(() => {
    if (pasteEventSeen) return;
    console.info('[replica] no paste event after ⌘/Ctrl+V; trying navigator.clipboard.read()');
    pasteFromClipboardApi();
  }, 200);
});

$('#link-form').addEventListener('submit', e => {
  e.preventDefault();
  const links = linksIn($('#link').value);
  if (links.length) addFromLinks(links);
  else showBanner('warn', 'Enter a link that starts with http:// or https://.');
});

async function pasteFromClipboardApi() {
  try {
    const files = [];
    for (const item of await navigator.clipboard.read()) {
      console.info('[replica] clipboard item types', item.types);
      const type = item.types.find(t => t.startsWith('image/'));
      if (type) files.push(new File([await item.getType(type)], `clipboard.${type.split('/')[1]}`, { type }));
    }
    addImages(files);
  } catch (e) {
    showBanner('warn', `Could not read the clipboard (${e.message}). Drop the image on the page instead.`);
  }
}

// Explicit button for browsers where ⌘/Ctrl+V does not reach the page.
$('#paste-btn').addEventListener('click', pasteFromClipboardApi);

// ---------- Pipeline ----------

function setStatus(text, frac) {
  $('#status').hidden = text == null;
  $('#status-text').textContent = text || '';
  if (frac != null) $('#progress').style.width = `${Math.round(frac * 100)}%`;
}

function showBanner(kind, text) {
  const b = $('#banner');
  b.hidden = !text;
  b.className = `banner ${kind}`;
  b.textContent = text || '';
}

async function convert(keepBanner) {
  if (!shots.moves) {
    if (!keepBanner) showBanner('warn', 'Add the “Moves & More” screenshot too. It has the names, items, abilities and moves.');
    return;
  }
  const id = ++runId;
  if (!keepBanner) showBanner(null);
  try {
    setStatus('Loading Pokémon Showdown data…', 0.02);
    const ps = await getShowdown();
    setStatus('Starting text recognition (the first run downloads the language model)…', 0.04);
    const { lang, sure } = await chooseLanguage(shots.moves.img);
    detectedLang = lang;
    showDetected(langSelect.value === 'auto' ? lang : null);
    langUnsure = !sure;
    const [idx, ocr] = await Promise.all([getIndexes(lang), getOcr(lang)]);
    if (id !== runId) return;
    const steps = shots.stats ? 12 : 6;
    let done = 0;
    const tick = label => () => { done++; setStatus(`Reading ${label}… (${done}/${steps})`, 0.08 + 0.9 * done / steps); };
    const judge = (kind, text) => { const m = idx[kind].match(text); return { sure: isSure(m), score: m.score }; };
    const movesMons = await extractMovesScreen(shots.moves.img, ocr, tick('moves screen'), judge);
    let statsMons = shots.stats ? await extractStatsScreen(shots.stats.img, ocr, tick('stats screen')) : null;
    teamMismatch = null;
    if (statsMons) {
      const [movesId, statsId] = await Promise.all([extractTeamId(shots.moves.img, ocr), extractTeamId(shots.stats.img, ocr)]);
      const cmp = compareTeams(idx, movesMons, statsMons, movesId, statsId);
      console.info('[replica] team check', { movesId, statsId, ...cmp });
      if (!cmp.same) {
        teamMismatch = cmp.reason;
        statsMons = null; // never mix another team's stats into this paste
      }
    }
    zones.stats.classList.toggle('mismatch', !!teamMismatch);
    if (id !== runId) return;
    built = buildTeam(ps, idx, movesMons, statsMons);
    slideIndex = 0;
    $('#paste').value = teamToPaste(ps, built.map(b => ({ ...b.set, name: keepNicknames() ? b.set.name : '' })));
    $('#results').hidden = false;
    setStatus(null);
    validate();
  } catch (e) {
    console.error(e);
    setStatus(null);
    showBanner('err', `Something went wrong: ${e.message}`);
  }
}

// ---------- Nicknames on/off ----------

const nickToggle = $('#nick-toggle');
nickToggle.checked = store.get('replica.nicknames') !== 'off';
const keepNicknames = () => nickToggle.checked;
nickToggle.addEventListener('change', async () => {
  store.set('replica.nicknames', keepNicknames() ? 'on' : 'off');
  const text = $('#paste').value;
  if (!text.trim()) return;
  const ps = await getShowdown();
  let sets;
  try { sets = ps.Teams.import(text) || []; } catch { return; } // leave a broken paste as it is
  sets.forEach((set, i) => {
    if (!keepNicknames()) { set.name = ''; return; }
    // Put back the nickname read from the screenshot, if this slot is still the same Pokémon.
    const b = built?.[i];
    if (b?.set.name && ps.Dex.species.get(set.species).baseSpecies === ps.Dex.species.get(b.set.species).baseSpecies) set.name = b.set.name;
  });
  $('#paste').value = teamToPaste(ps, sets);
  validate();
});

let validateTimer = 0;
$('#paste').addEventListener('input', () => {
  clearTimeout(validateTimer);
  validateTimer = setTimeout(validate, 250);
});

$('#copy').addEventListener('click', async () => {
  const btn = $('#copy');
  try {
    await navigator.clipboard.writeText($('#paste').value);
    btn.textContent = 'Copied';
  } catch {
    $('#paste').select();
    btn.textContent = 'Press Ctrl/⌘+C';
  }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
});

// ---------- Rendering ----------

function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.setAttribute('style', v);
    else if (k.includes('-') || k === 'role') e.setAttribute(k, v);
    else e[k] = v;
  }
  for (const c of children.flat()) if (c != null) e.append(c);
  return e;
}

function panelCrop(shot, i) {
  const p = shot?.panels[i];
  if (!p) return null;
  const pad = Math.round(p.h * 0.18);
  const sx = Math.max(0, p.x - 4), sy = Math.max(0, p.y - pad);
  const sw = Math.min(shot.canvas.width - sx, p.w + 8), sh = Math.min(shot.canvas.height - sy, p.h + pad + 4);
  const c = el('canvas');
  c.width = sw;
  c.height = sh;
  c.getContext('2d').drawImage(shot.canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}

const pct = s => `${Math.round(s * 100)}%`;

function fieldRow(label, value, match, raw) {
  const exact = match && match.score >= 0.999;
  const low = match && !isSure(match);
  return [
    el('span', { class: 'k' }, label),
    el('span', { class: low ? 'low' : '' }, value || '—'),
    el('span', { class: 'raw', title: 'What the text recognition read, and how close the match is' },
      match && !exact ? `read “${raw}” · ${pct(match.score)}` : ''),
  ];
}

// Cards to review are shown one at a time: tabs on top, ‹ › buttons, arrow keys or swipe to move.
let slideIndex = 0;
function renderCarousel(root, slides) {
  root.textContent = '';
  if (!slides.length) return;
  slideIndex = Math.min(slideIndex, slides.length - 1);
  const tabs = slides.map(s => el('button', { type: 'button', class: `tab ${s.level}`, role: 'tab', title: s.label, 'aria-label': s.label },
    el('span', { class: 'icon', style: s.icon })));
  const prev = el('button', { type: 'button', class: 'nav', 'aria-label': 'Previous Pokémon' }, '‹');
  const next = el('button', { type: 'button', class: 'nav next', 'aria-label': 'Next Pokémon' }, '›');
  const counter = el('span', { class: 'counter' });
  const view = el('div', { class: 'view' });
  const show = k => {
    slideIndex = (k + slides.length) % slides.length;
    view.replaceChildren(slides[slideIndex].card);
    tabs.forEach((t, j) => t.setAttribute('aria-selected', String(j === slideIndex)));
    counter.textContent = `${slideIndex + 1} / ${slides.length}`;
    prev.disabled = next.disabled = slides.length < 2;
  };
  tabs.forEach((t, k) => t.addEventListener('click', () => show(k)));
  prev.addEventListener('click', () => show(slideIndex - 1));
  next.addEventListener('click', () => show(slideIndex + 1));
  const carousel = el('div', { class: 'carousel', tabIndex: 0 },
    el('div', { class: 'carousel-bar' }, prev, counter, next, el('div', { class: 'tabs', role: 'tablist' }, tabs)),
    view);
  carousel.addEventListener('keydown', e => {
    if (e.target.closest('textarea, input')) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); show(slideIndex - 1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); show(slideIndex + 1); }
  });
  let touchX = null;
  view.addEventListener('touchstart', e => { touchX = e.touches[0].clientX; }, { passive: true });
  view.addEventListener('touchend', e => {
    if (touchX == null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    if (Math.abs(dx) > 50) show(slideIndex + (dx < 0 ? 1 : -1));
    touchX = null;
  });
  root.append(carousel);
  show(slideIndex);
}

async function validate() {
  const ps = await getShowdown();
  const { error, reports } = validatePaste(ps, $('#paste').value, built);
  const cards = $('#cards');
  cards.textContent = '';
  if (error) { showBanner('err', error); return; }

  let errs = 0, warns = 0;
  const slides = [];
  reports.forEach((r, i) => {
    const b = built?.[i];
    const all = [...r.issues, ...r.notes];
    const nErr = all.filter(x => x.level === 'error').length;
    const nWarn = all.filter(x => x.level === 'warn').length;
    errs += nErr;
    warns += nWarn;

    const icon = el('span', { class: 'icon', style: ps.Dex.getPokemonIcon(r.set.species) });
    const pill = nErr ? el('span', { class: 'pill err' }, `${nErr} problem${nErr > 1 ? 's' : ''}`)
      : nWarn ? el('span', { class: 'pill warn' }, `${nWarn} to check`)
      : el('span', { class: 'pill ok' }, 'Matches');

    const crops = [panelCrop(shots.moves, i), teamMismatch ? null : panelCrop(shots.stats, i)].filter(Boolean);
    const cropBox = el('div', { class: `crops${crops.length === 1 ? ' single' : ''}` }, crops);

    let table = null;
    if (r.stats) {
      const nat = ps.BattleNatures[r.set.nature];
      table = el('table', {},
        el('thead', {}, el('tr', {}, ['Stat', 'Base', 'SP', 'Showdown', 'Screenshot'].map(h => el('th', {}, h)))),
        el('tbody', {}, r.stats.map(s => {
          const mark = nat?.plus === s.stat ? el('span', { class: 'nat-plus', title: 'Raised by nature' }, ' ▲')
            : nat?.minus === s.stat ? el('span', { class: 'nat-minus', title: 'Lowered by nature' }, ' ▼') : null;
          return el('tr', {},
            el('td', {}, STAT_LABELS[s.stat], mark),
            el('td', {}, String(s.base)),
            el('td', {}, String(s.sp)),
            el('td', { class: s.ok === false ? 'bad' : s.ok ? 'good' : '' }, String(s.calc)),
            el('td', { class: s.ok === false ? 'bad' : '' }, s.shown == null ? '—' : String(s.shown)));
        })));
    }

    // Only list name matches that are not exact; exact ones need no review.
    let fields = null;
    let allExact = true;
    if (b) {
      const rows = [
        ['Pokémon', b.matches.species, b.ocr.name.text],
        ['Ability', b.matches.ability, b.ocr.ability.text],
        ['Item', b.matches.item, b.ocr.item.text],
        ...b.matches.moves.map((m, k) => [`Move ${k + 1}`, m, b.ocr.moves[k].text]),
      ].filter(([, m]) => !isSure(m)); // OCR is rarely exact (esp. CJK); only doubtful matches need review
      allExact = !rows.length;
      if (rows.length) fields = el('div', { class: 'fields' }, rows.flatMap(([label, m, raw]) => fieldRow(label, m.name, m, raw)));
    }

    const issues = all.length ? el('ul', { class: 'issues' }, all.map(x => el('li', { class: x.level }, x.text))) : null;
    const head = [icon, el('h3', {}, `${i + 1}. ${r.set.species}`), pill];
    const body = [cropBox, table, issues, fields];

    // A Pokémon that matches 100% needs no review, so it gets no card.
    if (!nErr && !nWarn && allExact) return;
    slides.push({
      card: el('article', { class: `card${nErr ? ' has-err' : ''}` }, el('div', { class: 'card-head' }, head), body),
      icon: ps.Dex.getPokemonIcon(r.set.species),
      label: `${i + 1}. ${r.set.species}`,
      level: nErr ? 'err' : nWarn ? 'warn' : 'ok',
    });
  });
  renderCarousel(cards, slides);
  $('#results').hidden = !slides.length; // nothing to review

  if (inputProblem) {
    showBanner('err', inputProblem);
  } else if (langUnsure) {
    showBanner('warn', `Could not tell the screenshot language for sure, so ${LANGS[detectedLang].label} was used. If names look wrong, choose the language in the menu above.`);
  } else if (teamMismatch) {
    showBanner('err', `The two screenshots are from different teams (${teamMismatch}). The Stats screenshot was not used. Replace one of them so both show the same team.`);
  } else if (built && reports.length !== built.length) {
    showBanner('warn', `The paste has ${reports.length} Pokémon but the screenshot has ${built.length}.`);
  } else if (!shots.stats) {
    showBanner('warn', 'No “Stats” screenshot, so the paste has no Stat Points or nature, and stats were not checked. Add it to fill those in.');
  } else if (errs) {
    showBanner('err', `${errs} problem${errs > 1 ? 's' : ''} found. Check the red items below before you use this paste.`);
  } else if (warns) {
    showBanner('warn', `Showdown's stats match the screenshot. ${warns} item${warns > 1 ? 's' : ''} below were auto-corrected or are unsure. Please check them.`);
  } else {
    showBanner('ok', 'All six Pokémon match: Showdown calculates the same stats as the screenshot.');
  }
}

// Start downloading Showdown data straight away.
getShowdown().catch(e => showBanner('err', `Could not load Pokémon Showdown data: ${e.message}`));
