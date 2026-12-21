import { createEffect, createMemo, createSignal, Show, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";

/**
 * A `Show` that keeps its last content until the exit animation of its element ends (see "Motion"
 * in index.css). On the way out the content is inert, so clicks already reach what is behind it;
 * opening again meanwhile mounts it afresh.
 */
export function Presence<T>(props: {
  when: T | null | undefined | false;
  children: (value: Accessor<NonNullable<T>>) => JSX.Element;
}) {
  const [gone, setGone] = createSignal(true);
  const value = createMemo<T | null | undefined | false>((last) => props.when || last);
  const open = createMemo(() => !!props.when);
  const openings = createMemo<number>((count = 0) => (open() ? count + 1 : count));
  let wrapper: HTMLDivElement | undefined;
  createEffect(
    () => !open(),
    (closing) => {
      if (!closing) {
        setGone(false);
        return;
      }
      // Settles at once when nothing animates, and when hiding the view cancels the animation.
      const exits = wrapper?.firstElementChild?.getAnimations() ?? [];
      void Promise.allSettled(exits.map((exit) => exit.finished)).then(() => {
        if (!props.when) setGone(true);
      });
    },
  );
  return (
    <Show when={(open() || !gone()) && openings()} keyed>
      {(_opening) => (
        <div
          ref={(el) => {
            wrapper = el;
          }}
          class="contents"
          data-closing={open() ? undefined : ""}
          inert={!open()}
        >
          {/* SAFETY: mounted only from the first opening on, so there is a value. */}
          {props.children(value as Accessor<NonNullable<T>>)}
        </div>
      )}
    </Show>
  );
}
