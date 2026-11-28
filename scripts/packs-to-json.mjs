// Converts packs/*/pack.yaml into pack.json (run at image build): production then skips the YAML parser.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const YAML = createRequire(join(process.cwd(), 'apps/api/package.json'))('yaml');
const dir = process.argv[2] ?? 'packs';
for (const id of readdirSync(dir)) {
  const y = join(dir, id, 'pack.yaml');
  if (!existsSync(y)) continue;
  writeFileSync(join(dir, id, 'pack.json'), JSON.stringify(YAML.parse(readFileSync(y, 'utf8'))));
  console.log(`packs/${id}/pack.json`);
}
