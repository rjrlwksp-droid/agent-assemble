const TYPE_LITERAL = 1;
const TYPE_DOT = 2;
const TYPE_SET = 3;
const TYPE_CLASS = 4;

function failPattern() {
  throw new SyntaxError('Invalid pattern');
}

function trimCount(value) {
  let index = 0;
  while (index + 1 < value.length && value.charCodeAt(index) === 48) index += 1;
  return value.slice(index);
}

function compareCounts(left, right) {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareCountToNumber(value, number) {
  return compareCounts(value, String(number));
}

function sequenceNode(parts) {
  if (parts.length === 0) return { type: 'empty', nullable: true };
  if (parts.length === 1) return parts[0];
  let nullable = true;
  for (let index = 0; index < parts.length; index += 1) {
    if (!parts[index].nullable) nullable = false;
  }
  return { type: 'sequence', parts, nullable };
}

function choiceNode(options) {
  if (options.length === 1) return options[0];
  let nullable = false;
  for (let index = 0; index < options.length; index += 1) {
    if (options[index].nullable) nullable = true;
  }
  return { type: 'choice', options, nullable };
}

function repeatNode(child, minimum, maximum) {
  return {
    type: 'repeat',
    child,
    minimum,
    maximum,
    nullable: minimum === '0' || child.nullable,
  };
}

class Parser {
  constructor(source) {
    this.source = source;
    this.index = 0;
  }

  parse() {
    const result = this.parseChoice();
    if (this.index !== this.source.length) failPattern();
    return result;
  }

  parseChoice() {
    const options = [this.parseSequence()];
    while (this.peek() === '|') {
      this.index += 1;
      options.push(this.parseSequence());
    }
    return choiceNode(options);
  }

  parseSequence() {
    const parts = [];
    while (this.index < this.source.length) {
      const current = this.peek();
      if (current === '|' || current === ')') break;
      parts.push(this.parseRepeated());
    }
    return sequenceNode(parts);
  }

  parseRepeated() {
    const atom = this.parseAtom();
    const current = this.peek();
    let result = atom.node;
    let quantified = false;

    if (current === '*' || current === '+' || current === '?') {
      if (!atom.canRepeat) failPattern();
      this.index += 1;
      quantified = true;
      if (current === '*') result = repeatNode(result, '0', null);
      if (current === '+') result = repeatNode(result, '1', null);
      if (current === '?') result = repeatNode(result, '0', '1');
    } else if (current === '{') {
      if (!atom.canRepeat) failPattern();
      result = this.parseCounted(result);
      quantified = true;
    }

    if (quantified) {
      const next = this.peek();
      if (next === '*' || next === '+' || next === '?' || next === '{') failPattern();
    }
    return result;
  }

  parseCounted(child) {
    this.index += 1;
    const minimum = this.readCount();
    if (minimum === null) failPattern();

    let maximum;
    if (this.peek() === '}') {
      this.index += 1;
      maximum = minimum;
    } else if (this.peek() === ',') {
      this.index += 1;
      const upper = this.readCount();
      maximum = upper;
      if (this.peek() !== '}') failPattern();
      this.index += 1;
    } else {
      failPattern();
    }

    if (maximum !== null && compareCounts(minimum, maximum) > 0) failPattern();
    return repeatNode(child, minimum, maximum);
  }

  readCount() {
    const start = this.index;
    while (this.index < this.source.length) {
      const code = this.source.charCodeAt(this.index);
      if (code < 48 || code > 57) break;
      this.index += 1;
    }
    if (this.index === start) return null;
    return trimCount(this.source.slice(start, this.index));
  }

  parseAtom() {
    if (this.index >= this.source.length) failPattern();
    const current = this.peek();

    if (current === '(') return { node: this.parseGroup(), canRepeat: true };
    if (current === '[') return { node: this.parseClass(), canRepeat: true };
    if (current === '.') {
      this.index += 1;
      return { node: { type: 'consume', matcher: { type: TYPE_DOT }, nullable: false }, canRepeat: true };
    }
    if (current === '\\') {
      this.index += 1;
      return { node: this.parseEscape(false), canRepeat: true };
    }
    if (current === '^' || current === '$') {
      this.index += 1;
      return {
        node: { type: current === '^' ? 'start' : 'end', nullable: true },
        canRepeat: false,
      };
    }
    if (
      current === '*' || current === '+' || current === '?' || current === '{' ||
      current === '}' || current === ']'
    ) {
      failPattern();
    }

    this.index += 1;
    return {
      node: {
        type: 'consume',
        matcher: { type: TYPE_LITERAL, code: current.charCodeAt(0) },
        nullable: false,
      },
      canRepeat: true,
    };
  }

  parseGroup() {
    this.index += 1;
    if (this.peek() === '?') {
      if (this.source.charAt(this.index + 1) !== ':') failPattern();
      this.index += 2;
    }
    const child = this.parseChoice();
    if (this.peek() !== ')') failPattern();
    this.index += 1;
    return { type: 'group', child, nullable: child.nullable };
  }

  parseClass() {
    this.index += 1;
    let negate = false;
    if (this.peek() === '^') {
      negate = true;
      this.index += 1;
    }

    const terms = [];
    while (true) {
      if (this.index >= this.source.length) failPattern();
      if (this.peek() === ']') {
        this.index += 1;
        break;
      }

      const left = this.parseClassItem();
      if (
        this.peek() === '-' &&
        this.index + 1 < this.source.length &&
        this.source.charAt(this.index + 1) !== ']'
      ) {
        this.index += 1;
        const right = this.parseClassItem();
        if (left.kind !== 'char' || right.kind !== 'char' || left.code > right.code) failPattern();
        terms.push({ kind: 'range', low: left.code, high: right.code });
      } else {
        terms.push(left);
      }
    }

    return {
      type: 'consume',
      matcher: { type: TYPE_CLASS, negate, terms },
      nullable: false,
    };
  }

  parseClassItem() {
    if (this.index >= this.source.length || this.peek() === ']') failPattern();
    if (this.peek() === '\\') {
      this.index += 1;
      const escaped = this.parseEscape(true);
      if (escaped.type === 'consume' && escaped.matcher.type === TYPE_LITERAL) {
        return { kind: 'char', code: escaped.matcher.code };
      }
      if (escaped.type === 'consume' && escaped.matcher.type === TYPE_SET) {
        return { kind: 'set', set: escaped.matcher.set };
      }
      failPattern();
    }
    const code = this.source.charCodeAt(this.index);
    this.index += 1;
    return { kind: 'char', code };
  }

  parseEscape(inClass) {
    if (this.index >= this.source.length) failPattern();
    const current = this.peek();
    this.index += 1;
    if (
      current === 'd' || current === 'D' || current === 'w' ||
      current === 'W' || current === 's' || current === 'S'
    ) {
      return {
        type: 'consume',
        matcher: { type: TYPE_SET, set: current },
        nullable: false,
      };
    }

    const allowed = '\\.*+?()[]{}|^$/';
    if (allowed.indexOf(current) < 0 && !(inClass && current === '-')) failPattern();
    return {
      type: 'consume',
      matcher: { type: TYPE_LITERAL, code: current.charCodeAt(0) },
      nullable: false,
    };
  }

  peek() {
    return this.source.charAt(this.index);
  }
}

class Compiler {
  constructor(inputLength) {
    this.inputLength = inputLength;
    this.states = [];
  }

  emit(operation, values) {
    const state = { operation, ...values };
    this.states.push(state);
    return this.states.length - 1;
  }

  patch(outputs, target) {
    for (let index = 0; index < outputs.length; index += 1) {
      const output = outputs[index];
      this.states[output[0]][output[1]] = target;
    }
  }

  concatenate(left, right) {
    this.patch(left.outputs, right.start);
    return { start: left.start, outputs: right.outputs };
  }

  empty() {
    const start = this.emit('jump', { out: null });
    return { start, outputs: [[start, 'out']] };
  }

  impossible() {
    const start = this.emit('fail', {});
    return { start, outputs: [] };
  }

  compile(node) {
    if (node.type === 'empty') return this.empty();
    if (node.type === 'group') return this.compile(node.child);
    if (node.type === 'consume') {
      const start = this.emit('consume', { matcher: node.matcher, out: null });
      return { start, outputs: [[start, 'out']] };
    }
    if (node.type === 'start' || node.type === 'end') {
      const start = this.emit(node.type, { out: null });
      return { start, outputs: [[start, 'out']] };
    }
    if (node.type === 'sequence') {
      let result = this.empty();
      for (let index = 0; index < node.parts.length; index += 1) {
        result = this.concatenate(result, this.compile(node.parts[index]));
      }
      return result;
    }
    if (node.type === 'choice') {
      let result = this.compile(node.options[0]);
      for (let index = 1; index < node.options.length; index += 1) {
        const other = this.compile(node.options[index]);
        const start = this.emit('split', { first: result.start, second: other.start });
        result = { start, outputs: result.outputs.concat(other.outputs) };
      }
      return result;
    }
    if (node.type === 'repeat') return this.compileRepeat(node);
    failPattern();
  }

  compileStar(child) {
    const body = this.compile(child);
    const start = this.emit('split', { first: body.start, second: null });
    this.patch(body.outputs, start);
    return { start, outputs: [[start, 'second']] };
  }

  compileOptional(child) {
    const body = this.compile(child);
    const start = this.emit('split', { first: body.start, second: null });
    return { start, outputs: body.outputs.concat([[start, 'second']]) };
  }

  requiredMinimum(node) {
    if (compareCountToNumber(node.minimum, this.inputLength) <= 0) {
      return Number(node.minimum);
    }
    if (!node.child.nullable) return null;
    return this.inputLength + 1;
  }

  compileRepeat(node) {
    const minimum = this.requiredMinimum(node);
    if (minimum === null) return this.impossible();

    let result = this.empty();
    for (let count = 0; count < minimum; count += 1) {
      result = this.concatenate(result, this.compile(node.child));
    }

    if (node.maximum === null) {
      return this.concatenate(result, this.compileStar(node.child));
    }

    const cap = Math.max(minimum, this.inputLength);
    const maximum = compareCountToNumber(node.maximum, cap) <= 0
      ? Number(node.maximum)
      : cap;
    for (let count = minimum; count < maximum; count += 1) {
      result = this.concatenate(result, this.compileOptional(node.child));
    }
    return result;
  }
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function isWord(code) {
  return isDigit(code) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95;
}

function isSpace(code) {
  return code === 9 || code === 10 || code === 11 || code === 12 || code === 13 ||
    code === 32 || code === 160 || code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 || code === 8233 || code === 8239 || code === 8287 ||
    code === 12288 || code === 65279;
}

function matchesSet(set, code) {
  let result;
  const lower = set === 'd' || set === 'D' ? 'd' : set === 'w' || set === 'W' ? 'w' : 's';
  if (lower === 'd') result = isDigit(code);
  else if (lower === 'w') result = isWord(code);
  else result = isSpace(code);
  return set === 'D' || set === 'W' || set === 'S' ? !result : result;
}

function matchesTerm(term, code) {
  if (term.kind === 'char') return term.code === code;
  if (term.kind === 'range') return code >= term.low && code <= term.high;
  return matchesSet(term.set, code);
}

function matches(matcher, code) {
  if (matcher.type === TYPE_LITERAL) return matcher.code === code;
  if (matcher.type === TYPE_DOT) {
    return code !== 10 && code !== 13 && code !== 8232 && code !== 8233;
  }
  if (matcher.type === TYPE_SET) return matchesSet(matcher.set, code);

  let found = false;
  for (let index = 0; index < matcher.terms.length; index += 1) {
    if (matchesTerm(matcher.terms[index], code)) {
      found = true;
      break;
    }
  }
  return matcher.negate ? !found : found;
}

function run(states, start, input) {
  const marks = new Uint32Array(states.length);
  let stamp = 0;

  function closure(seeds, position) {
    stamp += 1;
    if (stamp === 4294967295) {
      marks.fill(0);
      stamp = 1;
    }
    const pending = seeds.slice();
    const consuming = [];
    let accepting = false;

    while (pending.length > 0) {
      const stateIndex = pending.pop();
      if (marks[stateIndex] === stamp) continue;
      marks[stateIndex] = stamp;
      const state = states[stateIndex];

      if (state.operation === 'consume') consuming.push(stateIndex);
      else if (state.operation === 'accept') accepting = true;
      else if (state.operation === 'jump') pending.push(state.out);
      else if (state.operation === 'split') {
        pending.push(state.second);
        pending.push(state.first);
      } else if (state.operation === 'start') {
        if (position === 0) pending.push(state.out);
      } else if (state.operation === 'end') {
        if (position === input.length) pending.push(state.out);
      }
    }
    return { consuming, accepting };
  }

  let current = closure([start], 0);
  for (let position = 0; position < input.length; position += 1) {
    const code = input.charCodeAt(position);
    const seeds = [];
    for (let index = 0; index < current.consuming.length; index += 1) {
      const state = states[current.consuming[index]];
      if (matches(state.matcher, code)) seeds.push(state.out);
    }
    if (seeds.length === 0) return false;
    current = closure(seeds, position + 1);
  }
  return current.accepting;
}

export function test(pattern, input) {
  const source = String(pattern);
  const subject = String(input);
  const tree = new Parser(source).parse();
  const compiler = new Compiler(subject.length);
  const fragment = compiler.compile(tree);
  const accept = compiler.emit('accept', {});
  compiler.patch(fragment.outputs, accept);
  return run(compiler.states, fragment.start, subject);
}
