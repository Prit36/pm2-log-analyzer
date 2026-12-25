/** Counts the work of an import in bytes, and tells how much of it is done. */
export class Progress {
  readonly #onChange: (percent: number) => void;
  #total = 0;
  #done = 0;
  #percent = 0;

  constructor(onChange: (percent: number) => void) {
    this.#onChange = onChange;
  }

  expect(bytes: number): void {
    this.#total += bytes;
  }

  advance(bytes: number): void {
    this.#done += bytes;
    // The report comes after the last byte. Archives in archives add work, but it never goes back.
    const percent = Math.min(99, Math.floor((this.#done / this.#total) * 100));
    if (!(percent > this.#percent)) return;
    this.#percent = percent;
    this.#onChange(percent);
  }

  /** Expects a piece of work. Returns what learns how much of it is done, from 0 to 1. */
  part(bytes: number): (share: number) => void {
    this.expect(bytes);
    let done = 0;
    return (share) => {
      const more = Math.min(share, 1) - done;
      if (more <= 0) return;
      done += more;
      this.advance(more * bytes);
    };
  }
}
