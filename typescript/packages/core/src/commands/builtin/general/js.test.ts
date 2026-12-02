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

import '../../../runtime/engines.ts'
import { describe, expect, it } from 'vitest'
import {
  makeWorkspace,
  stderrStr,
  stdoutStr,
} from '../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { buildRuntime } from '../../../runtime/table.ts'

// Mirrors the Python `node`/`js` command tests; both run on quickjs so a
// script behaves identically across languages.
describe('node/js: quickjs runtime', () => {
  it('uses the invoked alias in script errors', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('monty'), buildRuntime('quickjs')] })
    try {
      for (const name of ['python', 'node']) {
        const io = await ws.shell(`${name} /missing-script`)
        expect(io.exitCode).toBe(1)
        expect(stderrStr(io)).toBe(`${name}: /missing-script: No such file\n`)
      }
    } finally {
      await ws.close()
    }
  })

  it('identifies QuickJS for both aliases and both version flags', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    try {
      for (const line of ['js --version', 'node -v']) {
        const io = await ws.shell(line)
        expect(io.exitCode).toBe(0)
        expect(stdoutStr(io)).toMatch(/^JavaScript \(quickjs-ng \d+\.\d+\.\d+\)\n$/)
        expect(stderrStr(io)).toBe('')
      }
    } finally {
      await ws.close()
    }
  })

  it('passes --version to a script', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    try {
      await ws.shell("echo 'console.log(scriptArgs[0])' > /ram/version.js")
      const io = await ws.shell('js /ram/version.js --version')
      expect(io.exitCode).toBe(0)
      expect(stdoutStr(io)).toBe('--version\n')
    } finally {
      await ws.close()
    }
  })

  it('stdin pipe: std.in.readAsString()', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell(
      'echo hello | js -e "console.log(std.in.readAsString().trim().toUpperCase())"',
    )
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('HELLO\n')
    await ws.close()
  }, 60_000)

  it('-m: module mode with top-level await', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell('js -m -e "const x = await Promise.resolve(41); console.log(x + 1)"')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('42\n')
    await ws.close()
  }, 60_000)

  it('mounted .mjs file runs in module mode', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    await ws.shell(
      "printf 'const k = await Promise.resolve(5);\\nconsole.log(k * 2)\\n' > /ram/mod.mjs",
    )
    const io = await ws.shell('node /ram/mod.mjs')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('10\n')
    await ws.close()
  }, 60_000)

  // A program's writes reach its reader as it runs, so one that never ends
  // stops once its reader has what it wanted, as SIGPIPE stops it.
  it('an endless writer stops once its reader has enough', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    try {
      const io = await ws.shell(
        'js -e "for (;;) console.log(\'y\')" | head -n 2; echo "${PIPESTATUS[@]}"',
      )
      expect(stdoutStr(io)).toBe('y\ny\n141 0\n')
    } finally {
      await ws.close()
    }
  }, 60_000)

  it('syntax error → exit 1 on stderr', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell('js -e "this is not js"')
    expect(io.exitCode).toBe(1)
    expect(stderrStr(io)).toContain('SyntaxError')
    await ws.close()
  }, 60_000)

  it("sandboxed: node's globals, but no network", async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell('js -e "console.log(typeof process, typeof require, typeof fetch)"')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('object function undefined\n')
    await ws.close()
  }, 60_000)

  it('console.error writes to stderr, as node does', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell('js -e "console.error(\'x\')"')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('')
    expect(stderrStr(io)).toBe('x\n')
    await ws.close()
  }, 60_000)

  it('printf covers the C conversions, pinned against the real engine', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell(
      'js -e "std.out.printf(\'e[%e]g[%g]plus[%+d]hash[%#x]prec[%.3d]sp[% d]E[%E]G[%G]\', 1234.5678, 1234.5678, 42, 255, 7, 9, 1234.5678, 0.00012)"',
    )
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe(
      'e[1.234568e+03]g[1234.57]plus[+42]hash[0xff]prec[007]sp[ 9]E[1.234568E+03]G[0.00012]',
    )
    await ws.close()
  }, 60_000)

  it('printf star width and precision consume their arguments', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell(
      "js -e \"std.out.printf('star[%*d]prec[%.*f]o[%#o]neg[%05d]s[%.3s]c[%c]', 6, 42, 2, 3.14159, 8, -42, 'abcdef', 'zz')\"",
    )
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('star[    42]prec[3.14]o[010]neg[-0042]s[abc]c[z]')
    await ws.close()
  }, 60_000)

  it('no input → exit 1', async () => {
    const { ws } = makeWorkspace({ machines: [buildRuntime('quickjs')] })
    const io = await ws.shell('js')
    expect(io.exitCode).toBe(1)
    expect(stderrStr(io)).toContain('js: no input')
    await ws.close()
  }, 60_000)
})
