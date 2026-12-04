// Image layout analysis for Pokémon Champions "Replicate This Battle Team?" screens.
// Works on ImageData-like objects: { width, height, data: Uint8ClampedArray (RGBA) }.

function isPanelPurple(r, g, b) {
  return b - r > 25 && b - g > 30 && b > 140 && r < 215;
}

/**
 * Find the six Pokémon panels. Returns rects sorted in team order
 * (row by row, left column first), or throws when fewer than six are found.
 */
export function findPanels(img) {
  const step = Math.max(1, Math.round(img.width / 500));
  const gw = Math.floor(img.width / step);
  const gh = Math.floor(img.height / step);
  const mask = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const i = ((gy * step) * img.width + gx * step) * 4;
      if (isPanelPurple(img.data[i], img.data[i + 1], img.data[i + 2])) mask[gy * gw + gx] = 1;
    }
  }
  // Close small gaps (white text inside panels) with a horizontal + vertical fill.
  const labels = new Int32Array(gw * gh);
  const comps = [];
  const stack = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const id = comps.length + 1;
    let minX = gw, minY = gh, maxX = 0, maxY = 0, count = 0;
    stack.push(start);
    labels[start] = id;
    while (stack.length) {
      const p = stack.pop();
      const x = p % gw, y = (p - x) / gw;
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const ns = [p - 1, p + 1, p - gw, p + gw];
      for (let k = 0; k < 4; k++) {
        const q = ns[k];
        if (q < 0 || q >= mask.length) continue;
        if ((k === 0 && x === 0) || (k === 1 && x === gw - 1)) continue;
        if (mask[q] && !labels[q]) {
          labels[q] = id;
          stack.push(q);
        }
      }
    }
    comps.push({ x: minX * step, y: minY * step, w: (maxX - minX + 1) * step, h: (maxY - minY + 1) * step, count: count * step * step });
  }
  // Panels: wide boxes (aspect ~4), well filled, large.
  let cands = comps.filter(c => {
    const aspect = c.w / c.h;
    return aspect > 2.5 && aspect < 6.5 && c.count > 0.45 * c.w * c.h && c.w > img.width * 0.12;
  });
  if (cands.length < 6) throw new Error(`Found ${cands.length} team panels instead of 6. Is this a "Replicate This Battle Team?" screenshot?`);
  // Keep the 6 that are closest to the median size.
  const areas = cands.map(c => c.w * c.h).sort((a, b) => a - b);
  const median = areas[Math.floor(areas.length / 2)];
  cands = cands
    .filter(c => Math.abs(c.w * c.h - median) / median < 0.35)
    .sort((a, b) => Math.abs(a.w * a.h - median) - Math.abs(b.w * b.h - median))
    .slice(0, 6);
  if (cands.length < 6) throw new Error('Could not find six equal-sized team panels.');
  // Order: rows top→bottom, then left→right.
  cands.sort((a, b) => a.y - b.y);
  const rows = [cands.slice(0, 2), cands.slice(2, 4), cands.slice(4, 6)];
  return rows.flatMap(r => r.sort((a, b) => a.x - b.x));
}

/**
 * Crop a sub-rectangle (fractions of the panel) and return a binarized,
 * upscaled image with dark text on a white background.
 */
