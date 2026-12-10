// Account actions: DokuWiki's register(), updateprofile(), auth_deleteprofile() and
// act_resendpwd() (inc/auth.php), the preregister plugin's confirmation step, and the
// captcha plugin's checks on save and login.

import { accessSync, constants, existsSync, statSync, unlinkSync } from 'node:fs';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { join } from 'node:path';
import type { App, Req } from './app.ts';
import { cookie } from './app.ts';
import * as views from './views/index.ts';
import type { AccountLinks, CaptchaView, CardCaptcha, Shell } from './views/types.ts';
import { AUTH } from '../auth/acl.ts';
import { PhpArray, phpSerializeBytes, phpUnserialize, type PhpValue } from '../php/serialize.ts';
import { readFile, readRaw, saveFile } from '../wiki/io.ts';
import { cleanName, isValidMail, rawLocale, sendMail, type Mail, type MailEnv } from './mail.ts';
import { LANG as CAPTCHA_LANG, captchaApplies, captchaConf, captchaFor, clientIps, ipCounter, loginDenied, loginNeedsCaptcha } from '../plugins/captcha.ts';

// inc/lang/en/lang.php and lib/plugins/authplain/lang/en/lang.php
const LANG = {
  regmissing: 'Sorry, you must fill in all fields.',
  regsuccess: 'The user has been created and the password was sent by email.',
  regsuccess2: 'The user has been created.',
  regfail: 'The user could not be created.',
  regmailfail: 'Looks like there was an error on sending the password mail. Please contact the admin!',
  regbadmail: 'The given email address looks invalid - if you think this is an error, contact the admin',
  regbadpass: 'The two given passwords are not identical, please try again.',
  regpwmail: 'Your DokuWiki password',
  profna: 'This wiki does not support profile modification',
  profnochange: 'No changes, nothing to do.',
  profnoempty: 'An empty name or email address is not allowed.',
  profchanged: 'User profile successfully updated.',
  profnodelete: 'This wiki does not support deleting users',
  profdeleted: 'Your user account has been deleted from this wiki',
  profconfdeletemissing: 'Confirmation check box not ticked',
  proffail: 'User profile was not updated.',
  badpassconfirm: 'Sorry, the password was wrong',
  resendna: 'This wiki does not support password resending.',
  resendpwdmissing: 'Sorry, you must fill in all fields.',
  resendpwdnouser: "Sorry, we can't find this user in our database.",
  resendpwdbadauth: 'Sorry, this auth code is not valid. Make sure you used the complete confirmation link.',
  resendpwdconfirm: 'A confirmation link has been sent by email.',
  resendpwdsuccess: 'Your new password has been sent by email.',
  mail_new_user: 'new user:',
  userexists: 'Sorry, a user with this login already exists.',
  protected: 'Data for user %s is protected and can not be modified or deleted.',
};

// lib/plugins/preregister/lang/en/lang.php
const PREREG = {
  old_confirmation: 'This confirmation id is no longer valid. The user may already have been created.',
  bad_email: 'Invalid email address: ',
  uid_inuse: 'userid is already in use: ',
  cards_nomatch: 'Your selections do not match the cards; please try again.',
  confirmation:
    'An email with a confirmation link has been sent to your email address.  Either click on that link or paste it ' +
    ' into your browser.  You will then be registered and will receive your password. ',
  email_problem: 'A problem occurred in sending your confirmation link to your email address. You might try again later.',
  screen_confirm: 'Click on the above link to confirm your registration. You will then be sent an email with  your password.',
  email_confirm: 'Either click on this link or paste it into your browser to complete your registration: ',
  subject_confirm: 'Confirm Your Registration',
};

type Level = Shell['messages'][number]['level'];
const msg = (req: Req, text: string, level: Level = 'error') => req.messages.push({ level, text });

