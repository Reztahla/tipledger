import { formatMoney } from './format';

/**
 * A large money figure with the cents set smaller, so the dollars read first.
 * Screen readers get the whole amount once; the styled copy is hidden from them.
 */
export function MoneyFigure({ cents }: { cents: number }) {
  const text = formatMoney(cents);
  const point = text.lastIndexOf('.');
  return (
    <>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true" className="money-figure">
        {point < 0 ? text : text.slice(0, point)}
        {point < 0 ? null : <span className="money-figure__cents">{text.slice(point)}</span>}
      </span>
    </>
  );
}
