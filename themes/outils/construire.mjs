// Regenerates outils/navirack-theme.mjs from the panel's own validator (apps/api/src/services/themes.ts), so that
// the public checker and the panel can never disagree. Run from the repository root: node themes/outils/construire.mjs
import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export async function bundle() {
  const r = await build({
    entryPoints: [fileURLToPath(new URL('../../apps/api/src/services/themes.ts', import.meta.url))],
    absWorkingDir: fileURLToPath(new URL('../../', import.meta.url)),
    bundle: true, format: 'esm', platform: 'node', target: 'node20', write: false, legalComments: 'none',
    banner: { js: '// Généré par outils/construire.mjs depuis le validateur du panneau Navirack. Ne pas modifier à la main.' },
  });
  return r.outputFiles[0].text;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('./navirack-theme.mjs', import.meta.url), await bundle());
  console.log('outils/navirack-theme.mjs à jour.');
}
