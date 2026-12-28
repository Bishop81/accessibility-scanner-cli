#!/usr/bin/env node
// accessibility-scanner-cli — run axe-core against URLs from the terminal / CI.
// Exits non-zero when violations at/above the --fail-on threshold are found, or when
// a page could not be scanned at all, so it works as a CI gate. Uses playwright-core +
// your system Chrome (no bundled browser download). By accessibilityscanner.app.

import { chromium } from 'playwright-core';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve('axe-core'), 'utf8');

// Ceiling on the settle pass below.
const SETTLE_MAX_MS = 12000;
// Ceiling on the checks themselves.
const CHECKS_MAX_MS = 90000;

// ─── Page settle (runs in page context) ───
// Scrolls the document so lazy-loaded content actually renders, then returns to
// the top and waits for images, fonts and entrance transitions to finish.
//
// Without this we scan whatever happened to be above the fold. That understates
// a page badly: on a Squarespace site we measured 3 contrast violations before
// this and 12 after, identical colours, the other 9 simply had not rendered.
// It also manufactures noise, since off-canvas elements come back from axe as
// "outsideViewport" with no reading at all.
//
// Kept byte-identical across scripts/scan.mjs, the CLI, the MCP server and the
// extension. Four surfaces that see different amounts of a page report different
// results for it, which is the bug this fixes. If you edit one, edit all four.
async function settlePage(options) {
  const { stepRatio = 0.75, pauseMs = 150, maxMs = 12000, settleMs = 1200 } = options || {};
  const started = Date.now();
  const doc = document.documentElement;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fullHeight = () => Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
  // maxMs bounds this whole function, not just the scroll walk, so the caller
  // can size its process timeout against one number.
  const left = () => maxMs - (Date.now() - started);
  const waitUpTo = (promise, ms) => Promise.race([promise, sleep(Math.max(0, ms))]);

  // CSS smooth scrolling makes scrollTo asynchronous, so steps would overlap and
  // observers would fire unpredictably. Forced off for the walk, restored after.
  const priorBehavior = doc.style.scrollBehavior;
  doc.style.scrollBehavior = 'auto';

  try {
    const step = Math.max(200, Math.round(window.innerHeight * stepRatio));
    // Reserve room for the tail phases so a very long page can't consume the
    // entire budget scrolling and leave nothing to render in.
    const walkBudget = maxMs - settleMs - 1500;

    // scrollHeight grows as content loads, so re-read it on every pass rather
    // than computing the stop point once up front.
    for (let y = 0, guard = 0; guard < 400; guard++) {
      if (Date.now() - started > walkBudget || y >= fullHeight()) {
        break;
      }
      window.scrollTo(0, y);
      await sleep(pauseMs);
      y += step;
    }

    // Footers usually carry the last lazy batch, and they are where contact
    // details and legal links live, so they are worth an explicit stop.
    window.scrollTo(0, fullHeight());
    await sleep(pauseMs * 2);
    window.scrollTo(0, 0);
    await sleep(pauseMs);

    // Images that only just entered the DOM still have to decode before their
    // dimensions and colours can be measured.
    const pending = Array.from(document.images).filter((img) => !img.complete);
    if (pending.length && left() > settleMs) {
      await waitUpTo(
        Promise.all(pending.map((img) => new Promise((resolve) => {
          img.addEventListener('load', resolve, { once: true });
          img.addEventListener('error', resolve, { once: true });
        }))),
        Math.min(3000, left() - settleMs),
      );
    }

    if (document.fonts && document.fonts.ready && left() > settleMs) {
      await waitUpTo(document.fonts.ready, Math.min(2000, left() - settleMs));
    }

    // Entrance transitions must finish, or text gets measured mid-fade at an
    // opacity that is not what a user ever sees.
    await sleep(settleMs);
  } finally {
    doc.style.scrollBehavior = priorBehavior;
  }
}

const EXIT = { passed: 0, violations: 1, usage: 2, notScanned: 3 };

const isOn = (value) => /^(1|true)$/i.test(value || '');

const SEVERITY = ['minor', 'moderate', 'serious', 'critical'];
const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', yellow: '\x1b[33m', blue: '\x1b[34m', gray: '\x1b[90m',
  green: '\x1b[32m', magenta: '\x1b[35m',
};
const impactColor = { critical: C.red, serious: C.yellow, moderate: C.blue, minor: C.gray };

function parseArgs(argv) {
  const opts = { urls: [], failOn: 'serious', json: false, chromePath: process.env.CHROME_PATH || '', timeout: 30000, noSandbox: isOn(process.env.A11Y_NO_SANDBOX), allowHttpErrors: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fail-on') opts.failOn = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--chrome') opts.chromePath = argv[++i];
    else if (a === '--allow-http-errors') opts.allowHttpErrors = true;
    else if (a === '--no-sandbox') opts.noSandbox = true;
    else if (a === '--timeout') opts.timeout = parseInt(argv[++i], 10) * 1000;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('-')) { console.error(`Unknown option: ${a}`); process.exit(EXIT.usage); }
    else opts.urls.push(a);
  }
  return opts;
}

function help() {
  console.log(`
${C.bold}a11y-scan${C.reset} — WCAG accessibility checks for the command line / CI

${C.bold}Usage${C.reset}
  a11y-scan <url> [url...] [options]

${C.bold}Options${C.reset}
  --fail-on <level>   Exit non-zero if a violation at/above this level is found.
                      one of: minor | moderate | serious | critical | none   (default: serious)
  --json              Output machine-readable JSON instead of a report.
  --chrome <path>     Path to Chrome/Chromium (or set CHROME_PATH). Defaults to the 'chrome' channel.
  --timeout <secs>    Per-page navigation timeout (default: 30).
  --allow-http-errors Scan pages that answer with HTTP 400 or higher, such as your own 404 page.
                      Without it they count as not scanned.
  --no-sandbox        Run Chrome without its sandbox (or set A11Y_NO_SANDBOX=1). Only for root
                      or containers where the sandbox cannot start, and only for pages you trust.
  -h, --help          Show this help.

${C.bold}Exit codes${C.reset}
  0  every page was scanned and nothing reached the --fail-on level
  1  violations at or above the --fail-on level
  2  wrong options, or Chrome could not start
  3  at least one page did not load, answered with HTTP 400 or higher, or could not be tested (this applies with --fail-on none too)

${C.bold}Examples${C.reset}
  a11y-scan https://example.com
  a11y-scan https://example.com https://example.com/pricing --fail-on critical
  CHROME_PATH=/usr/bin/google-chrome a11y-scan https://example.com --json

  ${C.dim}Save history & monitor regressions at https://accessibilityscanner.app${C.reset}
`);
}

// A page whose policy turns scripts off (`Content-Security-Policy: sandbox`) also stops timers,
// so work inside it would never finish. Give up instead of hanging.
class StuckPage extends Error {}

