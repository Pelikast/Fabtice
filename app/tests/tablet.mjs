// Browser check of the interface on tablets and phones, both ways up, on the built interface:
//   npm run build && npm run test:tablet
// Chromium with a touch screen and Safari's name: the layout, not Safari itself.
//   - every screen: no sideways overflow, nothing in the transport over anything else, every control
//     reachable by a finger (about 40 px, the hit area counted), no page error;
//   - every window: whole inside the screen, or scrolling inside itself.
// Screenshots go to $FABTICE_TABLET_OUT (default: a temporary folder). FABTICE_TABLET_ONLY=<size> runs one size.

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './serve.mjs';

const { chromium } = createRequire(process.env.PLAYWRIGHT_MODULE_DIR || '/opt/node-tools/')('playwright');
const out = process.env.FABTICE_TABLET_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'fabtice-tablet-'));
fs.mkdirSync(out, { recursive: true });

let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  if (!ok || process.env.FABTICE_VERBOSE) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  else process.stdout.write('.');
};

const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1';
const SIZES = [
  ['ipad-11-paysage', 1210, 834, IPAD],
  ['ipad-11-portrait', 834, 1210, IPAD],
  ['ipad-13-portrait', 1032, 1376, IPAD],
  ['ipad-mini-portrait', 744, 1133, IPAD],
  ['iphone-pro-max', 430, 932, IPHONE],
  ['iphone-se', 375, 667, IPHONE],
  ['iphone-couche', 932, 430, IPHONE],
].filter(([n]) => !process.env.FABTICE_TABLET_ONLY || n === process.env.FABTICE_TABLET_ONLY);

const VIEWS = [
  ['pistes', '?demo&moteur=factice'],
  ['grille', '?demo&structure=demo&moteur=factice&vue=grille'],
  ['accueil', ''],
];

/** Small on purpose: the heads of the ruler line up with its rows (36 px), a slider's line is long, a mark on the ruler and a chord are dense by nature. */
const DENSE = '.rang-tete, .volume, .frise-repere, .accord-case, .valeur, .ms button';

const measure = (page) =>
  page.evaluate((dense) => {
    const reach = (e) => {
      const r = e.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      const on = (x, y) => {
        const h = document.elementFromPoint(x, y);
        return !!h && (e.contains(h) || !!e.closest('label')?.contains(h));
      };
      if (!r.width || !r.height || !on(cx, cy)) return null;
      const d = [-1, -1];
      for (const s of [-1, 1]) {
        for (let k = 0; k < 24 && on(cx + s * k, cy); k++) d[0]++;
        for (let k = 0; k < 24 && on(cx, cy + s * k); k++) d[1]++;
      }
      return d;
    };
    const small = [];
    for (const e of document.querySelectorAll('button, select, input, [role=button]')) {
      if (e.matches(dense)) continue;
      // Half under the transport: the list scrolls.
      const bas = document.querySelector('.bas');
      if (!bas.contains(e) && !e.closest('.voile') && e.getBoundingClientRect().bottom > bas.getBoundingClientRect().top) continue;
      const d = reach(e);
      if (d && Math.min(...d) < 37) small.push(`${e.className || e.tagName} « ${(e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 20)} » ${d.join('×')}`);
    }
    const boxes = [...document.querySelectorAll('.bas :is(.temps, .sous-grille, .commandes, .reglage, .metronome, .appliquer)')].map((e) => [e.className, e.getBoundingClientRect()]).filter(([, r]) => r.width);
    const over = [];
    boxes.forEach(([a, A], i) =>
      boxes.slice(i + 1).forEach(([b, B]) => {
        if (Math.min(A.right, B.right) - Math.max(A.left, B.left) > 1 && Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top) > 1) over.push(`${a} / ${b}`);
      }),
    );
    return { wide: document.documentElement.scrollWidth - innerWidth, small, over };
  }, DENSE);

