/** ssh2 is CommonJS: under Node's ESM loader its API sits on `default`; vitest exposes it directly. Loaded on first use. */
export async function loadSsh2(): Promise<typeof import('ssh2')> {
  const m: any = await import('ssh2');
  return m.default ?? m;
}
