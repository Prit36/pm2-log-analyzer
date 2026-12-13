/**
 * Runs one request at a time and keeps only the newest waiting behind it, so stepping
 * through rows never queues a query per row. A request overtaken while waiting resolves to
 * null.
 */
export function createLatest<T>(): (start: () => Promise<T>) => Promise<T | null> {
  let busy = false;
  let queued: { run: () => Promise<void>; drop: () => void } | null = null;
  const pump = () => {
    const job = queued;
    if (busy || !job) return;
    queued = null;
    busy = true;
    void job.run().finally(() => {
      busy = false;
      pump();
    });
  };
  return (start) =>
    new Promise((resolve, reject) => {
      queued?.drop();
      queued = { run: () => start().then(resolve, reject), drop: () => resolve(null) };
      pump();
    });
}
