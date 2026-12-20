;(function (fd, names, mode, limit) {
  'use strict'
  const g = globalThis
  // The engine's own modules, held before the program runs, whose
  // top-level `os` or `std` would otherwise stand in for them.
  const { os, std } = g
  const define = (name, value) => {
    if (!(name in g)) {
      Object.defineProperty(g, name, {
        value,
        writable: true,
        configurable: true,
      })
    }
  }

  // A line written to the host descriptor is one request, and the line
  // read back its answer; the program waits on the read as it does on a
  // file's.
  const asked = std.fdopen(fd, 'w')
  const answers = std.fdopen(fd, 'r')
  const ask = (request) => send(JSON.stringify(request))
  const send = (request) => {
    asked.puts(request + '\n')
    asked.flush()
    const line = answers.getline()
    if (line === null) throw new RangeError('the host could not hold this request or its answer')
    return JSON.parse(line)
  }
  // A failure the host names after a builtin error is that builtin, so
  // `instanceof RangeError` catches it; any other keeps its own name.
  const builtins = { __proto__: null, TypeError, RangeError, ReferenceError }
  const thrown = (answer, toolName, from) => {
    const { name, message } = answer.error
    const Kind = builtins[name] ?? Error
    const error = new Kind(message)
    if (Kind === Error) error.name = name
    if (toolName !== undefined) error.toolName = toolName
    Error.captureStackTrace(error, from)
    return error
  }
  // Whether JSON holds the value as it is: no undefined, function, symbol
  // or bigint, no number that is not finite, and no object but an array or
  // a plain one, nor one inside itself. A property left undefined is
  // dropped, as JSON.stringify drops it.
  const plain = (value, inside) => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value !== 'object' || inside.includes(value)) return false
    const within = [...inside, value]
    if (Array.isArray(value)) return value.every((item) => plain(item, within))
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    return Object.values(value).every((item) => item === undefined || plain(item, within))
  }

  // The helpers go first, so no function can take a helper's name.
  const shown = (value) =>
    typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  // What a program hands back: Codex's text() and exit(), Claude Code's
  // log() and self.
  if (mode === 'codex') {
    define('text', (value) => console.log(shown(value)))
    define('exit', () => std.exit(0))
    // Fetch declarations only on first access, never in the program's argv.
    let catalog
    Object.defineProperty(g, 'ALL_TOOLS', {
      get() {
        return (catalog ??= ask(['catalog']).value)
      },
    })
  } else {
    define('log', (...values) => console.log(...values))
    define('self', g)
  }
  // What one program keeps for a later one of the same session.
  define('store', function store(key, value) {
    const name = String(key)
    if (!plain(value, [])) {
      throw new TypeError(
        `Unable to store ${JSON.stringify(name)}. Only plain serializable objects can be stored.`,
      )
    }
    const answer = ask(['store', name, value])
    if (answer.error !== undefined) throw thrown(answer, undefined, store)
  })
  define('load', function load(key) {
    const answer = ask(['load', String(key)])
    return 'value' in answer ? answer.value : undefined
  })

  // A descriptor write starts the host call. Read one completion per turn
  // so a continuation can start more work while other calls are pending.
  const pending = new Map()
  const queued = []
  const start = (item) => {
    try {
      const answer = send(item.line)
      if (answer.error !== undefined) throw thrown(answer, item.name, start)
      pending.set(answer.value, item)
    } catch (error) {
      item.reject(error)
    }
  }
  const pump = () => {
    try {
      const reply = ask(['next'])
      if (reply !== null) {
        const [id, answer] = reply
        const item = pending.get(id)
        pending.delete(id)
        if (answer.error === undefined) item.resolve(answer.value)
        else item.reject(thrown(answer, item.name, pump))
        while (queued.length && pending.size < limit) start(queued.shift())
      }
    } catch (error) {
      for (const item of pending.values()) item.reject(error)
      for (const item of queued) item.reject(error)
      pending.clear()
      queued.length = 0
    }
    if (pending.size) os.setTimeout(pump, 0)
  }
  const tools = Object.create(null)
  for (const name of names) {
    const call = function (given = {}) {
      return new Promise((resolve, reject) => {
        const line = JSON.stringify(['call', name, given])
        const item = { line, name, resolve, reject }
        if (pending.size >= limit) {
          queued.push(item)
          return
        }
        const idle = !pending.size
        start(item)
        if (idle && pending.size) os.setTimeout(pump, 0)
      })
    }
    Object.defineProperty(call, 'name', { value: name })
    Object.defineProperty(tools, name, { value: call, enumerable: true })
    // Claude Code also gives each tool as a global of its own name.
    if (mode === 'claude_code') define(name, call)
  }
  define('tools', Object.freeze(tools))
})
