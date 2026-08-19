const WS_RANGES = [
  [9, 13],
  [32, 32],
  [160, 160],
  [0x1680, 0x1680],
  [0x2000, 0x200a],
  [0x2028, 0x2029],
  [0x202f, 0x202f],
  [0x205f, 0x205f],
  [0x3000, 0x3000],
  [0xfeff, 0xfeff]
];

const DIGIT_RANGES = [[48, 57]];

const WORD_RANGES = [
  [48, 57],
  [65, 90],
  [95, 95],
  [97, 122]
];

function unionRanges(ranges) {
  if (ranges.length === 0) return [];
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const result = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = result[result.length - 1];
    if (cur[0] <= prev[1] + 1) {
      if (cur[1] > prev[1]) {
        prev[1] = cur[1];
      }
    } else {
      result.push([cur[0], cur[1]]);
    }
  }
  return result;
}

function invertRanges(ranges) {
  const result = [];
  let current = 0;
  const MAX_CODE = 0xffff;
  for (let i = 0; i < ranges.length; i++) {
    const min = ranges[i][0];
    const max = ranges[i][1];
    if (min > current) {
      result.push([current, min - 1]);
    }
    current = max + 1;
  }
  if (current <= MAX_CODE) {
    result.push([current, MAX_CODE]);
  }
  return result;
}

