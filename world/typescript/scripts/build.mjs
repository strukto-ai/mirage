// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { notices } from './notices.mjs'

const PACKAGE = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC = join(PACKAGE, 'src')
const DIST = join(PACKAGE, 'dist')

// Each module is bundled into one file and still finds the files beside it (a
// sim's schema.sql, a captured document): its `import.meta.url` becomes the
// place the module would have under dist/, where those files are copied to.
const located = {
  name: 'located',
  setup(bundle) {
    bundle.onLoad({ filter: /\.ts$/ }, (args) => {
      if (!args.path.startsWith(SRC + sep)) return undefined
      const text = readFileSync(args.path, 'utf8')
      if (!text.includes('import.meta.url')) return undefined
      const at = relative(SRC, args.path).split(sep).join('/').replace(/\.ts$/, '.js')
      const here = `new URL(${JSON.stringify(`./${at}`)}, import.meta.url).href`
      return { contents: text.replaceAll('import.meta.url', here), loader: 'ts' }
    })
  },
}

// What a module reads from beside itself when it runs.
function assets() {
  const out = []
  for (const sim of readdirSync(join(SRC, 'sims')).sort()) {
    for (const name of ['schema.sql', 'README.md', 'captured']) {
      const path = join('sims', sim, name)
      if (existsSync(join(SRC, path))) out.push(path)
    }
  }
  return out
}

rmSync(DIST, { recursive: true, force: true })
const done = await build({
  absWorkingDir: PACKAGE,
  entryPoints: { server: 'src/cli.ts', client: 'src/client/index.ts' },
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  splitting: true,
  // Beside the entries, not under a folder: a module's files are found from
  // the file that holds it.
  chunkNames: 'chunk-[hash]',
  format: 'esm',
  platform: 'node',
  target: 'node24',
  metafile: true,
  legalComments: 'none',
  plugins: [located],
  // A dependency written as CommonJS asks for `require`, which a module has
  // only once it makes one.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'\nconst require = __createRequire(import.meta.url)",
  },
})
for (const path of assets()) cpSync(join(SRC, path), join(DIST, path), { recursive: true })
// The command itself: it quiets the one warning Node prints for its own
// SQLite before the server, which imports it, is loaded.
writeFileSync(
  join(DIST, 'cli.mjs'),
  [
    '#!/usr/bin/env node',
    'const emit = process.emitWarning',
    'process.emitWarning = (warning, ...rest) => {',
    "  if (String(warning).includes('SQLite is an experimental feature')) return",
    '  emit.call(process, warning, ...rest)',
    '}',
    "await import('./server.mjs')",
    '',
  ].join('\n'),
  { mode: 0o755 },
)
const held = notices(PACKAGE, done.metafile)
writeFileSync(join(PACKAGE, 'THIRD_PARTY_NOTICES'), held)

// The Python package ships the same server, with the same notices.
const PYTHON = join(PACKAGE, '..', 'python')
rmSync(join(PYTHON, 'simworld', 'server'), { recursive: true, force: true })
cpSync(DIST, join(PYTHON, 'simworld', 'server'), { recursive: true })
writeFileSync(join(PYTHON, 'THIRD_PARTY_NOTICES'), held)

// The types of what the package exports. The compiler writes a declaration's
// imports as the source spells them, with `.ts`, where a declaration names
// the JavaScript file it stands beside.
const TSC = join(PACKAGE, '..', '..', 'typescript', 'node_modules', 'typescript7', 'bin', 'tsc')
execFileSync(process.execPath, [TSC, '-p', 'tsconfig.build.json'], {
  cwd: PACKAGE,
  stdio: 'inherit',
})
const types = join(DIST, 'types')
for (const name of readdirSync(types, { recursive: true })) {
  if (!name.endsWith('.d.ts')) continue
  const path = join(types, name)
  const text = readFileSync(path, 'utf8')
  writeFileSync(path, text.replaceAll(/(from '\.{1,2}\/[^']*)\.ts'/g, "$1.js'"))
}
const bytes = Object.values(done.metafile.outputs).reduce((sum, file) => sum + file.bytes, 0)
process.stdout.write(
  `dist: ${String(Object.keys(done.metafile.outputs).length)} files, ${String(Math.round(bytes / 1024))} KiB\n`,
)
