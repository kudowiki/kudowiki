import { captchaField } from './account.ts';
import { esc, when } from './html.ts';
import { logoMark } from './icons.ts';
import { layout, notice } from './layout.ts';
import type { Shell } from './types.ts';
import { actionUrl, pageUrl } from './urls.ts';

// Field names (u, p, r) match DokuWiki's login form.
export function login(s: Shell, username = ''): string {
  const body = `<div class="auth">
<form class="auth-card" method="post" action="${pageUrl(s.baseUrl, s.pageId)}">
<input type="hidden" name="do" value="login">
<input type="hidden" name="sectok" value="${esc(s.csrf)}">
<input type="hidden" name="id" value="${esc(s.pageId)}">
<div class="auth-head">${logoMark(s.logoUrl)}<div><h1>Log in</h1><p>to edit ${esc(s.wikiTitle)}</p></div></div>
${s.messages.map((m) => notice(m.level, esc(m.text))).join('')}
<label class="field"><span>Username</span><input type="text" name="u" value="${esc(username)}" autocomplete="username" autocapitalize="none" spellcheck="false" required${username ? '' : ' autofocus'}></label>
<label class="field"><span>Password</span><input type="password" name="p" autocomplete="current-password" required${username ? ' autofocus' : ''}></label>
<label class="check"><input type="checkbox" name="r" value="1"><span>Keep me logged in on this device</span></label>
${captchaField(s.captcha)}
<button class="btn btn-primary btn-block" type="submit">Log in</button>
${when(s.account?.register || s.account?.resendpwd, `<p class="auth-links">${when(s.account?.register, `<a href="${actionUrl(s.baseUrl, 'register', {}, s.pageId)}">Register</a>`)}${when(s.account?.resendpwd, `<a href="${actionUrl(s.baseUrl, 'resendpwd', {}, s.pageId)}">Forgot your password?</a>`)}</p>`)}
</form>
</div>`;
  // Messages render inside the card instead of above the page.
  return layout({ ...s, messages: [] }, body);
}
