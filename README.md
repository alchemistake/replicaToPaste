# Replica to Paste

Turn Pokémon Champions **Replicate This Battle Team?** screenshots into a Pokémon Showdown paste. It is a static site: plain HTML, CSS and ES modules, with no build step.

## Use

1. Add the **Moves & More** screenshot. This one is required.
2. Optionally add the **Stats** screenshot. It gives Stat Points and nature, and turns on the stat check.
3. Copy the paste. If you edit it, the checks run again as you type.

You can drop, pick or paste both images at once. Each image goes into the right slot by itself. Image size and aspect ratio do not matter.

## How it works

- `js/layout.js` finds the six purple team panels by color, so it does not depend on image size. It also crops and binarizes text regions, reads the gender badge, and reads the nature arrows (pink ⇈ / blue ⇊).
- `js/extract.js` runs [Tesseract.js](https://github.com/naptha/tesseract.js) on each region (one line of text per call, and digits only for stats). For stat values it keeps only the right-most group of digits, so label length (which differs per language) and the nature arrows do not matter.
- `js/showdown.js` loads Pokémon Showdown's own client data and code from `play.pokemonshowdown.com` (`Dex`, `Teams`, `BattleNatures`, …). Each OCR line is fuzzy-matched against the real species, ability, item and move names.
- `js/team.js` builds the sets and exports them with Showdown's `Teams.exportSet`. Validation parses the paste with `Teams.import`, then recomputes every stat with `Dex.getChampionsStat` plus the nature modifier, and compares the result with the number in the screenshot.
  - Like Showdown's Champions formats, the paste uses the `EVs:` line to hold **Stat Points** (max 32 each, 66 total).
  - If an SP digit is misread, the SP value that the stat implies is used instead, and the card warns you. If the two cannot be reconciled, the card shows an error.
  - Formes such as Indeedee-F and Basculegion-F are chosen from the stats, or from the gender badge when there is no Stats screenshot.
  - Nicknames: the panel shows the nickname, not the species. So the species is scored from every clue: ability, held item (for example, a Mega Stone and the Pokémon that uses it), moves (Showdown learnsets), gender and, with the Stats screen, the base stats. The name text is only one clue. A nickname stays in the paste as `Nickname (Species)`.

## Languages

Screenshots in English, Spanish, French, German, Italian, Japanese, Korean and Chinese (simplified and traditional) work. The language is detected by itself, and you can also choose it in the **Language** menu.

- `data/i18n/<lang>.json` maps the localized Pokémon, move, ability and item names to the English names Showdown uses. `tools/build-i18n.mjs` builds these files from the PokeAPI tables. Run it again when new names appear: `node tools/build-i18n.mjs`.
- `js/lang.js` lists the Tesseract model for each language and detects the language. All Latin-script languages share one English-model OCR pass, scored against each language's names. CJK languages are tried one at a time. The language used last time is tried first.
- Stat numbers and the Team ID are always read with the English model, because digits look the same in all languages.
- Status: English, Spanish and Japanese were tested with real screenshots. The other languages use the same code path but have not been tested with a screenshot.

## Host on GitHub Pages

Push this folder to a repository. Then go to **Settings → Pages → Deploy from a branch**, and pick the branch with root `/`.

## Releasing

In `index.html`, bump the `?v=` number in the import map and on the stylesheet whenever you change a file. Otherwise browsers can mix cached old modules with new ones.

## Run locally

ES modules do not load from `file://`, so serve the folder:

```bash
python3 -m http.server 8000
```
