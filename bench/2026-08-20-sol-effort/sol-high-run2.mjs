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
  return (code >= 9 && code <= 13) ||
    code === 32 || code === 160 || code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 || code === 8233 || code === 8239 ||
    code === 8287 || code === 12288 || code === 65279;
}

function isLineTerminator(code) {
  return code === 10 || code === 13 || code === 8232 || code === 8233;
}

function predefined(kind, code) {
  let answer;
  switch (kind.toLowerCase()) {
    case 'd': answer = isDigitCode(code); break;
    case 'w': answer = isWordCode(code); break;
    case 's': answer = isSpaceCode(code); break;
    default: return false;
  }
  return kind === kind.toLowerCase() ? answer : !answer;
}

const ESCAPABLE = new Set([
  '\\', '.', '*', '+', '?', '(', ')', '[', ']',
  '{', '}', '|', '^', '$', '/',
]);

class Parser {
  constructor(source) {
    if (typeof source !== 'string') {
      source = String(source);
    }
    this.source = source;
    this.index = 0;
  }

  parse() {
    const result = this.parseAlternation();
    if (this.index !== this.source.length) {
      syntax('Unexpected character at ' + this.index);
    }
    return result;
  }

  peek() {
    return this.source[this.index];
  }

  parseAlternation() {
    const choices = [this.parseSequence()];
    while (this.peek() === '|') {
      this.index++;
      choices.push(this.parseSequence());
    }
    return choices.length === 1 ? choices[0] : { type: 'alt', choices };
  }

  parseSequence() {
    const parts = [];
    while (this.index < this.source.length) {
      const ch = this.peek();
      if (ch === '|' || ch === ')') break;
      if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
        syntax('Quantifier has no target at ' + this.index);
      }
      if (ch === '}' || ch === ']') {
        syntax('Unexpected character at ' + this.index);
      }
      let node = this.parseAtom();
      node = this.parseQuantifier(node);
      parts.push(node);
    }
    if (parts.length === 0) return { type: 'empty' };
    return parts.length === 1 ? parts[0] : { type: 'seq', parts };
  }

  parseAtom() {
    const ch = this.source[this.index++];
    if (ch === '.') return { type: 'dot' };
    if (ch === '^') return { type: 'start' };
    if (ch === '$') return { type: 'end' };
    if (ch === '(') return this.parseGroup();
    if (ch === '[') return this.parseClass();
    if (ch === '\\') return this.parseEscape(false);
    return { type: 'literal', code: ch.charCodeAt(0) };
  }

  parseGroup() {
    if (this.peek() === '?') {
      if (this.source.slice(this.index, this.index + 2) !== '?:') {
        syntax('Unsupported group at ' + (this.index - 1));
      }
      this.index += 2;
    }
    const body = this.parseAlternation();
    if (this.peek() !== ')') syntax('Unclosed group');
    this.index++;
    return body;
  }

  parseEscape(inClass) {
    if (this.index >= this.source.length) syntax('Trailing escape');
    const ch = this.source[this.index++];
    if (ch === 'd' || ch === 'D' || ch === 'w' || ch === 'W' ||
        ch === 's' || ch === 'S') {
      return { type: 'predef', kind: ch };
    }
    if (ESCAPABLE.has(ch) || (inClass && ch === '-')) {
      return { type: 'literal', code: ch.charCodeAt(0), rangeOperator: false };
    }
    syntax('Unsupported escape at ' + (this.index - 2));
  }

  parseClass() {
    let negated = false;
    if (this.peek() === '^') {
      negated = true;
      this.index++;
    }

    const raw = [];
    let closed = false;
    while (this.index < this.source.length) {
      const ch = this.source[this.index++];
      if (ch === ']') {
        closed = true;
        break;
      }
      if (ch === '\\') {
        raw.push(this.parseEscape(true));
      } else {
        raw.push({
          type: 'literal',
          code: ch.charCodeAt(0),
          rangeOperator: ch === '-',
        });
      }
    }
    if (!closed) syntax('Unclosed character class');

    const items = [];
    for (let i = 0; i < raw.length; i++) {
      const left = raw[i];
      const hyphen = raw[i + 1];
      const right = raw[i + 2];
      if (left.type === 'literal' && right && right.type === 'literal' &&
          hyphen && hyphen.type === 'literal' && hyphen.rangeOperator) {
        if (left.code > right.code) syntax('Range out of order');
        items.push({ type: 'range', from: left.code, to: right.code });
        i += 2;
      } else {
        items.push(left);
      }
    }
    return { type: 'class', negated, items };
  }

  parseQuantifier(node) {
    if (this.index >= this.source.length) return node;
    const ch = this.peek();
    let min;
    let max;
    if (ch === '*') {
      this.index++;
      min = 0;
      max = null;
    } else if (ch === '+') {
      this.index++;
      min = 1;
      max = null;
    } else if (ch === '?') {
      this.index++;
      min = 0;
      max = 1;
    } else if (ch === '{') {
      [min, max] = this.parseCount();
    } else {
      return node;
    }

    if (node.type === 'start' || node.type === 'end') {
      syntax('Cannot quantify an assertion');
    }
    const next = this.peek();
    if (next === '*' || next === '+' || next === '?' || next === '{') {
      syntax('Repeated quantifier at ' + this.index);
    }
    return { type: 'repeat', child: node, min, max };
  }

  parseCount() {
    this.index++;
    const min = this.readNumber();
    if (min === null) syntax('Invalid count at ' + (this.index - 1));
    if (this.peek() === '}') {
      this.index++;
      return [min, min];
    }
    if (this.peek() !== ',') syntax('Invalid count at ' + this.index);
    this.index++;
    const max = this.readNumber();
    if (this.peek() !== '}') syntax('Unclosed count');
    this.index++;
    if (max !== null && max < min) syntax('Count range out of order');
    return [min, max];
  }

  readNumber() {
    const start = this.index;
    let value = 0;
    while (this.index < this.source.length) {
      const code = this.source.charCodeAt(this.index);
      if (!isDigitCode(code)) break;
      value = value * 10 + code - 48;
      if (!Number.isSafeInteger(value) || value > 4294967295) {
        syntax('Count is too large');
      }
      this.index++;
    }
    return this.index === start ? null : value;
  }
}

