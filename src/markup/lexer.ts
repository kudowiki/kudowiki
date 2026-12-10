// Port of DokuWiki's Lexer, ParallelRegex, CloserPattern and StateStack
// (inc/Parsing/Lexer, release 2026-07-14 "Mort").
//
// Patterns are written in JavaScript regex syntax. PCRE features JavaScript
// lacks are expressed with two conventions that compile() rewrites:
//   (?>X)  atomic group, emulated with (?=(?<aN>X))\k<aN>
//   \z     end of subject
//   ^ $    line anchors that, like PCRE, only know \n as a line break
// PCRE without the u flag treats \s as ASCII whitespace; use WS / NWS below
// instead of \s so non-breaking spaces stay ordinary characters.

export const ENTER = 1;
export const MATCHED = 2;
export const UNMATCHED = 3;
export const EXIT = 4;
export const SPECIAL = 5;

export const WS = '[ \\t\\n\\r\\f\\v]';
export const NWS = '[^ \\t\\n\\r\\f\\v]';
export const WS_CHARS = ' \\t\\n\\r\\f\\v';

const MODE_EXIT = '__exit';
const SPECIAL_PREFIX = '_';
export const PARA_BREAK = '\\n[ \\t]*\\n';

let atomicCounter = 0;

/** Rewrite (?>X) atomic groups and \z into JavaScript-compatible syntax. */
export function compilePattern(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === 'z') {
        out += '(?![\\s\\S])';
      } else {
        out += src.slice(i, i + 2);
      }
      i += 2;
      continue;
    }
    if (c === '[') {
      const end = classEnd(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (c === '^') {
      out += '(?:(?<![\\s\\S])|(?<=\\n))';
      i++;
      continue;
    }
    if (c === '$') {
      out += '(?=\\n|(?![\\s\\S]))';
      i++;
      continue;
    }
    if (src.startsWith('(?>', i)) {
      const end = groupEnd(src, i);
      const inner = compilePattern(src.slice(i + 3, end));
      const name = `a${atomicCounter++}`;
      out += `(?=(?<${name}>${inner}))\\k<${name}>`;
      i = end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function classEnd(src: string, start: number): number {
  let i = start + 1;
  if (src[i] === '^') i++;
  if (src[i] === ']') i++;
  while (i < src.length && src[i] !== ']') {
    if (src[i] === '\\') i++;
    i++;
  }
  return i + 1;
}

function groupEnd(src: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '[') {
      i = classEnd(src, i);
      continue;
    }
    if (c === '(') depth++;
    if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error(`unbalanced group in pattern ${src}`);
}

/** Escape a literal string for use in a pattern. */
export function escapeRegex(str: string): string {
  return str.replace(/[\\^$.*+?()[\]{}|\/-]/g, '\\$&');
}

type Label = string | true;

class ParallelRegex {
  patterns: string[] = [];
  labels: Label[] = [];
  private regex: RegExp | null = null;
  private caseSensitive: boolean;

  constructor(caseSensitive: boolean) {
    this.caseSensitive = caseSensitive;
  }

  addPattern(pattern: string, label: Label = true) {
    this.patterns.push(pattern);
    this.labels.push(label);
    this.regex = null;
  }

  /** Find the next match at or after offset: [before, match, label] or null. */
  split(subject: string, offset: number): [string, string, Label, number] | null {
    if (this.patterns.length === 0) return null;
    const re = this.compiled();
    re.lastIndex = offset;
    const m = re.exec(subject);
    if (!m) return null;
    const groups = m.groups!;
    let idx = 0;
    for (; idx < this.patterns.length; idx++) {
      if (groups[`p${idx}`] !== undefined) break;
    }
    return [subject.slice(offset, m.index), m[0], this.labels[idx] ?? true, m.index];
  }

  private compiled(): RegExp {
    if (!this.regex) {
      const src = this.patterns.map((p, i) => `(?<p${i}>${compilePattern(p)})`).join('|');
      this.regex = new RegExp(src, this.caseSensitive ? 'gs' : 'gsi');
    }
    return this.regex;
  }
}

class CloserPattern {
  private closer: string;
  private boundary: string | null;
  private scan: RegExp | null = null;
  private successFrom: number | null = null;
  private closerPos: number | null = null;
  private failFrom: number | null = null;
  private failUntil: number | null = null;

  constructor(pattern: string, boundary: string | null) {
    this.closer = pattern;
    this.boundary = boundary;
  }

  isCompiled() {
    return this.scan !== null;
  }

  compile(opaqueSpans: string[], caseSensitive: boolean) {
    const alts: string[] = [];
    if (this.boundary !== null) alts.push(`(?<bound>${compilePattern(this.boundary)})`);
    alts.push(`(?<closer>${compilePattern(this.closer)})`);
    for (const s of opaqueSpans) alts.push(compilePattern(s));
    this.scan = new RegExp(alts.join('|'), caseSensitive ? 'gs' : 'gsi');
  }

  position(subject: string, from: number): number | null {
    if (this.successFrom !== null && from >= this.successFrom && from <= this.closerPos!) {
      return this.closerPos;
    }
    if (this.failFrom !== null && from >= this.failFrom && from < this.failUntil!) {
      return null;
    }
    let pos = from;
    const re = this.scan!;
    for (;;) {
      re.lastIndex = pos;
      const m = re.exec(subject);
      if (!m) break;
      if (m.groups!.bound !== undefined) {
        this.failFrom = from;
        this.failUntil = m.index + 1;
        return null;
      }
      if (m.groups!.closer !== undefined) {
        this.successFrom = from;
        this.closerPos = m.index;
        return this.closerPos;
      }
      pos = Math.max(m.index + m[0].length, pos + 1);
    }
    this.failFrom = from;
    this.failUntil = subject.length + 1;
    return null;
  }

  reset() {
    this.successFrom = this.closerPos = this.failFrom = this.failUntil = null;
  }
}

/**
 * Receives tokens. mode is the handler name (after mapHandler), original the
 * lexer mode that produced the token.
 */
export type TokenSink = (mode: string, text: string, state: number, pos: number, original: string) => void;

export class Lexer {
  private regexes = new Map<string, ParallelRegex>();
  private stack: string[];
  private handlers = new Map<string, string>();
  private closers = new Map<string, CloserPattern>();
  private caseSensitive: boolean;
  private sink: TokenSink = () => {};

  constructor(start = 'base', caseSensitive = true) {
    this.stack = [start];
    this.caseSensitive = caseSensitive;
  }

  private regexFor(mode: string): ParallelRegex {
    let r = this.regexes.get(mode);
    if (!r) {
      r = new ParallelRegex(this.caseSensitive);
      this.regexes.set(mode, r);
    }
    return r;
  }

  addPattern(pattern: string, mode = 'accept') {
    this.regexFor(mode).addPattern(pattern);
  }

  addEntryPattern(pattern: string, mode: string, newMode: string) {
    this.regexFor(mode).addPattern(pattern, newMode);
  }

  addExitPattern(pattern: string, mode: string) {
    this.regexFor(mode).addPattern(pattern, MODE_EXIT);
  }

  addSpecialPattern(pattern: string, mode: string, special: string) {
    this.regexFor(mode).addPattern(pattern, SPECIAL_PREFIX + special);
  }

  addCloserPattern(pattern: string, mode: string, boundary: string | null = null) {
    this.closers.set(mode, new CloserPattern(pattern, boundary));
  }

  mapHandler(mode: string, handler: string) {
    this.handlers.set(mode, handler);
  }

  /**
   * Tokenize raw. Returns false if the lexer stopped early, like DokuWiki does
   * on a zero-length non-exit match; the caller sees the offset reached.
   */
  parse(raw: string, sink: TokenSink): { ok: boolean; offset: number } {
    this.sink = sink;
    this.stack = [this.stack[0]];
    for (const c of this.closers.values()) c.reset();
    let offset = 0;
    for (;;) {
      const parsed = this.reduce(raw, offset);
      if (parsed === false) return { ok: false, offset };
      if (parsed === true) break;
      const [unmatched, matched, mode] = parsed;
      const matchPos = offset + unmatched.length;
      if (!this.dispatch(unmatched, matched, mode, offset, matchPos)) return { ok: false, offset: matchPos + matched.length };
      const newOffset = matchPos + matched.length;
      if (newOffset === offset && mode !== MODE_EXIT) return { ok: false, offset };
      offset = newOffset;
    }
    this.invoke(raw.slice(offset), UNMATCHED, offset);
    return { ok: true, offset: raw.length };
  }

  private dispatch(unmatched: string, matched: string, mode: Label, initialPos: number, matchPos: number): boolean {
    this.invoke(unmatched, UNMATCHED, initialPos);
    if (mode === MODE_EXIT) {
      this.invoke(matched, EXIT, matchPos);
      if (this.stack.length === 1) return false;
      this.stack.pop();
      return true;
    }
    if (typeof mode === 'string' && mode.startsWith(SPECIAL_PREFIX)) {
      this.stack.push(mode.slice(1));
      this.invoke(matched, SPECIAL, matchPos);
      this.stack.pop();
      return true;
    }
    if (typeof mode === 'string') {
      this.stack.push(mode);
      this.invoke(matched, ENTER, matchPos);
      return true;
    }
    this.invoke(matched, MATCHED, matchPos);
    return true;
  }

  private invoke(content: string, state: number, pos: number) {
    if (content === '' && state !== EXIT) return;
    const original = this.stack[this.stack.length - 1];
    const mode = this.handlers.get(original) ?? original;
    this.sink(mode, content, state, pos, original);
  }

  private reduce(raw: string, offset: number): [string, string, Label] | boolean {
    const regex = this.regexes.get(this.current());
    if (!regex) return false;
    if (offset >= raw.length) return true;
    const initialOffset = offset;
    for (;;) {
      const split = this.regexes.get(this.current())!.split(raw, offset);
      if (!split) return true;
      const [, match, action, matchPos] = split;
      if (typeof action === 'string' && this.closers.has(action) && !this.canEnter(action, raw, matchPos + match.length)) {
        offset = matchPos + 1;
        if (offset >= raw.length) return true;
        continue;
      }
      return [raw.slice(initialOffset, matchPos), match, action];
    }
  }

  private current(): string {
    return this.stack[this.stack.length - 1];
  }

  private canEnter(mode: string, subject: string, from: number): boolean {
    const closerPos = this.closerPosition(mode, subject, from);
    if (closerPos === null) return false;
    const enclosing = this.nearestGuardedAncestor(mode);
    if (enclosing !== null) {
      const enclosingPos = this.closerPosition(enclosing, subject, from);
      if (enclosingPos !== null && enclosingPos < closerPos) return false;
    }
    return true;
  }

  private nearestGuardedAncestor(mode: string): string | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const enclosing = this.stack[i];
      if (enclosing === mode) return null;
      if (this.closers.has(enclosing)) return enclosing;
    }
    return null;
  }

  private closerPosition(mode: string, subject: string, from: number): number | null {
    const cp = this.closers.get(mode)!;
    if (!cp.isCompiled()) cp.compile(this.opaqueSpans(mode), this.caseSensitive);
    return cp.position(subject, from);
  }

  private opaqueSpans(mode: string): string[] {
    const regex = this.regexes.get(mode);
    if (!regex) return [];
    const spans: string[] = [];
    regex.patterns.forEach((pattern, i) => {
      const label = regex.labels[i];
      if (label === MODE_EXIT) return;
      if (label === true || label.startsWith(SPECIAL_PREFIX)) {
        spans.push(`(?:${pattern})`);
        return;
      }
      const exit = this.verbatimExit(label);
      if (exit !== null) spans.push(`(?:${pattern}.*?${exit})`);
    });
    return spans;
  }

  private verbatimExit(mode: string): string | null {
    const regex = this.regexes.get(mode);
    if (!regex) return null;
    const exits: string[] = [];
    for (let i = 0; i < regex.patterns.length; i++) {
      if (regex.labels[i] !== MODE_EXIT) return null;
      exits.push(regex.patterns[i]);
    }
    if (exits.length === 0) return null;
    return `(?:${exits.join('|')})`;
  }
}
