import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const workspace = fileURLToPath(new URL('../../../../rust/', import.meta.url))
const target = 'wasm32-unknown-unknown'
const env = {
  ...process.env,
  PATH: [process.env.PATH, join(homedir(), '.cargo', 'bin')].filter(Boolean).join(delimiter),
}
// A dependency's panic messages carry its source path. Dropping the registry
// prefix keeps a module the same bytes wherever cargo lives, and smaller.
const registry = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'registry', 'src')
const output = new URL('../src/generated/', import.meta.url)
const built = new URL('../dist/generated/', import.meta.url)
// CI keeps the modules between runs (.github/actions/setup-node-pnpm), keyed
// on all that decides their bytes, rust/ and these scripts, so a module found
// there was built from these sources and cargo is not run for it.
const kept = process.env.MIRAGE_WASM_CACHE
// Each module builds in a target directory of its own. Cargo holds one lock on
// a profile's directory for a whole build, and a module's link-time
// optimization runs on one core, so the four built one after another took the
// sum of their times on a machine with cores to spare.
const targets = process.env.CARGO_TARGET_DIR ?? join(workspace, 'target')

const MODULES = {
  mirage_rs: {
    crate: 'mirage-rs-wasm',
    build: [
      '--release',
      '--config',
      'profile.release.package."*".opt-level=2',
      '--',
      '-C',
      'opt-level=2',
    ],
    small: [
      'lzma-rust2',
      'libbz2-rs-sys',
      'bzip2',
      'regex-syntax',
      'fancy-regex',
      'bit-set',
      'bit-vec',
      'mail-parser',
      'libm',
      'num-bigint',
      'num-integer',
      'num-traits',
      'encoding_rs',
      'serde_json',
      'similar',
    ],
  },
  mirage_shell: {
    crate: 'mirage-shell-wasm',
    build: ['--release', '--', '-C', 'opt-level=3'],
    small: [],
  },
  mirage_gh: {
    crate: 'mirage-gh-wasm',
    build: ['--profile', 'wasm-size'],
    small: [],
  },
  mirage_pdf: {
    crate: 'mirage-pdf-wasm',
    build: ['--release'],
    small: ['regex', 'regex-automata', 'regex-syntax', 'aho-corasick'],
  },
}

// The modules synchronous code runs on (rs/wasm/{stream,shell}_module.ts), which Node
// therefore compiles before their import resolves. Every other one compiles
// on its first use, through rs/wasm/module.ts.
const SYNCHRONOUS = new Set(['mirage_rs', 'mirage_shell'])

// Run cargo for its JSON messages; its diagnostics go straight to the terminal.
function cargo(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('cargo', args, {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const messages = []
    child.stdout.on('data', (chunk) => messages.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(messages).toString('utf8'))
      else reject(new Error(`cargo exited ${code}`))
    })
  })
}

// Build one crate's module. The streams module's dependencies and its LTO run
// at opt-level 2, which keeps it smaller, mirage-rs at the profile's 3 (awk is
// a tenth slower at 2), as does the shell module and the PDF one, whose
// parsing is a dozen times slower built for size; the PDF module's regex
// engine, which pdf_oxide runs only to mend a damaged file, is built for size,
// as is gh's module, which waits on GitHub. `small` names the crates built for
// size inside a module, the codecs and parsers no hot loop waits on.
async function compile(crate, name, build, small) {
  let messages
  try {
    messages = await cargo([
      'rustc',
      '-p',
      crate,
      '--target',
      target,
      '--target-dir',
      join(targets, `embed-${name}`),
      '--message-format=json-render-diagnostics',
      '--config',
      `target.${target}.rustflags=[${JSON.stringify(`--remap-path-prefix=${registry}=`)}]`,
      ...small.flatMap((dependency) => [
        '--config',
        `profile.release.package."${dependency}".opt-level="s"`,
      ]),
      ...build,
      ...(build.includes('--') ? [] : ['--']),
      '-C',
      'link-arg=--compress-relocations',
    ])
  } catch (error) {
    // Cargo has already printed its own errors; a missing cargo has none.
    throw new Error(
      error.code === 'ENOENT'
        ? 'embed-rs: cargo not found. Install rustup (https://rustup.rs); rust/rust-toolchain.toml then fetches the pinned toolchain.'
        : `embed-rs: cargo rustc -p ${crate} failed (see above).`,
    )
  }
  // Cargo names the file it wrote, wherever the target directory is.
  const artifact = `${crate.replaceAll('-', '_')}.wasm`
  const path = messages
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((message) => message.reason === 'compiler-artifact')
    .flatMap((message) => message.filenames)
    .find((file) => file.endsWith(artifact))
  if (path === undefined) throw new Error(`cargo reported no ${artifact}`)
  return shrink(path)
}

