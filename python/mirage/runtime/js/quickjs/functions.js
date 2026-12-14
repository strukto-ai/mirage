;(function (fd, names, mode) {
  'use strict'
  const g = globalThis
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
  const ask = (request) => {
    asked.puts(JSON.stringify(request) + '\n')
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

  const tools = Object.create(null)
  for (const name of names) {
    const call = async function (given) {
      const answer = ask(['call', name, given === undefined ? {} : given])
      if (answer.error === undefined) return answer.value
      throw thrown(answer, name, call)
    }
    Object.defineProperty(call, 'name', { value: name })
    Object.defineProperty(tools, name, { value: call, enumerable: true })
    // Claude Code also gives each tool as a global of its own name.
    if (mode === 'claude_code') define(name, call)
  }
  define('tools', Object.freeze(tools))
})
