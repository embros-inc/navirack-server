import { chromium } from 'playwright';
const B = 'http://localhost:3001';
const role = process.argv[2] ?? 'admin';
const email = process.argv[3] ?? 'admin@navirack.local', pw = process.argv[4] ?? 'admin-password-123';
const vw = process.argv[5] === 'mobile' ? { width: 390, height: 844 } : { width: 1400, height: 900 };
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: vw });
const issues = [];
let where = 'login';
page.on('pageerror', (e) => issues.push(`[${where}] JS ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' && !/status of (401|403|404|409|422)/.test(m.text())) issues.push(`[${where}] console ${m.text()}`); });
page.on('response', (r) => { if (r.status() >= 500) issues.push(`[${where}] HTTP ${r.status()} ${r.request().method()} ${r.url()}`); });
await page.goto(B + '/login');
await page.fill('#email', email); await page.fill('#pw', pw);
await page.click('button:has-text("Se connecter")');
await page.waitForTimeout(1500);
const routes = ['/', '/sites', '/services', '/mail', '/wordpress', '/security', '/security/sensitive-files', '/security/blocked', '/security/ssh', '/clients', '/plans', '/servers', '/backups', '/backups/settings', '/backups/destinations', '/backups/tests', '/backups/platform', '/announcements', '/integrations', '/catalog', '/settings', '/settings/email', '/settings/address', '/settings/applications', '/settings/compliance', '/themes', '/updates', '/modules', '/compliance', '/abuse', '/audit', '/profile', '/profile/appearance', '/profile/notifications', '/api-tokens', '/ai-access', '/ai-activity'];
const envs = await page.evaluate(async () => { const s = await (await fetch('/api/sites')).json(); const out = []; for (const x of (Array.isArray(s) ? s : [])) { const d = await (await fetch('/api/sites/' + x.id)).json(); for (const e of d.environments ?? []) out.push(e.id); out.push('site:' + x.id); } return out; });
for (const e of envs) {
  if (String(e).startsWith('site:')) { routes.push('/sites/' + String(e).slice(5)); continue; }
  for (const t of ['', '/deployments', '/settings', '/domains', '/variables', '/cron', '/mail', '/files', '/access', '/backups', '/security', '/journal', '/monitoring', '/build', '/database', '/services', '/web-rules', '/protection', '/activity', '/manage']) routes.push(`/environments/${e}${t}`);
}
const clients = await page.evaluate(async () => { const r = await fetch('/api/clients'); return r.ok ? (await r.json()).map((c) => c.id) : []; });
const servers = await page.evaluate(async () => { const r = await fetch('/api/servers'); const l = r.ok ? await r.json() : []; return Array.isArray(l) ? l.map((x) => x.id) : []; });
for (const s of servers) for (const t of ['', '/health', '/resources', '/database-managers', '/email', '/services', '/tasks', '/terminal']) routes.push(`/servers/${s}${t}`);
for (const c of clients) routes.push('/clients/' + c);
for (const r of routes) {
  where = r;
  await page.goto(B + r);
  await page.waitForTimeout(700);
  const text = await page.locator('body').innerText();
  if (/Erreur interne|undefined|NaN|\[object Object\]/.test(text)) issues.push(`[${r}] suspicious text: ${text.match(/.{0,40}(Erreur interne|undefined|NaN|\[object Object\]).{0,40}/)?.[0]}`);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  if (overflow) issues.push(`[${r}] horizontal overflow`);
  // An area stays short (apps/web/src/areas.tsx): ten subjects in the side menu, which never scrolls at this height, five tabs in the header.
  const area = await page.evaluate(() => {
    const nav = document.querySelector('aside nav'); if (!nav?.querySelector('a svg.lucide-arrow-left')) return null;
    const box = nav.parentElement;
    return { subjects: nav.querySelectorAll('a').length - 1, tabs: document.querySelectorAll('main .lg\\:sticky nav:not([aria-label="Fil d\'Ariane"]) a').length, scrolls: box.clientHeight > 0 && box.scrollHeight > box.clientHeight + 1 };
  });
  if (area && (area.subjects > 10 || area.tabs > 5 || area.scrolls)) issues.push(`[${r}] menu of the area too long: ${JSON.stringify(area)}`);
  await page.screenshot({ path: `/home/claude/e2e/crawl-${role}-${r.replace(/\W+/g, '_')}.png` });
}
console.log(role, 'routes', routes.length);
console.log(issues.length ? issues.join('\n') : 'NO ISSUES');
await browser.close();
