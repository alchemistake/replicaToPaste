// Builds data/i18n/<lang>.json: localized Pokémon, move, ability and item names → Showdown (English) names.
// Source: PokeAPI CSV tables (https://github.com/PokeAPI/pokeapi/tree/master/data/v2/csv).
// Run: node tools/build-i18n.mjs   (needs network; writes into data/i18n/)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CSV = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv/';
const PS = 'https://play.pokemonshowdown.com/data/';

// Our language code → PokeAPI local_language_id(s). The first id wins on conflicts.
const LANGS = {
  es: [7, 14], fr: [5], de: [6], it: [8], ja: [1, 11], ko: [3], 'zh-Hant': [4], 'zh-Hans': [12],
};
const TABLES = {
  species: ['pokemon_species_names.csv', 'BattlePokedex', 'pokedex.js'],
  moves: ['move_names.csv', 'BattleMovedex', 'moves.js'],
  abilities: ['ability_names.csv', 'BattleAbilities', 'abilities.js'],
  items: ['item_names.csv', 'BattleItems', 'items.js'],
};
const EN = 9;
const SPECIAL = { 'nidoran♀': 'nidoranf', 'nidoran♂': 'nidoranm' };
const toID = s => {
  const lower = String(s).toLowerCase();
  return SPECIAL[lower] || lower.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');
};

async function text(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.text();
}

function parseCsv(src) {
  const rows = [];
  for (const line of src.split(/\r?\n/).slice(1)) {
    if (!line) continue;
    // Names never contain newlines; a quoted field can contain commas.
    const cells = [];
    let cur = '', q = false;
    for (const ch of line) {
      if (ch === '"') q = !q;
      else if (ch === ',' && !q) { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    rows.push(cells);
  }
  return rows;
}

const out = Object.fromEntries(Object.keys(LANGS).map(l => [l, {}]));
for (const [kind, [csvFile, psVar, psFile]] of Object.entries(TABLES)) {
  const exportsObj = {};
  new Function('exports', await text(PS + psFile))(exportsObj);
  const psNames = new Map(Object.values(exportsObj[psVar]).filter(e => e && e.name).map(e => [toID(e.name), e.name]));
  const rows = parseCsv(await text(CSV + csvFile));
  const english = new Map(rows.filter(r => +r[1] === EN).map(r => [r[0], r[2]]));
  let missing = 0;
  for (const [lang, ids] of Object.entries(LANGS)) {
    const table = (out[lang][kind] = {});
    for (const langId of ids) {
      for (const [id, l, name] of rows) {
        if (+l !== langId || !name) continue;
        const en = english.get(id);
        const psName = en && psNames.get(toID(en));
        if (!psName) { missing++; continue; }
        table[name] ??= psName;
      }
    }
  }
  console.log(kind, 'unmapped rows:', missing);
}
for (const [lang, data] of Object.entries(out)) {
  const file = path.join(ROOT, 'data', 'i18n', `${lang}.json`);
  fs.writeFileSync(file, JSON.stringify(data));
  console.log(lang, Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Object.keys(v).length])), `${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
}
