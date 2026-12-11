// Renders site/public/share.png (1200x630) from a built site. Usage: node site/tools/share.mjs <built-site-url>
import { chromium } from 'playwright-core';
const B = process.argv[2] ?? 'http://127.0.0.1:8398';
const out = process.argv[3] ?? new URL('../public/share.png', import.meta.url).pathname;
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? `${process.env.HOME}/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`, headless: true, args: ['--mute-audio'] });
const p = await browser.newPage({ viewport: { width: 1200, height: 630 }, colorScheme: 'light' });
await p.goto(B + '/');
await p.evaluate(() => {
  document.body.innerHTML = `<div class="band" style="height:630px;overflow:hidden;background:var(--band);padding:56px 64px;position:relative">
    <p class="word" style="font-size:30px">kudowiki</p>
    <h1 style="font-size:76px;max-width:11ch;margin-top:40px;line-height:1">A new wiki on your DokuWiki's files.</h1>
    <img src="${document.querySelector('.stage .shot').src}" class="shot" style="position:absolute;left:640px;top:150px;width:760px">
    <div class="file" style="position:absolute;left:520px;top:330px;width:330px;margin:0"><p class="file-name">data/pages/studio/checklist.txt</p><pre>====== Studio checklist ======

  - Switch the desk from **AUTO**
    to **LIVE** only after the
    station ID has played.</pre></div>
  </div>`;
});
await p.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode())]));
await p.screenshot({ path: out });
await browser.close();
