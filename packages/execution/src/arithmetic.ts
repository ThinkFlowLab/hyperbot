// A small, bounded arithmetic grammar. Keep decimal inputs as exact fractions
// throughout the calculation, even when an intermediate quotient repeats.
type Fraction = [bigint, bigint];

function format([n, d]: Fraction): string {
  const sign = n < 0n !== (d < 0n) ? "-" : "";
  if (n < 0n) n = -n;
  if (d < 0n) d = -d;
  let a = n, b = d;
  while (b) [a, b] = [b, a % b];
  n /= a;
  d /= a;
  if (n === 0n) return "0";
  let result = sign + (n / d).toString();
  let remainder = n % d;
  if (!remainder) return result;
  result += ".";
  for (let digits = 0; digits < 32 && remainder; digits++) {
    remainder *= 10n;
    result += (remainder / d).toString();
    remainder %= d;
  }
  return remainder ? sign + n + "/" + d : result;
}

export function calculateArithmetic(expression: unknown) {
  const error = { error: "invalid_arithmetic", next: "Use decimal numbers, parentheses and + - * / only. Check divisors." };
  if (typeof expression !== "string" || expression.length > 512) return error;
  const tokens = expression.match(/[0-9]+(?:\.[0-9]+)?|\S/gu) ?? [];
  let i = 0;
  function atom(depth: number): Fraction {
    if (depth > 32) throw new RangeError();
    const token = tokens[i++];
    if (token === "-") {
      const [n,d] = atom(depth + 1);
      return [-n,d];
    }
    if (token === "(") {
      const value = sum(depth + 1);
      if (tokens[i++] !== ")") throw new SyntaxError();
      return value;
    }
    if (!token || !/^[0-9]/u.test(token)) throw new SyntaxError();
    const [whole, fraction = ""] = token.split(".");
    return [BigInt(whole + fraction), 10n ** BigInt(fraction.length)];
  }
  function product(depth: number): Fraction {
    let [n,d] = atom(depth);
    while (tokens[i] === "*" || tokens[i] === "/") {
      const divide = tokens[i++] === "/";
      const [a,b] = atom(depth);
      if (divide && a === 0n) throw new RangeError();
      n *= divide ? b : a;
      d *= divide ? a : b;
    }
    return [n,d];
  }
  function sum(depth: number): Fraction {
    let [n,d] = product(depth);
    while (tokens[i] === "+" || tokens[i] === "-") {
      const subtract = tokens[i++] === "-";
      const [a,b] = product(depth);
      n = n * b + (subtract ? -a : a) * d;
      d *= b;
    }
    return [n,d];
  }
  try {
    const value = sum(0);
    return i === tokens.length ? { expression, value: format(value) } : error;
  } catch (e) {
    if (e instanceof RangeError || e instanceof SyntaxError) return error;
    throw e;
  }
}
