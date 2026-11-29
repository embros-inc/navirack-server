import { describe, expect, it } from 'vitest';
import { placeEnvironment, type ServerLoad } from './placement.js';

const s = (o: Partial<ServerLoad>): ServerLoad => ({ id: 1, name: 'a', is_local: false, status: 'active', capacity_sites: null, capacity_memory_mb: null, sites: 0, memory_mb: 0, agent_ok: true, ...o });

describe('placement des environnements', () => {
  it('garde un site sur son serveur, même en retrait (draining), jamais sur un serveur désactivé', () => {
    const list = [s({ id: 1, status: 'draining' }), s({ id: 2 })];
    expect(placeEnvironment(list, 512, 1)).toEqual({ serverId: 1 });
    expect(placeEnvironment([s({ id: 1, status: 'disabled' }), s({ id: 2 })], 512, 1)).toEqual({ serverId: 2 });
  });
  it('choisit le serveur actif avec le plus de mémoire libre, en respectant les capacités', () => {
    const list = [
      s({ id: 1, is_local: true, capacity_memory_mb: 8192, memory_mb: 6000 }),
      s({ id: 2, capacity_memory_mb: 16384, memory_mb: 4000 }),
      s({ id: 3, capacity_memory_mb: 32768, memory_mb: 0, status: 'draining' }),
      s({ id: 4, capacity_memory_mb: 65536, memory_mb: 0, agent_ok: false }),
      s({ id: 5, capacity_sites: 3, sites: 3 }),
    ];
    expect(placeEnvironment(list, 512, null)).toEqual({ serverId: 2 });
    expect(placeEnvironment([s({ id: 1, capacity_memory_mb: 1024, memory_mb: 900 })], 512, null)).toHaveProperty('error');
  });
  it('à égalité : moins d\'environnements, puis le serveur local', () => {
    expect(placeEnvironment([s({ id: 1, sites: 4 }), s({ id: 2, sites: 2 })], 256, null)).toEqual({ serverId: 2 });
    expect(placeEnvironment([s({ id: 1 }), s({ id: 2, is_local: true })], 256, null)).toEqual({ serverId: 2 });
  });
});
