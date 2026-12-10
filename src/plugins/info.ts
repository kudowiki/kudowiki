// Bundled DokuWiki info plugin: ~~INFO:keyword~~ (syntaxmodes, syntaxplugins, ...).

import type { SyntaxPlugin } from '../markup/modes.ts';

export const infoSyntax: SyntaxPlugin = {
  name: 'info',
  sort: 155,
  type: 'substition',
  ptype: 'block',
  connectTo(lexer, mode) {
    lexer.addSpecialPattern('~~INFO:\\w+~~', mode, 'plugin_info');
  },
};
