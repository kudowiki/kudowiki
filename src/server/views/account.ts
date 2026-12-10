import { esc, when } from './html.ts';
import { icon, logoMark } from './icons.ts';
import { layout, notice } from './layout.ts';
import type { CaptchaView, CardCaptcha, ProfileView, RegisterView, ResendView, Shell } from './types.ts';
import { actionUrl, pageUrl } from './urls.ts';

// Field names (login, fullname, email, pass, passchk, newpass, oldpass, save, card[], sel, pwauth)
// match DokuWiki's forms and the preregister plugin, whose pending entries store the posted fields.

function card(s: Shell, title: string, sub: string, inner: string, extra = ''): string {
  const body = `<div class="auth"><div class="auth-stack">
<div class="auth-card">
<div class="auth-head">${logoMark(s.logoUrl)}<div><h1>${esc(title)}</h1><p>${esc(sub)}</p></div></div>
${s.messages.map((m) => notice(m.level, esc(m.text))).join('')}
${inner}
</div>
${extra}
</div></div>`;
  return layout({ ...s, messages: [] }, body);
}

const hidden = (fields: Record<string, string>) =>
  Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join('\n');

/** The captcha plugin's challenge as a form field. */
export function captchaField(c: CaptchaView | null | undefined): string {
  if (!c) return '';
  const visual = c.mode === 'svg' || c.mode === 'svgaudio'
    ? `<span class="captcha-svg" style="width:${c.width}px;height:${c.height}px">${c.challenge}</span>`
    : c.mode === 'question' ? '' : `<span class="captcha-text${c.mode === 'js' ? ' captcha-js' : ''}">${c.challenge}</span>`;
  const audio = c.audioUrl
    ? `<a class="icon-btn captcha-audio" href="${esc(c.audioUrl)}" title="Download the letters as audio (.wav)" aria-label="Listen to the letters">${icon('volume')}</a>`
    : '';
  return `<div class="field captcha" data-captcha="${esc(c.mode)}">
<input type="hidden" name="${c.fieldSec}" value="${esc(c.secret)}">
<span id="captcha-label-${c.fieldIn.slice(0, 8)}">${esc(c.label)}</span>
${when(visual || audio, `<div class="captcha-row">${visual}${audio}</div>`)}
<input type="text" name="${c.fieldIn}" autocomplete="off" autocapitalize="characters" spellcheck="false" required aria-labelledby="captcha-label-${c.fieldIn.slice(0, 8)}">
<label class="captcha-hp" aria-hidden="true">Please keep this field empty: <input type="text" name="${c.fieldHp}" tabindex="-1" autocomplete="off"></label>
</div>`;
}

const SUITS: Record<string, [string, string]> = { H: ['♥', 'hearts'], S: ['♠', 'spades'], D: ['♦', 'diamonds'], C: ['♣', 'clubs'] };
const RANKS: Record<string, string> = { A: 'ace', J: 'jack', Q: 'queen', K: 'king' };

function cardFace(c: string): { face: string; name: string } {
  const [sym, suit] = SUITS[c.slice(-1)];
  const rank = c.slice(0, -1);
  return { face: `${rank} ${sym}`, name: `${RANKS[rank] ?? rank} of ${suit}` };
}

function cardsField(cc: CardCaptcha): string {
  const targets = cc.targets.map((t) => {
    const f = cardFace(t);
    return `<span class="card-face" title="${esc(f.name)}">${esc(f.face)}</span>`;
  });
  const boxes = cc.cards.map((c) => {
    const f = cardFace(c);
    return `<label class="check card-pick"><input type="checkbox" name="card[]" value="${esc(c)}" aria-label="${esc(f.name)}"><span class="card-face">${esc(f.face)}</span></label>`;
  });
  return `<fieldset class="field cards">
<legend>Check off the matching cards</legend>
<div class="card-targets" aria-label="Cards to match">${targets.join('')}</div>
<div class="card-grid">${boxes.join('')}</div>
</fieldset>`;
}

