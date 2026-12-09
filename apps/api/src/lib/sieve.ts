/**
 * Panel-managed Sieve script of a mailbox: autoresponder, simple filters and per-mailbox antispam rules.
 * Every user value goes into a quoted string through `q()` and is validated first; no user value ever
 * reaches the script outside a string, and the "variables" extension is never required (so "${...}" in a
 * user value is plain text).
 */
import { z } from 'zod';
import { t } from './i18n.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const DOMAIN = /^@?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// Printable text: control characters other than tab/newline are removed.
const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
const text = (max: number) => z.string().max(max).transform(clean);

export const autoresponderSchema = z.object({
  enabled: z.boolean(),
  subject: text(250).default(''),
  body: text(2000).default(''),
  start_date: z.string().regex(DATE).nullable().default(null),
  end_date: z.string().regex(DATE).nullable().default(null),
}).refine((a) => !a.enabled || a.body.trim().length > 0, { message: t('The autoresponder message is empty'), path: ['body'] })
  .refine((a) => !a.start_date || !a.end_date || a.start_date <= a.end_date, { message: t('The end date is before the start date'), path: ['end_date'] });
export type Autoresponder = z.infer<typeof autoresponderSchema>;

const FOLDER = z.string().trim().min(1).max(120).transform(clean).refine((s) => !/[*%]/.test(s) && !s.startsWith('/') && !s.includes('..'), t('Invalid folder name'));
export const filterSchema = z.object({
  field: z.enum(['from', 'subject']),
  contains: z.string().trim().min(1).max(200).transform(clean),
  action: z.enum(['move', 'discard', 'forward']),
  folder: FOLDER.optional(),
  forward_to: z.string().trim().toLowerCase().regex(ADDRESS, t('Invalid forwarding address')).optional(),
}).refine((f) => f.action !== 'move' || !!f.folder, { message: 'Dossier requis', path: ['folder'] })
  .refine((f) => f.action !== 'forward' || !!f.forward_to, { message: t('Forwarding address required'), path: ['forward_to'] });
export const filtersSchema = z.array(filterSchema).max(50);
export type MailFilter = z.infer<typeof filterSchema>;

const senderEntry = z.string().trim().toLowerCase().refine((s) => ADDRESS.test(s) || DOMAIN.test(s), t('Invalid address or domain'));
export const antispamSchema = z.object({
  /** Score from which a message goes to Junk; null = the server's own threshold. */
  threshold: z.number().int().min(1).max(50).nullable().default(null),
  allow: z.array(senderEntry).max(200).default([]),
  deny: z.array(senderEntry).max(200).default([]),
  deny_action: z.enum(['junk', 'discard']).default('junk'),
});
export type Antispam = z.infer<typeof antispamSchema>;

export interface SieveInput { autoresponder?: Autoresponder | null; filters?: MailFilter[] | null; antispam?: Antispam | null }

/** Sieve quoted string (RFC 5228 §2.4.2): backslash and double quote escaped, nothing else interpreted. */
export function q(s: string): string { return `"${clean(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`; }
const list = (xs: string[]) => `[${xs.map(q).join(', ')}]`;

/**
 * [P-1] Spam score header: Stalwart is expected to add "X-Spam-Status: Yes|No, score=<n>". The per-mailbox
 * threshold matches integer score prefixes with :matches (no "variables" extension needed); the exact header
 * name and format must be checked on the deployed version, and that an explicit fileinto "INBOX" in the user
 * script takes precedence over the server's Junk decision.
 */
export function scorePatterns(threshold: number): string[] {
  const out: string[] = [];
  for (let n = threshold; n <= 99; n++) out.push(`*score=${n}.*`, `*score=${n},*`, `*score=${n}`);
  out.push('*score=1??*');
  return out;
}

/** The script, or null when nothing is configured (the panel script is then removed). */
export function buildSieve(input: SieveInput, today?: string): string | null {
  const ar = input.autoresponder?.enabled ? input.autoresponder : null;
  const filters = input.filters ?? [];
  const sp = input.antispam;
  const spamActive = !!sp && (sp.threshold !== null || sp.allow.length > 0 || sp.deny.length > 0);
  if (!ar && !filters.length && !spamActive) return null;
  const req = new Set<string>(['fileinto']);
  const body: string[] = [];
  const senders = (xs: string[]) => {
    const addr = xs.filter((x) => x.includes('@') && !x.startsWith('@'));
    const doms = xs.filter((x) => !x.includes('@') || x.startsWith('@')).map((x) => x.replace(/^@/, ''));
    const tests = [];
    if (addr.length) tests.push(`address :all :is "from" ${list(addr)}`);
    if (doms.length) tests.push(`address :domain :is "from" ${list(doms)}`);
    return tests.length === 1 ? tests[0] : `anyof(${tests.join(', ')})`;
  };
  if (sp && spamActive) {
    if (sp.deny.length) {
      body.push(`if ${senders(sp.deny)} {`, sp.deny_action === 'discard' ? '  discard;' : '  fileinto "Junk";', '  stop;', '}');
    }
    const allowTest = sp.allow.length ? senders(sp.allow) : null;
    if (sp.threshold !== null) {
      const high = `header :matches "X-Spam-Status" ${list(scorePatterns(sp.threshold))}`;
      body.push(`if ${allowTest ? `allof(not ${allowTest}, ${high})` : high} {`, '  fileinto "Junk";', '  stop;', '}');
    }
  }
  if (ar) {
    req.add('vacation');
    const conds = ['not header :matches "X-Spam-Status" "Yes*"'];
    if (ar.start_date || ar.end_date) { req.add('date'); req.add('relational'); }
    if (ar.start_date) conds.push(`currentdate :value "ge" "date" ${q(ar.start_date)}`);
    if (ar.end_date) conds.push(`currentdate :value "le" "date" ${q(ar.end_date)}`);
    const subject = ar.subject.trim() ? ` :subject ${q(ar.subject)}` : '';
    body.push(`if allof(${conds.join(', ')}) {`, `  vacation :days 1${subject} ${q(ar.body)};`, '}');
  }
  for (const f of filters) {
    const test = f.field === 'from' ? `header :contains "from" ${q(f.contains)}` : `header :contains "subject" ${q(f.contains)}`;
    let action: string;
    if (f.action === 'move') { req.add('mailbox'); action = `  fileinto :create ${q(f.folder!)};`; }
    else if (f.action === 'discard') action = '  discard;';
    else { req.add('copy'); action = `  redirect :copy ${q(f.forward_to!)};`; }
    body.push(`if ${test} {`, action, '  stop;', '}');
  }
  if (sp && spamActive && (sp.allow.length || sp.threshold !== null)) {
    // Below the mailbox's own threshold (or from an allowed sender): kept in the inbox.
    const tests = [];
    if (sp.allow.length) tests.push(senders(sp.allow));
    if (sp.threshold !== null) tests.push('header :matches "X-Spam-Status" "Yes*"');
    body.push(`if ${tests.length === 1 ? tests[0] : `anyof(${tests.join(', ')})`} {`, '  fileinto "INBOX";', '  stop;', '}');
  }
  return [`# Managed by the hosting panel${today ? ` (${today})` : ''}: changes made elsewhere are overwritten.`,
    `require ${list([...req].sort())};`, ...body, ''].join('\n');
}
