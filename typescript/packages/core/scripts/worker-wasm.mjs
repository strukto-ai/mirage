// Node-only, beside the generated image adapters. Importing a worker launcher
// must never load another image or select a caller's first-use module.
import { workerData } from 'node:worker_threads'

const defaults = new Map()
const roles = new Set(['wasi', 'diff', 'pyodide', 'server'])
const supported = process.release.name === 'node' && !process.versions.bun && !process.versions.deno

function needs(role, name) {
  return roles.has(role) && (name === 'mirage_rs' || role === 'pyodide' || role === 'server')
}

// The module graph runs before a worker receives its first message. Match
// each packaged image independently, including in a worker that starts others.
export async function prepareDefault(name, imageId, compile) {
  if (!supported) return compile()
  const data = workerData?.mirageWasm
  const entry = data?.version === 1 && needs(data.role, name) ? data[name] : undefined
  const module =
    entry?.imageId === imageId && entry.module instanceof WebAssembly.Module
      ? entry.module
      : await compile()
  defaults.set(name, { imageId, module })
  return module
}

// Snapshot only finished defaults. Neither an instance nor a pending
// compilation belongs to another thread.
export function workerWasm(role) {
  if (!supported) return {}
  const mirageWasm = { version: 1, role }
  for (const [name, entry] of defaults) {
    if (needs(role, name)) mirageWasm[name] = { ...entry }
  }
  return { mirageWasm }
}
