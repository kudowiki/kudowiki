const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

// Joins optional class names, skipping falsy entries.
export function cls(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(' ');
}

export function when(cond: unknown, html: string | (() => string)): string {
  if (!cond) return '';
  return typeof html === 'function' ? html() : html;
}

/** A page or namespace id with its colons marked up, so it still copies as the id. */
export function idHtml(id: string): string {
  return id.split(':').map(esc).join('<span class="path-sep">:</span>');
}
