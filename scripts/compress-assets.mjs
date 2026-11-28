// Pre-compresses the built UI (Brotli + gzip) so the server sends compressed files without spending CPU per request.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
const dir = process.argv[2] ?? 'apps/web/dist';
let raw = 0, br = 0, gz = 0;
const walk = (d) => readdirSync(d).forEach((f) => {
  const p = join(d, f);
  if (statSync(p).isDirectory()) return walk(p);
  if (!/\.(js|css|html|svg|json|txt)$/.test(f)) return;
  const buf = readFileSync(p);
  const b = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
  const g = gzipSync(buf, { level: 9 });
  writeFileSync(`${p}.br`, b); writeFileSync(`${p}.gz`, g);
  raw += buf.length; br += b.length; gz += g.length;
});
walk(dir);
console.log(`assets: ${(raw / 1024).toFixed(0)} Ko → brotli ${(br / 1024).toFixed(0)} Ko, gzip ${(gz / 1024).toFixed(0)} Ko`);
