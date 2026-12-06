export function durationMinutes(startMinute: number, endMinute: number) {
  if (![startMinute, endMinute].every(Number.isInteger)) {
    throw new RangeError('Minutes must be integers');
  }
  if (startMinute < 0 || startMinute > 1439 || endMinute < 0 || endMinute > 1440) {
    throw new RangeError('Minute outside day');
  }

  const adjustedEnd = endMinute <= startMinute ? endMinute + 1440 : endMinute;
  return adjustedEnd - startMinute;
}
