import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STALE_PAGE_SCRIPT, uiEntry } from './lib/web-ui.js';

const html = (name: string) => `<!doctype html><script type="module" crossorigin src="/assets/${name}"></script><link rel="modulepreload" href="/assets/x-1.js">`;
let dir = '';
afterEach(() => { vi.useRealTimers(); if (dir) rmSync(dir, { recursive: true, force: true }); });

describe('web interface served to pages already open', () => {
  it('names the entry file, follows a rebuild, and says nothing without a build', () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    dir = mkdtempSync(join(tmpdir(), 'nv-ui-'));
    const ui = uiEntry(dir);
    expect(ui()).toBeNull();
    vi.advanceTimersByTime(6_000);
    writeFileSync(join(dir, 'index.html'), html('index-aaa.js'));
    expect(ui()).toBe('index-aaa.js');
    writeFileSync(join(dir, 'index.html'), html('index-b_B-2.js'));
    utimesSync(join(dir, 'index.html'), 1_900_000_000, 1_900_000_000);
    vi.advanceTimersByTime(6_000);
    expect(ui()).toBe('index-b_B-2.js');
  });

  it('reloads a page of a former version once, never in a loop', async () => {
    const run = async (store: Map<string, string>) => {
      const reload = vi.fn();
      const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor;
      const p = new AsyncFunction('location', 'sessionStorage', STALE_PAGE_SCRIPT)({ reload }, { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
      const outcome = await Promise.race([p.then(() => 'done', () => 'refused'), new Promise((r) => setTimeout(() => r('waiting'), 20))]);
      return [reload.mock.calls.length, outcome];
    };
    const store = new Map<string, string>();
    expect(await run(store)).toEqual([1, 'waiting']);
    expect(await run(store)).toEqual([0, 'refused']);
  });
});