export function cropText(img, panel, fx0, fy0, fx1, fy1, { isolate = null, targetHeightPerPanel = 600, threshold = 150 } = {}) {
  const sx = Math.round(panel.x + fx0 * panel.w);
  const sy = Math.round(panel.y + fy0 * panel.h);
  const ex = Math.round(panel.x + fx1 * panel.w);
  const ey = Math.round(panel.y + fy1 * panel.h);
  const cw = Math.max(1, ex - sx), ch = Math.max(1, ey - sy);
  const scale = Math.max(1, targetHeightPerPanel / panel.h);
  const ow = Math.round(cw * scale), oh = Math.round(ch * scale);
  const pad = Math.round(20 * scale / 2);
  const W = ow + pad * 2, H = oh + pad * 2;
  const out = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < oh; y++) {
    // bilinear sample
    const fy = sy + (y + 0.5) / scale - 0.5;
    const y0 = Math.max(0, Math.min(img.height - 1, Math.floor(fy)));
    const y1 = Math.min(img.height - 1, y0 + 1);
    const wy = Math.min(1, Math.max(0, fy - y0));
    for (let x = 0; x < ow; x++) {
      const fx = sx + (x + 0.5) / scale - 0.5;
      const x0 = Math.max(0, Math.min(img.width - 1, Math.floor(fx)));
      const x1 = Math.min(img.width - 1, x0 + 1);
      const wx = Math.min(1, Math.max(0, fx - x0));
      let v = 0;
      // "whiteness" = min channel; white text is high, purple/orange/yellow are lower
      const w00 = whiteness(img, x0, y0), w10 = whiteness(img, x1, y0);
      const w01 = whiteness(img, x0, y1), w11 = whiteness(img, x1, y1);
      v = (w00 * (1 - wx) + w10 * wx) * (1 - wy) + (w01 * (1 - wx) + w11 * wx) * wy;
      // Map: text (bright) → black. Soft threshold keeps anti-aliasing.
      const t = Math.max(0, Math.min(1, (v - threshold) / 60));
      const o = ((y + pad) * W + x + pad) * 4;
      const c = 255 - Math.round(t * 255);
      out[o] = out[o + 1] = out[o + 2] = c;
      out[o + 3] = 255;
    }
  }
  if (isolate) isolateGroup(out, W, H, isolate);
  return { width: W, height: H, data: out };
}

function whiteness(img, x, y) {
  const i = (y * img.width + x) * 4;
  const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
  // Text is white. Light but colored pixels (the pink ⇈ and blue ⇊ nature arrows) are not text.
  if (Math.max(r, g, b) - Math.min(r, g, b) > 70) return 0;
  return Math.min(r, g, b);
}

/**
 * Keep only the right-most (or left-most) group of glyphs in a binarized crop and blank the rest.
 * A stat value is right-aligned next to its label, and labels differ in length per language;
 * a wide gap always separates the label from the number.
 */
function isolateGroup(data, W, H, side) {
  const ink = new Array(W).fill(0);
  let top = H, bottom = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * 4] < 128) {
        ink[x]++;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  if (bottom <= top) return;
  const gap = Math.max(4, (bottom - top) * 1.2); // digits: < 0.7× height apart; label → value: ~2×
  const groups = [];
  let start = -1, last = -1;
  for (let x = 0; x < W; x++) {
    if (!ink[x]) continue;
    if (start < 0) start = x;
    else if (x - last > gap) { groups.push([start, last]); start = x; }
    last = x;
  }
  if (start >= 0) groups.push([start, last]);
  // Ignore specks (anti-aliasing noise) when picking the group.
  const real = groups.filter(([a, b]) => ink.slice(a, b + 1).reduce((t, v) => t + v, 0) > (bottom - top) * 2);
  if (!real.length) return; // keep the chosen group, blank everything else (specks too)
  const [keepA, keepB] = side === 'right' ? real[real.length - 1] : real[0];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (x >= keepA && x <= keepB) continue;
      const o = (y * W + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = 255;
    }
  }
}

/** Average color in a panel-relative box. */
export function sampleColor(img, panel, fx0, fy0, fx1, fy1) {
  const sx = Math.round(panel.x + fx0 * panel.w), ex = Math.round(panel.x + fx1 * panel.w);
  const sy = Math.round(panel.y + fy0 * panel.h), ey = Math.round(panel.y + fy1 * panel.h);
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const i = (y * img.width + x) * 4;
      r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
    }
  }
  return n ? [r / n, g / n, b / n] : [0, 0, 0];
}

/**
 * Find colored icon badges in the name header strip (gender + type icons).
 * Returns icon centers (panel-relative fractions) left→right with their dominant color.
 */
