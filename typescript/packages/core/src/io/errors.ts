/**
 * The reader or writer of a byte pipe has closed; `written` bytes of the write
 * were taken first.
 */
export class PipeClosed extends Error {
  constructor(public written = 0) {
    super()
  }
}

/** A line ended, its output with it, beneath a write to it. */
export class LineEnded extends PipeClosed {}

/** An object a command builds does not fit in its workspace's `max_memory`. */
export class MemoryExhausted extends Error {
  constructor() {
    super('memory exhausted')
  }
}
