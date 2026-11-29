// Formulas for custom grid columns: tokenizer → recursive-descent parser → AST interpreter.
// Sandboxed by construction: no eval, no property access syntax, and fields are read from the row's own properties only.
import { DAY_MS } from './calendar.js';

export class FormulaError extends Error {
  /** `pos` is the 0-based index into the formula; the message and `position` are 1-based. */
  constructor(msg, pos) { super(msg + ' (at character ' + (pos + 1) + ')'); this.position = pos + 1; }
}

const MAX_LEN = 500, MAX_DEPTH = 50;
const fin = v => (Number.isFinite(v) ? v : null);
const toNum = v => (typeof v === 'number' ? fin(v) : typeof v === 'boolean' ? +v : typeof v === 'string' && v.trim() !== '' ? fin(+v) : null);
const blank = v => v == null || v === '';
const truthy = v => !blank(v) && v !== false && v !== 0;
const str = v => (v == null ? '' : String(v));
const dayMs = v => { const s = str(v); return /^\d{4}-\d{2}-\d{2}/.test(s) ? fin(Date.parse(s.slice(0, 10) + 'T00:00:00Z')) : null; };
const nums = a => a.map(f => toNum(f())).filter(x => x != null);

// name → [min args, max args, implementation]; arguments arrive as thunks so IF/AND/OR/COALESCE stay lazy.
const FNS = {
  IF: [3, 3, (c, a, b) => (truthy(c()) ? a() : b())],
  MIN: [1, Infinity, (...a) => { const v = nums(a); return v.length ? Math.min(...v) : null; }],
  MAX: [1, Infinity, (...a) => { const v = nums(a); return v.length ? Math.max(...v) : null; }],
  ROUND: [1, 2, (x, n) => {
    const v = toNum(x()), d = n ? toNum(n()) : 0;
    if (v == null || d == null) return null;
    const f = 10 ** Math.trunc(d);
    return fin(Math.sign(v) * Math.round(Math.abs(v) * f) / f); // halves away from zero, as in spreadsheets
  }],
  ABS: [1, 1, x => { const v = toNum(x()); return v == null ? null : Math.abs(v); }],
  AND: [1, Infinity, (...a) => a.every(f => truthy(f()))],
  OR: [1, Infinity, (...a) => a.some(f => truthy(f()))],
  NOT: [1, 1, x => !truthy(x())],
  DAYS: [2, 2, (a, b) => { const x = dayMs(a()), y = dayMs(b()); return x == null || y == null ? null : Math.round((y - x) / DAY_MS); }],
  TODAY: [0, 0, () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }],
  LEN: [1, 1, x => str(x()).length],
  UPPER: [1, 1, x => str(x()).toUpperCase()],
  LOWER: [1, 1, x => str(x()).toLowerCase()],
  CONCAT: [1, Infinity, (...a) => a.map(f => str(f())).join('')],
  ISBLANK: [1, 1, x => blank(x())],
  COALESCE: [1, Infinity, (...a) => { for (const f of a) { const v = f(); if (!blank(v)) return v; } return null; }]
};

const arith = (op, x, y) => {
  const a = toNum(x), b = toNum(y);
  if (a == null || b == null) return null;
  return fin(op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? (b ? a / b : null) : op === '%' ? (b ? a % b : null) : a ** b);
};
/** Numbers compare as numbers, anything else as text (ISO dates sort correctly); a blank side gives null. */
const compare = (op, x, y) => {
  if (x == null || y == null) return null;
  const n = toNum(x) != null && toNum(y) != null, a = n ? toNum(x) : String(x), b = n ? toNum(y) : String(y);
  return op === '=' ? a === b : op === '<>' ? a !== b : op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
};

const TOKEN = /(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|"((?:[^"]|"")*)"|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|<>|[-+*/%^&=<>(),])/y;

function tokenize(src) {
  const out = [];
  for (let i = 0; i < src.length;) {
    if (/\s/.test(src[i])) { i++; continue; }
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) throw new FormulaError(src[i] === '"' ? 'Unterminated string' : 'Unexpected character ' + src[i], i);
    out.push(m[1] != null ? { t: 'num', v: +m[1], pos: i } : m[2] != null ? { t: 'str', v: m[2].replaceAll('""', '"'), pos: i }
      : m[3] != null ? { t: 'id', v: m[3], pos: i } : { t: 'op', v: m[4], pos: i });
    i = TOKEN.lastIndex;
  }
  return out;
}

/**
 * Compile a formula. Returns { fields (identifiers it reads), evaluate(row) }. Throws FormulaError on bad syntax,
 * unknown functions or wrong argument counts. Blank fields, division by zero and non-numbers in arithmetic give null.
 */
