#!/usr/bin/env node
// Vérifie un ou plusieurs thèmes Navirack, exactement comme le panneau le fera à l'import.
//   node outils/verifier.mjs mon-theme.json [autre.json …]
//   node outils/verifier.mjs --apercu mon-theme.json      écrit mon-theme.apercu.svg (modes clair et sombre)
// Aucune dépendance : Node 20 ou plus suffit. Code de sortie 1 si un thème est refusé.
import { readFileSync, writeFileSync } from 'node:fs';
import { validateTheme } from './navirack-theme.mjs';

const args = process.argv.slice(2);
const preview = args.includes('--apercu');
const files = args.filter((a) => !a.startsWith('--'));
if (!files.length) {
  console.error('Usage : node outils/verifier.mjs [--apercu] mon-theme.json […]');
  process.exit(2);
}

/** Miniature du panneau : menu, élément actif, carte, textes, statuts, bouton principal et lien. */
function mini(p, x) {
  const r = (X, y, w, h, fill, rx = 1) => `<rect x="${x + X}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}"/>`;
  return [
    r(0, 0, 160, 96, p.bg, 0), r(0, 0, 40, 96, p.shell, 0), r(7, 9, 20, 5, p['shell-ink'], 2), r(5, 24, 30, 9, p.accent, 3), r(9, 27.5, 16, 2, p['accent-ink']),
    r(9, 40, 19, 2, p['shell-muted']), r(9, 49, 15, 2, p['shell-muted']), r(50, 10, 44, 5, p.ink, 2),
    `<rect x="${x + 50}" y="24" width="100" height="62" rx="5" fill="${p.surface}" stroke="${p.line}"/>`,
    r(58, 32, 38, 4, p.ink, 2), r(58, 41, 62, 2.5, p['ink-muted']), r(58, 47, 48, 2.5, p['ink-muted']),
    r(58, 57.5, 14, 3, p.ok), r(76, 57.5, 14, 3, p.warn), r(94, 57.5, 14, 3, p.err), r(112, 57.5, 14, 3, p.info),
    r(58, 68, 34, 11, p.accent, 3), r(64, 72.5, 22, 2, p['accent-ink']), r(98, 72.5, 26, 2, p['accent-text']),
  ].join('');
}

let failed = 0;
for (const f of files) {
  let text;
  try { text = readFileSync(f, 'utf8'); } catch { console.error(`✗ ${f} : fichier illisible`); failed++; continue; }
  const r = validateTheme(text);
  if (!r.ok) {
    failed++;
    console.log(`✗ ${f} refusé :`);
    for (const e of r.errors) console.log(`  - ${e}`);
    continue;
  }
  console.log(`✓ ${f} : « ${r.theme.name} »${r.theme.version ? ` ${r.theme.version}` : ''} est valide (identifiant ${r.theme.slug}).`);
  for (const w of r.warnings) console.log(`  ! ${w}`);
  if (preview) {
    const out = f.replace(/\.json$/i, '') + '.apercu.svg';
    writeFileSync(out, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 330 96" width="660" height="192">${mini(r.theme.palettes.light, 0)}${mini(r.theme.palettes.dark, 170)}</svg>\n`);
    console.log(`  aperçu : ${out}`);
  }
}
process.exit(failed ? 1 : 0);
