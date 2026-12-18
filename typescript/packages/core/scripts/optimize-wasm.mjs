import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripCustomSections } from './strip-custom-sections.mjs'

const require = createRequire(import.meta.url)
const tool = require.resolve('binaryen/bin/wasm-opt')
const version = require('binaryen/package.json').version
const features = [
  '--enable-bulk-memory',
  '--enable-nontrapping-float-to-int',
  '--enable-sign-ext',
  '--enable-reference-types',
  '--enable-multivalue',
]
const cache = join(
  process.env.MIRAGE_WASM_OPT_CACHE ??
    fileURLToPath(new URL('../node_modules/.cache/', import.meta.url)),
  // Preserve the cache entries for the Monty and 1Password Worker modules.
  'cloudflare',
)

function optimization(source, flags) {
  const input = stripCustomSections(typeof source === 'string' ? readFileSync(source) : source)
  const options = [...flags, ...features]
  const key = createHash('sha256')
    .update(JSON.stringify([version, options]))
    .update(input)
    .digest('hex')
  return { input, options, cached: join(cache, key + '.wasm') }
}

/** Cache the post-link pass, on a file's path or its bytes, by its input, Binaryen version and exact flags. */
export function optimizeWasm(source, flags = ['-Oz']) {
  const { input, options, cached } = optimization(source, flags)
  if (!existsSync(cached)) {
    mkdirSync(cache, { recursive: true })
    const temporary = cached + '.' + randomUUID()
    try {
      execFileSync(process.execPath, [tool, ...options, '-', '-o', temporary], { input })
      renameSync(temporary, cached)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  return readFileSync(cached)
}

function runWasmOpt(input, options, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tool, ...options, '-', '-o', output], {
      stdio: ['pipe', 'ignore', 'inherit'],
    })
    let inputError
    child.stdin.on('error', (error) => {
      inputError = error
    })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      if (code !== 0) reject(new Error(`wasm-opt exited with ${signal ?? code}`))
      else if (inputError) reject(inputError)
      else resolve()
    })
    child.stdin.end(input)
  })
}

export async function optimizeWasmAsync(source, flags = ['-Oz']) {
  const { input, options, cached } = optimization(source, flags)
  if (!existsSync(cached)) {
    mkdirSync(cache, { recursive: true })
    const temporary = cached + '.' + randomUUID()
    try {
      await runWasmOpt(input, options, temporary)
      renameSync(temporary, cached)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  return readFileSync(cached)
}
