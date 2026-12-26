// Addresses that carry a secret: /hooks/k/<secret>/…, /dbtools/<session>/…
const SECRET = /\/(hooks\/k|dbtools)\/[^/?#&]+/g;

/** An address as it may be written in the logs: its secrets hidden, however the address was encoded. */
export function loggedUrl(url: string): string {
  const masked = url.replace(SECRET, '/$1/***');
  let plain = masked;
  // Each pass undoes one level of encoding; a sequence that is not valid is left as it is.
  for (let i = 0; i < 3 && plain.includes('%'); i++) plain = plain.replace(/%([0-7][0-9a-f])/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const hidden = plain.replace(SECRET, '/$1/***');
  return hidden === plain ? masked : hidden.replace(/[\x00-\x20\x7f]/g, ' ');
}
