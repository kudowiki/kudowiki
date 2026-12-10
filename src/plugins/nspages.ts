// nspages plugin: <nspages ns -options> namespace listings.

import type { SyntaxPlugin } from '../markup/modes.ts';

export const nspagesSyntax: SyntaxPlugin = {
  name: 'nspages',
  sort: 189,
  type: 'substition',
  ptype: 'normal',
  connectTo(lexer, mode) {
    lexer.addSpecialPattern('<nspages[^>]*>', mode, 'plugin_nspages');
  },
};
