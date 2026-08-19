const MAX_COUNT = 4294967295;

function syntax(message) {
  throw new SyntaxError(message);
}

function isDigitCode(code) {
  return code >= 48 && code <= 57;
}

function isWordCode(code) {
  return isDigitCode(code) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95;
}

function isSpaceCode(code) {
  return (code >= 9 && code <= 13) || code === 32 || code === 160 ||
    code === 5760 || (code >= 8192 && code <= 8202) ||
    code === 8232 || code === 8233 || code === 8239 ||
    code === 8287 || code === 12288 || code === 65279;
}

function isLineCode(code) {
  return code === 10 || code === 13 || code === 8232 || code === 8233;
}

class Parser {
  constructor(source) {
    this.source = source;
    this.index = 0;
  }

  parse() {
    const node = this.alternation(false);
    if (this.index !== this.source.length) syntax('Unexpected closing parenthesis');
    return node;
  }

  alternation(inGroup) {
    const choices = [this.sequence(inGroup)];
    while (this.peek() === '|') {
      this.index += 1;
      choices.push(this.sequence(inGroup));
    }
    return choices.length === 1 ? choices[0] : { type: 'alt', choices };
  }

  sequence(inGroup) {
    const parts = [];
    while (this.index < this.source.length) {
      const ch = this.peek();
      if (ch === '|' || (inGroup && ch === ')')) break;
      if (ch === ')' || ch === '*' || ch === '+' || ch === '?' || ch === '{') {
        syntax('Nothing to repeat or unexpected token');
      }
      let node = this.atom();
      const next = this.peek();
      if (next === '*' || next === '+' || next === '?') {
        if (node.type === 'assert') syntax('Nothing to repeat');
        this.index += 1;
        node = { type: 'repeat', child: node, min: next === '+' ? 1 : 0, max: next === '?' ? 1 : Infinity };
      } else if (next === '{') {
        if (node.type === 'assert') syntax('Nothing to repeat');
        node = this.counted(node);
      }
      const after = this.peek();
      if (after === '*' || after === '+' || after === '?' || after === '{') {
        syntax('Invalid repeated quantifier');
      }
      parts.push(node);
    }
    if (parts.length === 0) return { type: 'empty' };
    return parts.length === 1 ? parts[0] : { type: 'concat', parts };
  }

  atom() {
    const ch = this.source[this.index++];
    if (ch === '(') {
      if (this.peek() === '?') {
        if (this.source[this.index + 1] !== ':') syntax('Unsupported group');
        this.index += 2;
      }
      const child = this.alternation(true);
      if (this.peek() !== ')') syntax('Unclosed group');
      this.index += 1;
      return child;
    }
    if (ch === '[') return this.characterClass();
    if (ch === '\\') return this.escape(false);
    if (ch === '.') return { type: 'char', matcher: { kind: 'dot' } };
    if (ch === '^') return { type: 'assert', kind: 'start' };
    if (ch === '$') return { type: 'assert', kind: 'end' };
    if (ch === '}') syntax('Unexpected closing brace');
    return { type: 'char', matcher: { kind: 'code', code: ch.charCodeAt(0) } };
  }

  counted(child) {
    this.index += 1;
    const min = this.number();
    let max = min;
    if (this.peek() === ',') {
      this.index += 1;
      max = this.peek() === '}' ? Infinity : this.number();
    }
    if (this.peek() !== '}') syntax('Invalid count');
    this.index += 1;
    if (max !== Infinity && min > max) syntax('Count range is reversed');
    return { type: 'repeat', child, min, max };
  }

  number() {
    const start = this.index;
    let value = 0;
    while (this.index < this.source.length) {
      const code = this.source.charCodeAt(this.index);
      if (!isDigitCode(code)) break;
      value = value * 10 + code - 48;
      if (value > MAX_COUNT) syntax('Count is too large');
      this.index += 1;
    }
    if (this.index === start) syntax('Expected a count');
    return value;
  }

  characterClass() {
    let negative = false;
    if (this.peek() === '^') {
      negative = true;
      this.index += 1;
    }
    const terms = [];
    while (this.index < this.source.length && this.peek() !== ']') {
      const left = this.classItem();
      if (this.peek() === '-' && this.source[this.index + 1] !== ']' && this.index + 1 < this.source.length) {
        this.index += 1;
        const right = this.classItem();
        if (left.kind !== 'code' || right.kind !== 'code' || left.code > right.code) {
          syntax('Invalid character range');
        }
        terms.push({ kind: 'range', low: left.code, high: right.code });
      } else {
        terms.push(left);
      }
    }
    if (this.peek() !== ']') syntax('Unclosed character class');
    this.index += 1;
    return { type: 'char', matcher: { kind: 'class', negative, terms } };
  }

  classItem() {
    const ch = this.source[this.index++];
    if (ch === '\\') return this.escape(true).matcher;
    return { kind: 'code', code: ch.charCodeAt(0) };
  }

