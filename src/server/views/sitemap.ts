import { layout, renderTree } from './layout.ts';
import type { Shell, TreeNode } from './types.ts';

export function index(s: Shell, nodes: TreeNode[]): string {
  const body = `<div class="doc list-page index-page">
<header class="view-head"><h1>All pages</h1><p class="view-sub">Every page in the wiki, grouped by namespace.</p></header>
<div class="sitemap">${nodes.length ? renderTree(nodes, s.baseUrl, '') : '<p class="empty-note">The wiki has no pages yet.</p>'}</div>
</div>`;
  return layout(s, body);
}
