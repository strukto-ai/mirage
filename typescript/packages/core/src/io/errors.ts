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

/**
 * An `MSYNC1` sync archive broke one of its rules: `reason` names which
 * (`digest`, `order`, `truncated`, ...), as the guest names it. Mirrors
 * Python's `SyncArchiveError`.
 */
export class SyncArchiveError extends Error {
  constructor(readonly reason: string) {
    super(`sync archive refused: ${reason}`)
    this.name = 'SyncArchiveError'
  }
}