function within(ms, work) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StuckPage(`the page did not finish the checks within ${ms / 1000} seconds. It may block scripts.`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function scanUrl(browserCtx, url, { timeout, allowHttpErrors }) {
  let page;
  try {
    page = await browserCtx.newPage();
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    const httpStatus = res ? res.status() : null;
    if (httpStatus >= 400 && !allowHttpErrors) {
      return { url, httpStatus, error: `the server answered with HTTP ${httpStatus}, so this is an error page and not the page you asked for. To scan it anyway, use --allow-http-errors.`, violations: [], incomplete: 0, passes: 0 };
    }
    try { await page.waitForLoadState('networkidle', { timeout: 8000 }); } catch { /* chatty page */ }
    // Force lazy content to render before axe runs, then let the requests it
    // triggered finish. Bounded, and never fatal: a page we cannot scroll is
    // still worth scanning.
    try {
      await within(SETTLE_MAX_MS + 18000, page.evaluate(settlePage, { maxMs: SETTLE_MAX_MS }));
      await page.waitForLoadState('networkidle', { timeout: 5000 });
    } catch (e) {
      if (e instanceof StuckPage) throw e;
      /* hostile or navigating page — scan the state we have */
    }
    // Not addScriptTag: a strict content security policy blocks that. Not bypassCSP either: it
    // would switch on styles and scripts the policy hides from real visitors.
    await page.evaluate(axeSource);
    const out = await within(CHECKS_MAX_MS, page.evaluate(async () => {
      const r = await window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
        resultTypes: ['violations', 'incomplete', 'passes'],
      });

      // Resolve the color-contrast results axe left "incomplete": gradients,
      // background images and translucent overlays. The resolver below is
      // byte-identical across all five scanners and guarded by
      // ScannerSurfaceParityTest — edit one, edit all five.
      try {
        await resolveColorContrast(r);
      } catch (e) { /* never let resolution break a scan */ }

      // Focus-state contrast: controls that pass at rest and fail once focused.
      // Runs AFTER axe and after the resolver, because it really focuses elements —
      // which scrolls and can fire page JS. It restores scroll and focus when done.
      try {
        await checkFocusContrast(r);
      } catch (e) { /* never let the focus pass break a scan */ }

// ─── Gradient sampling (runs in page context) ───
// Colour stops of a CSS gradient AND the colours the browser paints between them,
// shared by resolveColorContrast and checkFocusContrast so the two can never disagree
// about what a gradient means. Both call it as `gradientSampling(parseRgb)`, passing
// their own browser-backed colour parser.
//
// Two colours mixed in sRGB can pass through a darker middle: black text on
// linear-gradient(#ff0000, #00c800) measures 5.25:1 and 9.26:1 at the stops but 3.49:1
// about 37% along, and stop-only checking called that a pass. Light text is safe from
// this (luminance along an sRGB segment is convex, so its maximum is at a stop); dark
// text is not, because the minimum can fall between.
//
// Each segment is sampled the way the browser paints it, with premultiplied alpha:
//   - in the space the gradient names ("in srgb", "in srgb-linear", "in oklab");
//   - otherwise sRGB when every stop uses legacy syntax (hex, rgb(), hsl(), keywords),
//     and Oklab when any stop uses CSS Color 4 syntax, per CSS Images 4;
//   - hue spaces (hsl, hwb, lch, oklch) and anything else unmodelled return null, as
//     does a gradient with any stop that will not parse. Dropping a stop silently could
//     remove the very colour the text fails against. Callers treat null as unmeasurable:
//     the resolver leaves the finding as "needs review", the focus check reports nothing.
// A hard edge (two adjacent stops at the same position) paints nothing between them,
// so nothing is sampled there; sampling it would invent a colour and a false failure.
function gradientSampling(parseRgb) {
  // Commas outside parentheses only: a naive split tears
  // "radial-gradient(120% 80% at 50% -10%, color(srgb ...), ...)" at its first inner comma.
  const splitTop = (s) => {
    const out = [];
    let depth = 0, buf = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(buf); buf = ''; continue; }
      buf += ch;
    }
    if (buf.trim() !== '') out.push(buf);
    return out.map((x) => x.trim());
  };
  // Revisions 3-4 measured a gradient only at its colour stops, on the premise that
  // the worst case must sit at one. It need not.
  // Revisions 3 and 4 measured a gradient only at its colour stops, on the premise that
  // the worst case must sit at one. It need not. Two colours mixed in sRGB can pass
  // through a darker middle: black text on linear-gradient(#ff0000, #00c800) measures
  // 5.25:1 and 9.26:1 at the stops but 3.49:1 about 37% along, and was reported as a
  // pass. Light text is safe from this (luminance along an sRGB segment is convex, so
  // its maximum is at a stop); dark text is not, because the minimum can fall between.
  //
  // So each segment is sampled the way the browser paints it, with premultiplied alpha:
  //   - in the space the gradient names ("in srgb", "in srgb-linear", "in oklab");
  //   - otherwise sRGB when every stop uses legacy syntax (hex, rgb(), hsl(), keywords),
  //     and Oklab when any stop uses CSS Color 4 syntax, per CSS Images 4;
  //   - hue spaces (hsl, hwb, lch, oklch) and anything else unmodelled stay "needs
  //     review", as does a gradient with any stop that will not parse. Dropping a stop
  //     silently could remove the very colour the text fails against.
  // A hard edge (two adjacent stops at the same position) paints nothing between them,
  // so nothing is sampled there; sampling it would invent a colour and a false failure.
  const SEGMENT_SAMPLES = 48;
  const POSITION = /^(-?(\d+\.?\d*|\.\d+)(%|[a-z]+)?|calc\(.*\))$/i;
  const splitSpaces = (s) => {
    const out = [];
    let depth = 0, buf = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (depth === 0 && /\s/.test(ch)) { if (buf !== '') out.push(buf); buf = ''; continue; }
      buf += ch;
    }
    if (buf !== '') out.push(buf);
    return out;
  };
  const toLinear = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const fromLinear = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
  const toSpace = (c, space) => {
    if (space === 'srgb') return [c.r, c.g, c.b];
    const r = toLinear(c.r), g = toLinear(c.g), b = toLinear(c.b);
    if (space === 'srgb-linear') return [r, g, b];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
  };
  const fromSpace = (v, space) => {
    const k = (x) => Math.min(255, Math.max(0, x));
    if (space === 'srgb') return { r: k(v[0]), g: k(v[1]), b: k(v[2]) };
    let lin3 = v;
    if (space === 'oklab') {
      const l = (v[0] + 0.3963377774 * v[1] + 0.2158037573 * v[2]) ** 3;
      const m = (v[0] - 0.1055613458 * v[1] - 0.0638541728 * v[2]) ** 3;
      const s = (v[0] - 0.0894841775 * v[1] - 1.2914855480 * v[2]) ** 3;
      lin3 = [
        4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
        -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
        -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
      ];
    }
    return { r: k(fromLinear(lin3[0])), g: k(fromLinear(lin3[1])), b: k(fromLinear(lin3[2])) };
  };
  const mix = (a, b, t, space) => {
    const alpha = a.a + (b.a - a.a) * t;
    if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    const pa = toSpace(a, space), pb = toSpace(b, space);
    const v = [0, 1, 2].map((i) => (pa[i] * a.a + (pb[i] * b.a - pa[i] * a.a) * t) / alpha);
    const out = fromSpace(v, space);
    out.a = alpha;
    return out;
  };
  const hardEdge = (p, q) => {
    const a = (p || '').match(/^(-?[\d.]+)([a-z%]*)$/i), b = (q || '').match(/^(-?[\d.]+)([a-z%]*)$/i);
    return !!(a && b && a[2].toLowerCase() === b[2].toLowerCase() && parseFloat(b[1]) <= parseFloat(a[1]));
  };
  // Stops (colours) and samples for one gradient layer, or null when either the stops
  // or the interpolation space cannot be established.
  const gradientCache = new Map();
  const gradientLayer = (layer) => {
    if (gradientCache.has(layer)) return gradientCache.get(layer);
    let value = null;
    const parts = splitTop(layer.slice(layer.indexOf('(') + 1, layer.lastIndexOf(')')));
    let prelude = '';
    const stops = [];
    let readable = true;
    for (let i = 0; i < parts.length && readable; i++) {
      const tokens = splitSpaces(parts[i]);
      if (tokens.length === 1 && POSITION.test(tokens[0])) continue;   // colour hint, or a bare angle
      const positions = [];
      while (tokens.length > 1 && POSITION.test(tokens[tokens.length - 1])) positions.unshift(tokens.pop());
      const token = tokens.join(' ');
      const c = parseRgb(token);
      if (c) {
        for (const p of positions.length ? positions : [null]) stops.push({ c, token, pos: p });
      } else if (i === 0 && token.indexOf('(') === -1) {
        prelude = parts[i];                      // "to right", "circle at 50% 50%", "90deg in oklab"
      } else {
        readable = false;
      }
    }
    if (readable && stops.length) {
      const named = prelude.match(/\bin\s+([a-z0-9-]+)/i);
      const legacy = stops.every((s) => /^(#|rgba?\(|hsla?\(|[a-z]+$)/i.test(s.token));
      const space = named ? named[1].toLowerCase() : legacy ? 'srgb' : 'oklab';
      if (space === 'srgb' || space === 'srgb-linear' || space === 'oklab') {
        const samples = [];
        for (let i = 0; i < stops.length; i++) {
          samples.push(stops[i].c);
          if (i === stops.length - 1 || hardEdge(stops[i].pos, stops[i + 1].pos)) continue;
          for (let k = 1; k < SEGMENT_SAMPLES; k++) samples.push(mix(stops[i].c, stops[i + 1].c, k / SEGMENT_SAMPLES, space));
        }
        value = { stops: stops.map((s) => s.c), samples };
      }
    }
    gradientCache.set(layer, value);
    return value;
  };
  return { gradientLayer };
}
// ─── Contrast resolution (runs in page context) ───
// Turns axe's "incomplete" color-contrast results into real passes and failures.
//
// axe gives up whenever it cannot know the backdrop from CSS alone: a gradient, a
// background image, or a translucent layer over either. That is honest of it, but
// "needs review" is the least useful thing we can tell someone, and on image-heavy
// marketing sites it is most of the contrast findings.
//
// Three sources of backdrop are resolved here:
//   gradient — its colour stops AND the colours the browser mixes between them. The
//              worst case is not always at a stop; see "Gradients" below.
//   image    — rasterised to a canvas and sampled underneath the text.
//   overlay  — translucent layers composited over whatever is beneath them, which
//              is how a scrim over a hero photo actually renders.
//
// The worst case across every sample decides, matching how the gradient path already
// worked: a heading that is legible over the light end of a photo and invisible over
// the dark end is a real failure, and reporting the average would hide it.
//
// WHERE THIS STILL BAILS, AND WHY THAT IS DELIBERATE
// A sample can be wrong in two directions, and only one of them is acceptable. Saying
// "needs review" when we could have decided is a missed opportunity; saying "passes"
// when the text is unreadable is the fake-compliance badge this product exists to
// argue against. So anything not confidently derivable stays incomplete: cross-origin
// images that taint the canvas, background-attachment: fixed, exotic background-size
// or repeat keywords, images with no intrinsic size, and any decode failure.
async function resolveColorContrast(results) {
  const ci = results.incomplete.findIndex((r) => r.id === 'color-contrast');
  if (ci === -1) return;
  const entry = results.incomplete[ci];

  const DEADLINE = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 6000;   // must leave room inside process_timeout_margin
  // A backstop against a pathological page, not the real limiter — the time budget is.
  // 40 was too low: our own homepage has 54 flagged nodes, so the cap silently left 14
  // unresolved that the resolver could have decided. Gradient-only nodes need no async
  // work at all, and rasters are cached per URL, so the common case is cheap.
  const MAX_NODES = 500;
  const GRID = 7;                // 49 samples per node is plenty to find a worst case
  const LAYER_CHECK_MS = 1500;   // of that budget, kept for the check for layers in between
  const overBudget = (reserve = 0) => (typeof performance !== 'undefined' ? performance.now() : Date.now()) > DEADLINE - reserve;

  // Split on commas that are NOT inside parentheses. A naive split tears
  // "radial-gradient(120% 80% at 50% -10%, color(srgb ...), ...)" apart at its first
  // internal comma, which silently produced zero colour stops and made every gradient
  // on a modern site fall back to "needs review".
  const splitTop = (s) => {
    const out = [];
    let depth = 0, buf = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(buf); buf = ''; continue; }
      buf += ch;
    }
    if (buf.trim() !== '') out.push(buf);
    return out.map((x) => x.trim());
  };

  // Let the browser resolve colour tokens instead of pattern-matching them.
  // Regexing rgb()/rgba() misses every modern syntax — color(srgb ...), oklch(), lab(),
  // hwb(), color-mix() — and Tailwind v4 emits those by default, so the previous parser
  // was blind to the gradients on most current sites. Painting one pixel handles any
  // syntax the engine itself understands, now and later.
  const swatch = document.createElement('canvas');
  swatch.width = swatch.height = 1;
  const swatchCtx = swatch.getContext('2d', { willReadFrequently: true });
  const colorCache = new Map();
  const parseRgb = (s) => {
    const key = (s || '').trim();
    if (!key || key === 'none') return null;
    if (colorCache.has(key)) return colorCache.get(key);

    let value = null;
    // Fast path: plain rgb()/rgba() is the overwhelmingly common case.
    const m = key.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter((x) => x !== '').map((x) => parseFloat(x));
      if (p.length >= 3 && p.every((x) => isFinite(x))) {
        value = { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      }
    }
    if (!value) {
      try {
        // fillStyle silently ignores an invalid value, so prove it took by using a
        // sentinel that the token cannot itself be.
        swatchCtx.fillStyle = '#000000';
        swatchCtx.fillStyle = key;
        const accepted = swatchCtx.fillStyle;
        swatchCtx.fillStyle = '#ffffff';
        swatchCtx.fillStyle = key;
        if (accepted === swatchCtx.fillStyle) {
          swatchCtx.globalCompositeOperation = 'copy';   // no blend with what was there
          swatchCtx.fillRect(0, 0, 1, 1);
          const d = swatchCtx.getImageData(0, 0, 1, 1).data;
          value = { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
        }
      } catch (e) {
        value = null;
      }
    }
    colorCache.set(key, value);
    return value;
  };
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const contrast = (a, b) => {
    const hi = Math.max(lum(a), lum(b)), lo = Math.min(lum(a), lum(b));
    return (hi + 0.05) / (lo + 0.05);
  };
  // Source-over: place `top` (possibly translucent) on an opaque `base`.
  const over = (top, base) => ({
    r: top.a * top.r + (1 - top.a) * base.r,
    g: top.a * top.g + (1 - top.a) * base.g,
    b: top.a * top.b + (1 - top.a) * base.b,
    a: 1,
  });

  const { gradientLayer } = gradientSampling(parseRgb);

  // What the browser actually paints where nothing else is: html, then body, else white.
  const canvasBase = (() => {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      const c = parseRgb(getComputedStyle(el).backgroundColor);
      if (c && c.a === 1) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  })();

  const num = (token, basis, fontPx) => {
    const t = (token || '').trim();
    if (t.endsWith('%')) return (parseFloat(t) / 100) * basis;
    if (t.endsWith('px')) return parseFloat(t);
    if (t.endsWith('em')) return parseFloat(t) * fontPx;
    if (t.endsWith('rem')) return parseFloat(t) * 16;
    return NaN;
  };

  // Decoded pixels per URL, shared across nodes: hero images repeat constantly and
  // decoding one twice is the difference between a fast scan and a timeout.
  const rasterCache = new Map();

  async function raster(url) {
    if (rasterCache.has(url)) return rasterCache.get(url);
    let value = null;
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';   // same-origin unaffected; CORS-enabled remotes work
      img.src = url;
      await (img.decode ? img.decode() : new Promise((res, rej) => {
        img.onload = res; img.onerror = rej;
        setTimeout(rej, 4000);
      }));
      const w = img.naturalWidth, h = img.naturalHeight;
      // An SVG with no intrinsic size rasterises at an arbitrary scale; refuse to guess.
      if (!w || !h) throw new Error('no intrinsic size');
      const cap = 600;                 // downscale: we need colour, not detail
      const sw = Math.max(1, Math.min(w, cap)), sh = Math.max(1, Math.min(h, cap));
      const cv = document.createElement('canvas');
      cv.width = sw; cv.height = sh;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, sw, sh);
      // Throws SecurityError on a tainted canvas — a cross-origin image without CORS.
      const data = ctx.getImageData(0, 0, sw, sh);
      value = { data, sw, sh, nw: w, nh: h };
    } catch (e) {
      value = null;                    // unknown, not "fine"
    }
    rasterCache.set(url, value);
    return value;
  }

  // The background layers between the text and an opaque backdrop, nearest first, and the
  // element whose background ended the walk. The page itself stands in for <body>, whose
  // background is normally painted on the whole canvas and not in its own box.
  function layersFor(el) {
    const out = [];
    const upTo = (hop) => ({ layers: out, end: hop === document.body ? document.documentElement : hop });
    for (let hop = el; hop; hop = hop.parentElement) {
      const cs = getComputedStyle(hop);
      const image = cs.backgroundImage || 'none';

      if (image !== 'none') {
        // Only the topmost layer is interpreted. When several are stacked, that is the
        // whole answer only if the first one hides the rest: an opaque gradient does,
        // anything else would leave the layers under it unmeasured.
        const stack = splitTop(image);
        const first = stack[0];
        if (stack.length > 1 && first.indexOf('gradient(') === -1) return null;
        if (first.indexOf('gradient(') !== -1) {
          const g = gradientLayer(first);
          if (!g) return null;
          if (stack.length > 1 && !g.stops.every((s) => s.a === 1)) return null;
          out.push({ kind: 'gradient', stops: g.stops, samples: g.samples });
        } else {
          // background-attachment: fixed anchors the image to the viewport, so an
          // element's own box no longer tells us which part of it sits behind the text.
          // This restriction is specific to images: a gradient's stops are the same set
          // wherever it is anchored, so the worst case is still knowable — bailing on
          // `fixed` wholesale left every gradient on a fixed-background page unresolved.
          if (splitTop(cs.backgroundAttachment || 'scroll')[0] === 'fixed') return null;
          const m = first.match(/url\((['"]?)(.*?)\1\)/i);
          if (!m || !m[2]) return null;
          let abs;
          try { abs = new URL(m[2], document.baseURI).href; } catch (e) { return null; }
          out.push({ kind: 'image', url: abs, el: hop, cs });
        }
      }

      const bc = parseRgb(cs.backgroundColor);
      if (bc && bc.a > 0) {
        out.push({ kind: 'color', color: bc });
        if (bc.a === 1) return upTo(hop);    // fully opaque: nothing below it shows through
      }
      // A gradient or image with no transparency also terminates the stack, but we
      // cannot know that without sampling, so the sampler decides and we keep walking.
      if (out.length && out[out.length - 1].kind !== 'color') {
        const last = out[out.length - 1];
        if (last.kind === 'gradient' && last.stops.every((s) => s.a === 1)) return upTo(hop);
        if (last.kind === 'image') return upTo(hop);
      }
    }
    return upTo(document.documentElement);
  }

  // Which of these texts have nothing painted between them and the element whose background
  // was measured? layersFor follows only parents, and for a real element in between, such as
  // a dark <div> over a photo, axe names just the photo. So ask the browser what lies under
  // the text. Any doubt leaves a text out of the answer, and it stays "needs review".
  //
  // Runs without a pause, so the page never sees the changes made here: hit testing skips
  // elements with pointer-events: none and everything outside the viewport.
  // The answer only chooses between a verdict and "needs review"; it never changes a ratio.
  function withNothingBetween(texts) {
    const clear = new Set();
    const sheetsBefore = [...document.adoptedStyleSheets];

    const painted = (cs) => {
      const c = parseRgb(cs.backgroundColor);
      return !c || c.a > 0 || (cs.backgroundImage || 'none') !== 'none';
    };
    const pseudoPaints = (el, which) => {
      const cs = getComputedStyle(el, which);
      if (cs.content === 'none' || cs.content === 'normal') return false;
      return painted(cs) || /url\(|gradient\(/.test(cs.content);
    };
    const paints = (el) => {
      for (let hop = el; hop; hop = hop.parentElement) {
        if (parseFloat(getComputedStyle(hop).opacity) === 0) return false;
      }
      if (getComputedStyle(el).visibility !== 'visible') return false;
      return el.closest('svg') !== null
        || ['img', 'video', 'canvas', 'iframe', 'object', 'embed'].includes(el.localName)
        || el.shadowRoot !== null || el.localName.includes('-')     // what is inside is not listed
        || painted(getComputedStyle(el))
        || pseudoPaints(el, '::before') || pseudoPaints(el, '::after');
    };

    // One box per line of the text itself; an element's own box can be much larger.
    const linesOf = (el) => {
      const lines = [];
      for (const child of el.childNodes) {
        if (child.nodeType !== 3 || !child.data.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(child);
        lines.push(...range.getClientRects());
      }
      if (!lines.length && /^(input|select|textarea)$/.test(el.localName)) lines.push(...el.getClientRects());
      return lines.filter((r) => r.width >= 1 && r.height >= 1);
    };
    const inView = (r) => r.left >= 0 && r.right <= window.innerWidth
      && r.top + r.height / 2 >= 0 && r.top + r.height / 2 < window.innerHeight;

    let unhittable = [];
    const nothingBetween = (el, end) => {
      const count = linesOf(el).length;
      if (!count) return false;
      const checks = Math.min(count, 20);
      for (let i = 0; i < checks; i++) {
        const at = checks === 1 ? 0 : Math.round((i * (count - 1)) / (checks - 1));
        let line = linesOf(el)[at];
        if (line && !inView(line)) {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          line = linesOf(el)[at];
        }
        if (line && !inView(line)) {     // one line of a text taller than the window
          window.scrollBy({ left: 0, top: line.top + line.height / 2 - window.innerHeight / 2, behavior: 'instant' });
          line = linesOf(el)[at];
        }
        if (!line) return false;

        const y = line.top + line.height / 2;
        for (const part of [0.05, 0.25, 0.5, 0.75, 0.95]) {
          const x = line.left + line.width * part;
          const hits = document.elementsFromPoint(x, y);
          const from = hits.indexOf(el), to = hits.indexOf(end);
          if (from === -1 || to < from) return false;
          // When the text's own background was measured, only its children can lie on it.
          const under = el === end ? hits.slice(from + 1).filter((h) => el.contains(h)) : hits.slice(from + 1, to);
          if (under.some((h) => !h.contains(el) && paints(h))) return false;
          if (unhittable.some((h) => {
            const r = h.getBoundingClientRect();
            return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom && !h.contains(el) && paints(h);
          })) return false;
        }
      }
      return true;
    };

    try {
      const sheet = new CSSStyleSheet();   // a <style> tag can be refused by the page's policy
      sheet.replaceSync('*:not(#_#_#_) { pointer-events: auto !important; }');
      document.adoptedStyleSheets = [...sheetsBefore, sheet];
      // An inline !important rule still wins over that, and inert content is never hit.
      unhittable = Array.from(document.body.querySelectorAll('*')).filter((h) => (
        getComputedStyle(h).pointerEvents === 'none' || h.closest('[inert]') !== null));

      for (const { node, el, end } of texts) {
        if (overBudget()) break;
        const places = [];
        for (let hop = el.parentElement; hop; hop = hop.parentElement) places.push([hop, hop.scrollLeft, hop.scrollTop]);
        try {
          if (nothingBetween(el, end)) clear.add(node);
        } catch (e) {
          // stays "needs review"
        } finally {
          for (const [hop, left, top] of places) {
            if (hop.scrollLeft !== left || hop.scrollTop !== top) hop.scrollTo({ left, top, behavior: 'instant' });
          }
        }
      }
    } catch (e) {
      // whatever was not checked stays "needs review"
    } finally {
      document.adoptedStyleSheets = sheetsBefore;
    }
    return clear;
  }

  // Candidate backdrop colours under `rect`, or null when they cannot be known.
  async function backdropsUnder(layers, rect, fontPx) {
    let base = [canvasBase];

    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];

      if (layer.kind === 'color') {
        base = base.map((b) => (layer.color.a === 1 ? layer.color : over(layer.color, b)));
        continue;
      }

      if (layer.kind === 'gradient') {
        const next = [];
        for (const b of base) {
          for (const s of layer.samples) next.push(s.a === 1 ? s : over(s, b));
        }
        base = next;
        continue;
      }

      // image: sample the pixels that actually sit beneath the text
      const r = await raster(layer.url);
      if (!r) return null;

      const box = layer.el.getBoundingClientRect();
      if (!box.width || !box.height) return null;

      const cs = layer.cs;
      const size = splitTop(cs.backgroundSize || 'auto')[0];
      const repeat = splitTop(cs.backgroundRepeat || 'repeat')[0];
      if (/space|round/.test(repeat)) return null;

      const ratio = r.nw / r.nh;
      let dw, dh;
      if (size === 'cover' || size === 'contain') {
        const boxRatio = box.width / box.height;
        const wide = size === 'cover' ? boxRatio < ratio : boxRatio > ratio;
        if (wide) { dh = box.height; dw = dh * ratio; } else { dw = box.width; dh = dw / ratio; }
      } else if (size === 'auto') {
        dw = r.nw; dh = r.nh;
      } else {
        const parts = size.split(/\s+/);
        const pw = parts[0], ph = parts.length > 1 ? parts[1] : 'auto';
        dw = pw === 'auto' ? NaN : num(pw, box.width, fontPx);
        dh = ph === 'auto' ? NaN : num(ph, box.height, fontPx);
        if (!isFinite(dw) && !isFinite(dh)) return null;
        if (!isFinite(dw)) dw = dh * ratio;
        if (!isFinite(dh)) dh = dw / ratio;
      }
      if (!isFinite(dw) || !isFinite(dh) || dw <= 0 || dh <= 0) return null;

      const pos = splitTop(cs.backgroundPosition || '0% 0%')[0].split(/\s+/);
      const px = num(pos[0] === 'left' ? '0%' : pos[0] === 'right' ? '100%' : pos[0] === 'center' ? '50%' : pos[0], box.width - dw, fontPx);
      const rawY = pos.length > 1 ? pos[1] : '50%';
      const py = num(rawY === 'top' ? '0%' : rawY === 'bottom' ? '100%' : rawY === 'center' ? '50%' : rawY, box.height - dh, fontPx);
      if (!isFinite(px) || !isFinite(py)) return null;

      const repeatX = repeat === 'repeat' || repeat === 'repeat-x';
      const repeatY = repeat === 'repeat' || repeat === 'repeat-y';

      const samples = [];
      for (let iy = 0; iy < GRID; iy++) {
        for (let ix = 0; ix < GRID; ix++) {
          // Inset slightly: the glyph edges are antialiased against the backdrop.
          const fx = (ix + 0.5) / GRID, fy = (iy + 0.5) / GRID;
          const sx = rect.left + fx * rect.width - box.left - px;
          const sy = rect.top + fy * rect.height - box.top - py;

          let u = sx, v = sy;
          if (repeatX) u = ((sx % dw) + dw) % dw;
          if (repeatY) v = ((sy % dh) + dh) % dh;
          if (u < 0 || u >= dw || v < 0 || v >= dh) continue;   // outside the painted image

          const ipx = Math.min(r.sw - 1, Math.max(0, Math.floor((u / dw) * r.sw)));
          const ipy = Math.min(r.sh - 1, Math.max(0, Math.floor((v / dh) * r.sh)));
          const o = (ipy * r.sw + ipx) * 4;
          const a = r.data.data[o + 3] / 255;
          const c = { r: r.data.data[o], g: r.data.data[o + 1], b: r.data.data[o + 2], a };
          for (const b of base) samples.push(a === 1 ? c : over(c, b));
        }
      }
      // Nothing landed on the image (e.g. no-repeat and the text sits outside it):
      // whatever is beneath still applies, so carry on rather than bailing.
      if (!samples.length) continue;
      base = samples;
    }

    return base.length ? base : null;
  }

  const UNSEEN_LAYER = ['pseudoContent', 'bgOverlap', 'elmPartiallyObscured', 'elmPartiallyObscuring'];
  let keep = [];
  const failed = [];
  const measured = [];
  let processed = 0;

  for (const node of entry.nodes) {
    try {
      if (processed >= MAX_NODES || overBudget(LAYER_CHECK_MS)) { keep.push(node); continue; }
      processed++;

      // axe saw something layersFor cannot: a pseudo-element, or an element that is not an
      // ancestor of the text, lying over or partly behind it. Measuring the ancestors would
      // judge a backdrop nobody sees.
      if ((node.any || []).some((c) => c.data && UNSEEN_LAYER.includes(c.data.messageKey))) { keep.push(node); continue; }

      const sel = Array.isArray(node.target) ? node.target[node.target.length - 1] : node.target;
      const el = document.querySelector(sel);
      if (!el) { keep.push(node); continue; }

      const cs = getComputedStyle(el);
      const fg = parseRgb(cs.color);
      // Fully transparent text is usually painted another way (background-clip: text), so
      // its colour says nothing about what is seen.
      if (!fg || fg.a === 0) { keep.push(node); continue; }

      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) { keep.push(node); continue; }

      const fontPx = parseFloat(cs.fontSize) || 16;
      const weight = parseInt(cs.fontWeight, 10) || 400;
      const required = (fontPx >= 24 || (fontPx >= 18.66 && weight >= 700)) ? 3 : 4.5;

      const walked = layersFor(el);
      if (!walked || !walked.layers.length) { keep.push(node); continue; }
      const { layers, end } = walked;
      if (!layers.some((l) => l.kind === 'image' || l.kind === 'gradient' || l.color.a < 1)) {
        keep.push(node); continue;     // plain opaque colour: axe had another reason
      }

      const backdrops = await backdropsUnder(layers, rect, fontPx);
      if (!backdrops) { keep.push(node); continue; }

      // Translucent text is seen mixed with whatever is behind it, so measure that colour.
      let worst = Infinity;
      for (const b of backdrops) worst = Math.min(worst, contrast(fg.a < 1 ? over(fg, b) : fg, b));
      if (!isFinite(worst)) { keep.push(node); continue; }

      measured.push({ node, el, end, layers, worst, required });
    } catch (e) {
      keep.push(node);                 // never turn an error into a pass
    }
  }

  const clear = measured.length ? withNothingBetween(measured) : new Set();
  for (const { node, layers, worst, required } of measured) {
    if (!clear.has(node)) { keep.push(node); continue; }

    if (worst < required) {
      const what = layers.some((l) => l.kind === 'image')
        ? 'a background image'
        : layers.some((l) => l.kind === 'gradient') ? 'a gradient' : 'a translucent layer';
      node.failureSummary =
        'Element sits on ' + what + '. Measured at its lowest-contrast point the ratio is '
        + worst.toFixed(2) + ':1, below the required ' + required + ':1.';
      failed.push(node);
    }
    // worst >= required → legible everywhere it is painted → resolved, drop it
  }

  const kept = new Set(keep);
  keep = entry.nodes.filter((node) => kept.has(node));   // in the order axe gave

  if (keep.length) { entry.nodes = keep; } else { results.incomplete.splice(ci, 1); }

  if (failed.length) {
    let v = results.violations.find((r) => r.id === 'color-contrast');
    if (!v) {
      v = {
        id: entry.id, impact: entry.impact || 'serious', description: entry.description,
        help: entry.help, helpUrl: entry.helpUrl, tags: entry.tags, nodes: [],
      };
      results.violations.push(v);
    }
    for (const n of failed) v.nodes.push(n);
  }
}

// ─── Focus-state contrast (runs in page context) ───
// Finds controls whose text contrast PASSES at rest and FAILS once focused.
//
// axe-core cannot report this: its only contrast rules are color-contrast (AA) and
// color-contrast-enhanced (AAA), and both measure the default rendered state. There is
// no focus-contrast rule in axe at all. So a button that reads white-on-teal normally
// and white-on-pale-grey when tabbed to passes every automated check while being
// unusable for the keyboard users who most depend on seeing the focused state.
//
// HOW THE FOCUS STATE IS MEASURED — AND WHY READING STYLESHEETS DOES NOT WORK
// The first version of this read the CSS: find rules whose selector carries :focus,
// strip the pseudo-class, test whether the element matches, apply those declarations.
// It was fast, side-effect free, and WRONG. Validated against ground truth it reported
// failures on 6 of 14 real shops where the rendered style does not change on focus at
// all. Two reasons: it approximated the cascade by document order and so lost every
// specificity contest, and it descended into @media groups without checking the query,
// so a `@media print { a:focus { color: #999 } }` counted as if it applied on screen.
//
// A false "your site fails" is the fake-compliance badge inverted, so the browser now
// decides. Each candidate is really focused and the computed style is read back. CSS is
// still parsed, but only to pick candidates worth focusing — over-inclusion there is
// harmless because the measurement no longer trusts it.
//
// focus({ focusVisible: true }) does produce :focus-visible in Chrome, including on
// anchors, which was the original objection to this approach and turned out to be false.
//
// KNOWN LIMITS, deliberately not guessed at:
//   - The focus pass runs AFTER axe, and restores scroll position and the previously
//     focused element, but focusing can still fire page JavaScript.
//   - Cross-origin stylesheets cannot be read, so a candidate whose only focus rule
//     lives in a CDN sheet is never tried (14-21% of sheets on real sites).
//   - A focus state over a background IMAGE is not resolved, only solid colours and
//     gradients. Reporting nothing is the right failure there.
//   - Only elements reachable by TAB count. tabindex="-1" is programmatically focusable
//     only, so a keyboard user cannot land on it and there is no barrier.
async function checkFocusContrast(results) {
  const MAX_ELEMENTS = 400;
  const DEADLINE = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 4000;
  const overBudget = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) > DEADLINE;

  const swatch = document.createElement('canvas');
  swatch.width = swatch.height = 1;
  const sctx = swatch.getContext('2d', { willReadFrequently: true });
  const colorCache = new Map();

  // Same browser-backed parse as the contrast resolver: regexing rgb() is blind to
  // color(srgb ...), oklch() and friends, which current CSS emits by default.
  const parseRgb = (s) => {
    const key = (s || '').trim();
    if (!key || key === 'none' || key === 'transparent') return null;
    if (colorCache.has(key)) return colorCache.get(key);
    let value = null;
    const m = key.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter((x) => x !== '').map((x) => parseFloat(x));
      if (p.length >= 3 && p.every((x) => isFinite(x))) {
        value = { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      }
    }
    if (!value) {
      try {
        sctx.fillStyle = '#000000';
        sctx.fillStyle = key;
        const accepted = sctx.fillStyle;
        sctx.fillStyle = '#ffffff';
        sctx.fillStyle = key;
        if (accepted === sctx.fillStyle) {
          sctx.globalCompositeOperation = 'copy';
          sctx.fillRect(0, 0, 1, 1);
          const d = sctx.getImageData(0, 0, 1, 1).data;
          value = { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
        }
      } catch (e) { value = null; }
    }
    colorCache.set(key, value);
    return value;
  };

  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const contrast = (a, b) => {
    const hi = Math.max(lum(a), lum(b)), lo = Math.min(lum(a), lum(b));
    return (hi + 0.05) / (lo + 0.05);
  };
  const over = (top, base) => ({
    r: top.a * top.r + (1 - top.a) * base.r,
    g: top.a * top.g + (1 - top.a) * base.g,
    b: top.a * top.b + (1 - top.a) * base.b,
    a: 1,
  });
  const splitTop = (s) => {
    const out = []; let depth = 0, buf = '';
    for (const ch of s) {
      if (ch === '(') depth++; else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { out.push(buf); buf = ''; continue; }
      buf += ch;
    }
    if (buf.trim() !== '') out.push(buf);
    return out.map((x) => x.trim());
  };
  // A background-image value only counts if it actually names one. The `background`
  // SHORTHAND expands to background-image: "initial" in CSSOM, and an earlier version
  // treated that string as an image, failed to parse it as a gradient, and silently
  // skipped every control whose focus rule used the shorthand — which is most of them.
  const paintsImage = (v) => !!v && /(^|\s)(linear-|radial-|conic-|repeating-)?gradient\(|url\(/i.test(v);

  // The same gradient treatment the contrast resolver uses: every stop plus the colours
  // painted between them. Returns null when the gradient cannot be measured, and this
  // check reports only failures, so null means "say nothing about this control".
  const { gradientLayer } = gradientSampling(parseRgb);
  const gradientColours = (image) => {
    const stack = splitTop(image);
    const first = stack[0] || '';
    if (first.indexOf('gradient(') === -1) return null;
    const g = gradientLayer(first);
    if (!g) return null;
    // Stacked layers: only an opaque first gradient hides what lies under it.
    if (stack.length > 1 && !g.stops.every((s) => s.a === 1)) return null;
    return g.samples;
  };
  // Focusing runs inside a 4s budget, so refuse a combination big enough to blow it
  // rather than spend the whole budget on one control.
  const COMBINATION_CAP = 20000;

  const canvasBase = (() => {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      const c = parseRgb(getComputedStyle(el).backgroundColor);
      if (c && c.a === 1) return c;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  })();

  // Candidate backdrops behind an element, given its own background declarations.
  // Returns null when the answer cannot be established (an image, most often).
  const backdropsFor = (el, ownColor, ownImage) => {
    let base = null;
    for (let hop = el.parentElement; hop; hop = hop.parentElement) {
      const cs = getComputedStyle(hop);
      if (paintsImage(cs.backgroundImage)) {
        const colours = gradientColours(cs.backgroundImage);
        if (!colours) return null;                     // an image, or a gradient we cannot read
        base = colours.filter((s) => s.a === 1);
        if (base.length) break;
        return null;
      }
      const bc = parseRgb(cs.backgroundColor);
      if (bc && bc.a === 1) { base = [bc]; break; }
    }
    if (!base || !base.length) base = [canvasBase];

    if (paintsImage(ownImage)) {
      const colours = gradientColours(ownImage);
      if (!colours) return null;
      if (base.length * colours.length > COMBINATION_CAP) return null;
      const out = [];
      for (const b of base) for (const s of colours) out.push(s.a === 1 ? s : over(s, b));
      return out;
    }
    if (ownColor && ownColor.a > 0) {
      return base.map((b) => (ownColor.a === 1 ? ownColor : over(ownColor, b)));
    }
    return base;
  };

  const worstAgainst = (fg, backdrops) => {
    let worst = Infinity;
    for (const b of backdrops) worst = Math.min(worst, contrast(fg.a < 1 ? over(fg, b) : fg, b));
    return worst;
  };

  // Every :focus / :focus-visible declaration that applies to el, in document order.
  const focusRules = (() => {
    const collected = [];
    for (const sheet of Array.from(document.styleSheets)) {
      let rules;
      try { rules = sheet.cssRules; } catch (e) { continue; }   // cross-origin sheet
      if (!rules) continue;
      const walk = (list) => {
        for (const rule of Array.from(list)) {
          if (rule.cssRules && !rule.selectorText) { walk(rule.cssRules); continue; }  // @media etc
          if (!rule.selectorText) continue;
          if (!/:focus(-visible|-within)?\b/.test(rule.selectorText)) continue;
          for (const sel of rule.selectorText.split(',')) {
            const bare = sel.replace(/::?focus(-visible|-within)?\b/g, '').trim();
            if (!bare) continue;
            collected.push({ bare, style: rule.style });
          }
        }
      };
      walk(rules);
    }
    return collected;
  })();

  // Is this element worth the cost of focusing? Only a candidate filter — deliberately
  // over-inclusive, since the real measurement below no longer trusts this answer.
  const mightRestyleOnFocus = (el) => {
    for (const { bare, style } of focusRules) {
      if (!style.getPropertyValue('color')
        && !style.getPropertyValue('background-color')
        && !style.getPropertyValue('background-image')) continue;
      try { if (el.matches(bare)) return true; } catch (e) { continue; }
    }
    return false;
  };

  const focusable = Array.from(document.querySelectorAll(
    'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'
  ));

  // A selector that resolves to THIS element and nothing else. "button.btn" is useless
  // in a report — a page has forty of them, so the reader cannot find the one we mean and
  // cannot check our claim. Walks up adding :nth-of-type until the path is unambiguous,
  // which is what axe does for the same reason.
  const uniqueSelector = (el) => {
    if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
      return '#' + CSS.escape(el.id);
    }
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id && document.querySelectorAll('#' + CSS.escape(node.id)).length === 1) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      const siblings = node.parentElement
        ? Array.from(node.parentElement.children).filter((c) => c.tagName === node.tagName)
        : [node];
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      parts.unshift(part);
      const candidate = parts.join(' > ');
      try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch (e) { /* keep going */ }
    }
    const joined = parts.join(' > ');
    return joined || el.tagName.toLowerCase();
  };

  const failed = [];
  let focusedCount = 0;

  // Focusing scrolls and moves the caret, so remember what to put back.
  const scrollX = window.scrollX, scrollY = window.scrollY;
  const previouslyFocused = document.activeElement;

  const snapshot = (el) => {
    const cs = getComputedStyle(el);
    return { color: cs.color, bg: cs.backgroundColor, img: cs.backgroundImage,
             fontPx: parseFloat(cs.fontSize) || 16, weight: parseInt(cs.fontWeight, 10) || 400 };
  };

  try {
    for (const el of focusable) {
      try {
        if (focusedCount >= MAX_ELEMENTS || overBudget()) break;

        if (el.disabled) continue;
        const ti = el.getAttribute('tabindex');
        if (ti !== null && parseInt(ti, 10) < 0) continue;
        if (el.closest('[aria-hidden="true"]')) continue;
        if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
        if (!mightRestyleOnFocus(el)) continue;

        const rest = snapshot(el);
        const restFg = parseRgb(rest.color);
        if (!restFg) continue;

        focusedCount++;
        try { el.focus({ focusVisible: true }); } catch (e) { try { el.focus(); } catch (e2) { continue; } }
        if (document.activeElement !== el) continue;      // refused focus: nothing to measure
        const foc = snapshot(el);
        try { el.blur(); } catch (e) { /* ignore */ }

        // The browser says nothing changed, so there is no focus-state failure. This is
        // the check the stylesheet version lacked, and it is what makes the result true.
        if (foc.color === rest.color && foc.bg === rest.bg && foc.img === rest.img) continue;

        const required = (rest.fontPx >= 24 || (rest.fontPx >= 18.66 && rest.weight >= 700)) ? 3 : 4.5;

        const restBackdrops = backdropsFor(el, parseRgb(rest.bg), rest.img);
        if (!restBackdrops) continue;
        const restRatio = worstAgainst(restFg, restBackdrops);
        // Already failing at rest? axe's own color-contrast rule reports that; saying it
        // twice is noise, and the interesting claim is specifically the state CHANGE.
        if (!isFinite(restRatio) || restRatio < required) continue;

        const focusFg = parseRgb(foc.color);
        // Fully transparent text is usually painted another way, so say nothing about it.
        if (!focusFg || focusFg.a === 0) continue;
        const focusBackdrops = backdropsFor(el, parseRgb(foc.bg), foc.img);
        if (!focusBackdrops) continue;
        const focusRatio = worstAgainst(focusFg, focusBackdrops);
        if (!isFinite(focusRatio) || focusRatio >= required) continue;

        const selector = uniqueSelector(el);

        failed.push({
          target: [selector],
          html: (el.outerHTML || '').slice(0, 4096),
          impact: 'serious',
          failureSummary:
            'Element passes contrast at rest (' + restRatio.toFixed(2) + ':1) but drops to '
            + focusRatio.toFixed(2) + ':1 when focused, below the required ' + required
            + ':1. Keyboard users see only the focused state.',
        });
      } catch (e) { /* one bad element must never cost the rest */ }
    }
  } finally {
    try { if (previouslyFocused && previouslyFocused.focus) previouslyFocused.focus(); } catch (e) { /* ignore */ }
    try { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); } catch (e) { /* ignore */ }
    window.scrollTo(scrollX, scrollY);
  }

  if (failed.length) {
    results.violations.push({
      id: 'color-contrast-focus',
      impact: 'serious',
      description: 'Ensure text keeps sufficient contrast when its control is focused',
      help: 'Focused controls must still meet the contrast minimum',
      // 1.4.3 is the criterion: this is still contrast of text, measured in the state a
      // keyboard user actually sees.
      helpUrl: 'https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html',
      tags: ['cat.color', 'wcag2aa', 'wcag143'],
      nodeCount: failed.length,
      nodes: failed,
    });
  }
}


      return {
        violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, nodes: v.nodes.length })),
        incomplete: r.incomplete.length,
        passes: r.passes.length,
      };
    }));
    return { url, httpStatus, ...out };
  } catch (e) {
    return { url, error: e?.message || 'scan failed', violations: [], incomplete: 0, passes: 0 };
  } finally {
    // If Chrome died mid-scan the page is already gone; the error above says so.
    await page?.close().catch(() => {});
  }
}

