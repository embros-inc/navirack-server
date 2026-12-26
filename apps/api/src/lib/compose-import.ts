/**
 * Turns a Docker image or a docker-compose file (including Coolify's service templates) into a service template the
 * user reviews before installing. What Navirack cannot run safely is refused with a clear reason (privileged mode,
 * host network, Docker socket, devices, build from source); what it changes is reported as a warning (host folders
 * become named volumes, published ports become the web entry point or a private port).
 *
 * Coolify's magic variables: SERVICE_PASSWORD_<X> / SERVICE_PASSWORD_64_<X> / SERVICE_USER_<X> / SERVICE_BASE64_<X>
 * become generated variables; SERVICE_FQDN_<X> / SERVICE_URL_<X> become the service's domain and address.
 */
import { templateSchema, type ServiceTemplate } from './service-catalog.js';
import { t } from './i18n.js';

export interface ImportResult { template: ServiceTemplate; warnings: string[] }

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'app';
const varKey = (s: string) => s.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^[^A-Z]+/, '').slice(0, 64) || 'VALUE';

/** Splits a command as compose does: words, quotes, no shell (the image's entrypoint receives them). */
function words(s: string): string[] {
  const out: string[] = []; let cur = ''; let quote = ''; let open = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = ''; else if (c === '\\' && quote === '"' && '"\\'.includes(s[i + 1] ?? ' ')) cur += s[++i]; else cur += c; }
    else if (c === '"' || c === "'") { quote = c; open = true; }
    else if (c === '\\' && i + 1 < s.length) { cur += s[++i]; open = true; }
    else if (/\s/.test(c)) { if (open || cur) out.push(cur); cur = ''; open = false; }
    else cur += c;
  }
  if (open || cur) out.push(cur);
  return out;
}

function parseMem(v: unknown): number | undefined {
  if (typeof v === 'number') return Math.round(v / 1048576) || undefined;
  if (typeof v !== 'string') return undefined;
  const m = /^(\d+(?:\.\d+)?)\s*([kmg])?b?$/i.exec(v.trim());
  if (!m) return undefined;
  const n = Number(m[1]); const u = (m[2] ?? '').toLowerCase();
  return Math.round(u === 'g' ? n * 1024 : u === 'k' ? n / 1024 : u === 'm' ? n : n / 1048576) || undefined;
}

function portOf(p: unknown): number | null {
  if (typeof p === 'number') return p;
  if (typeof p === 'object' && p && 'target' in p) return Number((p as any).target) || null;
  if (typeof p !== 'string') return null;
  const s = p.split('/')[0];
  const parts = s.split(':');
  return Number(parts.at(-1)) || null;
}

export function importImage(input: { image: string; port?: number | null; env?: Record<string, string>; volumePath?: string | null; name?: string }): ImportResult {
  const name = slug(input.name ?? input.image.split('/').pop()!.split(':')[0]);
  const warnings: string[] = [];
  if (!/:[A-Za-z0-9._-]+$/.test(input.image.split('@')[0]) && !input.image.includes('@sha256:')) warnings.push(t('No version given: “latest” will be used. Prefer a version (for example :1.2.3).'));
  const template = templateSchema.parse({
    containers: [{ name, image: input.image, env: input.env ?? {}, ...(input.volumePath ? { volumes: [{ name: 'data', path: input.volumePath }] } : {}), memory_mb: 512, cpu: 1 }],
    ...(input.port ? { web: { container: name, port: input.port, domain: 'optional' } } : {}),
  });
  return { template, warnings };
}

