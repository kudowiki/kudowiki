// kudowiki server. KUDO_ROOT is the DokuWiki directory holding conf/ and data/.

import { createServer } from 'node:http';
import { App } from './app.ts';
import { jsonrpc } from '../plugins/jsonrpc.ts';
import { captchaServer } from '../plugins/captcha.ts';

const root = process.env.KUDO_ROOT ?? '/var/www/html';
const port = Number(process.env.PORT ?? 8080);
const app = new App({
  root,
  confDir: process.env.KUDO_CONF,
  base: process.env.KUDO_BASE,
  trustProxy: process.env.KUDO_TRUST_PROXY === '1',
  plugins: [jsonrpc, captchaServer],
});

const server = createServer((req, res) => void app.handle(req, res));
server.listen(port, process.env.HOST ?? '0.0.0.0', () => {
  console.log(`kudowiki serving ${root} on :${port}${app.base}`);
});
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => server.close(() => process.exit(0)));
