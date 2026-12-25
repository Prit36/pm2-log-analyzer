/** Frees memory now, instead of at some later garbage collection. */
export function freeBuffer(buffer: ArrayBuffer): void {
  buffer.transfer(0);
}
