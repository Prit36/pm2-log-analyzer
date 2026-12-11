/** Runs `fn` once the page is idle after first paint (at most 2 s later). Used for prewarm work
 * (worker spawns, chunk preloads) that must stay off the load path. */
export function whenIdle(fn: () => void): void {
  if ("requestIdleCallback" in window) requestIdleCallback(fn, { timeout: 2000 });
  else setTimeout(fn, 200);
}