function state(type, extra) {
  return Object.assign({ type, out: null }, extra);
}

function patch(outs, target) {
  for (const [owner, key] of outs) owner[key] = target;
}

function append(first, second) {
  if (first === null) return second;
  if (second === null) return first;
  patch(first.outs, second.start);
  return { start: first.start, outs: second.outs };
}

function emptyFragment() {
  const s = state('epsilon');
  return { start: s, outs: [[s, 'out']] };
}

function optionalFragment(child) {
  const split = state('split', { out: child.start, out1: null });
  return { start: split, outs: child.outs.concat([[split, 'out1']]) };
}

function starFragment(child) {
  const split = state('split', { out: child.start, out1: null });
  patch(child.outs, split);
  return { start: split, outs: [[split, 'out1']] };
}

function compile(node) {
  switch (node.type) {
    case 'empty':
      return emptyFragment();
    case 'literal': {
      const s = state('literal', { code: node.code });
      return { start: s, outs: [[s, 'out']] };
    }
    case 'dot': {
      const s = state('dot');
      return { start: s, outs: [[s, 'out']] };
    }
    case 'predef': {
      const s = state('predef', { kind: node.kind });
      return { start: s, outs: [[s, 'out']] };
    }
    case 'class': {
      const s = state('class', { negated: node.negated, items: node.items });
      return { start: s, outs: [[s, 'out']] };
    }
    case 'start':
    case 'end': {
      const s = state(node.type);
      return { start: s, outs: [[s, 'out']] };
    }
    case 'seq': {
      let result = null;
      for (const part of node.parts) result = append(result, compile(part));
      return result === null ? emptyFragment() : result;
    }
    case 'alt': {
      let result = compile(node.choices[node.choices.length - 1]);
      for (let i = node.choices.length - 2; i >= 0; i--) {
        const left = compile(node.choices[i]);
        const split = state('split', { out: left.start, out1: result.start });
        result = { start: split, outs: left.outs.concat(result.outs) };
      }
      return result;
    }
    case 'repeat': {
      let result = null;
      for (let i = 0; i < node.min; i++) {
        result = append(result, compile(node.child));
      }
      if (node.max === null) {
        result = append(result, starFragment(compile(node.child)));
      } else {
        for (let i = node.min; i < node.max; i++) {
          result = append(result, optionalFragment(compile(node.child)));
        }
      }
      return result === null ? emptyFragment() : result;
    }
    default:
      syntax('Unknown node');
  }
}

function classMatches(s, code) {
  let found = false;
  for (const item of s.items) {
    if (item.type === 'literal') {
      if (code === item.code) {
        found = true;
        break;
      }
    } else if (item.type === 'range') {
      if (code >= item.from && code <= item.to) {
        found = true;
        break;
      }
    } else if (item.type === 'predef' && predefined(item.kind, code)) {
      found = true;
      break;
    }
  }
  return s.negated ? !found : found;
}

function addClosure(destination, initial, position, length) {
  const stack = initial.slice();
  const seen = new Set();
  while (stack.length !== 0) {
    const s = stack.pop();
    if (s === null || seen.has(s)) continue;
    seen.add(s);
    if (s.type === 'epsilon') {
      stack.push(s.out);
    } else if (s.type === 'split') {
      stack.push(s.out1);
      stack.push(s.out);
    } else if (s.type === 'start') {
      if (position === 0) stack.push(s.out);
    } else if (s.type === 'end') {
      if (position === length) stack.push(s.out);
    } else {
      destination.add(s);
    }
  }
}

function consumes(s, code) {
  switch (s.type) {
    case 'literal': return code === s.code;
    case 'dot': return !isLineTerminator(code);
    case 'predef': return predefined(s.kind, code);
    case 'class': return classMatches(s, code);
    default: return false;
  }
}

export function test(pattern, input) {
  const ast = new Parser(pattern).parse();
  const fragment = compile(ast);
  const accept = state('accept');
  patch(fragment.outs, accept);

  if (typeof input !== 'string') input = String(input);
  let current = new Set();
  addClosure(current, [fragment.start], 0, input.length);

  for (let position = 0; position < input.length; position++) {
    const code = input.charCodeAt(position);
    const starts = [];
    for (const s of current) {
      if (consumes(s, code)) starts.push(s.out);
    }
    if (starts.length === 0) return false;
    current = new Set();
    addClosure(current, starts, position + 1, input.length);
  }
  return current.has(accept);
}