// Page text goes to a terminal or a CI log. Flatten it to one plain line so it cannot send
// terminal codes, start a line of its own (GitHub reads commands from those), or hide text.
const plain = (value) => String(value ?? '').slice(0, 2000)
  .replace(/\u001b\[[0-9;]*m/g, '')
  .replace(/[\s\p{Cc}]+/gu, ' ')
  .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
  .trim().slice(0, 500);

function printReport(results, failOn) {
  for (const r of results) {
    console.log(`\n${C.bold}${r.url}${C.reset} ${C.gray}${r.httpStatus ? `(HTTP ${r.httpStatus})` : ''}${C.reset}`);
    if (r.error) { console.log(`  ${C.red}error: ${plain(r.error)}${C.reset}`); continue; }
    const counts = { critical: 0, serious: 0, moderate: 0, minor: 0 };
    r.violations.forEach((v) => { counts[v.impact] = (counts[v.impact] || 0) + 1; });
    console.log(`  ${C.red}${counts.critical} critical${C.reset}  ${C.yellow}${counts.serious} serious${C.reset}  ${C.blue}${counts.moderate} moderate${C.reset}  ${C.gray}${counts.minor} minor${C.reset}  ${C.magenta}${plain(r.incomplete)} review${C.reset}  ${C.green}${plain(r.passes)} passed${C.reset}`);
    for (const v of r.violations) {
      const col = impactColor[v.impact] || C.gray;
      console.log(`    ${col}●${C.reset} ${col}${plain(v.impact || 'minor').padEnd(8)}${C.reset} ${plain(v.id)} ${C.gray}(${plain(v.nodes)})${C.reset} — ${plain(v.help)}`);
    }
  }
}

function worstViolation(results) {
  let worst = -1;
  for (const r of results) for (const v of r.violations) worst = Math.max(worst, SEVERITY.indexOf(v.impact));
  return worst; // -1 = none
}

// Playwright's own error repeats the launch command, so match only what Chrome or
// Playwright say when the sandbox itself is the problem.
const SANDBOX_ERROR = /No usable sandbox|without --no-sandbox is not supported|sandboxing failed|setuid sandbox|SUID sandbox|Failed to move to new namespace/i;

function launchHelp(message) {
  if (!SANDBOX_ERROR.test(message)) return `Set --chrome <path> or CHROME_PATH. (${message})`;
  return 'Its sandbox could not start here. This is usual when running as root, in some containers, '
    + 'and with a Chromium that Linux has not been told to trust.\n'
    + 'Run as a normal user with an installed Google Chrome if you can. If you trust every page you scan, '
    + `--no-sandbox or A11Y_NO_SANDBOX=1 turns the sandbox off.\n(${message.split('\n').find((line) => SANDBOX_ERROR.test(line)).trim()})`;
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.urls.length === 0) { help(); process.exit(opts.help ? EXIT.passed : EXIT.usage); }

  if (opts.noSandbox) {
    console.error(`${C.yellow}Warning:${C.reset} Chrome is running without its sandbox. Scan only pages you trust.`);
  }

  let browser;
  try {
    browser = await chromium.launch({
      executablePath: opts.chromePath || undefined,
      channel: opts.chromePath ? undefined : 'chrome',
      // Playwright adds --no-sandbox by itself unless this is exactly true.
      chromiumSandbox: !opts.noSandbox,
      args: ['--disable-dev-shm-usage', '--disable-gpu'],
    });
  } catch (e) {
    console.error(`${C.red}Could not launch Chrome.${C.reset} ${launchHelp(e?.message || String(e))}`);
    process.exit(EXIT.usage);
  }

  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (compatible; A11yScanBot/0.1; +accessibilityscanner.app)' });
  const results = [];
  for (const url of opts.urls) results.push(await scanUrl(ctx, url, opts));
  await browser.close();

  // A page that was not scanned says nothing about its accessibility, so it can never
  // count as a pass, whatever --fail-on is.
  const notScanned = results.filter((r) => r.error).map((r) => r.url);
  const failing = opts.failOn !== 'none' && worstViolation(results) >= SEVERITY.indexOf(opts.failOn);
  const status = notScanned.length ? 'notScanned' : failing ? 'violations' : 'passed';
  process.exitCode = EXIT[status];

  if (opts.json) {
    process.stdout.write(JSON.stringify({ status, exitCode: EXIT[status], notScanned, results }, null, 2) + '\n');
    return;
  }

  printReport(results, opts.failOn);
  if (failing) console.log(`\n${C.red}${C.bold}✗ Failing:${C.reset} found violations at or above "${opts.failOn}".`);
  if (notScanned.length) {
    console.log(`\n${C.red}${C.bold}✗ Not scanned:${C.reset} ${notScanned.join(', ')}\n  No result for ${notScanned.length === 1 ? 'this page' : 'these pages'}, so this run is not a pass.`);
  }
  if (status === 'passed') console.log(`\n${C.green}✓ Passed the "${opts.failOn}" threshold.${C.reset}`);
})();
