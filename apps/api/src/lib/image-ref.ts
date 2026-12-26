/**
 * A Docker image reference as a user may type it: [registry[:port]/]name[:tag][@sha256:digest]. Lowercase name
 * components, a tag of the Docker grammar, an optional digest. Nothing else can reach the build (no spaces, no options).
 */
export const IMAGE_REF_RE = /^(?:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

export function isImageRef(v: string): boolean {
  return v.length <= 300 && IMAGE_REF_RE.test(v);
}

/** An image without a tag or digest, or tagged latest, changes under the site: worth a warning. */
export function isFloatingImage(v: string): boolean {
  if (v.includes('@sha256:')) return false;
  const last = v.split('/').pop()!;
  return !last.includes(':') || last.endsWith(':latest');
}

/** A Dockerfile must begin with FROM: only blank lines, comments and ARG lines may come before it (Docker's own rule). */
export function startsWithFrom(dockerfile: string): boolean {
  for (const raw of dockerfile.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^ARG\s/i.test(line)) continue;
    return /^FROM\s/i.test(line);
  }
  return false;
}

/** Registry host of an image reference, as Docker reads it: a first component with a dot, a port or `localhost`, else Docker Hub. */
export function imageRegistry(ref: string): string {
  const slash = ref.indexOf('/');
  if (slash < 0) return 'docker.io';
  const first = ref.slice(0, slash);
  return first.includes('.') || first.includes(':') || first === 'localhost' ? first : 'docker.io';
}

/** A registry host as typed (no scheme, no path): host[:port], lowercase. Docker Hub aliases become docker.io. */
export const REGISTRY_HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(?::\d{1,5})?$/;
export function normalizeRegistryHost(v: string): string | null {
  const h = v.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/(v1|v2)?\/?$/, '');
  if (!REGISTRY_HOST_RE.test(h)) return null;
  return ['index.docker.io', 'registry-1.docker.io', 'hub.docker.com'].includes(h) ? 'docker.io' : h;
}
