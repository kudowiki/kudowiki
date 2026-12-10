// Scratch installs with synthetic users and ACLs for the API tests, a kudowiki
// server on them, and request helpers for both sides.

import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeScratch, type Scratch } from './scratch.ts';
import { dw } from './corpus.ts';
import { hashPassword } from '../../src/auth/passhash.ts';
import { App } from '../../src/server/app.ts';
import { jsonrpc } from '../../src/plugins/jsonrpc.ts';

export const PASSWORDS: Record<string, string> = { alice: 'wonderland', bob: 'builder', carol: 'carousel' };
export const SESSION = 'apitestsession00000000';

export interface Wiki {
  s: Scratch;
  app: App;
  url: string;
  close(): Promise<void>;
}

export async function makeWiki(opts: { conf?: Record<string, string>; plugins?: string; acl?: string } = {}): Promise<Wiki> {
  const s = makeScratch({ conf: { remote: '1', remoteuser: "''", basedir: "'/'", baseurl: "'http://kudo.test'", ...opts.conf } });
  writeFileSync(
    join(s.root, 'conf/users.auth.php'),
    `alice:${hashPassword(PASSWORDS.alice, 'bcrypt')}:Alice A:alice@example.org:admin,user\n` +
      `bob:${hashPassword(PASSWORDS.bob, 'smd5')}:Bob B:bob@example.org:user\n` +
      `carol:${hashPassword(PASSWORDS.carol, 'bcrypt')}:Carol C:carol@example.org:user,team\n`,
  );
  writeFileSync(
    join(s.root, 'conf/acl.auth.php'),
    opts.acl ?? '*\t@ALL\t1\n*\t@user\t8\nsecret:*\t@ALL\t0\nsecret:*\tcarol\t1\nro:*\t@user\t1\nup:*\t@user\t16\nteam:*\t@ALL\t0\nteam:*\t@team\t16\n',
  );
  if (opts.plugins) writeFileSync(join(s.root, 'conf/plugins.local.php'), `<?php\n${opts.plugins}\n`);
  const app = new App({ root: s.root, plugins: [jsonrpc] });
  const srv: Server = createServer((q, r) => void app.handle(q, r));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  return {
    s,
    app,
    url,
    close: async () => {
      await new Promise((r) => srv.close(r));
      s.cleanup();
    },
  };
}

export function basic(user: string): Record<string, string> {
  return user ? { authorization: 'Basic ' + Buffer.from(`${user}:${PASSWORDS[user]}`).toString('base64') } : {};
}

/** One JSON-RPC request; body is JSON-encoded unless it already is a string. */
export interface RpcReq {
  body: unknown;
  user?: string;
  headers?: Record<string, string>;
  path?: string;
  method?: string;
  ctype?: string;
}

export interface RpcRes {
  status: number;
  body: any;
}

const encode = (b: unknown) => (typeof b === 'string' ? b : JSON.stringify(b));

export async function kudoRpc(w: Wiki, reqs: RpcReq[]): Promise<RpcRes[]> {
  const out: RpcRes[] = [];
  for (const r of reqs) {
    const method = r.method ?? 'POST';
    const res = await fetch(`${w.url}/lib/exe/jsonrpc.php${r.path ?? ''}`, {
      method,
      headers: { 'content-type': r.ctype ?? 'application/json', cookie: `KUDOSID=${SESSION}`, ...basic(r.user ?? ''), ...r.headers },
      body: method === 'GET' || method === 'HEAD' ? undefined : encode(r.body),
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {}
    out.push({ status: res.status, body });
  }
  return out;
}

export function dokuRpc(w: Wiki, reqs: RpcReq[], index = false): RpcRes[] {
  const requests = reqs.map((r) => ({
    body: encode(r.body),
    path: r.path ?? '',
    method: r.method ?? 'POST',
    ctype: r.ctype ?? 'application/json',
    session: SESSION,
    headers: { ...basic(r.user ?? ''), ...r.headers },
  }));
  return dw('rpc', { requests, index }, w.s.root).map((x: any) => ({ status: x.status, body: x.body }));
}

/** core.* call shorthand: JSON-RPC 2.0 with positional or named params */
export function rpc(method: string, params: unknown = [], user = 'bob', extra: Partial<RpcReq> = {}): RpcReq {
  return { body: { jsonrpc: '2.0', id: 1, method, params }, user, ...extra };
}
