import { createMemo, createSignal, For, untrack, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";

export type VirtualListApi = {
  /** Scrolls the least distance that brings row `index` fully into view. */
  scrollToRow: (index: number) => void;
};

/**
 * Fixed-height rows; only the rows in view (plus `overscan` on each side) exist in the
 * DOM. Rows are keyed by index, so scrolling reuses the rows that stay in view, and a
 * row whose item changes updates in place.
 */
export function VirtualList<T>(props: {
  items: readonly T[];
  rowHeight: number;
  height: number;
  overscan?: number;
  class?: string;
  api?: (api: VirtualListApi) => void;
  children: (item: Accessor<T>, index: number) => JSX.Element;
}) {
  const [scrollTop, setScrollTop] = createSignal(0);
  let el: HTMLDivElement | undefined;

  const range = createMemo(() => {
    const count = props.items.length;
    const overscan = props.overscan ?? 4;
    const first = Math.max(0, Math.floor(scrollTop() / props.rowHeight) - overscan);
    const last = Math.min(
      count,
      Math.ceil((scrollTop() + props.height) / props.rowHeight) + overscan,
    );
    const out: number[] = [];
    for (let i = first; i < last; i++) out.push(i);
    return out;
  });

  props.api?.({
    scrollToRow: (index) => {
      if (!el) return;
      const top = index * props.rowHeight;
      const bottom = top + props.rowHeight;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
    },
  });

  return (
    <div
      ref={(node) => {
        el = node;
      }}
      class={props.class}
      style={{ height: `${props.height}px`, "overflow-y": "auto", contain: "strict" }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: `${props.items.length * props.rowHeight}px`, position: "relative" }}>
        <For each={range()}>
          {(index) => {
            // Keep the last item while a shrinking list removes this row.
            // SAFETY: rows exist only for indices below items.length when created.
            let last = untrack(() => props.items[index]) as T;
            const item = (): T => {
              if (index >= props.items.length) return last;
              // SAFETY: the bounds check above keeps the index inside the list.
              last = props.items[index] as T;
              return last;
            };
            return (
              <div
                style={{
                  position: "absolute",
                  top: "0",
                  left: "0",
                  width: "100%",
                  height: `${props.rowHeight}px`,
                  transform: `translateY(${index * props.rowHeight}px)`,
                }}
              >
                {props.children(item, index)}
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}
