/**
 * Exact Rational Arithmetic using BigInt.
 * Ensures zero floating-point approximation errors.
 */

function bigAbs(a) {
  return a < 0n ? -a : a;
}

export function gcd(a, b) {
  let x = bigAbs(a);
  let y = bigAbs(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

export function makeRational(numerator, denominator = 1n) {
  let n = typeof numerator === 'bigint' ? numerator : BigInt(numerator);
  let d = typeof denominator === 'bigint' ? denominator : BigInt(denominator);
  if (d === 0n) {
    throw new Error('Division by zero in Rational');
  }
  if (n === 0n) {
    return { n: 0n, d: 1n };
  }
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}

export function addRational(a, b) {
  return makeRational(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function subRational(a, b) {
  return makeRational(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function mulRational(a, b) {
  return makeRational(a.n * b.n, a.d * b.d);
}

export function divRational(a, b) {
  if (b.n === 0n) {
    throw new Error('Division by zero in Rational');
  }
  return makeRational(a.n * b.d, a.d * b.n);
}

export function eqRational(a, b) {
  return a.n === b.n && a.d === b.d;
}

export function formatRational(r) {
  if (r.d === 1n) {
    return r.n.toString();
  }
  return `${r.n.toString()}/${r.d.toString()}`;
}

export function serializeRational(r) {
  return {
    n: r.n.toString(),
    d: r.d.toString(),
    display: formatRational(r)
  };
}

export function deserializeRational(obj) {
  return makeRational(BigInt(obj.n), BigInt(obj.d));
}
