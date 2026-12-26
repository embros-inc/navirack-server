import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { open, seal, SealError } from './seal.js';

const key = Buffer.alloc(32, 7);

describe('sealed messages of a transfer', () => {
  it('opens what it sealed, whatever the size', () => {
    for (const n of [0, 1, 65535, 65536, 65537, 200_000]) {
      const b = Buffer.alloc(n, 'x');
      expect(open(key, 'a', seal(key, 'a', b)).equals(b)).toBe(true);
    }
  });

  it('opens the file the agent opens in its own tests', () => {
    const g = JSON.parse(readFileSync(new URL('../../../../agent/testdata/seal.json', import.meta.url), 'utf8'));
    expect(open(Buffer.from(g.key, 'base64'), g.context, Buffer.from(g.sealed, 'base64')).toString()).toBe(g.text.repeat(g.repeat));
  });

  it('refuses anything altered, cut, made longer, sealed with another key or for another purpose', () => {
    const s = seal(key, 'a', Buffer.alloc(100_000, 'x'));
    const flip = Buffer.from(s); flip[50] ^= 1;
    for (const b of [flip, s.subarray(0, s.length - 1), s.subarray(0, 16 + 4 + 65536 + 16), Buffer.concat([s, s.subarray(16)]), Buffer.alloc(3), Buffer.alloc(0)]) {
      expect(() => open(key, 'a', b)).toThrow(SealError);
    }
    expect(() => open(key, 'b', s)).toThrow(SealError);
    expect(() => open(Buffer.alloc(32, 8), 'a', s)).toThrow(SealError);
  });
});