export function findHeaderIcons(img, panel) {
  const sy = Math.round(panel.y + 0.03 * panel.h), ey = Math.round(panel.y + 0.28 * panel.h);
  const sx = Math.round(panel.x + 0.30 * panel.w), ex = Math.round(panel.x + 0.62 * panel.w);
  // Column profile of "saturated, not purple" pixels.
  const cols = [];
  for (let x = sx; x < ex; x++) {
    let n = 0, r = 0, g = 0, b = 0;
    for (let y = sy; y < ey; y++) {
      const i = (y * img.width + x) * 4;
      const R = img.data[i], G = img.data[i + 1], B = img.data[i + 2];
      if (isIconPixel(R, G, B)) { n++; r += R; g += G; b += B; }
    }
    cols.push({ n, r, g, b });
  }
  const minCount = (ey - sy) * 0.25;
  const icons = [];
  let cur = null;
  cols.forEach((c, i) => {
    if (c.n >= minCount) {
      if (!cur) cur = { start: i, end: i, n: 0, r: 0, g: 0, b: 0 };
      cur.end = i; cur.n += c.n; cur.r += c.r; cur.g += c.g; cur.b += c.b;
    } else if (cur) {
      icons.push(cur); cur = null;
    }
  });
  if (cur) icons.push(cur);
  const minWidth = panel.w * 0.02;
  return icons
    .filter(ic => ic.end - ic.start >= minWidth)
    .map(ic => ({
      cx: (sx - panel.x + (ic.start + ic.end) / 2) / panel.w,
      width: (ic.end - ic.start) / panel.w,
      color: [ic.r / ic.n, ic.g / ic.n, ic.b / ic.n],
    }));
}

function isIconPixel(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max - min < 70) return false; // unsaturated (white, grey, pale purple)
  // panel purple has b dominant with r ~ 0.8 b; exclude it
  if (isPanelPurple(r, g, b) && r > 90 && g > 80) return false;
  return true;
}

/**
 * Count nature-arrow pixels in a panel-relative box.
 * Boosted stats have a pink "⇈" next to the label, lowered stats a light-blue "⇊".
 */
export function arrowScore(img, panel, fx0, fy0, fx1, fy1) {
  const sx = Math.round(panel.x + fx0 * panel.w), ex = Math.round(panel.x + fx1 * panel.w);
  const sy = Math.round(panel.y + fy0 * panel.h), ey = Math.round(panel.y + fy1 * panel.h);
  let up = 0, down = 0;
  for (let y = sy; y < ey; y++) {
    for (let x = sx; x < ex; x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      if (r > 195 && r - g > 45 && r - b > 20) up++;
      else if (b > 215 && g > 170 && b - r > 35 && g - r > 10) down++;
    }
  }
  const area = Math.max(1, (ex - sx) * (ey - sy));
  return { up: up / area, down: down / area };
}

/** Classify a gender icon color. */
export function genderFromColor([r, g, b]) {
  if (r > b + 60 && r > g + 60) return 'F';
  if (b > r + 60) return 'M';
  return '';
}

/**
 * True when the screenshot shows the "Stats" tab, false for "Moves & More".
 * The active tab above the panels is lime green: left half = Moves & More, right half = Stats.
 * This survives scaling and JPEG compression. The orange SP bars are a fallback.
 */
export function isStatsScreen(img, panels = findPanels(img)) {
  const left = Math.min(...panels.map(p => p.x));
  const right = Math.max(...panels.map(p => p.x + p.w));
  const top = Math.min(...panels.map(p => p.y));
  const h = panels[0].h;
  const y0 = Math.max(0, Math.round(top - 0.6 * h)), y1 = Math.round(top);
  let n = 0, sumX = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = left; x < right; x += 2) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      if (g > 180 && r > 150 && b < 110 && g - b > 100) { n++; sumX += x; }
    }
  }
  if (n > 50) return sumX / n > (left + right) / 2;

  let orange = 0, total = 0;
  for (const p of panels) {
    for (let y = p.y; y < p.y + p.h; y += 2) {
      for (let x = p.x; x < p.x + p.w; x += 2) {
        const i = (y * img.width + x) * 4;
        const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
        if (r > 200 && g > 80 && g < 200 && b < 120 && r - b > 110) orange++;
        total++;
      }
    }
  }
  return orange / total > 0.002;
}
