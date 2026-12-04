// Turns raw OCR output into Showdown sets, and validates a paste against the screenshots
// using Showdown's own Teams.import / Dex / getChampionsStat.

import { toID, similarity, levenshtein, normKey, joinCJK, hasCJK, isSure } from './showdown.js';

export const STATS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
export const STAT_LABELS = { hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe' };
const MAX_SP = 32, TOTAL_SP = 66, LEVEL = 50;
const LOW_MATCH = 0.86; // fuzzy matches below this are flagged for review
const ARROW_MIN = 0.005; // fraction of arrow-colored pixels that marks a nature arrow

export function calcStat(ps, stat, base, sp, natureName) {
  let v = ps.Dex.getChampionsStat(stat, base, sp, LEVEL);
  const nature = natureName && ps.BattleNatures[natureName];
  if (stat !== 'hp' && nature) {
    if (nature.plus === stat) v = Math.floor(v * 110 / 100);
    else if (nature.minus === stat) v = Math.floor(v * 90 / 100);
  }
  return v;
}

function natureFor(ps, plus, minus) {
  if (!plus || !minus) return 'Serious';
  return Object.values(ps.BattleNatures).find(n => n.plus === plus && n.minus === minus)?.name || 'Serious';
}

function natureFromArrows(ps, arrows) {
  const ups = STATS.filter(s => s !== 'hp' && arrows[s].up > ARROW_MIN);
  const downs = STATS.filter(s => s !== 'hp' && arrows[s].down > ARROW_MIN);
  if (ups.length === 1 && downs.length === 1) return { nature: natureFor(ps, ups[0], downs[0]), sure: true };
  if (!ups.length && !downs.length) return { nature: 'Serious', sure: true };
  return { nature: null, sure: false };
}

/** All SP values (0..32) that give `value` for this stat. */
function spForValue(ps, stat, base, value, nature) {
  const out = [];
  for (let s = 0; s <= MAX_SP; s++) if (calcStat(ps, stat, base, s, nature) === value) out.push(s);
  return out;
}

/** Every species that can appear on a team sheet (no Mega/Gmax/… battle-only formes, no fakemon). */
let speciesPool = null;
function getSpeciesPool(ps) {
  speciesPool ||= Object.keys(ps.BattlePokedex)
    .map(id => ps.Dex.species.get(id))
    .filter(sp => sp.exists && sp.num > 0 && !sp.battleOnly &&
      !/^(Mega|Gmax|Primal|Totem|Eternamax)/.test(sp.forme || '') &&
      !['CAP', 'Custom', 'Future'].includes(sp.isNonstandard));
  return speciesPool;
}

/** Can this species (or a pre-evolution, or its base forme) learn the move? Uses Showdown's learnsets. */
function canLearn(ps, species, moveId) {
  const L = ps.BattleLearnsets || {};
  const todo = [species.id, toID(species.baseSpecies)];
  const seen = new Set();
  while (todo.length) {
    const id = todo.pop();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (L[id]?.learnset?.[moveId]) return true;
    const sp = ps.Dex.species.get(id);
    if (sp.prevo) todo.push(toID(sp.prevo));
    if (sp.changesFrom) todo.push(toID(sp.changesFrom));
  }
  return false;
}

/** OCR name text without stray icon characters at the ends. */
function cleanName(text) {
  const t = joinCJK(String(text || '').trim());
  const words = t.split(/\s+/);
  const solid = w => w.replace(/[^\p{L}\p{N}]/gu, '').length;
  // A lone Latin letter at either end is usually an icon; a lone CJK character can be real.
  const junk = w => solid(w) === 0 || (solid(w) === 1 && !hasCJK(w));
  while (words.length > 1 && junk(words[words.length - 1])) words.pop();
  while (words.length > 1 && junk(words[0])) words.shift();
  return words.join(' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.!?]+$/gu, '');
}

/**
 * Work out the species. The panel shows a nickname when the player gave one,
 * so the name is only one clue: ability, held item (e.g. a Mega Stone), moves (learnsets),
 * gender and, when there is a Stats screen, the stats all count too.
 */
function identifySpecies(ps, idx, { nameText, ability, item, moves, gender, st, nature }) {
  const nameId = normKey(cleanName(nameText));
  const abilityName = isSure(ability) ? ability.name : '';
  const itemData = isSure(item) ? ps.Dex.items.get(item.name) : null;
  const itemUsers = itemData?.itemUser || (itemData?.megaStone ? Object.keys(itemData.megaStone) : null);
  const moveIds = moves.filter(isSure).map(m => toID(m.name));

  const scored = getSpeciesPool(ps).map(sp => {
    let score = 0;
    const why = [];
    // Compare with the shown name of the species in any loaded language.
    const keys = idx.speciesKeys.get(sp.baseSpecies) || [toID(sp.baseSpecies)];
    const nameSim = Math.max(...keys.map(k => similarity(nameId, k)));
    const nameDist = Math.min(...keys.map(k => levenshtein(nameId, k)));
    if (nameSim >= 0.75) score += 6 * nameSim;
    if (abilityName) {
      if (Object.values(sp.abilities).includes(abilityName)) { score += 4; why.push('ability'); } else score -= 8;
    }
    if (itemUsers) {
      if (itemUsers.includes(sp.name) || itemUsers.includes(sp.baseSpecies)) { score += 6; why.push('item'); } else score -= 2;
    }
    const learned = moveIds.filter(m => canLearn(ps, sp, m)).length;
    score += 1.5 * learned;
    if (learned) why.push('moves');
    if (gender && sp.gender) score += sp.gender === gender ? 1 : -4;
    // An evolution line shares abilities and moves; team sheets almost always use the final
    // stage, unless it holds an Eviolite.
    const eviolite = itemData?.id === 'eviolite';
    if (!!sp.nfe === eviolite) score += 1.5;
    if (st) {
      const fit = formeFit(ps, sp, st, nature);
      score += fit - 12; // 12 = all six stats fit exactly
      if (fit >= 10) why.push('stats');
    }
    return { sp, score, nameSim, nameDist, why };
  }).sort((a, b) => b.score - a.score);

  const best = scored[0];
  // One wrong character is an OCR error, not a nickname (short CJK names make that 25% off).
  const isNickname = best.nameSim < 0.8 && best.nameDist > 1;
  // Close runner-ups that are a different Pokémon (not just another forme) make the pick unsure.
  // Pre-evolutions of the pick are not real rivals (the final stage was already preferred).
  const prevos = new Set();
  for (let p = best.sp.prevo; p; p = ps.Dex.species.get(p).prevo) prevos.add(ps.Dex.species.get(p).baseSpecies);
  const rivals = scored.slice(1, 6).filter(x => best.score - x.score < 2 &&
    x.sp.baseSpecies !== best.sp.baseSpecies && !prevos.has(x.sp.baseSpecies));
  const formeRivals = scored.slice(1, 4).filter(x => best.score - x.score < 1 && x.sp.baseSpecies === best.sp.baseSpecies);
  return {
    species: best.sp,
    nickname: isNickname ? cleanName(nameText) : '',
    why: best.why,
    rivals: rivals.map(x => x.sp.name),
    formeRivals: formeRivals.map(x => x.sp.name),
    confidence: rivals.length ? 0.6 : 1,
  };
}

function formeFit(ps, species, st, nature) {
  let score = 0;
  for (const s of STATS) {
    const v = st.stats[s];
    if (v == null) continue;
    const sps = spForValue(ps, s, species.baseStats[s], v, nature);
    if (sps.includes(st.sps[s])) score += 2;
    else if (sps.length) score += 1;
  }
  return score;
}

/**
 * Build Showdown sets from OCR output.
 * movesMons: from extractMovesScreen (required); statsMons: from extractStatsScreen (optional).
 */
export function buildTeam(ps, idx, movesMons, statsMons) {
  const result = [];
  for (let i = 0; i < movesMons.length; i++) {
    const mv = movesMons[i];
    const st = statsMons?.[i];
    const notes = [];

    let nature = null, natureSure = false;
    if (st) ({ nature, sure: natureSure } = natureFromArrows(ps, st.arrows));

    const gender = mv.gender || st?.gender || '';
    const abilityMatch = idx.abilities.match(mv.ability.text);
    const itemMatch = idx.items.match(mv.item.text);
    const moveMatches = mv.moves.map(m => idx.moves.match(m.text));

    const id = identifySpecies(ps, idx, {
      nameText: mv.name.text || st?.name.text, ability: abilityMatch, item: itemMatch, moves: moveMatches, gender, st, nature,
    });
    const species = id.species;
    const nameMatch = { name: species.name, score: id.confidence };
    if (id.nickname) {
      const from = id.why.length ? ` from its ${id.why.join(', ')}` : '';
      notes.push({ level: id.rivals.length ? 'warn' : 'info', text: `“${id.nickname}” is a nickname. Identified ${species.name}${from}.` });
    }
    // A move that was read unclearly, or that this Pokémon cannot learn, is matched again
    // against only the moves it can learn.
    let learnable = null;
    moveMatches.forEach((m, k) => {
      const raw = mv.moves[k].text;
      if (!raw || !species.exists) return;
      const learns = m.name && canLearn(ps, species, toID(m.name));
      if (isSure(m) && learns) return;
      learnable ||= new Set(idx.moves.entries.map(e => e.name).filter(n => canLearn(ps, species, toID(n))));
      const alt = idx.moves.match(raw, learnable);
      if (alt.name && alt.name !== m.name && (!learns || alt.score >= m.score - 0.1)) {
        notes.push({ level: 'warn', text: `Move ${k + 1} was hard to read (“${raw}”). Picked ${alt.name}, a move ${species.name} can learn${m.name ? `, instead of ${m.name}` : ''}.` });
        moveMatches[k] = { ...alt, fromLearnset: true };
      } else if (!isSure(m)) {
        notes.push({ level: 'warn', text: `Move ${k + 1} was hard to read (“${raw}”). Check ${m.name || 'this move'}.` });
      }
    });

    if (id.rivals.length) {
      notes.push({ level: 'warn', text: `Not sure which Pokémon this is. Picked ${species.name}; it could also be ${id.rivals.join(', ')}.` });
    } else if (id.formeRivals.length) {
      notes.push({ level: 'warn', text: `Form is unclear; picked ${species.name}. Other options: ${id.formeRivals.join(', ')}.` });
    }

    // Stat points + nature
    let evs = null;
    const spFix = {};
    if (st && species.exists) {
      if (!nature) {
        // Arrows unclear: take the nature that explains the most stat values.
        let best = { n: 'Serious', score: -1 };
        for (const n of Object.keys(ps.BattleNatures)) {
          let score = 0;
          for (const s of STATS) if (st.stats[s] != null && calcStat(ps, s, species.baseStats[s], st.sps[s] ?? -1, n) === st.stats[s]) score++;
          if (score > best.score) best = { n, score };
        }
        nature = best.n;
        notes.push({ level: 'warn', text: `Nature arrows were unclear; guessed ${nature} from the numbers.` });
      }
      evs = {};
      for (const s of STATS) {
        const read = st.sps[s];
        const value = st.stats[s];
        const fromValue = value == null ? [] : spForValue(ps, s, species.baseStats[s], value, nature);
        if (read != null && read <= MAX_SP && (fromValue.includes(read) || value == null)) {
          evs[s] = read;
        } else if (fromValue.length === 1) {
          evs[s] = fromValue[0];
          spFix[s] = { read, used: fromValue[0] };
        } else {
          evs[s] = read != null && read <= MAX_SP ? read : 0;
          spFix[s] = { read, used: evs[s], unresolved: true };
        }
      }
      for (const [s, f] of Object.entries(spFix)) {
        notes.push(f.unresolved
          ? { level: 'error', text: `${STAT_LABELS[s]}: could not reconcile stat ${st.stats[s] ?? '?'} with ${f.read ?? '?'} SP. Check this value.` }
          : { level: 'warn', text: `${STAT_LABELS[s]}: SP read as "${f.read ?? '—'}" but stat ${st.stats[s]} means ${f.used} SP. Used ${f.used}.` });
      }
    }

    const fixedGender = species.gender; // 'M' | 'F' | 'N' | undefined
    const set = {
      name: id.nickname,
      species: species.exists ? species.name : (mv.name.text || '???'),
      gender: fixedGender ? '' : gender,
      item: itemMatch.name,
      ability: abilityMatch.name,
      level: LEVEL,
      moves: moveMatches.map(m => m.name).filter(Boolean),
    };
    if (evs) set.evs = evs;
    if (nature) set.nature = nature;

    result.push({
      set,
      ocr: {
        name: mv.name, ability: mv.ability, item: mv.item, moves: mv.moves,
        stats: st?.stats || null, sps: st?.sps || null, gender, natureSure, nickname: id.nickname,
      },
      matches: { species: nameMatch, ability: abilityMatch, item: itemMatch, moves: moveMatches },
      notes,
    });
  }
  return result;
}

// Characters OCR often confuses in Team IDs map to one form before comparing.
const CONFUSABLE = { I: '1', J: '1', L: '1', O: '0', Q: '0', D: '0', Z: '2', S: '5', B: '8', G: '6' };
const normId = id => [...id].map(c => CONFUSABLE[c] || c).join('');

function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

/**
 * Decide whether the Moves and Stats screenshots show the same team.
 * Team IDs are random 10-character codes, so two teams differ in almost every character;
 * a few differences are OCR noise. Species per slot are checked too.
 */
export function compareTeams(idx, movesMons, statsMons, movesId, statsId) {
  // Compare the raw name text: both screens show the same name, nickname or not.
  const namesA = movesMons.map(m => normKey(m.name.text));
  const namesB = statsMons.map(m => normKey(m.name.text));
  const slotsDiffer = namesA.filter((n, i) => similarity(n, namesB[i]) < 0.6).length;
  const idDist = movesId && statsId ? editDistance(normId(movesId), normId(statsId)) : null;
  const idsDiffer = idDist !== null && idDist >= 5;
  const same = !idsDiffer && slotsDiffer < 2;
  let reason = '';
  if (!same) {
    const parts = [];
    if (idsDiffer) parts.push(`Team IDs ${movesId} and ${statsId}`);
    if (slotsDiffer >= 2) parts.push(`${slotsDiffer} of 6 Pokémon differ`);
    reason = parts.join('; ');
  }
  return { same, reason, slotsDiffer, idDist };
}

export function teamToPaste(ps, sets) {
  return sets.map(s => ps.Teams.exportSet(s)).join('').trim() + '\n';
}

/**
 * Validate a (possibly user-edited) paste against the OCR data.
 * Returns one report per set in the paste.
 */
export function validatePaste(ps, text, built) {
  let sets;
  try {
    sets = ps.Teams.import(text) || [];
  } catch (e) {
    return { error: `Showdown could not parse the paste: ${e.message}`, reports: [] };
  }
  const reports = sets.map((set, i) => {
    const b = built?.[i];
    const issues = [];
    const species = ps.Dex.species.get(set.species);
    if (!species.exists) issues.push({ level: 'error', text: `Unknown Pokémon "${set.species}".` });
    const ability = ps.Dex.abilities.get(set.ability);
    if (!set.ability || !ability.exists) issues.push({ level: 'error', text: `Unknown ability "${set.ability || ''}".` });
    else if (species.exists && !Object.values(species.abilities).includes(ability.name)) {
      issues.push({ level: 'warn', text: `${species.name} does not normally have ${ability.name}.` });
    }
    if (set.item && !ps.Dex.items.get(set.item).exists) issues.push({ level: 'error', text: `Unknown item "${set.item}".` });
    const moves = (set.moves || []).filter(Boolean);
    moves.forEach(m => {
      const move = ps.Dex.moves.get(m);
      if (!move.exists) issues.push({ level: 'error', text: `Unknown move "${m}".` });
      else if (species.exists && ps.BattleLearnsets && !canLearn(ps, species, move.id)) {
        issues.push({ level: 'warn', text: `${species.name} cannot learn ${move.name} (Showdown learnsets). Check this move.` });
      }
    });
    if (moves.length !== 4) issues.push({ level: 'warn', text: `${moves.length} moves (expected 4).` });
    if ((set.level || 100) !== LEVEL) issues.push({ level: 'warn', text: `Level is ${set.level || 100}; Champions uses ${LEVEL}.` });

    const evs = Object.assign({ hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, set.evs || {});
    const total = STATS.reduce((a, s) => a + (evs[s] || 0), 0);
    STATS.forEach(s => { if (evs[s] > MAX_SP) issues.push({ level: 'error', text: `${STAT_LABELS[s]} has ${evs[s]} SP (max ${MAX_SP}).` }); });
    if (total > TOTAL_SP) issues.push({ level: 'error', text: `${total} SP in total (max ${TOTAL_SP}).` });
    else if (set.evs && total < TOTAL_SP) issues.push({ level: 'info', text: `${total} of ${TOTAL_SP} SP used.` });

    // Compare to screenshot text
    if (b) {
      const same = (a, c) => toID(a) === toID(c);
      if (species.exists && !same(species.baseSpecies, ps.Dex.species.get(b.set.species).baseSpecies)) {
        issues.push({ level: 'warn', text: `Screenshot shows "${b.matches.species.name}", paste has ${species.name}.` });
      }
      if (b.matches.ability.name && !same(set.ability, b.matches.ability.name)) issues.push({ level: 'warn', text: `Ability differs from screenshot (${b.matches.ability.name}).` });
      if (b.matches.item.name && !same(set.item, b.matches.item.name)) issues.push({ level: 'warn', text: `Item differs from screenshot (${b.matches.item.name}).` });
    }

    // Stats computed by Showdown vs read from the screenshot
    let stats = null;
    if (species.exists) {
      stats = STATS.map(s => {
        const calc = calcStat(ps, s, species.baseStats[s], evs[s] || 0, set.nature);
        const shown = b?.ocr.stats ? b.ocr.stats[s] : null;
        return { stat: s, base: species.baseStats[s], sp: evs[s] || 0, calc, shown, ok: shown == null ? null : calc === shown };
      });
      const bad = stats.filter(r => r.ok === false);
      if (bad.length) {
        issues.push({ level: 'error', text: `Showdown stats differ from screenshot: ${bad.map(r => `${STAT_LABELS[r.stat]} ${r.calc} ≠ ${r.shown}`).join(', ')}.` });
      }
    }
    return { set, species, stats, issues, notes: b?.notes || [], total };
  });
  return { reports };
}