// After linking, so a Worker carrying every module stays within 64 MiB. Uncapped,
// one-caller inlining built a 612 KB function whose TurboFan tier-up took 270 MB (#2677).
async function shrink(source) {
  const { optimizeWasmAsync } = await import('./optimize-wasm.mjs')
  return optimizeWasmAsync(source, [
    '-Oz',
    '--enable-simd',
    '--one-caller-inline-max-function-size=1000',
  ])
}

// Write the files a module's `#mirage-*-wasm` import names.
async function embed(name, { crate, build, small }) {
  const cached = kept && join(kept, `${name}.wasm`)
  let wasm
  if (cached && existsSync(cached)) {
    wasm = readFileSync(cached)
  } else {
    wasm = await compile(crate, name, build, small)
    if (cached) {
      mkdirSync(kept, { recursive: true })
      writeFileSync(cached, wasm)
    }
  }
  writeModule(name, wasm)
}

function writeModule(name, wasm) {
  const loaded = SYNCHRONOUS.has(name) ? 'WebAssembly.Module' : 'Promise<WebAssembly.Module>'
  mkdirSync(output, { recursive: true })
  writeFileSync(
    new URL(`${name}.d.ts`, output),
    `declare const module: WebAssembly.Module | (() => ${loaded})\n\n` +
      '/** Whether instances are made ahead, asynchronously: a page refuses a synchronous one over 8 MB. */\n' +
      'export declare const AHEAD: boolean\n\nexport default module\n',
  )

  // Written here rather than by the build so code run from source (tsx, the
  // integ runners) finds them too: under workerd the .wasm its bundler loads,
  // under Node the .wasm read from beside it and compiled asynchronously, and
  // in a browser the .wasm fetched and compiled as the page loads.
  mkdirSync(built, { recursive: true })
  writeFileSync(new URL(`${name}.js`, built), fetched(name))
  writeFileSync(new URL(`${name}.wasm`, built), wasm)
  writeFileSync(
    new URL(`${name}.workerd.js`, built),
    `import module from './${name}.wasm'\n\nexport const AHEAD = false\n\nexport default module\n`,
  )
  writeFileSync(new URL(`${name}.node.js`, built), read(name, wasm))
}

// Node reads and compiles off its event loop. An on-demand module's callers
// share one compilation, and one that failed is tried again by the next call.
function read(name, wasm) {
  const compiled = `readFile(new URL('./${name}.wasm', import.meta.url)).then((bytes) => WebAssembly.compile(bytes))`
  const head = "import { readFile } from 'node:fs/promises'\n\nexport const AHEAD = false\n\n"
  if (SYNCHRONOUS.has(name)) {
    const imageId = createHash('sha256').update(wasm).digest('hex')
    return `import { prepareDefault } from './worker_wasm.js'\n${head}export default await prepareDefault('${name}', '${imageId}', () => ${compiled})\n`
  }
  return `${head}let module, pending

export default async function loadModule() {
  if (module !== undefined) return module
  pending ??= compile()
  return pending
}

async function compile() {
  try {
    module = await ${compiled}
    return module
  } finally {
    pending = undefined
  }
}
`
}

