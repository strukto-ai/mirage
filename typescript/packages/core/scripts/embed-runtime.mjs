import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const modules = {
  pyodide: '../src/runtime/python/pyodide/py/execution.py',
  quickjs_shim: '../../../../python/mirage/runtime/js/quickjs/shim.js',
  quickjs_modules: '../../../../python/mirage/runtime/js/quickjs/modules.js',
  quickjs_functions: '../../../../python/mirage/runtime/js/quickjs/functions.js',
}
const output = new URL('../src/generated/', import.meta.url)
mkdirSync(output, { recursive: true })
for (const [name, path] of Object.entries(modules)) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  writeFileSync(
    new URL(`${name}.ts`, output),
    `export default ${JSON.stringify(source)} as string\n`,
  )
}

const cli = new URL('../../../../python/mirage/commands/cli/', import.meta.url)
for (const name of ['git_long_options.json', 'git_synopses.json']) {
  copyFileSync(new URL(name, cli), new URL(name, output))
}
