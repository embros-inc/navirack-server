import { describe, expect, it } from 'vitest';
import { renderMailHtml } from './services/mail-html.js';

const brand = { product_name: 'Navirack', logo: null, primary_color: null, support_email: 'aide@exemple.ci', support_url: null, owner: 'default' as const };

describe('HTML mails', () => {
  it('derives the HTML from the text: paragraphs, links, footer, escaping', () => {
    const html = renderMailHtml('Échec <b>', 'Bonjour,\n\nLe site a & b.\nJournal : https://p.test/x\n\nhttps://p.test/lien\n—\nNavirack · aide@exemple.ci\n', brand, 'https://panel.test/');
    expect(html).toContain('<img src="https://panel.test/brand/navirack-logo-mail.png"');
    expect(html).toContain('Échec &lt;b&gt;');
    expect(html).toContain('a &amp; b.');
    expect(html).toContain('<a href="https://p.test/x"');
    expect(html).toContain('Ouvrir le lien');
    expect(html).toContain('Navirack · aide@exemple.ci');
    expect(html).not.toContain('<b>');
  });

  it('shows one-time codes large, and uses the white label colour and name', () => {
    const html = renderMailHtml('Code', 'Bonjour,\n\nVotre code de connexion : 123456\n', { ...brand, product_name: 'Akwaba Cloud', primary_color: '#0f5132', owner: 'reseller' }, 'https://panel.test');
    expect(html).toMatch(/font-size:28px[^>]*>123456</);
    expect(html).toContain('background:#0f5132');
    expect(html).toContain('Akwaba Cloud');
    expect(html).not.toContain('navirack-logo-mail');
  });
});
