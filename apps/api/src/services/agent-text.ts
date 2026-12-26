/** What the agent answers, worded for the person: its messages are in English, the catalogue holds the others. */
import { HttpError } from '../lib/core.js';
import { t } from '../lib/i18n.js';

/** Messages that carry a value: how the agent writes them, and the text of the catalogue. */
const WITH_VALUES: [RegExp, (...v: string[]) => string][] = [
  [/^the WordPress of this archive is in the folder "(.*)", with the pages of another site around it/, (name) => t('the WordPress of this archive is in the folder “{name}”, with the pages of another site around it: make an archive of one site at a time', { name })],
  [/^this archive holds several WordPress sites \("(.*)", "(.*)"\)/, (a, b) => t('this archive holds several WordPress sites (“{a}”, “{b}”): make an archive of one site at a time', { a, b })],
  [/^not enough free disk: (\d+) MB needed, (\d+) MB free/, (needed, free) => t('not enough free disk on the server: {needed} MB needed, {free} MB free (the site was not touched)', { needed, free })],
  [/^database import: (?:agent : )?([^]*)$/, (detail) => t('the database could not be loaded: {detail}', { detail: agentText(detail) })],
  [/\bERROR \d+(?: \(\w+\))? at line (\d+): ([^\n]+)\s*$/, (line, detail) => t('the file has an error at line {line}: {detail}', { line, detail })],
  [/^address replacement: ([^]*)$/, (detail) => t('the addresses could not be replaced: {detail}', { detail: agentText(detail) })],
  [/^the database file is damaged or incomplete: /, () => t('the database file is damaged or incomplete: export it again')],
  [/^\w[\w-]*: time limit exceeded/, () => t('it took too long and was stopped')],
];

export function agentText(message: string): string {
  const raw = message.replace(/^agent : /, '');
  for (const [re, text] of WITH_VALUES) {
    const m = re.exec(raw);
    if (m) return text(...m.slice(1));
  }
  const known = t(raw);
  return known === raw ? message : known;
}

/** The answer for a file being sent: what cannot get better by itself must not be tried again by the browser. */
export function uploadError(e: unknown, unreachable = 422): HttpError {
  const raw = (e as Error).message ?? String(e);
  if (/no longer on the server/.test(raw)) return new HttpError(404, agentText(raw));
  if (/not enough free disk|no space left/i.test(raw)) return new HttpError(507, t('not enough free disk on the server for this file'));
  return new HttpError(/^agent : /.test(raw) ? 422 : unreachable, agentText(raw));
}
