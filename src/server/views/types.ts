import type { Prefs } from '../prefs.ts';

// Data the server hands to the view layer. Views are pure functions returning HTML strings.

export interface NavUser {
  login: string;
  name: string;
  isAdmin: boolean;
}

export interface TreeNode {
  id: string; // full page id or namespace id
  title: string; // first heading or last id segment
  kind: 'page' | 'ns';
  children?: TreeNode[]; // loaded namespaces only; others lazy-load via /_api/tree?ns=
}

export interface Breadcrumb {
  id: string;
  title: string;
  exists: boolean;
}

export interface Shell {
  wikiTitle: string;
  logoUrl?: string | null; // the wiki's own logo from media (wiki:logo.svg etc.), as DokuWiki's template looks it up
  prefs?: Prefs | null; // signed-in user's stored theme; otherwise the browser's localStorage applies
  baseUrl: string; // '' or '/subdir', no trailing slash
  pageId: string; // current id ('' on non-page screens)
  pageTitle: string; // used in <title>
  user: NavUser | null;
  perm: number; // ACL level for pageId, cumulative: 1 read, 2 edit, 4 create, 8 upload, 16 delete
  breadcrumbs: Breadcrumb[]; // namespace path of pageId
  tree: TreeNode[]; // root namespace, expanded along pageId
  action: string; // 'show', 'edit', 'revisions', 'diff', 'search', 'index', 'media', 'login', 'recent', ...
  messages: { level: 'info' | 'success' | 'error'; text: string }[];
  csrf: string; // sectok, must be sent with POST forms as field 'sectok'
  canMove: boolean; // page can be renamed/moved by this user
  account?: AccountLinks; // account actions available to this visitor
  captcha?: CaptchaView | null; // captcha plugin challenge for the form on this screen
}

export interface AccountLinks {
  register: boolean;
  resendpwd: boolean;
  profile: boolean;
}

export interface CaptchaView {
  mode: string; // captcha plugin mode: js, text, math, question, svg, svgaudio
  label: string;
  fieldIn: string; // answer field
  fieldSec: string; // encrypted challenge
  fieldHp: string; // honeypot, must stay empty
  secret: string;
  challenge: string; // escaped text or inline SVG markup
  audioUrl: string | null;
  width: number;
  height: number;
  lettercount: number;
}

/** preregister plugin's card-matching captcha */
export interface CardCaptcha {
  sel: string; // the three target cards, concatenated
  targets: string[];
  cards: string[]; // ten cards in random order, posted as card[]
}

export interface RegisterView {
  login: string;
  fullname: string;
  email: string;
  askPassword: boolean; // autopasswd off
  preregister: boolean; // form posts to do=preregistercheck
  cards: CardCaptcha | null;
  done: string | null; // confirmation text after a preregistration
  confirmUrl: string | null; // shown instead of mailing it (send_confirm off)
}

export interface ProfileView {
  login: string;
  fullname: string;
  email: string;
  canName: boolean;
  canMail: boolean;
  canPass: boolean;
  confirm: boolean; // profileconfirm: current password required
  canDelete: boolean;
}

export interface ResendView {
  token: string | null; // pwauth token in the set-password phase
  login: string;
}

export interface PageView {
  html: string; // rendered wiki content, DokuWiki-compatible class names
  toc: { id: string; title: string; level: number }[];
  exists: boolean;
  rev: number | null; // non-null when viewing an old revision
  lastModified: number | null; // unix seconds
  lastEditor: string | null; // display name
  lockedBy: string | null;
}

export interface RevisionRow {
  date: number;
  type: 'C' | 'E' | 'e' | 'D' | 'R';
  user: string; // display name or IP
  summary: string;
  sizechange: number;
  current: boolean;
}

export interface DiffLine {
  kind: 'ctx' | 'add' | 'del' | 'gap';
  left: number | null;
  right: number | null;
  html: string; // escaped text, with <ins>/<del> for intra-line changes
}

export interface DiffView {
  left: { rev: number | null; label: string };
  right: { rev: number | null; label: string };
  lines: DiffLine[];
}

export interface SearchHit {
  id: string;
  title: string;
  snippet: string; // escaped HTML with <mark>
  score: number;
}

export interface RecentRow {
  id: string;
  title: string;
  date: number;
  type: 'C' | 'E' | 'e' | 'D' | 'R';
  user: string;
  summary: string;
  sizechange: number;
  media: boolean;
}

export interface MediaItem {
  id: string;
  name: string;
  size: number;
  mtime: number;
  mime: string;
  isImage: boolean;
  thumbTok: string; // fetch token for the w=480 thumbnail
  width?: number;
  height?: number;
}

export interface EditView {
  text: string; // raw DokuWiki markup
  docJson: string; // ProseMirror doc JSON for the WYSIWYG editor
  rev: number | null;
  section: { start: number; end: number } | null;
  summary: string;
  lockExpires: number; // unix seconds
  dateAtLoad: number; // mtime the edit was based on, posted back as 'date'
  preview?: string; // rendered HTML of the submitted text after do=preview
}

export interface MediaView {
  ns: string; // current media namespace, '' for the root
  namespaces: string[]; // full ids of direct child namespaces
  items: MediaItem[];
}

export interface RenameView {
  newId: string;
  error: string | null;
  backlinks: string[]; // ids of pages linking here
}
