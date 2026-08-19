const TYPE_EPS = 0;
const TYPE_CHAR = 1;
const TYPE_SET = 2;
const TYPE_DOT = 3;
const TYPE_CLASS = 4;
const TYPE_ANCHOR = 5;

function isWordChar(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function isSpace(code) {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 11 ||
    code === 12 ||
    code === 13 ||
    code === 160 ||
    code === 5760 ||
    (code >= 8192 && code <= 8202) ||
    code === 8232 ||
    code === 8233 ||
    code === 8239 ||
    code === 8287 ||
    code === 12288 ||
    code === 65279
  );
}

function isLineTerminator(code) {
  return code === 10 || code === 13 || code === 8232 || code === 8233;
}

function checkSet(set, code) {
  if (set === 'd') return isDigit(code);
  if (set === 'D') return !isDigit(code);
  if (set === 'w') return isWordChar(code);
  if (set === 'W') return !isWordChar(code);
  if (set === 's') return isSpace(code);
  if (set === 'S') return !isSpace(code);
  return false;
}

function checkCharClass(data, code) {
  const { negated, ranges, sets } = data;
  for (let i = 0; i < ranges.length; i += 2) {
    if (code >= ranges[i] && code <= ranges[i + 1]) {
      return !negated;
    }
  }
  for (let i = 0; i < sets.length; i++) {
    if (checkSet(sets[i], code)) {
      return !negated;
    }
  }
  return negated;
}

