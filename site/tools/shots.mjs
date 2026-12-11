// Screenshots of the demo wiki (site/tools/demo.mjs) for the website. Usage: node site/tools/shots.mjs [url]
// Needs playwright-core and a Chromium (CHROME, default the Playwright cache build).
import { chromium } from 'playwright-core';
const B = process.argv[2] ?? 'http://127.0.0.1:8399';
const out = new URL('../public/shots/', import.meta.url).pathname;
const browser = await chromium.launch({
  executablePath: process.env.CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`,
  headless: true,
  args: ['--mute-audio'],
});
async function ctx(scheme, width = 1440, height = 900, scale = 2) {
  const c = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: scheme });
  return [c, await c.newPage()];
}
async function login(p) {
  await p.goto(B + '/start?do=login');
  await p.fill('input[name=u]', 'mara');
  await p.fill('input[name=p]', 'demo');
  await Promise.all([p.waitForNavigation(), p.press('input[name=p]', 'Enter')]);
}
const settle = (p) => p.evaluate(() => document.fonts.ready).then(() => p.waitForTimeout(250));

let [c, p] = await ctx('light');
await p.goto(B + '/studio/checklist');
await settle(p);
await p.screenshot({ path: out + 'page-light.png' });
await c.close();

[c, p] = await ctx('dark');
await login(p);
await p.goto(B + '/studio/checklist?do=edit');
await p.waitForSelector('.ProseMirror');
await settle(p);
await p.screenshot({ path: out + 'editor-dark.png' });
await p.goto(B + '/studio/checklist?do=diff');
await settle(p);
await p.screenshot({ path: out + 'diff-dark.png' });
await c.close();

[c, p] = await ctx('light', 390, 844, 3);
await p.goto(B + '/shows/schedule');
await settle(p);
await p.screenshot({ path: out + 'mobile-light.png' });
await c.close();
await browser.close();