// A browser's main thread refuses to compile a module over 8 MB synchronously,
// so the page compiles it as it loads, and the top-level await hands every
// importer a compiled module. The `new URL` names the .wasm by the package's
// own export, which a bundler (Vite, webpack) resolves and ships: Vite's dev
// server resolves it from the dependency it pre-bundled, where a relative URL
// names a file it never copied there.
function fetched(name) {
  return `const url = new URL('@struktoai/mirage-core/${name}.wasm', import.meta.url)
const response = await fetch(url)
const type = response.headers.get('Content-Type') ?? ''
let module
if (response.ok && type.split(';')[0].trim() === 'application/wasm') {
  module = await WebAssembly.compileStreaming(response)
} else {
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!response.ok || String.fromCharCode(...bytes.subarray(0, 4)) !== '\\0asm') {
    throw new Error(
      \`\${url} answered \${response.status} \${type}, not WebAssembly: the page's bundler has to resolve and ship @struktoai/mirage-core/${name}.wasm, as Vite and webpack do. Vite's dev server resolves it from the app, so under pnpm add @struktoai/mirage-core to the app's dependencies.\`,
    )
  }
  module = await WebAssembly.compile(bytes)
}

export const AHEAD = true

export default module
`
}

/** A module of no code holding `bytes` at address 0 of its exported `memory`, their length its exported `len`. */
function dataModule(bytes) {
  const uleb = (n) => {
    const out = []
    do {
      out.push((n & 0x7f) | (n >= 0x80 ? 0x80 : 0))
      n = Math.floor(n / 0x80)
    } while (n > 0)
    return out
  }
  const sleb = (n) => {
    const out = []
    for (;;) {
      const low = n & 0x7f
      n = Math.floor(n / 0x80)
      if ((n === 0 && (low & 0x40) === 0) || (n === -1 && (low & 0x40) !== 0)) return [...out, low]
      out.push(low | 0x80)
    }
  }
  const name = (text) => [...uleb(text.length), ...Buffer.from(text)]
  const section = (id, body) => [id, ...uleb(body.length), ...body]
  const pages = Math.max(1, Math.ceil(bytes.length / 65536))
  const segment = [1, 0, 0x41, 0, 0x0b, ...uleb(bytes.length)]
  const head = Buffer.from([
    ...[0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    ...section(5, [1, 0, ...uleb(pages)]),
    ...section(6, [1, 0x7f, 0, 0x41, ...sleb(bytes.length), 0x0b]),
    ...section(7, [2, ...name('memory'), 2, 0, ...name('len'), 3, 0]),
    ...[11, ...uleb(segment.length + bytes.length), ...segment],
  ])
  const wasm = Buffer.concat([head, bytes])
  if (!WebAssembly.validate(wasm)) throw new Error('embed-rs: the data module does not validate')
  return wasm
}

function writeWorkerLoader() {
  mkdirSync(built, { recursive: true })
  copyFileSync(new URL('./worker-wasm.mjs', import.meta.url), new URL('worker_wasm.js', built))
  writeFileSync(
    new URL('worker_wasm.d.ts', built),
    "/** @internal */\nexport declare function workerWasm(role: 'wasi' | 'pyodide' | 'server'): Record<string, unknown>\n",
  )
  writeFileSync(new URL('no_worker_wasm.js', built), 'export function workerWasm() { return {} }\n')
}

async function main(args) {
  writeWorkerLoader()
  if (args.length > 0) {
    const [flag, name] = args
    if (flag !== '--only' || args.length !== 2) {
      throw new Error(`Usage: embed-rs.mjs [--only <${Object.keys(MODULES).join('|')}>]`)
    }
    if (!Object.hasOwn(MODULES, name)) throw new Error(`Unknown wasm module: ${name}`)
    await embed(name, MODULES[name])
    return
  }

  // Report every failed module and wait for all Cargo processes to finish.
  const outcomes = await Promise.allSettled(
    Object.entries(MODULES).map(([name, spec]) => embed(name, spec)),
  )
  const failures = new Set(
    outcomes
      .filter((outcome) => outcome.status === 'rejected')
      .map((outcome) => outcome.reason.message),
  )
  if (failures.size > 0) throw new Error([...failures].join('\n'))

  // officecli's help catalog, which only that CLI loads and hands to its help stream.
  writeModule(
    'mirage_office_catalog',
    dataModule(
      readFileSync(join(workspace, 'mirage-rs/src/commands/cli/builtin/office/help/catalog.bin')),
    ),
  )

  writeModule(
    'mirage_ast_grep',
    await shrink(
      gunzipSync(
        readFileSync(
          join(workspace, '../python/mirage/commands/cli/builtin/ast_grep/engine.wasm.gz'),
        ),
      ),
    ),
  )
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
