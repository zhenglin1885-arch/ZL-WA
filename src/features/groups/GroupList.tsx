import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

// Only the viewport is windowed. Selection, counts and execution use the full data.
export default function GroupList<T>({
  rows,
  resetKey,
  bulk = false,
  children,
  empty,
}: {
  rows: readonly T[];
  resetKey: string;
  bulk?: boolean;
  children: (row: T) => ReactNode;
  empty?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [height, setHeight] = useState(900);
  const virtual = rows.length > 100;
  const stride = bulk ? 104 : 84;
  useLayoutEffect(() => {
    const list = ref.current!;
    list.scrollTop = 0;
    setOffset(0);
  }, [resetKey, virtual]);
  useLayoutEffect(() => {
    if (!virtual) return undefined;
    const list = ref.current!;
    const observer = new ResizeObserver(() => setHeight(list.clientHeight));
    observer.observe(list);
    return () => observer.disconnect();
  }, [virtual]);
  const count = Math.ceil(height / stride) + 12;
  const start = virtual
    ? Math.max(0, Math.min(rows.length - count, offset - 6))
    : 0;
  const end = virtual ? Math.min(rows.length, start + count) : rows.length;
  return (
    <div
      ref={ref}
      className={`${bulk ? 'bulk-recipient-list' : 'group-tools-list'} zl-group-list${virtual ? ' zl-windowed' : ''}`}
      onScroll={
        virtual
          ? event =>
              setOffset(Math.floor(event.currentTarget.scrollTop / stride))
          : undefined
      }
    >
      {start > 0 && <div aria-hidden style={{ height: start * stride }} />}
      {rows.slice(start, end).map(row => children(row))}
      {end < rows.length && (
        <div aria-hidden style={{ height: (rows.length - end) * stride }} />
      )}
      {rows.length === 0 && empty}
    </div>
  );
}
