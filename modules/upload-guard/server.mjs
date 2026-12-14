// Example Navirack module: refuses PHP files that look like web shells, and keeps the last events.
// No dependency. NAVIRACK_MODULE_SECRET is the signing secret shown once when the module is installed.
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

export const manifest = {
  id: 'upload-guard', name: 'Garde des envois', version: '1.0.0',
  description: 'Refuse les fichiers PHP qui ressemblent à des portes dérobées (eval de contenu encodé, exécution de commandes reçues).',
  events: ['files', 'site.imported'], hooks: ['before:file.write'], api: 'none', ui: { label: 'Garde des envois', path: '/' },
};

// Patterns typical of web shells; deliberately narrow to avoid refusing ordinary code.
const SUSPICIOUS = [
  [/eval\s*\(\s*(base64_decode|gzinflate|gzuncompress|str_rot13)\s*\(/i, 'eval() de contenu encodé'],
  [/(system|shell_exec|passthru|exec|popen|proc_open)\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i, 'commande système reçue de la requête'],
  [/assert\s*\(\s*\$_(GET|POST|REQUEST|COOKIE)/i, 'assert() sur une donnée de la requête'],
  [/preg_replace\s*\(\s*['"].*\/e['"]/i, 'preg_replace avec le modificateur /e'],
];

export function inspect(path, content) {
  if (!/\.(php\d?|phtml|phar)$/i.test(path)) return null;
  for (const [re, label] of SUSPICIOUS) if (re.test(content)) return label;
  return null;
}

export function createModule(secret = process.env.NAVIRACK_MODULE_SECRET ?? '') {
  const events = [];
  const verified = (body, sig) => {
    if (!secret || !sig) return false;
    const want = Buffer.from('sha256=' + createHmac('sha256', secret).update(body).digest('hex'));
    const got = Buffer.from(String(sig));
    return want.length === got.length && timingSafeEqual(want, got);
  };
  const send = (res, code, obj, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(obj) : obj); };
  return createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 3e6) req.destroy(); });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/navirack-module.json') return send(res, 200, manifest);
      if (req.method === 'GET' && req.url === '/') {
        const rows = events.slice(-50).reverse().map((e) => `<li>${new Date(e.at).toISOString()} — ${e.event}</li>`).join('');
        return send(res, 200, `<!doctype html><meta charset="utf-8"><title>Garde des envois</title><h1>Garde des envois</h1><p>Derniers événements reçus :</p><ul>${rows || '<li>aucun</li>'}</ul>`, 'text/html; charset=utf-8');
      }
      if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
      if (!verified(body, req.headers['x-navirack-signature'])) return send(res, 401, { error: 'bad signature' });
      const msg = JSON.parse(body);
      if (req.url === '/events') { events.push({ at: Date.now(), event: msg.event }); if (events.length > 500) events.shift(); return send(res, 200, { ok: true }); }
      if (req.url === '/hooks/before') {
        if (msg.hook !== 'before:file.write') return send(res, 200, { allow: true });
        const p = msg.payload ?? {};
        if (p.content_base64 == null) return send(res, 200, { allow: true }); // too large to be inspected here
        const why = inspect(p.path ?? '', Buffer.from(p.content_base64, 'base64').toString('latin1'));
        return send(res, 200, why ? { allow: false, reason: `${p.path} ressemble à une porte dérobée (${why})` } : { allow: true });
      }
      return send(res, 404, { error: 'not found' });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8080);
  createModule().listen(port, () => console.log(`upload-guard listening on :${port}`));
}
