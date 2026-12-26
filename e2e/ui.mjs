import { chromium } from 'playwright';
const B = 'http://localhost:3001';
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
// Environment sections by address: the tabs fold into « Plus » on narrow screens and sub-tabs moved over time.
const envTab = (tab) => page.goto(page.url().replace(/(\/environments\/\d+).*$/, `$1/${tab}`));
const shot = (n) => page.screenshot({ path: `/home/claude/e2e/${n}.png`, fullPage: false });

await page.goto(B + '/');
await page.fill('#email', 'admin@navirack.local'); await page.fill('#pw', 'admin-password-123');
await page.click('button:has-text("Se connecter")');
await page.waitForSelector('text=Bonjour');
await shot('01-dashboard');

// create client
await page.goto(B + '/clients');
await page.click('button:has-text("Nouveau client")');
const modal = page.locator('form').last();
await modal.locator('input').nth(0).fill('Boulangerie Kouadio');
await modal.locator('select').selectOption({ label: /Pro/ }).catch(async () => { const opts = await modal.locator('select option').allTextContents(); await modal.locator('select').selectOption({ index: 2 }); });
await modal.locator('input').nth(1).fill('Awa Kouadio');
await modal.locator('input').nth(2).fill('awa@kouadio.ci');
await modal.locator('button:has-text("Créer")').click();
await page.waitForSelector('text=affiché une seule fois');
await shot('02-client-created');

// create site
await page.goto(B + '/sites');
await page.click('button:has-text("Nouveau site")');
const f = page.locator('form').last();
await f.locator('button:has-text("PHP")').first().click();
await page.selectOption('#site-client', { label: 'Boulangerie Kouadio' });
await page.fill('#site-name', 'Site vitrine');
await page.waitForTimeout(200);
await shot('03-new-site');
await f.locator('button:has-text("Créer et déployer")').click();
await page.waitForSelector('text=Journal de déploiement');
await page.waitForTimeout(1500);
await shot('04-deploying-live');
await page.waitForSelector('text=Déploiement #1 en ligne', { timeout: 30000 });
await shot('05-deployed');

// settings
await page.click('nav a[href$="/settings"][href^="/environments/"] >> visible=true');
await page.waitForSelector('text=Mémoire maximale par script');
await shot('06-settings');
const mem = page.locator('label:has-text("Mémoire maximale par script")').locator('xpath=..').locator('input');
await mem.fill('2G');
await page.click('button:has-text("Enregistrer et appliquer")');
await page.waitForSelector('text=maximum');
await shot('07-settings-error');
await mem.fill('512M');
await page.click('button:has-text("Enregistrer et appliquer")');
await page.waitForSelector('text=Révision 2');
await shot('08-settings-saved');

// access
await page.click('aside nav a:has-text("Fichiers")');
await page.click('nav a:has-text("Comptes SFTP / SSH") >> visible=true');
await page.click('button:has-text("Nouveau compte")');
const af = page.locator('form').last();
await af.locator('select').first().selectOption('ssh');
await af.locator('select').nth(2).selectOption('password');   // password account (generated key is covered in flows)
await af.locator('button:has-text("Créer")').click();
await page.waitForSelector('text=affiché une seule fois');
await shot('09-access');

// activity of the panel, on its own page
await envTab('activity');
await page.waitForSelector('text=Configuration modifiée');
await shot('10-journal');
await page.goto(B + '/catalog');
await page.waitForSelector('text=Catalogue des runtimes');
await shot('11-catalog');
await page.goto(B + '/sites'); await page.click('text=Site vitrine'); await page.click('text=production');
await envTab('security');
await page.click('button:has-text("Analyser maintenant")');
await page.waitForTimeout(1500);
await shot('12-env-security');
await page.goto(B + '/compliance');
await page.waitForSelector('text=Double authentification du personnel');
await shot('13-compliance');
await page.goto(B + '/security');
await page.waitForSelector('text=Aucune alerte ouverte');
await shot('14-security');
// --- file manager
await page.goto(B + '/sites'); await page.click('text=Site vitrine'); await page.click('text=production');
await envTab('files');
// The simulated server resets the site's files when a deployment ends: start once the one in progress is over.
await page.waitForSelector('text=Déploiement…', { state: 'detached', timeout: 90000 }).catch(() => {});
await page.waitForSelector('text=wp-config.php');
await page.click('button:has-text("wp-content")');
await page.click('button:has-text("themes")'); await page.click('button:text-is("vitrine") >> visible=true');
await page.click('button:has-text("style.css")');
await page.waitForSelector('textarea');
await page.click('textarea'); await page.keyboard.press('Control+End'); await page.keyboard.type('h1 { color: teal; }');
await page.waitForSelector('text=● modifié');
await shot('16-editor');
await page.keyboard.press('Control+s');
await page.waitForSelector('text=Fichier enregistré');
await page.click('button:has-text("Fermer")');
await page.click('nav >> button:has-text("racine")');
await page.waitForSelector('text=wp-config.php');
// The simulated server resets the site's files whenever a deployment ends: on such a reset, try again (3 times at most).
for (let attempt = 1; ; attempt++) {
  try {
    await page.goto(page.url().replace(/(\/environments\/\d+).*$/, '$1/files')); await page.waitForSelector('text=wp-config.php');
    await page.keyboard.press('Escape');
    if (!(await page.locator('main button:text-is("docs")').count())) { await page.click('button:has-text("Nouveau dossier")'); await page.fill('.fixed input.input', 'docs'); await page.click('button:has-text("Valider")'); }
    await page.click('main button:text-is("docs")', { timeout: 5000 });
    await page.setInputFiles('input[type=file]', { name: 'tarifs.txt', mimeType: 'text/plain', buffer: Buffer.from('Tarifs 2027') });
    const href = await page.locator('tr:has-text("tarifs.txt") >> a:has-text("Télécharger")').getAttribute('href', { timeout: 5000 });
    const got = await page.request.get(B + href);
    if (got.status() !== 200 || !/attachment/.test(got.headers()['content-disposition'] ?? '') || (await got.text()) !== 'Tarifs 2027') throw new Error(`download ${got.status()} ${got.headers()['content-disposition']}`);
    console.log('download', got.headers()['content-disposition']);
    break;
  } catch (e) { if (attempt >= 3) throw e; await page.waitForTimeout(3000); }
}
await shot('17-files');
await page.goto(B + '/signaler');
await page.waitForSelector('text=Signaler un contenu illicite');
await page.fill('input[type=url]', 'https://exemple.ci/page');
await page.fill('textarea', 'Cette page imite le site de ma banque et demande mes identifiants.');
await page.click('button:has-text("Envoyer")');
await page.waitForSelector('text=SIG-');
await shot('15-abuse-public');
console.log('URL', page.url());
console.log('ERRORS', JSON.stringify(errors));
await browser.close();
