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
    if (line === null) throw new RangeError('the host took no request this large')
    return JSON.parse(line)
  }
  const thrown = (answer, toolName, from) => {
    const error = new Error(answer.error.message)
    error.name = answer.error.name
    if (toolName !== undefined) error.toolName = toolName
    Error.captureStackTrace(error, from)
    return error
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
    if (value === undefined) {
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
