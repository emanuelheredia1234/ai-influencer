/**
 * A small arithmetic checker for worked examples in a sample worksheet (REQUIREMENTS N3:
 * "Verify examples"). The model proposes a step such as `2 * (12 + 14)` with a result of 52;
 * this file parses the expression itself (numbers, + - * / ×, parentheses, ceil/floor/round)
 * and compares. Nothing is ever evaluated with eval or Function: model output is data.
 */

export class ArithmeticError extends Error {}

type Token = { kind: 'num'; value: number } | { kind: 'op'; value: string } | { kind: 'fn'; value: 'ceil' | 'floor' | 'round' };

const MAX_EXPRESSION = 200;

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  const src = expression.replace(/[×x]/g, '*').replace(/[÷]/g, '/').replace(/[−–]/g, '-').replace(/,(?=\d{3}\b)/g, '');
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const m = /^\d*\.?\d+/.exec(src.slice(i));
      if (!m) throw new ArithmeticError(`Unexpected "${ch}".`);
      tokens.push({ kind: 'num', value: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if ('+-*/()'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    const fn = /^(ceil|floor|round)\b/i.exec(src.slice(i));
    if (fn) {
      tokens.push({ kind: 'fn', value: fn[1]!.toLowerCase() as 'ceil' | 'floor' | 'round' });
      i += fn[0].length;
      continue;
    }
    throw new ArithmeticError(`Unexpected "${ch}" in the expression.`);
  }
  return tokens;
}

/** Evaluate an arithmetic expression. Throws ArithmeticError for anything else. */
export function evaluateArithmetic(expression: string): number {
  if (expression.length > MAX_EXPRESSION) throw new ArithmeticError('The expression is too long.');
  const tokens = tokenize(expression);
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (value: string) => {
    const t = peek();
    return t?.kind === 'op' && t.value === value;
  };

  const primary = (depth: number): number => {
    if (depth > 20) throw new ArithmeticError('The expression nests too deeply.');
    const t = peek();
    if (!t) throw new ArithmeticError('The expression ends too early.');
    if (t.kind === 'num') {
      pos++;
      return t.value;
    }
    if (t.kind === 'fn') {
      pos++;
      if (!isOp('(')) throw new ArithmeticError(`${t.value} needs parentheses.`);
      pos++;
      const inner = sum(depth + 1);
      if (!isOp(')')) throw new ArithmeticError('A closing parenthesis is missing.');
      pos++;
      return Math[t.value](inner);
    }
    if (t.value === '(') {
      pos++;
      const inner = sum(depth + 1);
      if (!isOp(')')) throw new ArithmeticError('A closing parenthesis is missing.');
      pos++;
      return inner;
    }
    if (t.value === '-') {
      pos++;
      return -primary(depth + 1);
    }
    throw new ArithmeticError(`Unexpected "${t.value}".`);
  };
  const product = (depth: number): number => {
    let value = primary(depth);
    while (isOp('*') || isOp('/')) {
      const op = (peek() as { value: string }).value;
      pos++;
      const right = primary(depth);
      if (op === '/' && right === 0) throw new ArithmeticError('Division by zero.');
      value = op === '*' ? value * right : value / right;
    }
    return value;
  };
  const sum = (depth: number): number => {
    let value = product(depth);
    while (isOp('+') || isOp('-')) {
      const op = (peek() as { value: string }).value;
      pos++;
      const right = product(depth);
      value = op === '+' ? value + right : value - right;
    }
    return value;
  };

  const value = sum(0);
  if (pos !== tokens.length) throw new ArithmeticError('The expression has extra characters at the end.');
  if (!Number.isFinite(value)) throw new ArithmeticError('The expression has no finite value.');
  return value;
}

export interface StepCheck {
  ok: boolean;
  computed: number | null;
  problem: string | null;
}

/** Does `expression` come to `stated` (to two decimals)? */
export function checkStep(expression: string, stated: number): StepCheck {
  try {
    const computed = evaluateArithmetic(expression);
    const rounded = Math.round(computed * 100) / 100;
    const ok = Math.abs(rounded - stated) < 0.006;
    return { ok, computed: rounded, problem: ok ? null : `Comes to ${rounded}, not ${stated}.` };
  } catch (error) {
    return { ok: false, computed: null, problem: error instanceof Error ? error.message : 'The expression could not be read.' };
  }
}
