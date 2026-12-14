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

  // A line written to the host descriptor is one call, and the line read
  // back its answer; the program waits on the read as it does on a file's.
  const asked = std.fdopen(fd, 'w')
  const answers = std.fdopen(fd, 'r')
  const ask = (name, given) => {
    asked.puts(JSON.stringify([name, given === undefined ? {} : given]) + '\n')
    asked.flush()
    return JSON.parse(answers.getline())
  }

  const tools = {}
  for (const name of names) {
    const call = async function (given) {
      const answer = ask(name, given)
      if (answer.error === undefined) return answer.value
      const error = new Error(answer.error.message)
      error.name = answer.error.name
      error.toolName = name
      Error.captureStackTrace(error, call)
      throw error
    }
    Object.defineProperty(call, 'name', { value: name })
    tools[name] = call
    // Claude Code also gives each tool as a global of its own name.
    if (mode === 'claude_code') define(name, call)
  }
  define('tools', Object.freeze(tools))

  const shown = (value) =>
    typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))
  // What a program hands back: Codex's text(), Claude Code's log().
  if (mode === 'codex') define('text', (value) => console.log(shown(value)))
  else define('log', (...values) => console.log(...values))
})
