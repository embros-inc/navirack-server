/** What the panel tells the pages already open in a browser about the web interface it serves. */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Reads the name of the entry file of the built interface, again when it is rebuilt; null without a build. */
export function uiEntry(webDir: string): () => string | null {
  const index = join(webDir, 'index.html');
  let mtime = -1, entry: string | null = null, checked = 0;
  return () => {
    if (Date.now() - checked < 5_000) return entry;
    checked = Date.now();
    try {
      const m = statSync(index).mtimeMs;
      if (m !== mtime) { entry = /<script[^>]*\ssrc="\/assets\/([\w.-]+\.js)"/.exec(readFileSync(index, 'utf8'))?.[1] ?? null; mtime = m; }
    } catch { entry = null; mtime = -1; }
    return entry;
  };
}

/** Answer to a page of a former version asking for code that no longer exists: it reloads (every 10 s at most, never in a loop). */
export const STALE_PAGE_SCRIPT = `const k='navirack-stale-page',n=Date.now();let last=0;
try{last=Number(sessionStorage.getItem(k))||0;sessionStorage.setItem(k,String(n))}catch{}
if(n-last<10000)throw new Error('This page belongs to a former version of the panel');
location.reload();
await new Promise(()=>{});
`;
