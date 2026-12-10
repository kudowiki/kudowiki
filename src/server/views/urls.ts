// URL scheme follows DokuWiki with userewrite=1 and useslash=1.

function idPath(id: string): string {
  return id.split(':').filter(Boolean).map(encodeURIComponent).join('/');
}

function query(params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

export function pageUrl(base: string, id: string, params: Record<string, string | number | null | undefined> = {}): string {
  return `${base}/${idPath(id)}${query(params)}`;
}

// Namespace start page: DokuWiki resolves a trailing slash to the namespace's start page.
export function nsUrl(base: string, ns: string): string {
  return ns ? `${base}/${idPath(ns)}/` : `${base}/`;
}

export function actionUrl(base: string, action: string, params: Record<string, string | number | null | undefined> = {}, id = ''): string {
  return pageUrl(base, id, { do: action, ...params });
}

export function mediaUrl(base: string, id: string, params: Record<string, string | number | null | undefined> = {}): string {
  return `${base}/_media/${idPath(id)}${query(params)}`;
}

// Changes on every server start; /assets/* with ?v= is served as immutable.
const ASSET_VERSION = Date.now().toString(36);

export function assetUrl(base: string, file: string): string {
  return `${base}/assets/${file}?v=${ASSET_VERSION}`;
}

export function namespaceOf(id: string): string {
  const i = id.lastIndexOf(':');
  return i < 0 ? '' : id.slice(0, i);
}

export function leafOf(id: string): string {
  return id.slice(id.lastIndexOf(':') + 1);
}
