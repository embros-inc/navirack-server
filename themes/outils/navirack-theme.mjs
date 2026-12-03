// Généré par outils/construire.mjs depuis le validateur du panneau Navirack. Ne pas modifier à la main.

// apps/api/src/services/themes.ts
var TOKENS = [
  "bg",
  "surface",
  "line",
  "ink",
  "ink-muted",
  "shell",
  "shell-ink",
  "shell-muted",
  "accent",
  "accent-ink",
  "accent-text",
  "ok",
  "warn",
  "err",
  "info"
];
var NAVIRACK = {
  light: {
    bg: "#F6F7FB",
    surface: "#FFFFFF",
    line: "#DADDEB",
    ink: "#1A1D45",
    "ink-muted": "#565C7D",
    shell: "#252C6B",
    "shell-ink": "#FFFFFF",
    "shell-muted": "#B9BEE6",
    accent: "#F4A300",
    "accent-ink": "#1A1D45",
    "accent-text": "#94540A",
    ok: "#087C66",
    warn: "#796006",
    err: "#832543",
    info: "#0A46A2"
  },
  dark: {
    bg: "#12153A",
    surface: "#1B2050",
    line: "#2E3570",
    ink: "#EEF0FA",
    "ink-muted": "#A9AED6",
    shell: "#0C0F2B",
    "shell-ink": "#EEF0FA",
    "shell-muted": "#A9AED6",
    accent: "#F4A300",
    "accent-ink": "#12153A",
    "accent-text": "#FFC04D",
    ok: "#6BCCB4",
    warn: "#E2D37B",
    err: "#E3766F",
    info: "#54A2CD"
  }
};
var FORMAT_VERSION = 1;
var MAX_THEME_BYTES = 16 * 1024;
var HEX = /^#[0-9a-fA-F]{6}$/;
var toLin = (c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
var toGam = (c) => c <= 31308e-7 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
var rgb = (hex2) => [1, 3, 5].map((i) => parseInt(hex2.slice(i, i + 2), 16) / 255);
var hex = (c) => "#" + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
function oklab([r, g, b]) {
  const [R, G, B] = [toLin(r), toLin(g), toLin(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [toGam(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), toGam(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), toGam(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}
function mix(a, p, b) {
  const [x, y] = [oklab(rgb(a)), oklab(rgb(b))];
  const t = p / 100;
  return hex(fromOklab([x[0] * t + y[0] * (1 - t), x[1] * t + y[1] * (1 - t), x[2] * t + y[2] * (1 - t)]));
}
function luminance(h) {
  const [r, g, b] = rgb(h).map(toLin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}
function pairs(p) {
  const out = [
    ["ink", p.ink, "bg", p.bg],
    ["ink", p.ink, "surface", p.surface],
    ["ink-muted", p["ink-muted"], "bg", p.bg],
    ["ink-muted", p["ink-muted"], "surface", p.surface],
    ["ink-muted", p["ink-muted"], "neutre 100", mix(p.line, 45, p.bg)],
    ["shell-ink", p["shell-ink"], "shell", p.shell],
    ["shell-muted", p["shell-muted"], "shell", p.shell],
    ["accent-ink", p["accent-ink"], "accent", p.accent],
    ["accent-text", p["accent-text"], "bg", p.bg],
    ["accent-text", p["accent-text"], "surface", p.surface],
    ["accent-text", p["accent-text"], "accent 50", mix(p.accent, 10, p.surface)],
    ["surface", p.surface, "err", p.err]
    // « Supprimer » : texte de surface sur un fond d'erreur plein
  ];
  for (const s of ["ok", "warn", "err", "info"]) {
    out.push([s, p[s], "surface", p.surface], [s, p[s], "bg", p.bg], [s, p[s], `${s} 50`, mix(p[s], 8, p.surface)]);
    out.push([`${s} 800`, mix(p[s], 78, p.ink), `${s} 100`, mix(p[s], 15, p.surface)]);
  }
  return out;
}
var MIN_TEXT_CONTRAST = 4.5;
function checkPalette(p, mode) {
  const errors = [];
  for (const [fn, fg, bn, bgc] of pairs(p)) {
    const c = contrast(fg, bgc);
    if (c < MIN_TEXT_CONTRAST) errors.push(`${mode} : \xAB ${fn} \xBB sur \xAB ${bn} \xBB n'atteint que ${c.toFixed(2)}:1 (minimum ${MIN_TEXT_CONTRAST}:1).`);
  }
  return errors;
}
var META = { $schema: 300, name: 60, author: 80, version: 20, description: 280 };
var slugify = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
function validateTheme(input) {
  const errors = [];
  const warnings = [];
  let data = input;
  if (typeof input === "string") {
    if (Buffer.byteLength(input) > MAX_THEME_BYTES) return { ok: false, errors: [`Le fichier d\xE9passe ${MAX_THEME_BYTES / 1024} Ko.`] };
    try {
      data = JSON.parse(input);
    } catch {
      return { ok: false, errors: ["Le fichier n'est pas du JSON valide."] };
    }
  } else if (Buffer.byteLength(JSON.stringify(input ?? null)) > MAX_THEME_BYTES) {
    return { ok: false, errors: [`Le fichier d\xE9passe ${MAX_THEME_BYTES / 1024} Ko.`] };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, errors: ["Un th\xE8me est un objet JSON."] };
  if (data.navirack !== FORMAT_VERSION) errors.push(`\xAB navirack \xBB doit valoir ${FORMAT_VERSION} (version du format).`);
  if (typeof data.name !== "string" || !data.name.trim()) errors.push("\xAB name \xBB est obligatoire.");
  else if (!slugify(data.name)) errors.push("\xAB name \xBB doit contenir au moins une lettre ou un chiffre.");
  for (const [k, max] of Object.entries(META)) {
    if (data[k] === void 0) continue;
    if (typeof data[k] !== "string") errors.push(`\xAB ${k} \xBB doit \xEAtre un texte.`);
    else if (data[k].length > max) errors.push(`\xAB ${k} \xBB d\xE9passe ${max} caract\xE8res.`);
  }
  for (const k of Object.keys(data)) if (!(k in META) && !["navirack", "light", "dark"].includes(k)) errors.push(`Cl\xE9 inconnue : \xAB ${k} \xBB.`);
  if (data.light === void 0 && data.dark === void 0) errors.push("Le th\xE8me doit d\xE9finir \xAB light \xBB, \xAB dark \xBB, ou les deux.");
  const palettes = {};
  for (const mode of ["light", "dark"]) {
    const given = data[mode];
    if (given === void 0) {
      palettes[mode] = { ...NAVIRACK[mode] };
      continue;
    }
    if (!given || typeof given !== "object" || Array.isArray(given)) {
      errors.push(`\xAB ${mode} \xBB doit \xEAtre un objet de couleurs.`);
      continue;
    }
    for (const [k, v] of Object.entries(given)) {
      if (!TOKENS.includes(k)) errors.push(`${mode} : jeton inconnu \xAB ${k} \xBB. Jetons possibles : ${TOKENS.join(", ")}.`);
      else if (typeof v !== "string" || !HEX.test(v)) errors.push(`${mode} : \xAB ${k} \xBB doit \xEAtre une couleur #rrggbb (re\xE7u ${JSON.stringify(v)}).`);
    }
    palettes[mode] = { ...NAVIRACK[mode], ...Object.fromEntries(Object.entries(given).filter(([k, v]) => TOKENS.includes(k) && typeof v === "string" && HEX.test(v)).map(([k, v]) => [k, v.toUpperCase()])) };
  }
  if (errors.length) return { ok: false, errors };
  for (const mode of ["light", "dark"]) errors.push(...checkPalette(palettes[mode], mode));
  if (errors.length) return { ok: false, errors };
  if (data.light === void 0) warnings.push("Pas de mode clair : le mode clair Navirack sera utilis\xE9.");
  if (data.dark === void 0) warnings.push("Pas de mode sombre : le mode sombre Navirack sera utilis\xE9.");
  if (luminance(palettes.dark.bg) > luminance(palettes.dark.ink)) warnings.push("Le mode sombre a un fond plus clair que son texte.");
  if (luminance(palettes.light.bg) < luminance(palettes.light.ink)) warnings.push("Le mode clair a un fond plus sombre que son texte.");
  const trim = (v) => typeof v === "string" && v.trim() ? v.trim() : null;
  return {
    ok: true,
    warnings,
    theme: { slug: slugify(data.name), name: data.name.trim(), author: trim(data.author), version: trim(data.version), description: trim(data.description), source: data, palettes }
  };
}
var NAVIRACK_THEME_FILE = { navirack: FORMAT_VERSION, name: "Navirack", author: "Navirack", version: "1.0.0", description: "Wax de Treichville : coton, indigo et safran.", light: NAVIRACK.light, dark: NAVIRACK.dark };
export {
  FORMAT_VERSION,
  MAX_THEME_BYTES,
  MIN_TEXT_CONTRAST,
  NAVIRACK,
  NAVIRACK_THEME_FILE,
  TOKENS,
  checkPalette,
  contrast,
  luminance,
  mix,
  slugify,
  validateTheme
};
