import { esc } from './html.ts';
import { icon } from './icons.ts';
import { layout } from './layout.ts';
import type { Shell } from './types.ts';
import { actionUrl } from './urls.ts';

function state(s: Shell, title: string, text: string, actions: string): string {
  return layout(
    s,
    `<div class="doc"><section class="empty-state"><h1 class="empty-title">${esc(title)}</h1><p>${text}</p><div class="empty-actions">${actions}</div></section></div>`,
  );
}

export function notFound(s: Shell, what = 'This page'): string {
  return state(
    s,
    'Not found',
    `${esc(what)} does not exist or has moved.`,
    `<a class="btn btn-primary" href="${s.baseUrl}/">Go to the start page</a><a class="btn btn-quiet" href="${actionUrl(s.baseUrl, 'index')}">${icon('list')}<span>Browse all pages</span></a>`,
  );
}

export function denied(s: Shell): string {
  if (!s.user) {
    return state(
      s,
      'Log in to continue',
      'This page is only visible to team members.',
      `<a class="btn btn-primary" href="${actionUrl(s.baseUrl, 'login', {}, s.pageId)}">${icon('logIn')}<span>Log in</span></a>`,
    );
  }
  return state(
    s,
    'No access',
    `Your account, ${esc(s.user.login)}, does not have permission to do this. Ask a wiki admin if you need access.`,
    `<a class="btn" href="${s.baseUrl}/">Go to the start page</a>`,
  );
}