const phpTrim = (s: string) => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
/** PHP empty() / boolean cast of a string */
const falsy = (s: string | null | undefined) => !s || s === '0';
const cleanField = (s: string) => phpTrim(s.replace(/[\x00-\x1f:<>&%,;]+/g, ''));
const md5 = (s: string | Buffer) => createHash('md5').update(s).digest('hex');

/** authplain's capabilities depend on a writable users file; without useacl there is no auth at all. */
function authWritable(app: App): boolean {
  if (!Number(app.wiki.conf.useacl)) return false;
  try {
    accessSync(app.users.file, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** actionOK() for the account actions */
export function actionOK(app: App, action: string): boolean {
  const conf = app.wiki.conf;
  const disabled = String(conf.disableactions ?? '').split(',').map((s) => s.trim());
  const writable = authWritable(app);
  if ((conf.openregister !== undefined && !Number(conf.openregister)) || !writable) disabled.push('register');
  if ((conf.resendpasswd !== undefined && !Number(conf.resendpasswd)) || !writable) disabled.push('resendpwd');
  if (!writable) disabled.push('profile', 'profile_delete');
  return !disabled.includes(action);
}

/** auth_pwgen() */
export function pwgen(): string {
  const c = 'bcdfghjklmnprstvwz';
  const v = 'aeiou';
  const a = c + v;
  const s = '!$%&?+*~#-_:.;,';
  let p = '';
  for (let i = 0; i < 3; i++) p += c[randomInt(c.length)] + v[randomInt(v.length)] + a[randomInt(a.length)];
  return p + s[randomInt(s.length)] + randomInt(10, 100);
}

/** authplain cleanUser() */
function cleanUser(app: App, user: string): string {
  return app.wiki.cleanID(user.replace(/[:/;]/g, app.wiki.idConf.sepchar));
}

function originOf(app: App, req: Req): string {
  return String(app.wiki.conf.baseurl ?? '').replace(/\/$/, '') || app.origin(req);
}

/** wl($id, $params, true, '&') */
function absUrl(app: App, req: Req, id: string, params: Record<string, string>): string {
  return originOf(app, req) + app.pageUrl(id || app.wiki.start, new URLSearchParams(params).toString());
}

function mailEnv(app: App, req: Req): MailEnv {
  const u = req.who.user ? app.users.get(req.who.user) : undefined;
  return {
    conf: app.wiki.conf,
    docuUrl: originOf(app, req) + app.base,
    base: app.base,
    user: req.who.user,
    name: u?.name ?? '',
    mail: u?.mail ?? '',
    ip: clientIps(app.wiki.conf, req.raw).join(','),
    browser: String(req.raw.headers['user-agent'] ?? ''),
  };
}

const send = (app: App, req: Req, m: Mail) => sendMail(mailEnv(app, req), m);

/** auth_sendPassword() */
async function sendPassword(app: App, req: Req, login: string, password: string): Promise<boolean> {
  const u = app.users.get(cleanUser(app, login));
  if (!u?.mail) return false;
  return send(app, req, {
    to: `${cleanName(u.name)} <${u.mail}>`,
    subject: LANG.regpwmail,
    text: rawLocale(app.wiki.paths.conf, 'password'),
    rep: { FULLNAME: u.name, LOGIN: u.login, PASSWORD: password },
  });
}

/** register(): the input is the posted form, or a confirmed preregister entry. */
async function register(app: App, req: Req, post: (name: string) => string): Promise<boolean> {
  const conf = app.wiki.conf;
  if (falsy(post('save'))) return false;
  if (!actionOK(app, 'register')) return false;
  const login = phpTrim(cleanUser(app, post('login')));
  const fullname = cleanField(post('fullname'));
  const email = cleanField(post('email'));
  let pass = post('pass');
  const passchk = post('passchk');
  if (falsy(login) || falsy(fullname) || falsy(email)) return !msg(req, LANG.regmissing);
  const autopasswd = Number(conf.autopasswd ?? 1);
  if (autopasswd) pass = pwgen();
  else if (falsy(pass) || falsy(passchk)) return !msg(req, LANG.regmissing);
  else if (pass !== passchk) return !msg(req, LANG.regbadpass);
  if (!isValidMail(email)) return !msg(req, LANG.regbadmail);
  if (app.users.get(login)) {
    msg(req, LANG.userexists);
    return !msg(req, LANG.regfail);
  }
  if (!app.users.create({ login, pass, name: fullname, mail: email, grps: [String(conf.defaultgroup ?? 'user')] })) return !msg(req, LANG.regfail);
  if (conf.registernotify) {
    await send(app, req, {
      bcc: String(conf.registernotify),
      subject: `${LANG.mail_new_user} ${login}`,
      text: rawLocale(app.wiki.paths.conf, 'registermail'),
      rep: { NEWUSER: login, NEWNAME: fullname, NEWEMAIL: email },
    });
  }
  if (!autopasswd) return !!msg(req, LANG.regsuccess2, 'success');
  if (await sendPassword(app, req, login, pass)) return !!msg(req, LANG.regsuccess, 'success');
  return !msg(req, LANG.regmailfail);
}

// --- preregister plugin ---

/** check_captcha_selection(); null when the plugin is off. */
export function preregisterMode(app: App): 'none' | 'builtin' | 'captcha' | string | null {
  if (!app.wiki.pluginEnabled('preregister')) return null;
  const mode = String(app.wiki.plugin('preregister').captcha ?? 'builtin');
  if (!captchaConf(app.wiki)) return /captcha/.test(mode) ? 'builtin' : mode;
  if (mode === 'none' || mode === 'builtin') return mode;
  return 'captcha';
}

function preregConf(app: App) {
  const c = app.wiki.plugin('preregister');
  return { sendConfirm: Number(c.send_confirm ?? 1) };
}

/** get_cards() and format_cards(): ten of 52 cards, the first three are the ones to match. */
function cardCaptcha(): CardCaptcha {
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const deck = ['H', 'C', 'D', 'S'].flatMap((suit) => ranks.map((r) => r + suit));
  shuffle(deck);
  const cards = deck.slice(0, 10);
  const targets = cards.slice(0, 3);
  shuffle(cards);
  return { sel: targets.join(''), targets, cards };
}

function shuffle<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
}

function dbFile(app: App): string {
  return app.wiki.metaFN('preregister:db', '.ser');
}

function readDb(app: App): PhpArray {
  const raw = readRaw(dbFile(app));
  if (!raw?.length) return new PhpArray();
  try {
    const v = phpUnserialize(raw);
    return v instanceof PhpArray ? v : new PhpArray();
  } catch {
    return new PhpArray();
  }
}

function writeDb(app: App, data: PhpArray) {
  saveFile(app.wiki.io, dbFile(app), phpSerializeBytes(data));
}

/** $_POST as PHP builds it from the form body, including name[] and name[key] arrays. */
export function phpPost(form: URLSearchParams): PhpArray {
  const out = new PhpArray();
  for (const [rawName, value] of form) {
    const m = /^([^[]+)\[([^\]]*)\]/.exec(rawName);
    const name = (m ? m[1] : rawName).replace(/[ .[]/g, '_');
    if (!m) {
      out.set(name, value);
      continue;
    }
    let arr = out.get(name);
    if (!(arr instanceof PhpArray)) out.set(name, (arr = new PhpArray()));
    const a = arr as PhpArray;
    if (m[2] === '') {
      let next = 0;
      for (const k of a.keys()) if (typeof k === 'number' && k >= next) next = k + 1;
      a.set(next, value);
    } else a.set(m[2], value);
  }
  return out;
}

const str = (v: PhpValue | undefined): string => (typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : typeof v === 'number' ? String(v) : '');

function registerView(app: App, req: Req, id: string, done: string | null = null, confirmUrl: string | null = null): void {
  const mode = preregisterMode(app);
  const shell = app.shell(req, id, 'register', 'Register');
  const f = (k: string) => req.form.get(k) ?? '';
  app.html(
    req,
    views.register(shell, {
      login: f('login'),
      fullname: f('fullname'),
      email: f('email'),
      askPassword: !Number(app.wiki.conf.autopasswd ?? 1),
      preregister: mode !== null,
      cards: mode === 'builtin' ? cardCaptcha() : null,
      done,
      confirmUrl,
    }),
  );
}

function loginView(app: App, req: Req, id: string, username = ''): void {
  app.html(req, views.login(app.shell(req, id, 'login', 'Log in'), username));
}

function disabled(app: App, req: Req, id: string, act: string) {
  msg(req, `Action disabled: ${act}`);
  return app.show(req, id);
}

async function registerAction(app: App, req: Req, id: string) {
  if (!actionOK(app, 'register')) return disabled(app, req, id, 'register');
  if (req.who.user) return app.redirect(req, app.pageUrl(id));
  const post = req.raw.method === 'POST';
  if (post) app.checkCsrf(req);
  // with preregister the form posts to preregistercheck; a direct registration would skip the confirmation
  if (post && preregisterMode(app) === null && !falsy(req.form.get('save'))) {
    const c = captchaFor(app, req, id);
    if (captchaApplies(c, req.who.user) && !c.check((k) => app.param(req, k) ?? '')) msg(req, CAPTCHA_LANG.testfailed);
    else if (await register(app, req, (k) => req.form.get(k) ?? '')) return loginView(app, req, id, cleanUser(app, req.form.get('login') ?? ''));
  }
  registerView(app, req, id);
}

async function preregisterCheck(app: App, req: Req, id: string) {
  const mode = preregisterMode(app)!;
  const prereg = req.query.get('prereg');
  if (prereg) {
    if (!/^[a-f0-9]{32}$/.test(prereg)) return app.show(req, id);
    const data = readDb(app);
    const entry = data.get(prereg);
    if (!(entry instanceof PhpArray)) {
      msg(req, PREREG.old_confirmation, 'info');
      return loginView(app, req, id);
    }
    const fields = new Map([...entry].map(([k, v]) => [String(k), str(v)]));
    fields.set('save', '1');
    if (await register(app, req, (k) => fields.get(k) ?? '')) {
      data.delete(prereg);
      writeDb(app, data);
      return loginView(app, req, id, cleanUser(app, fields.get('login') ?? ''));
    }
    return loginView(app, req, id);
  }
  if (req.raw.method !== 'POST') return registerView(app, req, id);
  app.checkCsrf(req);
  const f = (k: string) => req.form.get(k) ?? '';
  if (!f('login')) {
    msg(req, 'missing login: please fill out all fields', 'info');
    return registerView(app, req, id);
  }
  if (!f('fullname')) {
    msg(req, 'missing Real Name: please fill out all fields', 'info');
    return registerView(app, req, id);
  }
  if (mode === 'captcha' && !captchaFor(app, req, id)!.check((k) => app.param(req, k) ?? '')) {
    msg(req, CAPTCHA_LANG.testfailed);
    return registerView(app, req, id);
  }
  if (app.users.get(f('login'))) {
    msg(req, PREREG.uid_inuse + f('login'));
    return registerView(app, req, id);
  }
  if (mode === 'builtin') {
    const cards = req.form.getAll('card[]');
    const sel = f('sel');
    if (!cards.length || cards.some((c) => !sel.includes(c))) {
      msg(req, PREREG.cards_nomatch);
      return registerView(app, req, id);
    }
  }
  const index = md5(Buffer.concat([randomBytes(16), Buffer.from(String(Date.now()))]));
  const url = absUrl(app, req, id, { do: 'preregistercheck', prereg: index });
  const email = f('email');
  let done: string | null = null;
  let shown: string | null = null;
  if (preregConf(app).sendConfirm) {
    if (!isValidMail(email)) {
      msg(req, PREREG.bad_email + email, 'info');
      return registerView(app, req, id);
    }
    const ok = await send(app, req, { to: email, subject: PREREG.subject_confirm, text: `${PREREG.email_confirm}\n\n@URL@\n\n`, rep: { url } });
    if (!ok) {
      msg(req, PREREG.email_problem);
      return registerView(app, req, id);
    }
    done = PREREG.confirmation;
  } else {
    done = PREREG.screen_confirm;
    shown = url;
  }
  const data = readDb(app);
  const entry = phpPost(req.form);
  entry.set('savetime', Math.floor(Date.now() / 1000));
  data.set(index, entry);
  writeDb(app, data);
  registerView(app, req, id, done, shown);
}

// --- profile ---

function reissueLogin(app: App, req: Req, user: string) {
  const exp = Number((req.cookies.KUDOAUTH ?? '').split('.')[1] ?? 0);
  const sticky = exp - Date.now() / 1000 > 2 * 86400;
  const days = sticky ? 365 : 1;
  req.setCookies.push(cookie('KUDOAUTH', app.signer.loginToken(user, app.users.get(user)!.pass, days), app.base, sticky ? days * 86400 : null));
}

/** updateprofile() */
function updateProfile(app: App, req: Req): boolean {
  const conf = app.wiki.conf;
  const user = req.who.user;
  const f = (k: string) => req.form.get(k) ?? '';
  if (falsy(f('save'))) return false;
  if (!actionOK(app, 'profile')) return !msg(req, LANG.profna);
  const pass = f('newpass');
  if (pass !== f('passchk')) return !msg(req, LANG.regbadpass);
  const name = cleanField(f('fullname'));
  const mail = cleanField(f('email'));
  if (falsy(name) || falsy(mail)) return !msg(req, LANG.profnoempty);
  if (!isValidMail(mail)) return !msg(req, LANG.regbadmail);
  const changes: { name: string; mail: string; pass?: string } = { name, mail };
  if (!falsy(pass)) changes.pass = pass;
  if (Number(conf.profileconfirm ?? 1) && !app.users.checkPass(user, f('oldpass'))) return !msg(req, LANG.badpassconfirm);
  if (app.users.get(user)?.protected) msg(req, LANG.protected.replace('%s', user));
  if (!app.users.modify(user, changes)) return !msg(req, LANG.proffail);
  if (changes.pass) reissueLogin(app, req, user);
  return true;
}

function profileView(app: App, req: Req, id: string) {
  const u = app.users.get(req.who.user)!;
  const writable = authWritable(app);
  const shell = app.shell(req, id, 'profile', 'Update profile');
  app.html(
    req,
    views.profile(shell, {
      login: u.login,
      fullname: req.form.get('fullname') ?? u.name,
      email: req.form.get('email') ?? u.mail,
      canName: writable,
      canMail: writable,
      canPass: writable,
      confirm: !!Number(app.wiki.conf.profileconfirm ?? 1),
      canDelete: actionOK(app, 'profile_delete'),
    }),
  );
}

function profileAction(app: App, req: Req, id: string) {
  if (!req.who.user) return app.redirect(req, app.pageUrl(id, 'do=login'));
  if (!actionOK(app, 'profile')) return disabled(app, req, id, 'profile');
  if (req.raw.method === 'POST') {
    app.checkCsrf(req);
    if (updateProfile(app, req)) {
      msg(req, LANG.profchanged, 'success');
      return app.show(req, id);
    }
  }
  profileView(app, req, id);
}

/** auth_deleteprofile() */
function deleteProfileAction(app: App, req: Req, id: string) {
  if (!req.who.user) return app.redirect(req, app.pageUrl(id, 'do=login'));
  if (!authWritable(app)) return disabled(app, req, id, 'profile_delete');
  const f = (k: string) => req.form.get(k) ?? '';
  if (req.raw.method === 'POST' && !falsy(f('delete'))) {
    app.checkCsrf(req);
    const user = req.who.user;
    if (!actionOK(app, 'profile_delete')) msg(req, LANG.profnodelete);
    else if (falsy(f('confirm_delete'))) msg(req, LANG.profconfdeletemissing);
    else if (Number(app.wiki.conf.profileconfirm ?? 1) && !app.users.checkPass(user, f('oldpass'))) msg(req, LANG.badpassconfirm);
    else if (app.users.get(user)?.protected) msg(req, LANG.protected.replace('%s', user));
    else if (app.users.delete(user)) {
      req.setCookies.push(cookie('KUDOAUTH', '', app.base, 0));
      req.who = { user: '', groups: [] };
      msg(req, LANG.profdeleted, 'success');
      return app.show(req, id);
    }
  }
  req.form.delete('fullname');
  req.form.delete('email');
  profileView(app, req, id);
}

// --- resendpwd ---

function tokenFile(app: App, token: string): string {
  return join(app.wiki.paths.cachedir, token[0], `${token}.pwauth`);
}

/** act_resendpwd(); true ends on the login screen. */
async function resendpwd(app: App, req: Req, id: string): Promise<{ done: boolean; token: string | null }> {
  const conf = app.wiki.conf;
  if (!actionOK(app, 'resendpwd')) return { done: !msg(req, LANG.resendna), token: null };
  const token = (app.param(req, 'pwauth') ?? '').replace(/[^a-f0-9]+/g, '');
  if (token) {
    const file = tokenFile(app, token);
    if (!existsSync(file)) return { done: !msg(req, LANG.resendpwdbadauth), token: null };
    if (Date.now() / 1000 - statSync(file).mtimeMs / 1000 > 3 * 86400) {
      unlinkSync(file);
      return { done: !msg(req, LANG.resendpwdbadauth), token: null };
    }
    const user = readFile(file);
    const u = app.users.get(user);
    if (!u?.mail) return { done: !msg(req, LANG.resendpwdnouser), token };
    if (!Number(conf.autopasswd ?? 1)) {
      const pass = app.param(req, 'pass') ?? '';
      if (!pass) return { done: false, token };
      if (req.raw.method === 'POST') app.checkCsrf(req);
      if (pass !== (app.param(req, 'passchk') ?? '')) return { done: !msg(req, LANG.regbadpass), token };
      if (!app.users.modify(user, { pass })) return { done: !msg(req, LANG.proffail), token };
    } else {
      const pass = pwgen();
      if (!app.users.modify(user, { pass })) return { done: !msg(req, LANG.proffail), token };
      if (await sendPassword(app, req, user, pass)) msg(req, LANG.resendpwdsuccess, 'success');
      else msg(req, LANG.regmailfail);
    }
    unlinkSync(file);
    return { done: true, token: null };
  }
  if (req.raw.method !== 'POST' || falsy(req.form.get('save'))) return { done: false, token: null };
  app.checkCsrf(req);
  const c = captchaFor(app, req, id);
  if (captchaApplies(c, req.who.user) && !c.check((k) => app.param(req, k) ?? '')) return { done: !msg(req, CAPTCHA_LANG.testfailed), token: null };
  const login = req.form.get('login') ?? '';
  if (!login) return { done: !msg(req, LANG.resendpwdmissing), token: null };
  const user = phpTrim(cleanUser(app, login));
  const u = app.users.get(user);
  if (!u?.mail) return { done: !msg(req, LANG.resendpwdnouser), token: null };
  const tok = md5(randomBytes(16));
  saveFile(app.wiki.io, tokenFile(app, tok), user);
  const ok = await send(app, req, {
    to: `${u.name} <${u.mail}>`,
    subject: LANG.regpwmail,
    text: rawLocale(app.wiki.paths.conf, 'pwconfirm'),
    rep: { FULLNAME: u.name, LOGIN: user, CONFIRM: absUrl(app, req, '', { do: 'resendpwd', pwauth: tok }) },
  });
  if (ok) msg(req, LANG.resendpwdconfirm, 'success');
  else msg(req, LANG.regmailfail);
  return { done: true, token: null };
}

async function resendpwdAction(app: App, req: Req, id: string) {
  const conf = app.wiki.conf;
  if ((conf.resendpasswd !== undefined && !Number(conf.resendpasswd)) || !authWritable(app)) return disabled(app, req, id, 'resendpwd');
  const r = await resendpwd(app, req, id);
  if (r.done) return loginView(app, req, id);
  const setPass = !Number(conf.autopasswd ?? 1) && r.token;
  const shell = app.shell(req, id, setPass ? 'setpwd' : 'resendpwd', setPass ? 'Set a new password' : 'Forgot your password?');
  app.html(req, views.resendpwd(shell, { token: setPass ? r.token : null, login: req.form.get('login') ?? '' }));
}

// --- captcha plugin on save and login ---

async function loginAction(app: App, req: Req, id: string): Promise<boolean> {
  const conf = captchaConf(app.wiki);
  const user = req.form.get('u') ?? '';
  if (!conf || req.raw.method !== 'POST' || user === '') return false;
  app.checkCsrf(req);
  const refuse = (text: string) => {
    msg(req, text);
    app.html(req, views.login(app.shell(req, id, 'login', 'Log in'), user.trim()), 401);
    return true;
  };
  const denied = loginDenied(app, req, conf);
  if (denied) return refuse(denied);
  if (loginNeedsCaptcha(app, req, conf) && !captchaFor(app, req, id)!.check((k) => app.param(req, k) ?? '')) return refuse(CAPTCHA_LANG.testfailed);
  const count = conf.loginprotect > 1 || conf.logindenial > 0;
  // counted before the response is rendered, so the form after the third failure has the captcha
  if (count) ipCounter(app, req, conf).increment();
  await app.login(req, id);
  if (count && req.res.statusCode === 303) ipCounter(app, req, conf).reset();
  return true;
}

function saveAction(app: App, req: Req, id: string): boolean {
  if (req.raw.method !== 'POST') return false;
  const c = captchaFor(app, req, id);
  if (!captchaApplies(c, req.who.user) || c.check((k) => app.param(req, k) ?? '')) return false;
  msg(req, CAPTCHA_LANG.testfailed);
  app.edit(req, id, true);
  return true;
}

/** Handles the account actions and the captcha checks; false leaves the action to App.dispatch(). */
export async function accountDispatch(app: App, req: Req, id: string, act: string): Promise<boolean> {
  switch (act) {
    case 'register':
      await registerAction(app, req, id);
      return true;
    case 'preregistercheck':
      if (preregisterMode(app) === null) return false;
      await preregisterCheck(app, req, id);
      return true;
    case 'profile':
      profileAction(app, req, id);
      return true;
    case 'profile_delete':
      deleteProfileAction(app, req, id);
      return true;
    case 'resendpwd':
      await resendpwdAction(app, req, id);
      return true;
    case 'login':
      return loginAction(app, req, id);
    case 'save':
      return saveAction(app, req, id);
  }
  return false;
}

/** Shell fields: available account links and the captcha for the form on this screen. */
export function accountShell(app: App, req: Req, id: string, action: string): { account: AccountLinks; captcha: CaptchaView | null } {
  const user = req.who.user;
  const account = {
    register: !user && actionOK(app, 'register'),
    resendpwd: !user && actionOK(app, 'resendpwd'),
    profile: !!user && actionOK(app, 'profile'),
  };
  if (!['login', 'edit', 'register', 'resendpwd'].includes(action)) return { account, captcha: null };
  const c = captchaFor(app, req, id);
  if (!c) return { account, captcha: null };
  let show = false;
  if (action === 'login') show = !user && loginNeedsCaptcha(app, req, c.conf);
  else if (action === 'edit') show = captchaApplies(c, user) && app.perm(id, req.who) >= AUTH.EDIT;
  else if (action === 'register') {
    const mode = preregisterMode(app);
    show = mode === null ? captchaApplies(c, user) : mode === 'captcha';
  } else show = captchaApplies(c, user);
  return { account, captcha: show ? c.challenge() : null };
}
