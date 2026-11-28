import { describe, it, expect } from 'vitest';
import { compile, FormulaError } from '../src/scheduler/formula.js';

const run = (expr, row = {}) => compile(expr).evaluate(row);

describe('formula', () => {
  it('follows operator precedence and associativity', () => {
    expect(run('1 + 2 * 3')).toBe(7);
    expect(run('(1 + 2) * 3')).toBe(9);
    expect(run('10 - 4 - 3')).toBe(3);
    expect(run('2 ^ 3 ^ 2')).toBe(512);
    expect(run('-2 ^ 2')).toBe(-4);
    expect(run('2 ^ -1')).toBe(0.5);
    expect(run('7 % 3 + 1.5e1')).toBe(16);
    expect(run('"n" & 1 + 2')).toBe('n3');
    expect(run('1 + 1 = 2 and 3 > 2 OR false')).toBe(true);
    expect(run('not 1 > 2')).toBe(true);
  });

  it('reads fields and reports which it uses', () => {
    const f = compile('duration / 480 + progress * duration');
    expect(f.fields).toEqual(['duration', 'progress']);
    expect(f.evaluate({ duration: 960, progress: 0.5 })).toBe(482);
  });

  it('evaluates IF lazily', () => {
    let calls = 0;
    const row = { get costly() { calls++; return 1; }, x: 0 };
    expect(run('IF(x > 0, 10 / x, "none")', row)).toBe('none');
    expect(run('if(TRUE, 1, costly)', row)).toBe(1);
    expect(run('IF(false, 1, costly)', row)).toBe(1);
    expect(calls).toBe(1);
  });

  it('gives null on division by zero and propagates it through arithmetic', () => {
    expect(run('1 / 0')).toBeNull();
    expect(run('5 % 0')).toBeNull();
    expect(run('(1 / 0) * 2 + 1')).toBeNull();
    expect(run('missing + 1')).toBeNull();
    expect(run('-missing')).toBeNull();
    expect(run('"abc" * 2')).toBeNull();
    expect(run('"3" * 2')).toBe(6);
    expect(run('ROUND(1 / 0)')).toBeNull();
  });

  it('concatenates strings, treating blanks as empty', () => {
    expect(run('"P-" & key & "!"', { key: 12 })).toBe('P-12!');
    expect(run('missing & "x"')).toBe('x');
    expect(run('CONCAT("a", 1, missing, TRUE)')).toBe('a1true');
    expect(run('"say ""hi"""')).toBe('say "hi"');
  });

  it('compares numbers as numbers and the rest as text', () => {
    expect(run('3 = 3')).toBe(true);
    expect(run('"a" <> "b"')).toBe(true);
    expect(run('2 <= 1')).toBe(false);
    expect(run('"10" > 9')).toBe(true);
    expect(run('start < "2026-12-01"', { start: '2026-11-30' })).toBe(true);
    expect(run('start >= "2026-12-01"', { start: '2026-11-30' })).toBe(false);
    expect(run('missing = 1')).toBeNull();
  });

  it('implements the built-in functions', () => {
    expect(run('MIN(3, x, 1)', { x: 2 })).toBe(1);
    expect(run('max(3, missing, 7)')).toBe(7);
    expect(run('ROUND(2.5) + ROUND(-2.5)')).toBe(0);
    expect(run('ROUND(3.14159, 2)')).toBe(3.14);
    expect(run('ROUND(1234, -2)')).toBe(1200);
    expect(run('ABS(-4)')).toBe(4);
    expect(run('AND(1, "x", TRUE)')).toBe(true);
    expect(run('OR(0, "", missing)')).toBe(false);
    expect(run('NOT(0)')).toBe(true);
    expect(run('DAYS("2026-11-30", finish)', { finish: '2026-12-25' })).toBe(25);
    expect(run('DAYS("nope", "2026-12-25")')).toBeNull();
    expect(run('TODAY()')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(run('LEN(name) & UPPER(name) & LOWER("AB")', { name: 'abc' })).toBe('3ABCab');
    expect(run('ISBLANK(missing) AND ISBLANK("") AND NOT ISBLANK(0)')).toBe(true);
    expect(run('COALESCE(missing, "", 0, 5)')).toBe(0);
  });

  it('cannot reach prototypes, globals or non-primitive values', () => {
    for (const e of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) expect(run(e)).toBeNull();
    expect(run('obj', { obj: { a: 1 } })).toBeNull();
    expect(run('fn', { fn: () => 1 })).toBeNull();
    expect(() => compile('a.constructor')).toThrow(FormulaError);
    expect(() => compile('x["constructor"]')).toThrow(FormulaError);
    expect(() => compile('constructor(1)')).toThrow(/Unknown function constructor/);
    expect(() => compile('eval("1")')).toThrow(/Unknown function/);
    expect(() => compile('__proto__(1)')).toThrow(/Unknown function/);
  });

  it('rejects bad formulas at compile time with the character position', () => {
    expect(() => compile('FOO(1)')).toThrow(/Unknown function FOO \(at character 1\)/);
    expect(() => compile('1 + * 2')).toThrow(/at character 5/);
    expect(() => compile('x & "abc')).toThrow(/Unterminated string \(at character 5\)/);
    expect(() => compile('1 $ 2')).toThrow(/character \$ \(at character 3\)/);
    expect(() => compile('(1 + 2')).toThrow(/Missing \) \(at character 7\)/);
    expect(() => compile('1 2')).toThrow(/at character 3/);
    expect(() => compile('IF(1, 2)')).toThrow(/IF takes 3/);
    expect(() => compile('')).toThrow(/empty/);
    try { compile('1 + * 2'); } catch (e) { expect(e.position).toBe(5); }
  });

  it('limits length and nesting', () => {
    expect(() => compile('1+'.repeat(250) + '1')).toThrow(/longer than 500/);
    expect(() => compile('('.repeat(60) + '1' + ')'.repeat(60))).toThrow(/nested too deeply/);
    expect(run('('.repeat(40) + '1' + ')'.repeat(40))).toBe(1);
  });
});