const act = (name, ...args) => (page) => page.evaluate(([n, a]) => window.__fabtice.actions[n](...a), [name, args]);
const command = (id) => async (page) => {
  await page.click('.marque-menu, [data-testid="menu-fabtice"], .marque');
  await page.waitForTimeout(250);
  const item = page.locator(`[data-commande="${id}"]`);
  if (!(await item.count()) || !(await item.first().isVisible())) {
    await page.locator('[data-sous-menu="export"], [data-commande="export"]').first().click();
    await page.waitForTimeout(250);
  }
  await item.first().click();
};
const WINDOWS = [
  ['reglages', 'pistes', '[data-testid="reglages"]', act('openSettings')],
  ['separation', 'pistes', '.panneau-separation', act('openPanel', 'separation')],
  ['metronome', 'pistes', '.panneau-metronome', act('openPanel', 'metronome')],
  ['reperes', 'pistes', '.panneau-reperes', act('openPanel', 'markers')],
  ['tempo', 'pistes', '.panneau-grille', act('openPanel', 'grid')],
  ['accord-fin', 'pistes', '.panneau-accord', act('openPanel', 'tuning')],
  ['nouveau', 'pistes', '.voile-projet .accueil', act('openNewPiece')],
  ['impression', 'grille', '.voile-impression > *', command('print')],
  ['export-audio', 'grille', '.voile-export > *', command('exportAudio')],
  ['accord', 'grille', '.editeur', (page) => page.locator('.case[data-mesure="5"] .accord-case').first().click()],
  ['tonalite', 'grille', '.cle-editeur', (page) => page.click('[data-testid="cle-bouton"]')],
];

const { srv, url } = await startServer(0);
const browser = await chromium.launch();
async function open([, width, height, userAgent], query) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, userAgent });
  await context.addInitScript(() => Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 }));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${url}/${query}`);
  await page.waitForFunction(() => document.querySelector('.bas') && document.fonts.status === 'loaded', null, { timeout: 20000 });
  await page.waitForTimeout(1200);
  return { context, page, errors };
}

async function size(s) {
  for (const [view, query] of VIEWS) {
    const { context, page, errors } = await open(s, query);
    const tag = `${s[0]}, ${view}`;
    const m = await measure(page);
    await page.screenshot({ path: path.join(out, `${s[0]}-${view}.png`) });
    check(`${tag}: nothing wider than the screen`, m.wide <= 0, `${m.wide} px`);
    check(`${tag}: nothing over anything else in the transport`, m.over.length === 0, m.over.join(', '));
    check(`${tag}: a finger reaches every control`, m.small.length === 0, m.small.join(' ; '));
    if (view === 'pistes') {
      // « Appliquer », one box more in the transport.
      await page.evaluate(() => window.__fabtice.actions.stepSemitones(2));
      await page.waitForSelector('[data-testid="appliquer"]');
      await page.waitForTimeout(300);
      const a = await measure(page);
      await page.screenshot({ path: path.join(out, `${s[0]}-appliquer.png`) });
      const inner = await page.evaluate(() => innerWidth);
      check(`${tag}, with « Appliquer »: nothing wider than the screen, nothing over anything else`, a.wide <= 0 && inner === s[1] && a.over.length === 0, `${inner} px, ${a.over.join(', ')}`);
    }
    for (const [name, , sel, go] of WINDOWS.filter((w) => w[1] === view)) {
      let r = null;
      try {
        await go(page);
        await page.waitForSelector(sel, { state: 'visible', timeout: 15000 });
        await page.waitForTimeout(450);
        r = await page.evaluate((q) => {
          const e = document.querySelector(q);
          const b = e.getBoundingClientRect();
          const wide = [...e.querySelectorAll('button, input, select, p')].filter((x) => {
            const c = x.getBoundingClientRect();
            return c.width && (c.left < b.left - 1 || c.right > b.right + 1) && !x.closest('[role="tablist"], .impression-apercu');
          });
          return { inside: b.left >= -1 && b.top >= -1 && b.right <= innerWidth + 1 && b.bottom <= innerHeight + 1, box: [b.left, b.top, b.right, b.bottom].map(Math.round).join(','), wide: wide.map((x) => (x.className || x.tagName).toString().slice(0, 30)) };
        }, sel);
      } catch (e) {
        r = { inside: false, box: String(e.message).split('\n')[0], wide: [] };
      }
      await page.screenshot({ path: path.join(out, `${s[0]}-${name}.png`) });
      check(`${tag}, window ${name}: whole inside the screen, nothing out of it`, r.inside && r.wide.length === 0, `${r.box} ${r.wide.join(', ')}`);
      // A clean page for the next one.
      await page.goto('about:blank');
      await page.goto(`${url}/${query}`);
      await page.waitForFunction(() => window.__fabtice && document.querySelector('.bas'), null, { timeout: 20000 });
      await page.waitForTimeout(500);
    }
    check(`${tag}: no page errors`, errors.length === 0, errors.join(' | '));
    await context.close();
  }
}
const queue = [...SIZES];
await Promise.all([0, 1, 2].map(async () => {
  for (let s = queue.shift(); s; s = queue.shift()) await size(s);
}));
await browser.close();
srv.close();
console.log(`\nScreenshots: ${out}\n${failed ? `${failed} check(s) FAILED` : 'tablet: all checks passed'}`);
process.exit(failed ? 1 : 0);
