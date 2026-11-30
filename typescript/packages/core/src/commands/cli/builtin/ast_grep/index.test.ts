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

import { expect, it } from 'vitest'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { AST_GREP } from './index.ts'

// ast-grep reads --match and --type before any file, so a file it outlines
// as nothing found (JSON) refuses a bad one as a parsed file (Python) does.
it.each([["--match '['"], ['--type bogus']])(
  'refuses a bad outline option for any file: %s',
  async (option) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      ws.registerCli('ast-grep', AST_GREP)
      await ws.shell("printf '{}\\n' > /data/conf.json && printf 'x = 1\\n' > /data/a.py")
      const dec = new TextDecoder()
      const json = await ws.shell(`ast-grep outline /data/conf.json ${option}`)
      const python = await ws.shell(`ast-grep outline /data/a.py ${option}`)
      expect(json.exitCode).not.toBe(0)
      expect([dec.decode(json.stdout), dec.decode(json.stderr), json.exitCode]).toEqual([
        dec.decode(python.stdout),
        dec.decode(python.stderr),
        python.exitCode,
      ])
    } finally {
      await ws.close()
    }
  },
)

// ast-grep's walker reports a path that is not there and goes on, so the
// search's own status stands: 0 with a match elsewhere, 1 with none
// (outputs from ast-grep 0.51.3).
it('reports a missing path and searches the rest', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell("printf 'def main():\\n    print(42)\\n' > /data/b.py")
    const dec = new TextDecoder()
    const found = await ws.shell("cd /data && ast-grep run -l py -p 'print($A)' b.py gone/")
    expect([dec.decode(found.stdout), dec.decode(found.stderr), found.exitCode]).toEqual([
      'b.py:2:    print(42)\n',
      'ERROR: gone/: No such file or directory (os error 2)\n',
      0,
    ])
    const none = await ws.shell("cd /data && ast-grep run -l py -p 'f()' gone.py")
    expect([dec.decode(none.stdout), dec.decode(none.stderr), none.exitCode]).toEqual([
      '',
      'ERROR: gone.py: No such file or directory (os error 2)\n',
      1,
    ])
  } finally {
    await ws.close()
  }
})

// A bare --debug-query dumps the pattern, a named format its own view, once
// and before any file is read, so it prints even when the only path is
// missing (outputs from ast-grep 0.51.3).
it('prints --debug-query before the search', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell("printf 'def main():\\n    print(42)\\n' > /data/b.py")
    const dec = new TextDecoder()
    const bare = await ws.shell("cd /data && ast-grep run -l py -p 'print($A)' --debug-query b.py")
    expect([dec.decode(bare.stdout), dec.decode(bare.stderr), bare.exitCode]).toEqual([
      'b.py:2:    print(42)\n',
      'Debug Pattern:\ncall\n  identifier print\n  argument_list\n    (\n    MetaVar $A\n    )\n\n',
      0,
    ])
    const sexp = await ws.shell(
      "cd /data && ast-grep run -l py -p 'f()' --debug-query=sexp gone.py",
    )
    expect([dec.decode(sexp.stdout), dec.decode(sexp.stderr), sexp.exitCode]).toEqual([
      '',
      'Debug Sexp:\n(module (expression_statement (call function: (identifier) arguments: (argument_list))))\n' +
        'ERROR: gone.py: No such file or directory (os error 2)\n',
      1,
    ])
  } finally {
    await ws.close()
  }
})

// clap requires --lang beside --debug-query, since the dump names no
// language of its own (ast-grep 0.51.3's refusal, exit 2).
it('requires --lang with --debug-query', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell("printf 'print(42)\\n' > /data/b.py")
    const dec = new TextDecoder()
    const result = await ws.shell("ast-grep run -p 'print($A)' --debug-query /data/b.py")
    expect([dec.decode(result.stdout), dec.decode(result.stderr), result.exitCode]).toEqual([
      '',
      'error: the following required arguments were not provided:\n' +
        '  --lang <LANG>\n\nUsage: ast-grep run [OPTIONS] [paths]...\n\n' +
        "For more information, try '--help'.\n",
      2,
    ])
  } finally {
    await ws.close()
  }
})