export function register(s: Shell, v: RegisterView): string {
  const base = s.baseUrl;
  if (v.done !== null) {
    const link = v.confirmUrl ? `<p class="field-hint"><a href="${esc(v.confirmUrl)}">${esc(v.confirmUrl)}</a></p>` : '';
    return card(s, 'Check your email', `to finish registering for ${s.wikiTitle}`, `${link}<p>${esc(v.done)}</p>
<a class="btn btn-block" href="${pageUrl(base, s.pageId)}">Back to the wiki</a>`);
  }
  const fields = hidden({
    sectok: s.csrf,
    do: v.preregister ? 'preregistercheck' : 'register',
    save: v.preregister ? '0' : '1',
    ...(v.cards ? { sel: v.cards.sel } : {}),
  });
  const pass = v.askPassword
    ? `<label class="field"><span>Password</span><input type="password" name="pass" autocomplete="new-password" required></label>
<label class="field"><span>Password, once again</span><input type="password" name="passchk" autocomplete="new-password" required></label>`
    : '';
  const inner = `<form method="post" action="${pageUrl(base, s.pageId)}" class="auth-form">
${fields}
<label class="field"><span>Username</span><input type="text" name="login" value="${esc(v.login)}" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
${pass}
<label class="field"><span>Real name</span><input type="text" name="fullname" value="${esc(v.fullname)}" autocomplete="name" required></label>
<label class="field"><span>Email</span><input type="email" name="email" value="${esc(v.email)}" autocomplete="email" required></label>
${v.cards ? cardsField(v.cards) : ''}
${captchaField(s.captcha)}
<button class="btn btn-primary btn-block" type="submit"${v.preregister ? ' name="preregister" value="Submit"' : ''}>Register</button>
</form>
<p class="auth-links"><span>Already have an account?</span><a href="${actionUrl(base, 'login', {}, s.pageId)}">Log in</a></p>`;
  const sub = v.askPassword ? `for an account on ${s.wikiTitle}` : `for an account on ${s.wikiTitle}. Your password is sent by email.`;
  return card(s, 'Register', sub, inner);
}

export function profile(s: Shell, v: ProfileView): string {
  const base = s.baseUrl;
  const confirm = (id: string) =>
    v.confirm ? `<label class="field"><span>Current password</span><input type="password" name="oldpass" id="${id}" autocomplete="current-password" required></label>` : '';
  const pass = v.canPass
    ? `<label class="field"><span>New password <small>(leave empty to keep the current one)</small></span><input type="password" name="newpass" autocomplete="new-password"></label>
<label class="field"><span>New password, once again</span><input type="password" name="passchk" autocomplete="new-password"></label>`
    : '';
  const inner = `<form method="post" action="${pageUrl(base, s.pageId)}" class="auth-form">
${hidden({ sectok: s.csrf, do: 'profile', save: '1' })}
<label class="field"><span>Username</span><input type="text" value="${esc(v.login)}" disabled></label>
<label class="field"><span>Real name</span><input type="text" name="fullname" value="${esc(v.fullname)}" autocomplete="name"${v.canName ? '' : ' disabled'}></label>
<label class="field"><span>Email</span><input type="email" name="email" value="${esc(v.email)}" autocomplete="email"${v.canMail ? '' : ' disabled'}></label>
${pass}
${confirm('oldpass-profile')}
<button class="btn btn-primary btn-block" type="submit">Save profile</button>
</form>`;
  const del = v.canDelete
    ? `<form class="auth-card auth-form" method="post" action="${pageUrl(base, s.pageId)}">
${hidden({ sectok: s.csrf, do: 'profile_delete', delete: '1' })}
<div class="auth-head"><div><h2>Delete account</h2><p>This removes your account from ${esc(s.wikiTitle)}. It cannot be undone.</p></div></div>
<label class="check"><input type="checkbox" name="confirm_delete" value="1" required><span>I want to remove my account</span></label>
${confirm('oldpass-delete')}
<button class="btn btn-block" type="submit">${icon('x')}<span>Remove my account</span></button>
</form>`
    : '';
  return card(s, 'Update profile', `your account on ${s.wikiTitle}`, inner, del);
}

export function resendpwd(s: Shell, v: ResendView): string {
  const base = s.baseUrl;
  if (v.token) {
    const inner = `<form method="post" action="${pageUrl(base, s.pageId, { do: 'resendpwd', pwauth: v.token })}" class="auth-form">
${hidden({ sectok: s.csrf, do: 'resendpwd', pwauth: v.token, token: v.token })}
<label class="field"><span>New password</span><input type="password" name="pass" autocomplete="new-password" required autofocus></label>
<label class="field"><span>New password, once again</span><input type="password" name="passchk" autocomplete="new-password" required></label>
<button class="btn btn-primary btn-block" type="submit">Set new password</button>
</form>`;
    return card(s, 'Set a new password', `for your account on ${s.wikiTitle}`, inner);
  }
  const inner = `<form method="post" action="${pageUrl(base, s.pageId)}" class="auth-form">
${hidden({ sectok: s.csrf, do: 'resendpwd', save: '1' })}
<label class="field"><span>Username</span><input type="text" name="login" value="${esc(v.login)}" autocomplete="username" autocapitalize="none" spellcheck="false" required autofocus></label>
${captchaField(s.captcha)}
<button class="btn btn-primary btn-block" type="submit">Send reset link</button>
</form>
<p class="auth-links"><span>Remembered it?</span><a href="${actionUrl(base, 'login', {}, s.pageId)}">Log in</a></p>`;
  return card(s, 'Forgot your password?', 'We send a link to the email address of your account.', inner);
}