export async function importCompose(text: string): Promise<ImportResult> {
  if (text.length > 256 * 1024) throw new Error(t('Compose file too large (256 KB at most).'));
  const { default: YAML } = await import('yaml'); // only read when a file is imported
  let doc: any;
  try { doc = YAML.parse(text, { maxAliasCount: 50 }); } catch (e) { throw new Error(t('Unreadable compose file: {error}', { error: (e as Error).message })); }
  if (!doc || typeof doc !== 'object' || typeof doc.services !== 'object' || !doc.services) throw new Error(t('The file has no “services” section.'));
  const warnings: string[] = [];
  const variables = new Map<string, { key: string; generate?: string; default?: string; label?: string; required?: boolean; show?: boolean }>();
  let webPort: { container: string; port: number } | null = null;
  let wantsDomain = false;

  const names = Object.keys(doc.services);
  if (names.length > 8) throw new Error(t('A service has 8 containers at most.'));
  // Order: dependencies first (databases before the application).
  const deps = (n: string): string[] => { const d = doc.services[n]?.depends_on; return Array.isArray(d) ? d : d && typeof d === 'object' ? Object.keys(d) : []; };
  const ordered: string[] = []; const seen = new Set<string>();
  const visit = (n: string, depth = 0) => { if (seen.has(n) || depth > 10 || !doc.services[n]) return; seen.add(n); for (const d of deps(n)) visit(d, depth + 1); ordered.push(n); };
  names.forEach((n) => visit(n));

  const nameMap = new Map(ordered.map((n) => [n, slug(n)]));
  const interpolate = (value: string): string => // « $$ » is a plain dollar. The lengths are bounded: without them, a file of a few hundred KB could be read for minutes.
    value.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]{0,127})(?::?-([^}]{0,2000}))?\}|\$([A-Za-z_][A-Za-z0-9_]{0,127})/g, (m, a: string, def: string | undefined, b: string) => {
    if (m === '$$') return '$';
    const name = a ?? b;
    const coolify = /^SERVICE_(PASSWORD_64|PASSWORD|USER|BASE64_64|BASE64|FQDN|URL)_([A-Z0-9_]+?)(?:_(\d+))?$/.exec(name);
    if (coolify) {
      const [, kind] = coolify;
      if (kind === 'FQDN') { wantsDomain = true; return '{{domain}}'; }
      if (kind === 'URL') { wantsDomain = true; return '{{url}}'; }
      const key = varKey(name.replace(/^SERVICE_/, ''));
      variables.set(key, { key, generate: kind === 'USER' ? 'hex:16' : kind.endsWith('64') ? 'hex:64' : 'password' });
      return `{{${key}}}`;
    }
    const key = varKey(name);
    if (!variables.has(key)) variables.set(key, { key, label: name, default: def ?? '', ...(def === undefined ? { required: false } : {}) });
    return `{{${key}}}`;
  });

  const containers = ordered.map((n) => {
    const s = doc.services[n] ?? {};
    const cname = nameMap.get(n)!;
    if (s.privileged) throw new Error(t('“{n}” asks for privileged mode, refused for the safety of the server.', { n }));
    if (s.network_mode === 'host' || s.pid === 'host' || s.ipc === 'host') throw new Error(t('“{n}” asks for the host network or processes, refused.', { n }));
    if (s.devices?.length) throw new Error(t('“{n}” asks for the host devices, refused.', { n }));
    if (s.cap_add?.length) throw new Error(t('“{n}” asks for extra privileges (cap_add: {caps}), refused.', { n, caps: s.cap_add.join(', ') }));
    if (!s.image) {
      if (s.build) throw new Error(t('“{n}” is built from a Dockerfile: create a site in Dockerfile or Git mode instead, then connect the other services to it.', { n }));
      throw new Error(t('“{n}” has no image.', { n }));
    }
    const image = interpolate(String(s.image));
    if (image.includes('{{')) throw new Error(t('The image of “{n}” depends on a variable: write it out.', { n }));
    if (!/:[A-Za-z0-9._-]+$/.test(image.split('@')[0]) && !image.includes('@sha256:')) warnings.push(t('“{n}”: no image version given, “latest” will be used.', { n }));
    const env: Record<string, string> = {};
    const rawEnv = s.environment;
    if (Array.isArray(rawEnv)) for (const line of rawEnv) { const [k, ...v] = String(line).split('='); if (v.length) env[k] = interpolate(v.join('=')); else env[k] = interpolate(`\${${k}}`); }
    else if (rawEnv && typeof rawEnv === 'object') for (const [k, v] of Object.entries(rawEnv)) env[k] = v == null ? interpolate(`\${${k}}`) : interpolate(String(v));
    if (s.env_file) warnings.push(t('“{n}”: env_file ignored, add its variables by hand.', { n }));
    const volumes: { name: string; path: string }[] = [];
    for (const v of s.volumes ?? []) {
      const spec = typeof v === 'string' ? v : v?.type === 'bind' ? `${v.source}:${v.target}` : v?.source ? `${v.source}:${v.target}` : v?.target ?? '';
      const parts = String(spec).split(':');
      const target = parts.length >= 2 ? parts[1] : parts[0];
      const source = parts.length >= 2 ? parts[0] : '';
      if (/docker\.sock/.test(String(spec))) throw new Error(t('“{n}” mounts the Docker socket, refused: it would control the whole server.', { n }));
      if (!target?.startsWith('/')) continue;
      if (source.startsWith('/') || source.startsWith('.') || source.startsWith('~')) {
        warnings.push(t('“{n}”: the host folder {source} becomes a volume managed by Navirack ({target}).', { n, source, target }));
        if (/\.(conf|ya?ml|json|ini|toml|env|cnf|sh)$/i.test(source)) warnings.push(t('“{n}”: {source} looks like a configuration file; put it in the volume after installation.', { n, source }));
      }
      const vname = slug((source && !source.startsWith('/') && !source.startsWith('.') && !source.startsWith('~') ? source : `${cname}-${target.split('/').filter(Boolean).pop() ?? 'data'}`)).replace(/-/g, '_').slice(0, 40) || 'data';
      if (!volumes.some((x) => x.path === target)) volumes.push({ name: volumes.some((x) => x.name === vname) ? `${vname}_${volumes.length}` : vname, path: target });
    }
    for (const p of s.ports ?? []) {
      const port = portOf(p);
      if (port && !webPort) webPort = { container: cname, port };
      else if (port) warnings.push(webPort?.container === cname
        ? t('“{n}”: port {port} is not opened to the internet, but with a domain the other sites of the server can reach it: protect it with a password.', { n, port })
        : t('“{n}”: port {port} stays private (reachable by the other containers and the connected sites).', { n, port }));
    }
    if (!webPort && Array.isArray(s.expose) && /SERVICE_FQDN|SERVICE_URL/.test(JSON.stringify(rawEnv ?? {}))) webPort = { container: cname, port: Number(s.expose[0]) || 80 };
    let command: string[] | undefined;
    if (Array.isArray(s.command)) command = s.command.map((a: unknown) => interpolate(String(a)));
    else if (typeof s.command === 'string') command = words(s.command).map(interpolate);
    if (s.entrypoint) warnings.push(t('“{n}”: entrypoint ignored, the image\'s own is used.', { n }));
    if (s.user) warnings.push(t('“{n}”: user ignored, the image\'s own is used.', { n }));
    if (s.extra_hosts) warnings.push(t('“{n}”: extra_hosts ignored.', { n }));
    const memory = parseMem(s.mem_limit ?? s.deploy?.resources?.limits?.memory);
    const cpu = Number(s.cpus ?? s.deploy?.resources?.limits?.cpus) || undefined;
    return { name: cname, image, env, ...(command ? { command } : {}), ...(volumes.length ? { volumes } : {}), memory_mb: Math.min(Math.max(memory ?? 512, 32), 65536), ...(cpu ? { cpu: Math.min(Math.max(cpu, 0.05), 64) } : { cpu: 1 }) };
  });

  // Coolify templates: the container whose variables carry the FQDN/URL is the web entry point.
  if (!webPort && wantsDomain) {
    const c = ordered.find((n) => /SERVICE_FQDN|SERVICE_URL/.test(JSON.stringify(doc.services[n]?.environment ?? {})));
    const m = c ? /SERVICE_(?:FQDN|URL)_[A-Z0-9_]{1,60}?_(\d{1,5})/.exec(JSON.stringify(doc.services[c].environment)) : null;
    if (c) webPort = { container: nameMap.get(c)!, port: m ? Number(m[1]) : 80 };
    if (c && !m) warnings.push(t('Web port of “{c}” unknown: 80 by default, correct it if needed.', { c }));
  }
  const wp = webPort as { container: string; port: number } | null;
  const template = templateSchema.parse({
    containers,
    ...(wp ? { web: { container: wp.container, port: wp.port, domain: wantsDomain ? 'required' : 'optional' } } : {}),
    ...(variables.size ? { variables: [...variables.values()] } : {}),
  });
  return { template, warnings };
}
