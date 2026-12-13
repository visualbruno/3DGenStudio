// Numeric expressions in a model document.
//
// Any number in an op may instead be a string such as "$WIDTH / 2 - 0.01".
// That is what keeps a model EDITABLE: the AI names its key sizes once in
// `params` and every op that depends on them follows when one changes - the
// same idea as GeoFunc's named constants, without running code.
//
// Deliberately tiny and safe: numbers, $NAMES, + - * / ^, parentheses, unary
// minus and a handful of functions. No property access, no calls into JS.

const FUNCTIONS = {
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  abs: Math.abs,
  sqrt: Math.sqrt,
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
  // Trigonometry in DEGREES, like every angle in a model document.
  sin: d => Math.sin(d * Math.PI / 180),
  cos: d => Math.cos(d * Math.PI / 180),
  tan: d => Math.tan(d * Math.PI / 180)
};
const CONSTANTS = { PI: Math.PI };

function tokenize(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t') { i += 1; continue; }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i.exec(text.slice(i));
      if (!m) throw new Error(`bad number at "${text.slice(i, i + 8)}"`);
      tokens.push({ t: 'num', v: Number(m[0]) });
      i += m[0].length;
    } else if (c === '$' || /[A-Za-z_]/.test(c)) {
      const m = /^\$?[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
      tokens.push({ t: 'name', v: m[0] });
      i += m[0].length;
    } else if ('+-*/^(),'.includes(c)) {
      tokens.push({ t: c });
      i += 1;
    } else {
      throw new Error(`unexpected "${c}"`);
    }
  }
  return tokens;
}

/** Evaluate an expression string against `params` ({ NAME: number }). */
export function evaluateExpression(text, params = {}) {
  const tokens = tokenize(String(text));
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (t) => {
    const tok = tokens[pos];
    if (!tok || (t && tok.t !== t)) throw new Error(`expected "${t}"`);
    pos += 1;
    return tok;
  };

  function primary() {
    const tok = peek();
    if (!tok) throw new Error('unexpected end');
    if (tok.t === 'num') { pos += 1; return tok.v; }
    if (tok.t === '(') { pos += 1; const v = sum(); take(')'); return v; }
    if (tok.t === '-') { pos += 1; return -power(); }
    if (tok.t === '+') { pos += 1; return power(); }
    if (tok.t === 'name') {
      pos += 1;
      if (tok.v.startsWith('$')) {
        const key = tok.v.slice(1);
        if (!(key in params)) {
          const known = Object.keys(params);
          throw new Error(`unknown parameter ${tok.v}${known.length ? ` (params: ${known.map(k => `$${k}`).join(', ')})` : ' (the model has no params)'}`);
        }
        const value = Number(params[key]);
        if (!Number.isFinite(value)) throw new Error(`parameter ${tok.v} is not a number`);
        return value;
      }
      if (peek()?.t === '(') {
        const fn = FUNCTIONS[tok.v];
        if (!fn) throw new Error(`unknown function ${tok.v}()`);
        pos += 1;
        const args = [];
        if (peek()?.t !== ')') {
          args.push(sum());
          while (peek()?.t === ',') { pos += 1; args.push(sum()); }
        }
        take(')');
        return fn(...args);
      }
      if (tok.v in CONSTANTS) return CONSTANTS[tok.v];
      throw new Error(`unknown name "${tok.v}" - parameters are written $${tok.v}`);
    }
    throw new Error(`unexpected "${tok.t}"`);
  }
  function power() {
    const base = primary();
    if (peek()?.t === '^') { pos += 1; return base ** power(); }
    return base;
  }
  function product() {
    let v = power();
    while (peek() && (peek().t === '*' || peek().t === '/')) {
      const op = take().t;
      const r = power();
      v = op === '*' ? v * r : v / r;
    }
    return v;
  }
  function sum() {
    let v = product();
    while (peek() && (peek().t === '+' || peek().t === '-')) {
      const op = take().t;
      const r = product();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }

  const value = sum();
  if (pos !== tokens.length) throw new Error(`unexpected "${tokens[pos].t === 'name' || tokens[pos].t === 'num' ? tokens[pos].v : tokens[pos].t}"`);
  if (!Number.isFinite(value)) throw new Error('the result is not a finite number');
  return value;
}

/** A number, or an expression string resolved against params. */
export function resolveNumber(value, params) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('not a finite number');
    return value;
  }
  if (typeof value === 'string' && value.trim()) return evaluateExpression(value, params);
  throw new Error(`expected a number, got ${JSON.stringify(value)}`);
}
