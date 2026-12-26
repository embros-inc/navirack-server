/**
 * Declared storage: the folders of an environment whose content must survive a redeploy, and how they are kept.
 *
 * Today every environment keeps them on a local Docker volume of its server ("local"). The high-availability
 * module will keep some of them elsewhere (a folder shared between servers, an object store), so every reader asks
 * here instead of picking a path out of the pack contract: the declaration is the single place that will change.
 * See docs/adr/0003-ha-ready-contracts.md.
 */
import type { Pack } from '../packs.js';

/** local: a Docker volume on the environment's server, the only kind used today. */
export type StorageKind = 'local' | 'shared' | 'object';
export interface StorageEntry {
  path: string;
  kind: StorageKind;
  /** volume: mounted as the environment's volume (exactly one entry). */
  volume: boolean;
}

/** What an environment row needs for its declaration. */
export interface StorageEnv { git_repo?: string | null; build_mode?: string | null }

/** Path kept by a project built from its own Dockerfile: the pack's paths do not apply to it. */
export const OWN_DOCKERFILE_STORAGE = '/app/storage';

/**
 * Folders an environment keeps, in order; the first one is the volume. Git mode keeps only the folders the pack lists
 * for it (the code comes from the image); files mode keeps the pack's persistent paths.
 */
export function declaredStorage(pack: Pick<Pack, 'contract'> | undefined, env: StorageEnv): StorageEntry[] {
  let paths: string[];
  if (env.build_mode === 'dockerfile' || env.build_mode === 'image' || env.build_mode === 'inline') paths = [OWN_DOCKERFILE_STORAGE];
  else if (env.git_repo && pack?.contract?.git_persistent_paths?.length) paths = pack.contract.git_persistent_paths;
  else paths = pack?.contract?.persistent_paths ?? [];
  return [...new Set(paths)].map((path, i) => ({ path, kind: 'local' as const, volume: i === 0 }));
}

/** The folder mounted as the environment's volume, or undefined when nothing is kept. */
export function volumePathOf(pack: Pick<Pack, 'contract'> | undefined, env: StorageEnv): string | undefined {
  return declaredStorage(pack, env).find((s) => s.volume)?.path;
}
