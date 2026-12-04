// Raw text extraction from the two replica screens.
// `ocr(image, kind)` is injected: kind is 'text' or 'digits'; it returns { text, confidence }.

import { findPanels, cropText, findHeaderIcons, genderFromColor, arrowScore } from './layout.js';

// Panel-relative regions (fractions of the detected purple panel).
const ROW_Y = [0.165, 0.395, 0.625, 0.86]; // the four move / stat rows
const ROW_H = 0.115;
const DIGIT_H = 0.095; // tighter, to keep the faded slot number out of stat crops

const MOVES_REGIONS = {
  name: [0.10, 0.0, 0.42, 0.30],
  ability: [0.10, 0.28, 0.62, 0.51],
  item: [0.12, 0.51, 0.62, 0.76],
  moves: ROW_Y.map(y => [0.655, y - ROW_H, 0.985, y + ROW_H]),
};

// Stats screen: rows 2..4 hold HP/Atk/Def (left) and SpA/SpD/Spe (right).
const STAT_COLS = {
  left: { value: [0.22, 0.39], sp: [0.39, 0.49] },
  right: { value: [0.69, 0.85], sp: [0.85, 0.985] },
};
const STAT_LAYOUT = [
  ['hp', 'left', 1], ['atk', 'left', 2], ['def', 'left', 3],
  ['spa', 'right', 1], ['spd', 'right', 2], ['spe', 'right', 3],
];

function region(img, panel, [x0, y0, x1, y1], opts) {
  return cropText(img, panel, x0, y0, x1, y1, opts);
}

function detectGender(img, panel) {
  // The gender badge, when present, always occupies the first icon slot.
  const icon = findHeaderIcons(img, panel).find(ic => ic.cx > 0.415 && ic.cx < 0.465);
  return icon ? genderFromColor(icon.color) : '';
}

/**
 * Read the "Team ID: XXXXXXXXXX" text from the header bar above the panels.
 * Its position is measured relative to the panel grid, so image size does not matter.
 * Returns the ID in upper case, or '' when it cannot be read.
 */
export async function extractTeamId(img, ocr) {
  const panels = findPanels(img);
  const left = Math.min(...panels.map(p => p.x));
  const right = Math.max(...panels.map(p => p.x + p.w));
  const top = Math.min(...panels.map(p => p.y));
  const h = panels[0].h;
  const grid = { x: left, y: top - 0.85 * h, w: right - left, h: 0.35 * h };
  if (grid.y < 0) return '';
  const r = await ocr(cropText(img, grid, 0.15, 0, 0.56, 1), 'digits-id');
  // The label differs per language ("Team ID:", "ID de equipo:", "チームID:"); the code follows the colon.
  const t = r.text.toUpperCase().replace(/[：]/g, ':');
  const m = t.match(/:\s*([A-Z0-9]{8,12})/) || t.match(/\b([A-Z0-9]{10})\b/);
  return m ? m[1] : '';
}

/** Text lines used to detect the screenshot language: ability, item and moves of the first two Pokémon. */
export function probeCrops(img) {
  const panels = findPanels(img).slice(0, 2);
  return panels.flatMap(p => [
    { kind: 'abilities', image: region(img, p, MOVES_REGIONS.ability) },
    { kind: 'items', image: region(img, p, MOVES_REGIONS.item) },
    ...MOVES_REGIONS.moves.map(r => ({ kind: 'moves', image: region(img, p, r) })),
  ]);
}

// Other crop settings to try when a line does not match any name well: OCR errors change
// with scale and contrast, so a second look often reads the line correctly.
const RETRIES = [
  { targetHeightPerPanel: 450 }, { targetHeightPerPanel: 800 },
  { threshold: 120 }, { threshold: 180 }, { targetHeightPerPanel: 800, threshold: 180 },
];

/**
 * OCR one text line. With judge(text) → { sure, score }, a doubtful result is read again
 * with other crop settings, and the best-scoring reading is kept.
 */
async function readLine(img, p, box, ocr, judge) {
  let best = await ocr(region(img, p, box), 'text');
  if (!judge) return best;
  let bestJ = judge(best.text);
  for (const opts of RETRIES) {
    if (bestJ.sure) break;
    const r = await ocr(region(img, p, box, opts), 'text');
    const j = judge(r.text);
    if (j.score > bestJ.score) { best = r; bestJ = j; }
  }
  return best;
}

/** judge (optional): (kind, text) → { sure, score }, kind = 'abilities' | 'items' | 'moves'. */
export async function extractMovesScreen(img, ocr, onProgress, judge) {
  const panels = findPanels(img);
  const mons = [];
  const j = kind => judge && (text => judge(kind, text));
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const [name, ability, item, ...moves] = await Promise.all([
      ocr(region(img, p, MOVES_REGIONS.name), 'text'),
      readLine(img, p, MOVES_REGIONS.ability, ocr, j('abilities')),
      readLine(img, p, MOVES_REGIONS.item, ocr, j('items')),
      ...MOVES_REGIONS.moves.map(r => readLine(img, p, r, ocr, j('moves'))),
    ]);
    mons.push({ panel: p, name, ability, item, moves, gender: detectGender(img, p) });
    onProgress?.(i + 1, panels.length);
  }
  return mons;
}

export async function extractStatsScreen(img, ocr, onProgress) {
  const panels = findPanels(img);
  const mons = [];
  for (let i = 0; i < panels.length; i++) {
    const p = panels[i];
    const jobs = [ocr(region(img, p, MOVES_REGIONS.name), 'text')];
    for (const [, side, row] of STAT_LAYOUT) {
      const col = STAT_COLS[side];
      const y = ROW_Y[row];
      jobs.push(ocr(region(img, p, [col.value[0], y - DIGIT_H, col.value[1], y + DIGIT_H], { isolate: 'right' }), 'digits'));
      jobs.push(ocr(region(img, p, [col.sp[0], y - DIGIT_H, col.sp[1], y + DIGIT_H], { isolate: 'left' }), 'digits'));
    }
    const [name, ...nums] = await Promise.all(jobs);
    const stats = {}, sps = {}, conf = {}, arrows = {};
    STAT_LAYOUT.forEach(([stat, side, row], k) => {
      const lx = side === 'left' ? [0.10, 0.34] : [0.56, 0.80]; // wide: long labels ("Velocidad ⇈") push the arrow right
      arrows[stat] = arrowScore(img, p, lx[0], ROW_Y[row] - ROW_H, lx[1], ROW_Y[row] + ROW_H);
      const v = nums[k * 2], s = nums[k * 2 + 1];
      stats[stat] = parseNum(v.text);
      sps[stat] = parseNum(s.text);
      conf[stat] = Math.min(v.confidence, s.confidence);
    });
    mons.push({ panel: p, name, stats, sps, conf, arrows, gender: detectGender(img, p) });
    onProgress?.(i + 1, panels.length);
  }
  return mons;
}

function parseNum(text) {
  // Take the first number only: the big faded slot number can sneak into the crop as a second token.
  const m = (text || '').replace(/[oO]/g, '0').replace(/[lI|]/g, '1').match(/\d+/);
  return m ? parseInt(m[0], 10) : null;
}
