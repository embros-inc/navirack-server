import type { Branding } from './branding.js';
import { t } from '../lib/i18n.js';

/**
 * HTML version of the platform mails, in the Navirack charter (or in the recipient's white label).
 * The plain text stays the reference: templates write text only, and this layout derives the HTML from it, so
 * every mail is sent as text + HTML and reads the same in both. Table layout and inline styles only: mail
 * clients ignore style sheets and web fonts, hence the system fallbacks after Gantari.
 */
const C = {
  bg: '#F6F7FB', surface: '#FFFFFF', line: '#DADDEB', ink: '#1A1D45', muted: '#565C7D',
  shell: '#252C6B', shellInk: '#FFFFFF', accentText: '#94540A',
};
const FONT = "Gantari, 'Segoe UI', Helvetica, Arial, sans-serif";
const DISPLAY = "'Bai Jamjuree', Gantari, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "'Azeret Mono', Consolas, 'Courier New', monospace";

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Links in a line of text (escaped), styled as readable saffron (accent-text). */
function inline(line: string): string {
  return esc(line).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)»]/g, (u) => `<a href="${u}" style="color:${C.accentText};text-decoration:underline;word-break:break-all">${u}</a>`);
}

/** WCAG luminance of #rrggbb, used to pick the header text colour on a white-label colour. */
function lum(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function renderMailHtml(subject: string, text: string, brand: Branding, publicUrl?: string): string {
  // The footer added by mailFooter() starts with a line holding a single dash.
  const cut = text.lastIndexOf('\n—\n');
  const body = cut >= 0 ? text.slice(0, cut) : text;
  const footer = cut >= 0 ? text.slice(cut + 3).trim() : '';

  const blocks = body.trim().split(/\n{2,}/).map((p) => {
    const lines = p.split('\n');
    // A line that is only a link becomes a button (invitation, deployment log, alert details), the address under it.
    const button = (raw: string) => {
      const u = esc(raw.trim());
      return `<a href="${u}" style="display:inline-block;margin-top:8px;background:${brand.primary_color ?? '#F4A300'};color:${brand.primary_color && lum(brand.primary_color) < 0.18 ? '#FFFFFF' : C.ink};font-weight:600;text-decoration:none;padding:10px 18px;border-radius:10px">${esc(t('Open the link'))}</a><br><span style="font-size:13px;color:${C.muted};word-break:break-all">${u}</span>`;
    };
    const html = lines.map((l) => {
      if (/^https?:\/\/\S+$/.test(l.trim())) return button(l);
      // One-time code: shown large and in monospace so it can be read and typed without error.
      const code = /^(.*:\s*)(\d{6})$/.exec(l);
      if (code) return `${inline(code[1])}<br><span style="display:inline-block;margin-top:8px;font-family:${MONO};font-size:28px;letter-spacing:6px;color:${C.ink};background:${C.bg};border:1px solid ${C.line};border-radius:10px;padding:8px 14px">${code[2]}</span>`;
      return inline(l);
    }).join('<br>');
    return `<p style="margin:0 0 16px">${html}</p>`;
  }).join('\n');

  const custom = brand.owner !== 'default';
  const band = custom && brand.primary_color && /^#[0-9a-f]{6}$/i.test(brand.primary_color) ? brand.primary_color : C.shell;
  const bandInk = band === C.shell || lum(band) < 0.18 ? '#FFFFFF' : C.ink;
  const base = publicUrl?.replace(/\/+$/, '');
  const logo = !custom && base
    ? `<img src="${esc(base)}/brand/navirack-logo-mail.png" width="135" height="32" alt="${esc(brand.product_name)}" style="display:block;border:0;height:32px;width:135px">`
    : custom && brand.logo && /^https:\/\//.test(brand.logo)
      ? `<img src="${esc(brand.logo)}" height="32" alt="${esc(brand.product_name)}" style="display:block;border:0;height:32px;width:auto;max-width:200px">`
      : `<span style="font-family:${DISPLAY};font-size:20px;font-weight:600;color:${bandInk};letter-spacing:-0.01em">${esc(brand.product_name)}</span>`;

  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${C.bg}">
<div style="display:none;max-height:0;overflow:hidden">${esc(body.trim().split('\n').find((l) => l && !/^Bonjour/.test(l)) ?? '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg}"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${C.surface};border:1px solid ${C.line};border-radius:14px;border-collapse:separate;overflow:hidden">
<tr><td style="background:${band};padding:20px 28px;border-radius:13px 13px 0 0">${logo}</td></tr>
<tr><td style="padding:28px 28px 12px;font-family:${FONT};font-size:16px;line-height:24px;color:${C.ink}">
<h1 style="margin:0 0 20px;font-family:${DISPLAY};font-size:22px;line-height:28px;font-weight:600;color:${C.ink};letter-spacing:-0.01em">${esc(subject)}</h1>
${blocks}
</td></tr>
${footer ? `<tr><td style="padding:16px 28px 24px;border-top:1px solid ${C.line};font-family:${FONT};font-size:13px;line-height:20px;color:${C.muted}">${inline(footer)}</td></tr>` : ''}
</table>
</td></tr></table>
</body></html>`;
}