  escape(inClass) {
    if (this.index >= this.source.length) syntax('Trailing escape');
    const ch = this.source[this.index++];
    const short = {
      d: 'digit', D: 'notDigit', w: 'word', W: 'notWord',
      s: 'space', S: 'notSpace'
    }[ch];
    if (short) return { type: 'char', matcher: { kind: short } };
    const allowed = inClass ? '\\.*+?()[]{}|^$/-' : '\\.*+?()[]{}|^$/';
    if (allowed.indexOf(ch) === -1) syntax('Unsupported escape');
    return { type: 'char', matcher: { kind: 'code', code: ch.charCodeAt(0) } };
  }

  peek() {
    return this.source[this.index];
  }
}

class Compiler {
  constructor() {
    this.states = [];
  }

  state(kind, data = {}) {
    const id = this.states.length;
    this.states.push({ kind, ...data });
    return id;
  }

  patch(outs, target) {
    for (const [id, field] of outs) this.states[id][field] = target;
  }

  empty() {
    const id = this.state('jump', { out: null });
    return { start: id, outs: [[id, 'out']] };
  }

  compile(node) {
    if (node.type === 'empty') return this.empty();
    if (node.type === 'char') {
      const id = this.state('char', { matcher: node.matcher, out: null });
      return { start: id, outs: [[id, 'out']] };
    }
    if (node.type === 'assert') {
      const id = this.state('assert', { assertion: node.kind, out: null });
      return { start: id, outs: [[id, 'out']] };
    }
    if (node.type === 'concat') {
      let result = this.compile(node.parts[0]);
      for (let i = 1; i < node.parts.length; i += 1) {
        const next = this.compile(node.parts[i]);
        this.patch(result.outs, next.start);
        result = { start: result.start, outs: next.outs };
      }
      return result;
    }
    if (node.type === 'alt') {
      let result = this.compile(node.choices[0]);
      for (let i = 1; i < node.choices.length; i += 1) {
        const right = this.compile(node.choices[i]);
        const split = this.state('split', { first: result.start, second: right.start });
        result = { start: split, outs: result.outs.concat(right.outs) };
      }
      return result;
    }
    return this.repeat(node);
  }

  repeat(node) {
    let result = this.empty();
    for (let i = 0; i < node.min; i += 1) {
      const copy = this.compile(node.child);
      this.patch(result.outs, copy.start);
      result = { start: result.start, outs: copy.outs };
    }
    if (node.max === Infinity) {
      const copy = this.compile(node.child);
      const split = this.state('split', { first: copy.start, second: null });
      this.patch(result.outs, split);
      this.patch(copy.outs, split);
      return { start: result.start, outs: [[split, 'second']] };
    }
    for (let i = node.min; i < node.max; i += 1) {
      const copy = this.compile(node.child);
      const split = this.state('split', { first: copy.start, second: null });
      this.patch(result.outs, split);
      result = { start: result.start, outs: copy.outs.concat([[split, 'second']]) };
    }
    return result;
  }

  finish(root) {
    const fragment = this.compile(root);
    const accept = this.state('accept');
    this.patch(fragment.outs, accept);
    return { states: this.states, start: fragment.start };
  }
}

function termMatches(term, code) {
  if (term.kind === 'code') return term.code === code;
  if (term.kind === 'range') return code >= term.low && code <= term.high;
  if (term.kind === 'digit') return isDigitCode(code);
  if (term.kind === 'notDigit') return !isDigitCode(code);
  if (term.kind === 'word') return isWordCode(code);
  if (term.kind === 'notWord') return !isWordCode(code);
  if (term.kind === 'space') return isSpaceCode(code);
  return !isSpaceCode(code);
}

function matcherMatches(matcher, code) {
  if (matcher.kind === 'code') return matcher.code === code;
  if (matcher.kind === 'dot') return !isLineCode(code);
  if (matcher.kind !== 'class') return termMatches(matcher, code);
  let found = false;
  for (const term of matcher.terms) {
    if (termMatches(term, code)) {
      found = true;
      break;
    }
  }
  return matcher.negative ? !found : found;
}

function canEnd(input, position) {
  return position === input.length;
}

function closure(machine, seeds, input, position) {
  const seen = new Uint8Array(machine.states.length);
  const stack = seeds.slice();
  const ready = [];
  let accepted = false;
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === null || seen[id]) continue;
    seen[id] = 1;
    const state = machine.states[id];
    if (state.kind === 'jump') stack.push(state.out);
    else if (state.kind === 'split') {
      stack.push(state.second);
      stack.push(state.first);
    } else if (state.kind === 'assert') {
      const passes = state.assertion === 'start' ? position === 0 : canEnd(input, position);
      if (passes) stack.push(state.out);
    } else if (state.kind === 'accept') accepted = true;
    else ready.push(id);
  }
  return { ready, accepted };
}

export function test(pattern, input) {
  const source = String(pattern);
  const text = String(input);
  const tree = new Parser(source).parse();
  const machine = new Compiler().finish(tree);
  let current = [machine.start];
  for (let position = 0; position <= text.length; position += 1) {
    const active = closure(machine, current, text, position);
    if (active.accepted && canEnd(text, position)) return true;
    if (position === text.length || active.ready.length === 0) return false;
    const code = text.charCodeAt(position);
    const next = [];
    for (const id of active.ready) {
      const state = machine.states[id];
      if (matcherMatches(state.matcher, code)) next.push(state.out);
    }
    current = next;
  }
  return false;
}