function inRanges(code, ranges) {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const r = ranges[mid];
    if (code < r[0]) {
      high = mid - 1;
    } else if (code > r[1]) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function parsePattern(pattern) {
  let index = 0;
  const len = pattern.length;

  function peek() {
    return index < len ? pattern[index] : null;
  }

  function peekAt(k) {
    return index + k < len ? pattern[index + k] : null;
  }

  function next() {
    return pattern[index++];
  }

  function isQuantifierStart() {
    if (pattern[index] !== '{') return false;
    let i = index + 1;
    let hasDigits1 = false;
    while (i < len && pattern.charCodeAt(i) >= 48 && pattern.charCodeAt(i) <= 57) {
      hasDigits1 = true;
      i++;
    }
    if (!hasDigits1) return false;
    if (i < len && pattern[i] === '}') return true;
    if (i < len && pattern[i] === ',') {
      i++;
      while (i < len && pattern.charCodeAt(i) >= 48 && pattern.charCodeAt(i) <= 57) {
        i++;
      }
      if (i < len && pattern[i] === '}') return true;
    }
    return false;
  }

  function parseQuantifier() {
    const ch = peek();
    if (ch === '*') {
      next();
      return { min: 0, max: Infinity };
    }
    if (ch === '+') {
      next();
      return { min: 1, max: Infinity };
    }
    if (ch === '?') {
      next();
      return { min: 0, max: 1 };
    }
    if (ch === '{') {
      next();
      let num1 = 0;
      while (index < len && pattern.charCodeAt(index) >= 48 && pattern.charCodeAt(index) <= 57) {
        num1 = num1 * 10 + (pattern.charCodeAt(index) - 48);
        next();
      }
      let num2 = num1;
      if (peek() === ',') {
        next();
        if (peek() === '}') {
          num2 = Infinity;
        } else {
          num2 = 0;
          let hasDigits2 = false;
          while (index < len && pattern.charCodeAt(index) >= 48 && pattern.charCodeAt(index) <= 57) {
            num2 = num2 * 10 + (pattern.charCodeAt(index) - 48);
            hasDigits2 = true;
            next();
          }
          if (!hasDigits2 || num1 > num2) {
            throw new SyntaxError(`Invalid regular expression: numbers out of order in {} quantifier`);
          }
        }
      }
      if (peek() !== '}') {
        throw new SyntaxError(`Invalid regular expression: Incomplete {} quantifier`);
      }
      next();
      return { min: num1, max: num2 };
    }
    throw new SyntaxError(`Invalid regular expression: Expected quantifier`);
  }

  function parseHex(count) {
    let val = 0;
    for (let i = 0; i < count; i++) {
      if (index >= len) return null;
      const code = pattern.charCodeAt(index);
      let digit = -1;
      if (code >= 48 && code <= 57) digit = code - 48;
      else if (code >= 65 && code <= 70) digit = code - 55;
      else if (code >= 97 && code <= 102) digit = code - 87;
      if (digit === -1) return null;
      val = (val << 4) | digit;
      index++;
    }
    return val;
  }

  function parseClassAtom() {
    if (index >= len) {
      throw new SyntaxError(`Invalid regular expression: Unterminated character class`);
    }
    const ch = next();
    if (ch === '\\') {
      if (index >= len) {
        throw new SyntaxError(`Invalid regular expression: \\ at end of pattern`);
      }
      const esc = next();
      if (esc === 'd') return { isSingle: false, ranges: DIGIT_RANGES };
      if (esc === 'D') return { isSingle: false, ranges: invertRanges(DIGIT_RANGES) };
      if (esc === 'w') return { isSingle: false, ranges: WORD_RANGES };
      if (esc === 'W') return { isSingle: false, ranges: invertRanges(WORD_RANGES) };
      if (esc === 's') return { isSingle: false, ranges: WS_RANGES };
      if (esc === 'S') return { isSingle: false, ranges: invertRanges(WS_RANGES) };
      if (esc === 'b') return { isSingle: true, code: 8, ranges: [[8, 8]] };
      if (esc === 'n') return { isSingle: true, code: 10, ranges: [[10, 10]] };
      if (esc === 'r') return { isSingle: true, code: 13, ranges: [[13, 13]] };
      if (esc === 't') return { isSingle: true, code: 9, ranges: [[9, 9]] };
      if (esc === 'f') return { isSingle: true, code: 12, ranges: [[12, 12]] };
      if (esc === 'v') return { isSingle: true, code: 11, ranges: [[11, 11]] };
      if (esc === '0') return { isSingle: true, code: 0, ranges: [[0, 0]] };
      if (esc === 'x') {
        const save = index;
        const hex = parseHex(2);
        if (hex !== null) {
          return { isSingle: true, code: hex, ranges: [[hex, hex]] };
        }
        index = save;
        return { isSingle: true, code: 120, ranges: [[120, 120]] };
      }
      if (esc === 'u') {
        const save = index;
        const hex = parseHex(4);
        if (hex !== null) {
          return { isSingle: true, code: hex, ranges: [[hex, hex]] };
        }
        index = save;
        return { isSingle: true, code: 117, ranges: [[117, 117]] };
      }
      const code = esc.charCodeAt(0);
      return { isSingle: true, code, ranges: [[code, code]] };
    }
    const code = ch.charCodeAt(0);
    return { isSingle: true, code, ranges: [[code, code]] };
  }

  function parseCharClass() {
    next();
    let negated = false;
    if (peek() === '^') {
      negated = true;
      next();
    }

    const items = [];
    while (index < len && peek() !== ']') {
      const item = parseClassAtom();
      if (peek() === '-' && peekAt(1) !== ']' && peekAt(1) !== null) {
        next();
        const nextItem = parseClassAtom();
        if (item.isSingle && nextItem.isSingle) {
          if (item.code > nextItem.code) {
            throw new SyntaxError(`Invalid regular expression: Range out of order in character class`);
          }
          items.push([[item.code, nextItem.code]]);
        } else {
          items.push(item.ranges);
          items.push([[45, 45]]);
          items.push(nextItem.ranges);
        }
      } else {
        items.push(item.ranges);
      }
    }

    if (index >= len) {
      throw new SyntaxError(`Invalid regular expression: Unterminated character class`);
    }
    next();

    const allRanges = [];
    for (let i = 0; i < items.length; i++) {
      const rList = items[i];
      for (let j = 0; j < rList.length; j++) {
        allRanges.push(rList[j]);
      }
    }

    let merged = unionRanges(allRanges);
    if (negated) {
      merged = invertRanges(merged);
    }
    return { type: 'CHAR_CLASS', ranges: merged };
  }

  function parseAtom() {
    const ch = peek();
    if (ch === null) {
      throw new SyntaxError(`Invalid regular expression: Unexpected end of pattern`);
    }
    if (ch === '(') {
      next();
      if (peek() === '?') {
        next();
        if (peek() === ':') {
          next();
        } else {
          throw new SyntaxError(`Invalid regular expression: Invalid group structure`);
        }
      }
      const body = parseAlternation();
      if (peek() !== ')') {
        throw new SyntaxError(`Invalid regular expression: Unterminated group`);
      }
      next();
      return body;
    }
    if (ch === ')') {
      throw new SyntaxError(`Invalid regular expression: Unmatched ')'`);
    }
    if (ch === '[') {
      return parseCharClass();
    }
    if (ch === '^') {
      next();
      return { type: 'ANCHOR', anchorType: '^' };
    }
    if (ch === '$') {
      next();
      return { type: 'ANCHOR', anchorType: '$' };
    }
    if (ch === '.') {
      next();
      return { type: 'DOT' };
    }
    if (ch === '\\') {
      next();
      if (index >= len) {
        throw new SyntaxError(`Invalid regular expression: \\ at end of pattern`);
      }
      const esc = next();
      if (esc === 'd') return { type: 'CHAR_CLASS', ranges: DIGIT_RANGES };
      if (esc === 'D') return { type: 'CHAR_CLASS', ranges: invertRanges(DIGIT_RANGES) };
      if (esc === 'w') return { type: 'CHAR_CLASS', ranges: WORD_RANGES };
      if (esc === 'W') return { type: 'CHAR_CLASS', ranges: invertRanges(WORD_RANGES) };
      if (esc === 's') return { type: 'CHAR_CLASS', ranges: WS_RANGES };
      if (esc === 'S') return { type: 'CHAR_CLASS', ranges: invertRanges(WS_RANGES) };
      if (esc === 'n') return { type: 'LITERAL', code: 10 };
      if (esc === 'r') return { type: 'LITERAL', code: 13 };
      if (esc === 't') return { type: 'LITERAL', code: 9 };
      if (esc === 'f') return { type: 'LITERAL', code: 12 };
      if (esc === 'v') return { type: 'LITERAL', code: 11 };
      if (esc === '0') return { type: 'LITERAL', code: 0 };
      if (esc === 'x') {
        const save = index;
        const hex = parseHex(2);
        if (hex !== null) {
          return { type: 'LITERAL', code: hex };
        }
        index = save;
        return { type: 'LITERAL', code: 120 };
      }
      if (esc === 'u') {
        const save = index;
        const hex = parseHex(4);
        if (hex !== null) {
          return { type: 'LITERAL', code: hex };
        }
        index = save;
        return { type: 'LITERAL', code: 117 };
      }
      return { type: 'LITERAL', code: esc.charCodeAt(0) };
    }

    next();
    return { type: 'LITERAL', code: ch.charCodeAt(0) };
  }

  function parseQuantified() {
    const ch = peek();
    if (ch === '*' || ch === '+' || ch === '?') {
      throw new SyntaxError(`Invalid regular expression: Nothing to repeat at offset ${index}`);
    }
    if (ch === '{' && isQuantifierStart()) {
      throw new SyntaxError(`Invalid regular expression: Nothing to repeat at offset ${index}`);
    }

    const atom = parseAtom();

    if (peek() === '*' || peek() === '+' || peek() === '?' || (peek() === '{' && isQuantifierStart())) {
      const q = parseQuantifier();
      return {
        type: 'REPEAT',
        node: atom,
        min: q.min,
        max: q.max
      };
    }
    return atom;
  }

  function parseConcatenation() {
    const elements = [];
    while (index < len) {
      const ch = peek();
      if (ch === '|' || ch === ')') {
        break;
      }
      elements.push(parseQuantified());
    }
    if (elements.length === 0) return { type: 'EMPTY' };
    if (elements.length === 1) return elements[0];
    return { type: 'CONCAT', elements };
  }

  function parseAlternation() {
    const branches = [parseConcatenation()];
    while (peek() === '|') {
      next();
      branches.push(parseConcatenation());
    }
    if (branches.length === 1) return branches[0];
    return { type: 'ALT', branches };
  }

  const ast = parseAlternation();
  if (index < len) {
    if (pattern[index] === ')') {
      throw new SyntaxError(`Invalid regular expression: Unmatched ')' at offset ${index}`);
    }
    throw new SyntaxError(`Invalid regular expression: Unexpected character '${pattern[index]}' at offset ${index}`);
  }
  return ast;
}

function compileNFA(ast) {
  let nextId = 0;

  function createState(type, props = {}) {
    return {
      id: nextId++,
      type,
      ...props
    };
  }

  function compileNode(node) {
    if (node.type === 'EMPTY') {
      const s = createState('EPSILON', { out: null });
      return {
        start: s,
        patch: (target) => {
          s.out = target;
        }
      };
    }

    if (node.type === 'LITERAL') {
      const expected = node.code;
      const s = createState('CHAR', {
        match: (code) => code === expected,
        out: null
      });
      return {
        start: s,
        patch: (target) => {
          s.out = target;
        }
      };
    }

    if (node.type === 'DOT') {
      const s = createState('CHAR', {
        match: (code) => code !== 10 && code !== 13 && code !== 0x2028 && code !== 0x2029,
        out: null
      });
      return {
        start: s,
        patch: (target) => {
          s.out = target;
        }
      };
    }

    if (node.type === 'CHAR_CLASS') {
      const ranges = node.ranges;
      const s = createState('CHAR', {
        match: (code) => inRanges(code, ranges),
        out: null
      });
      return {
        start: s,
        patch: (target) => {
          s.out = target;
        }
      };
    }

    if (node.type === 'ANCHOR') {
      const s = createState('ANCHOR', {
        anchorType: node.anchorType,
        out: null
      });
      return {
        start: s,
        patch: (target) => {
          s.out = target;
        }
      };
    }

    if (node.type === 'CONCAT') {
      const frags = [];
      for (let i = 0; i < node.elements.length; i++) {
        frags.push(compileNode(node.elements[i]));
      }
      for (let i = 0; i < frags.length - 1; i++) {
        frags[i].patch(frags[i + 1].start);
      }
      return {
        start: frags[0].start,
        patch: (target) => {
          frags[frags.length - 1].patch(target);
        }
      };
    }

    if (node.type === 'ALT') {
      const frags = [];
      for (let i = 0; i < node.branches.length; i++) {
        frags.push(compileNode(node.branches[i]));
      }
      const outs = [];
      for (let i = 0; i < frags.length; i++) {
        outs.push(frags[i].start);
      }
      const split = createState('SPLIT', { outs });
      return {
        start: split,
        patch: (target) => {
          for (let i = 0; i < frags.length; i++) {
            frags[i].patch(target);
          }
        }
      };
    }

    if (node.type === 'REPEAT') {
      const min = node.min;
      const max = node.max;

      if (min === 0 && max === 0) {
        return compileNode({ type: 'EMPTY' });
      }

      if (min === 0 && max === 1) {
        const frag = compileNode(node.node);
        const split = createState('SPLIT', { outs: [frag.start, null] });
        return {
          start: split,
          patch: (target) => {
            frag.patch(target);
            split.outs[1] = target;
          }
        };
      }

      if (min === 0 && max === Infinity) {
        const frag = compileNode(node.node);
        const split = createState('SPLIT', { outs: [frag.start, null] });
        frag.patch(split);
        return {
          start: split,
          patch: (target) => {
            split.outs[1] = target;
          }
        };
      }

      if (min === 1 && max === Infinity) {
        const frag = compileNode(node.node);
        const split = createState('SPLIT', { outs: [frag.start, null] });
        frag.patch(split);
        return {
          start: frag.start,
          patch: (target) => {
            split.outs[1] = target;
          }
        };
      }

      const elements = [];
      for (let i = 0; i < min; i++) {
        elements.push(node.node);
      }
      if (max === Infinity) {
        elements.push({ type: 'REPEAT', node: node.node, min: 0, max: Infinity });
      } else {
        for (let i = min; i < max; i++) {
          elements.push({ type: 'REPEAT', node: node.node, min: 0, max: 1 });
        }
      }
      return compileNode({ type: 'CONCAT', elements });
    }

    throw new Error(`Unknown node type: ${node.type}`);
  }

  const rootFrag = compileNode(ast);
  const matchState = createState('MATCH');
  rootFrag.patch(matchState);

  return {
    startState: rootFrag.start,
    stateCount: nextId
  };
}

export function test(pattern, input) {
  const ast = parsePattern(pattern);
  const { startState, stateCount } = compileNFA(ast);

  const str = String(input);
  const len = str.length;

  const visited = new Int32Array(stateCount);
  let currentEpoch = 0;

  function addState(list, state, pos) {
    if (!state) return;
    if (visited[state.id] === currentEpoch) return;
    visited[state.id] = currentEpoch;

    if (state.type === 'MATCH' || state.type === 'CHAR') {
      list.push(state);
    } else if (state.type === 'SPLIT') {
      const outs = state.outs;
      for (let i = 0; i < outs.length; i++) {
        addState(list, outs[i], pos);
      }
    } else if (state.type === 'EPSILON') {
      addState(list, state.out, pos);
    } else if (state.type === 'ANCHOR') {
      if (state.anchorType === '^') {
        if (pos === 0) {
          addState(list, state.out, pos);
        }
      } else if (state.anchorType === '$') {
        if (pos === len) {
          addState(list, state.out, pos);
        }
      }
    }
  }

  let currentStates = [];
  currentEpoch++;
  addState(currentStates, startState, 0);

  for (let pos = 0; pos < len; pos++) {
    if (currentStates.length === 0) {
      return false;
    }
    const code = str.charCodeAt(pos);
    const nextStates = [];
    currentEpoch++;

    for (let i = 0; i < currentStates.length; i++) {
      const s = currentStates[i];
      if (s.type === 'CHAR' && s.match(code)) {
        addState(nextStates, s.out, pos + 1);
      }
    }
    currentStates = nextStates;
  }

  for (let i = 0; i < currentStates.length; i++) {
    if (currentStates[i].type === 'MATCH') {
      return true;
    }
  }
  return false;
}
