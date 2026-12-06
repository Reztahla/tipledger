import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { formatMoney, formatShortDate } from '../../ui/format';
import { CHART_HEIGHT, CHART_WIDTH, chartBars, nearestPointIndex } from './rollingEarnings';
import type { RollingEarningsPoint } from './types';

function exactReadout(point: RollingEarningsPoint): string {
  return `${formatShortDate(point.date)} · ${formatMoney(point.netRecordedEarningsCents)}`;
}

export function RollingEarningsChart({ points }: { points: RollingEarningsPoint[] }) {
  // A new period selects its latest work day; a selection only applies to the points it was made on.
  const signature = points.map((point) => point.date).join('|');
  const [selection, setSelection] = useState({ signature, index: points.length - 1 });
  const selectedIndex = selection.signature === signature ? selection.index : points.length - 1;
  const setSelectedIndex = (index: number) => setSelection({ signature, index });
  const draggingPointerId = useRef<number | null>(null);

  if (points.length === 0) {
    return (
      <section aria-label="Rolling earnings" className="card rolling-earnings">
        <div className="card__header">
          <h2>Rolling earnings</h2>
        </div>
        <p className="empty-copy">No earnings to chart for this period.</p>
      </section>
    );
  }

  const safeSelectedIndex = Math.min(Math.max(selectedIndex, 0), points.length - 1);
  const selectedPoint = points[safeSelectedIndex];
  const { bars, zeroY } = chartBars(points);
  const readout = exactReadout(selectedPoint);

  function selectFromPointer(event: PointerEvent<SVGRectElement>): void {
    const bounds = event.currentTarget.getBoundingClientRect();
    setSelectedIndex(nearestPointIndex(event.clientX, bounds.left, bounds.width, points.length));
  }

  function handlePointerDown(event: PointerEvent<SVGRectElement>): void {
    draggingPointerId.current = event.pointerId;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    selectFromPointer(event);
  }

  function handlePointerMove(event: PointerEvent<SVGRectElement>): void {
    if (draggingPointerId.current === event.pointerId) {
      selectFromPointer(event);
    }
  }

  function stopDragging(event: PointerEvent<SVGRectElement>): void {
    if (draggingPointerId.current !== event.pointerId) {
      return;
    }
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    draggingPointerId.current = null;
  }

  function handleKeyDown(event: KeyboardEvent<SVGRectElement>): void {
    let nextIndex = safeSelectedIndex;
    switch (event.key) {
      case 'ArrowLeft':
        nextIndex -= 1;
        break;
      case 'ArrowRight':
        nextIndex += 1;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = points.length - 1;
        break;
      default:
        return;
    }

    event.preventDefault();
    setSelectedIndex(Math.min(points.length - 1, Math.max(0, nextIndex)));
  }

  return (
    <section aria-label="Rolling earnings" className="card rolling-earnings">
      <div className="card__header rolling-earnings__header">
        <div>
          <h2>Rolling earnings</h2>
        </div>
        <output aria-live="polite" className="rolling-earnings__readout" role="status">
          <span className="rolling-earnings__readout-date">{formatShortDate(selectedPoint.date)}</span>
          <span aria-hidden="true" className="rolling-earnings__readout-separator"> · </span>
          <span className="rolling-earnings__readout-value">{formatMoney(selectedPoint.netRecordedEarningsCents)}</span>
        </output>
      </div>
      <div className="rolling-earnings__plot">
        <svg aria-hidden="true" className="rolling-earnings__chart" viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}>
          <line className="rolling-earnings__baseline" x1="0" x2={CHART_WIDTH} y1={zeroY} y2={zeroY} />
          {bars.map((bar, index) => (
            <rect
              className={index === safeSelectedIndex ? 'rolling-earnings__bar is-selected' : 'rolling-earnings__bar'}
              height={bar.height}
              key={points[index].date}
              rx={Math.min(10, bar.width / 2)}
              width={bar.width}
              x={bar.x}
              y={bar.y}
            />
          ))}
        </svg>
        <svg className="rolling-earnings__interaction" viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}>
          <rect
            aria-label="Inspect rolling earnings"
            aria-valuemax={points.length - 1}
            aria-valuemin={0}
            aria-valuenow={safeSelectedIndex}
            aria-valuetext={readout}
            className="rolling-earnings__scrubber"
            fill="transparent"
            height={CHART_HEIGHT}
            onKeyDown={handleKeyDown}
            onPointerCancel={stopDragging}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={stopDragging}
            role="slider"
            tabIndex={0}
            width={CHART_WIDTH}
          />
        </svg>
      </div>
      <div aria-label="Exact rolling earnings values table" className="rolling-earnings__table-scroll" role="region" tabIndex={0}>
        <table aria-label="Exact rolling earnings values" className="rolling-earnings__table">
          <thead>
            <tr>
              {points.map((point, index) => (
                <th className={index === safeSelectedIndex ? 'is-selected' : undefined} key={point.date} scope="col">
                  {formatShortDate(point.date)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {points.map((point, index) => (
                <td
                  className={index === safeSelectedIndex ? 'is-selected' : undefined}
                  key={point.date}
                  onClick={() => setSelectedIndex(index)}
                >
                  {formatMoney(point.netRecordedEarningsCents)}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