function isHex(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isAlpha(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function parsePattern(pattern) {
  let pos = 0;
  const len = pattern.length;

  function peek(offset = 0) {
    const idx = pos + offset;
    return idx < len ? pattern[idx] : '';
  }

  function next() {
    return pos < len ? pattern[pos++] : '';
  }

  function eat(ch) {
    if (peek() === ch) {
      pos++;
      return true;
    }
    return false;
  }

  function parseDisjunction() {
    const branches = [parseAlternative()];
    while (eat('|')) {
      branches.push(parseAlternative());
    }
    if (branches.length === 1) return branches[0];
    return { type: 'alt', branches };
  }

  function parseAlternative() {
    const elements = [];
    while (pos < len && peek() !== '|' && peek() !== ')') {
      elements.push(parseTerm());
    }
    if (elements.length === 1) return elements[0];
    return { type: 'concat', elements };
  }

  function isQuantifierStart() {
    if (pos >= len) return false;
    const ch = peek();
    if (ch === '*' || ch === '+' || ch === '?') return true;
    if (ch === '{') {
      let k = 1;
      while (pos + k < len && isDigit(pattern.charCodeAt(pos + k))) {
        k++;
      }
      if (k > 1) {
        if (peek(k) === '}') return true;
        if (peek(k) === ',') {
          k++;
          while (pos + k < len && isDigit(pattern.charCodeAt(pos + k))) {
            k++;
          }
          if (peek(k) === '}') return true;
        }
      }
    }
    return false;
  }

  function parseTerm() {
    if (isQuantifierStart()) {
      throw new SyntaxError('Nothing to repeat');
    }

    const atom = parseAtom();
    return parseQuantifier(atom);
  }

  function parseQuantifier(atom) {
    if (eat('*')) {
      eat('?');
      if (isQuantifierStart()) throw new SyntaxError('Nothing to repeat');
      return { type: 'rep', node: atom, min: 0, max: Infinity };
    }
    if (eat('+')) {
      eat('?');
      if (isQuantifierStart()) throw new SyntaxError('Nothing to repeat');
      return { type: 'rep', node: atom, min: 1, max: Infinity };
    }
    if (eat('?')) {
      eat('?');
      if (isQuantifierStart()) throw new SyntaxError('Nothing to repeat');
      return { type: 'rep', node: atom, min: 0, max: 1 };
    }
    if (peek() === '{') {
      const savedPos = pos;
      next();
      let nStr = '';
      while (pos < len && isDigit(pattern.charCodeAt(pos))) {
        nStr += next();
      }
      if (nStr.length > 0) {
        const n = parseInt(nStr, 10);
        if (eat(',')) {
          if (eat('}')) {
            eat('?');
            if (isQuantifierStart()) throw new SyntaxError('Nothing to repeat');
            return { type: 'rep', node: atom, min: n, max: Infinity };
          }
          let mStr = '';
          while (pos < len && isDigit(pattern.charCodeAt(pos))) {
            mStr += next();
          }
          if (mStr.length > 0 && eat('}')) {
            const m = parseInt(mStr, 10);
            if (n > m) {
              throw new SyntaxError('numbers out of order in {} quantifier');
            }
            eat('?');
            if (isQuantifierStart()) throw new SyntaxError('Nothing to repeat');
            return { type: 'rep', node: atom, min: n, max: m };
          }
        } else if (eat('}')) {
          eat('?');
          if (isQuantifierStart()) throw new SyntaxError('Nothing to repeat');
          return { type: 'rep', node: atom, min: n, max: n };
        }
      }
      pos = savedPos;
    }
    return atom;
  }

  function parseAtom() {
    if (pos >= len) {
      throw new SyntaxError('Unexpected end of pattern');
    }
    const ch = peek();

    if (ch === '(') {
      next();
      let nonCapturing = false;
      if (peek() === '?') {
        next();
        if (peek() === ':') {
          next();
          nonCapturing = true;
        } else {
          throw new SyntaxError('Invalid group');
        }
      }
      const body = parseDisjunction();
      if (!eat(')')) {
        throw new SyntaxError('Unterminated group');
      }
      return { type: 'group', node: body };
    }

    if (ch === ')') {
      throw new SyntaxError("Unmatched ')'");
    }

    if (ch === '[') {
      return parseCharacterClass();
    }

    if (ch === '.') {
      next();
      return { type: 'dot' };
    }

    if (ch === '^') {
      next();
      return { type: 'anchor', kind: '^' };
    }

    if (ch === '$') {
      next();
      return { type: 'anchor', kind: '$' };
    }

    if (ch === '\\') {
      next();
      if (pos >= len) {
        throw new SyntaxError('Trailing backslash');
      }
      const esc = next();
      return parseEscape(esc);
    }

    next();
    return { type: 'literal', code: ch.charCodeAt(0) };
  }

  function parseEscape(esc) {
    if (esc === 'd' || esc === 'D' || esc === 'w' || esc === 'W' || esc === 's' || esc === 'S') {
      return { type: 'char_set', set: esc };
    }
    if (esc === 'b' || esc === 'B') {
      return { type: 'anchor', kind: esc };
    }
    if (esc === 'n') return { type: 'literal', code: 10 };
    if (esc === 'r') return { type: 'literal', code: 13 };
    if (esc === 't') return { type: 'literal', code: 9 };
    if (esc === 'f') return { type: 'literal', code: 12 };
    if (esc === 'v') return { type: 'literal', code: 11 };
    if (esc === '0') return { type: 'literal', code: 0 };
    if (esc === 'x') {
      if (isHex(peek(0)) && isHex(peek(1))) {
        const h = next() + next();
        return { type: 'literal', code: parseInt(h, 16) };
      }
      return { type: 'literal', code: 120 };
    }
    if (esc === 'u') {
      if (isHex(peek(0)) && isHex(peek(1)) && isHex(peek(2)) && isHex(peek(3))) {
        const h = next() + next() + next() + next();
        return { type: 'literal', code: parseInt(h, 16) };
      }
      return { type: 'literal', code: 117 };
    }
    if (esc === 'c') {
      if (isAlpha(peek())) {
        const c = next();
        return { type: 'literal', code: c.charCodeAt(0) % 32 };
      }
      return { type: 'literal', code: 99 };
    }
    return { type: 'literal', code: esc.charCodeAt(0) };
  }

  function parseCharacterClass() {
    next();
    let negated = false;
    if (peek() === '^') {
      next();
      negated = true;
    }

    const ranges = [];
    const sets = [];

    function readClassElement() {
      if (pos >= len) {
        throw new SyntaxError('Unterminated character class');
      }
      const c = next();
      if (c === '\\') {
        if (pos >= len) {
          throw new SyntaxError('Unterminated character class');
        }
        const esc = next();
        if (esc === 'd' || esc === 'D' || esc === 'w' || esc === 'W' || esc === 's' || esc === 'S') {
          return { isSet: true, set: esc };
        }
        if (esc === 'b') return { isSet: false, code: 8 };
        if (esc === 'n') return { isSet: false, code: 10 };
        if (esc === 'r') return { isSet: false, code: 13 };
        if (esc === 't') return { isSet: false, code: 9 };
        if (esc === 'f') return { isSet: false, code: 12 };
        if (esc === 'v') return { isSet: false, code: 11 };
        if (esc === '0') return { isSet: false, code: 0 };
        if (esc === 'x') {
          if (isHex(peek(0)) && isHex(peek(1))) {
            const h = next() + next();
            return { isSet: false, code: parseInt(h, 16) };
          }
          return { isSet: false, code: 120 };
        }
        if (esc === 'u') {
          if (isHex(peek(0)) && isHex(peek(1)) && isHex(peek(2)) && isHex(peek(3))) {
            const h = next() + next() + next() + next();
            return { isSet: false, code: parseInt(h, 16) };
          }
          return { isSet: false, code: 117 };
        }
        if (esc === 'c') {
          if (isAlpha(peek())) {
            const ch = next();
            return { isSet: false, code: ch.charCodeAt(0) % 32 };
          }
          return { isSet: false, code: 99 };
        }
        return { isSet: false, code: esc.charCodeAt(0) };
      }
      return { isSet: false, code: c.charCodeAt(0) };
    }

    let prev = null;
    let pendingRangeStart = null;

    while (pos < len && peek() !== ']') {
      if (pendingRangeStart !== null) {
        const elem = readClassElement();
        if (!elem.isSet) {
          if (pendingRangeStart > elem.code) {
            throw new SyntaxError('Range out of order in character class');
          }
          ranges.push(pendingRangeStart, elem.code);
          pendingRangeStart = null;
          prev = null;
        } else {
          ranges.push(pendingRangeStart, pendingRangeStart);
          ranges.push(45, 45);
          sets.push(elem.set);
          pendingRangeStart = null;
          prev = null;
        }
      } else if (prev !== null && peek() === '-' && peek(1) !== ']') {
        next();
        if (!prev.isSet) {
          pendingRangeStart = prev.code;
          prev = null;
        } else {
          sets.push(prev.set);
          prev = { isSet: false, code: 45 };
        }
      } else {
        if (prev !== null) {
          if (prev.isSet) sets.push(prev.set);
          else ranges.push(prev.code, prev.code);
        }
        prev = readClassElement();
      }
    }

    if (pendingRangeStart !== null) {
      ranges.push(pendingRangeStart, pendingRangeStart);
      ranges.push(45, 45);
    }
    if (prev !== null) {
      if (prev.isSet) sets.push(prev.set);
      else ranges.push(prev.code, prev.code);
    }

    if (!eat(']')) {
      throw new SyntaxError('Unterminated character class');
    }

    return { type: 'char_class', negated, ranges, sets };
  }

  const ast = parseDisjunction();
  if (pos < len) {
    if (peek() === ')') {
      throw new SyntaxError("Unmatched ')'");
    }
    throw new SyntaxError('Unexpected character at ' + pos);
  }
  return ast;
}

function buildNFA(ast) {
  const states = [];

  function createState() {
    const id = states.length;
    const state = { id, transitions: [] };
    states.push(state);
    return id;
  }

  function addEps(from, to) {
    states[from].transitions.push({ type: TYPE_EPS, to });
  }

  function addAnchor(from, to, kind) {
    states[from].transitions.push({ type: TYPE_ANCHOR, to, kind });
  }

  function addChar(from, to, code) {
    states[from].transitions.push({ type: TYPE_CHAR, to, code });
  }

  function addSet(from, to, set) {
    states[from].transitions.push({ type: TYPE_SET, to, set });
  }

  function addDot(from, to) {
    states[from].transitions.push({ type: TYPE_DOT, to });
  }

  function addClass(from, to, classData) {
    states[from].transitions.push({ type: TYPE_CLASS, to, data: classData });
  }

  function compileNode(node) {
    if (!node) {
      const s = createState();
      const e = createState();
      addEps(s, e);
      return { start: s, end: e };
    }

    if (node.type === 'literal') {
      const s = createState();
      const e = createState();
      addChar(s, e, node.code);
      return { start: s, end: e };
    }

    if (node.type === 'char_set') {
      const s = createState();
      const e = createState();
      addSet(s, e, node.set);
      return { start: s, end: e };
    }

    if (node.type === 'dot') {
      const s = createState();
      const e = createState();
      addDot(s, e);
      return { start: s, end: e };
    }

    if (node.type === 'char_class') {
      const s = createState();
      const e = createState();
      addClass(s, e, {
        negated: node.negated,
        ranges: node.ranges,
        sets: node.sets
      });
      return { start: s, end: e };
    }

    if (node.type === 'anchor') {
      const s = createState();
      const e = createState();
      addAnchor(s, e, node.kind);
      return { start: s, end: e };
    }

    if (node.type === 'group') {
      return compileNode(node.node);
    }

    if (node.type === 'concat') {
      if (!node.elements || node.elements.length === 0) {
        const s = createState();
        const e = createState();
        addEps(s, e);
        return { start: s, end: e };
      }
      const fragments = node.elements.map(compileNode);
      for (let i = 0; i < fragments.length - 1; i++) {
        addEps(fragments[i].end, fragments[i + 1].start);
      }
      return { start: fragments[0].start, end: fragments[fragments.length - 1].end };
    }

    if (node.type === 'alt') {
      if (!node.branches || node.branches.length === 0) {
        const s = createState();
        const e = createState();
        addEps(s, e);
        return { start: s, end: e };
      }
      const fragments = node.branches.map(compileNode);
      const s = createState();
      const e = createState();
      for (let i = 0; i < fragments.length; i++) {
        addEps(s, fragments[i].start);
        addEps(fragments[i].end, e);
      }
      return { start: s, end: e };
    }

    if (node.type === 'rep') {
      const { min, max, node: child } = node;
      if (min === 0 && max === Infinity) {
        const inner = compileNode(child);
        const s = createState();
        const e = createState();
        addEps(s, inner.start);
        addEps(s, e);
        addEps(inner.end, inner.start);
        addEps(inner.end, e);
        return { start: s, end: e };
      }
      if (min === 1 && max === Infinity) {
        const inner = compileNode(child);
        const s = createState();
        const e = createState();
        addEps(s, inner.start);
        addEps(inner.end, inner.start);
        addEps(inner.end, e);
        return { start: s, end: e };
      }
      if (min === 0 && max === 1) {
        const inner = compileNode(child);
        const s = createState();
        const e = createState();
        addEps(s, inner.start);
        addEps(s, e);
        addEps(inner.end, e);
        return { start: s, end: e };
      }
      if (min === 0 && max === 0) {
        const s = createState();
        const e = createState();
        addEps(s, e);
        return { start: s, end: e };
      }

      const s = createState();
      let currentEnd = s;

      for (let i = 0; i < min; i++) {
        const inner = compileNode(child);
        addEps(currentEnd, inner.start);
        currentEnd = inner.end;
      }

      if (max === Infinity) {
        const inner = compileNode(child);
        const loopStart = createState();
        const finalEnd = createState();
        addEps(currentEnd, loopStart);
        addEps(loopStart, inner.start);
        addEps(loopStart, finalEnd);
        addEps(inner.end, inner.start);
        addEps(inner.end, finalEnd);
        return { start: s, end: finalEnd };
      } else {
        const optionalCount = max - min;
        if (optionalCount === 0) {
          return { start: s, end: currentEnd };
        }
        const finalEnd = createState();
        for (let i = 0; i < optionalCount; i++) {
          const inner = compileNode(child);
          addEps(currentEnd, inner.start);
          addEps(currentEnd, finalEnd);
          currentEnd = inner.end;
        }
        addEps(currentEnd, finalEnd);
        return { start: s, end: finalEnd };
      }
    }

    throw new Error('Unknown node type: ' + node.type);
  }

  const { start, end } = compileNode(ast);
  return { states, start, end };
}

function runNFA(nfa, input) {
  const { states, start, end } = nfa;
  const numStates = states.length;
  const inputLen = input.length;

  let currentStates = [];
  const visitedGen = new Int32Array(numStates);
  let currentGen = 1;

  function addClosure(stateId, pos, stateList) {
    const queue = [stateId];
    visitedGen[stateId] = currentGen;
    stateList.push(stateId);

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      const transitions = states[u].transitions;
      for (let i = 0; i < transitions.length; i++) {
        const t = transitions[i];
        if (t.type === TYPE_EPS) {
          if (visitedGen[t.to] !== currentGen) {
            visitedGen[t.to] = currentGen;
            stateList.push(t.to);
            queue.push(t.to);
          }
        } else if (t.type === TYPE_ANCHOR) {
          let ok = false;
          if (t.kind === '^') {
            ok = (pos === 0);
          } else if (t.kind === '$') {
            ok = (pos === inputLen);
          } else if (t.kind === 'b') {
            const prevWord = pos > 0 && isWordChar(input.charCodeAt(pos - 1));
            const currWord = pos < inputLen && isWordChar(input.charCodeAt(pos));
            ok = prevWord !== currWord;
          } else if (t.kind === 'B') {
            const prevWord = pos > 0 && isWordChar(input.charCodeAt(pos - 1));
            const currWord = pos < inputLen && isWordChar(input.charCodeAt(pos));
            ok = prevWord === currWord;
          }
          if (ok && visitedGen[t.to] !== currentGen) {
            visitedGen[t.to] = currentGen;
            stateList.push(t.to);
            queue.push(t.to);
          }
        }
      }
    }
  }

  addClosure(start, 0, currentStates);

  for (let pos = 0; pos < inputLen; pos++) {
    if (currentStates.length === 0) return false;

    const charCode = input.charCodeAt(pos);
    const nextStates = [];
    currentGen++;
    if (currentGen > 2000000000) {
      visitedGen.fill(0);
      currentGen = 1;
    }

    for (let i = 0; i < currentStates.length; i++) {
      const u = currentStates[i];
      const transitions = states[u].transitions;
      for (let j = 0; j < transitions.length; j++) {
        const t = transitions[j];
        let satisfies = false;
        if (t.type === TYPE_CHAR) {
          satisfies = (charCode === t.code);
        } else if (t.type === TYPE_SET) {
          satisfies = checkSet(t.set, charCode);
        } else if (t.type === TYPE_DOT) {
          satisfies = !isLineTerminator(charCode);
        } else if (t.type === TYPE_CLASS) {
          satisfies = checkCharClass(t.data, charCode);
        }

        if (satisfies && visitedGen[t.to] !== currentGen) {
          addClosure(t.to, pos + 1, nextStates);
        }
      }
    }

    currentStates = nextStates;
  }

  for (let i = 0; i < currentStates.length; i++) {
    if (currentStates[i] === end) return true;
  }
  return false;
}

export function test(pattern, input) {
  const p = String(pattern);
  const s = String(input);
  const ast = parsePattern(p);
  const nfa = buildNFA(ast);
  return runNFA(nfa, s);
}
