export function roundDivHalfAwayFromZero(numerator: number, denominator: number) {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new RangeError('roundDivHalfAwayFromZero requires safe integers and a positive denominator');
  }

  const sign = Math.sign(numerator);
  const absolute = Math.abs(numerator);
  const quotient = Math.floor(absolute / denominator);
  const remainder = absolute % denominator;
  const rounded = remainder >= Math.ceil(denominator / 2) ? quotient + 1 : quotient;
  return sign * rounded;
}