export function compile(source) {
  const src = String(source ?? '');
  if (src.length > MAX_LEN) throw new FormulaError('The formula is longer than ' + MAX_LEN + ' characters', MAX_LEN);
  const toks = tokenize(src), fields = new Set();
  let i = 0, depth = 0;
  const at = () => toks[i] ?? { t: 'end', pos: src.length };
  const fail = (msg, tk = at()) => { throw new FormulaError(msg, tk.pos); };
  const isOp = v => at().t === 'op' && at().v === v;
  const expect = v => { if (!isOp(v)) fail(at().t === 'end' ? 'Missing ' + v : 'Expected ' + v); i++; };
  const nest = f => { if (++depth > MAX_DEPTH) fail('The formula is nested too deeply'); const r = f(); depth--; return r; };
  const opIn = list => tk => (tk.t === 'op' && list.includes(tk.v) ? tk.v : null);
  const kw = word => tk => (tk.t === 'id' && tk.v.toUpperCase() === word ? word : null);
  const left = (next, match) => () => { let a = next(); for (let op; (op = match(at()));) { i++; a = { k: 'b', op, a, b: next() }; } return a; };

  const primary = () => {
    const tk = at();
    if (tk.t === 'num' || tk.t === 'str') { i++; return { k: 'v', v: tk.v }; }
    if (isOp('(')) { i++; const e = expr(); expect(')'); return e; }
    if (tk.t !== 'id') fail(tk.t === 'end' ? 'The formula ends too early' : 'Unexpected ' + tk.v);
    i++;
    const up = tk.v.toUpperCase();
    if (isOp('(')) {
      if (!Object.hasOwn(FNS, up)) fail('Unknown function ' + tk.v, tk);
      i++;
      const args = [], [min, max, fn] = FNS[up];
      if (!isOp(')')) for (args.push(expr()); isOp(','); args.push(expr())) i++;
      expect(')');
      if (args.length < min || args.length > max) fail(up + ' takes ' + (min === max ? min : max === Infinity ? 'at least ' + min : min + ' to ' + max) + ' argument(s)', tk);
      return { k: 'c', fn, args };
    }
    if (up === 'TRUE' || up === 'FALSE') return { k: 'v', v: up === 'TRUE' };
    if (['AND', 'OR', 'NOT'].includes(up)) fail('Unexpected ' + tk.v, tk);
    fields.add(tk.v);
    return { k: 'f', name: tk.v };
  };
  const unary = () => (isOp('-') ? (i++, nest(() => ({ k: 'u', op: '-', a: unary() }))) : pow());
  const pow = () => { const a = primary(); if (!isOp('^')) return a; i++; return { k: 'b', op: '^', a, b: nest(unary) }; }; // right-associative
  const mul = left(unary, opIn(['*', '/', '%']));
  const add = left(mul, opIn(['+', '-']));
  const cat = left(add, opIn(['&']));
  const cmp = left(cat, opIn(['=', '<>', '<', '<=', '>', '>=']));
  // NOT( … ) is the function (binds to its argument); bare NOT negates the whole comparison after it.
  const not = () => (kw('NOT')(at()) && !(toks[i + 1]?.t === 'op' && toks[i + 1].v === '(') ? (i++, nest(() => ({ k: 'u', op: 'NOT', a: not() }))) : cmp());
  const and = left(not, kw('AND'));
  const or = left(and, kw('OR'));
  const expr = () => nest(or);

  if (!toks.length) fail('The formula is empty', { pos: 0 });
  const ast = expr();
  if (i < toks.length) fail('Unexpected ' + at().v);

  const ev = (n, row) => {
    switch (n.k) {
      case 'v': return n.v;
      case 'f': { const v = Object.hasOwn(row, n.name) ? row[n.name] : null; return typeof v === 'number' ? fin(v) : typeof v === 'string' || typeof v === 'boolean' ? v : null; }
      case 'u': return n.op === 'NOT' ? !truthy(ev(n.a, row)) : arith('-', 0, ev(n.a, row));
      case 'c': return n.fn(...n.args.map(a => () => ev(a, row)));
      default: {
        if (n.op === 'AND') return truthy(ev(n.a, row)) && truthy(ev(n.b, row));
        if (n.op === 'OR') return truthy(ev(n.a, row)) || truthy(ev(n.b, row));
        const a = ev(n.a, row), b = ev(n.b, row);
        if (n.op === '&') return str(a) + str(b);
        return '+-*/%^'.includes(n.op) ? arith(n.op, a, b) : compare(n.op, a, b);
      }
    }
  };
  return { fields: [...fields], evaluate: row => ev(ast, row ?? {}) };
}
