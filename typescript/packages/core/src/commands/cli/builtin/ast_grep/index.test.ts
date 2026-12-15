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
import { fsError } from '../../../../errors/fs.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { ALL_COMMANDS } from '../../../../policy/builtin/output_cap.ts'
import { Limit, MountMode, type FileStat, type PathSpec } from '../../../../types.ts'
import { mountedPath } from '../../../../utils/key_prefix.ts'
import { MachineVFS } from '../../../../vfs/machine/machine.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { Mount } from '../../../../workspace/mount/spec.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { AST_GREP } from './index.ts'
import { ScriptedMachine } from '../../../../../tests/fixtures/machine.ts'
import { FakeFiles } from '../../../../../tests/fixtures/machine_files.ts'

// ast-grep reads --match and --type before any file, so a file it outlines
// as nothing found (JSON) refuses a bad one as a parsed file (Python) does.
it.each([
  [
    "--match '['",
    'Error: Cannot parse outline item matcher\n\nCaused by:\n' +
      '    regex parse error:\n        [\n        ^\n    error: unclosed character class\n',
  ],
  ["--type 'function, import' --match '['", 'Error: Unknown outline symbol type `import`\n'],
  ['--type class,', 'Error: Unknown outline symbol type ``\n'],
])('refuses a bad outline option for any file: %s', async (option, expected) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell("printf '{}\\n' > /data/conf.json && printf 'x = 1\\n' > /data/a.py")
    const dec = new TextDecoder()
    for (const name of ['conf.json', 'a.py']) {
      const result = await ws.shell(`ast-grep outline /data/${name} ${option}`)
      expect([dec.decode(result.stdout), dec.decode(result.stderr), result.exitCode]).toEqual([
        '',
        expected,
        1,
      ])
    }
  } finally {
    await ws.close()
  }
})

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

// A file named on the line in a language ast-grep cannot outline (JSON here)
// is printed as nothing found, a blank line apart from the file before it.
// ast-grep 0.51.3 prints the one file so; for two it prints each block as its
// parallel walk finishes it, in an order that varies between runs, and Mirage
// keeps the line's.
it.each([
  ['conf.json', 'conf.json\nnothing found\n'],
  ['a.py conf.json', 'a.py\n1: def f():\n\nconf.json\nnothing found\n'],
  ['empty.sh', 'nothing found\n'],
  ['conf.json .', './a.py\nfunction: f\n'],
])('outlines a file it cannot parse as nothing found: %s', async (operands, stdout) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell(
      "printf 'def f():\\n    pass\\n' > /data/a.py && printf '{}\\n' > /data/conf.json && touch /data/empty.sh",
    )
    const dec = new TextDecoder()
    const result = await ws.shell(`cd /data && ast-grep outline ${operands}`)
    expect([dec.decode(result.stdout), dec.decode(result.stderr), result.exitCode]).toEqual([
      stdout,
      '',
      0,
    ])
  } finally {
    await ws.close()
  }
})

// clap requires --lang beside --debug-query, since the dump names no
// language of its own (ast-grep 0.51.3's refusal, exit 2). Its usage line
// names the missing --lang before what the line used, then the rule group
// and the paths it typed.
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
        '  --lang <LANG>\n\n' +
        'Usage: ast-grep run --lang <LANG> --debug-query[=<format>] ' +
        '<--pattern <PATTERN>|--selector <KIND>|' +
        '--strictness <STRICTNESS>|--kind <KIND>> <PATHS>...\n\n' +
        "For more information, try '--help'.\n",
      2,
    ])
  } finally {
    await ws.close()
  }
})

// A RAM folder whose `locked` directory cannot be listed and whose `b.py`
// cannot be read, as mode 000 seals them from their owner. It reads no
// subtree in one call, so a walk lists each directory.
class SealedRAMVFS extends RAMVFS {
  override readTree(): Promise<Map<string, FileStat> | null> {
    return Promise.resolve(null)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    if (path.virtual.replace(/\/$/, '').split('/').pop() === 'locked')
      return Promise.reject(fsError(path, 'EACCES', 'Permission denied'))
    return super.readdir(path)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.split('/').pop() === 'b.py')
      return Promise.reject(fsError(path, 'EACCES', 'Permission denied'))
    return super.read(path, handed, offset, size, signal)
  }
}

// ast-grep's walker reports a directory it cannot list and goes on, and
// skips a file it cannot read, naming it only for the outline it cannot
// give; a walk with no path starts at `.`, which outline prints (outputs
// from ast-grep 0.51.3 with a directory and a file mode 000).
it.each([
  [
    "cd /data && ast-grep run -p 'print($A)'",
    'a.py:2:    print(1)\nsub/c.py:2:    print(3)\n',
    'ERROR: ./sub/locked: Permission denied (os error 13)\n',
  ],
  [
    "cd /data && ast-grep run -p 'print($A)' sub b.py",
    'sub/c.py:2:    print(3)\n',
    'ERROR: sub/locked: Permission denied (os error 13)\n',
  ],
  [
    "cd /data && ast-grep run -p 'print($A)' sub/locked a.py",
    'a.py:2:    print(1)\n',
    'ERROR: sub/locked: Permission denied (os error 13)\n',
  ],
  [
    'cd /data && ast-grep outline a.py b.py',
    'a.py\n1: def f():\n',
    'ERROR: Cannot extract outline from b.py: Cannot read file b.py: Permission denied (os error 13)\n',
  ],
  [
    'cd /data/sub && ast-grep outline',
    './c.py\nfunction: h\n',
    'ERROR: ./locked: Permission denied (os error 13)\n',
  ],
])('passes over what cannot be read: %s', async (line, stdout, stderr) => {
  const ws = new Workspace({ '/data': new SealedRAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell(
      'mkdir -p /data/sub/locked' +
        " && printf 'def f():\\n    print(1)\\n' > /data/a.py" +
        " && printf 'def g():\\n    print(2)\\n' > /data/b.py" +
        " && printf 'def h():\\n    print(3)\\n' > /data/sub/c.py" +
        " && printf 'print(4)\\n' > /data/sub/locked/d.py",
    )
    const dec = new TextDecoder()
    const result = await ws.shell(line)
    expect([dec.decode(result.stdout), dec.decode(result.stderr), result.exitCode]).toEqual([
      stdout,
      stderr,
      0,
    ])
  } finally {
    await ws.close()
  }
})

// A walk that crosses into a mount whose walk limit is 2 stops there once that
// mount holds more: the guard before the walk counts only the outer mount's
// files, and the walk lists no further than the limit and names the inner
// mount, exit 1, before it searches anything there.
it('stops a walk at a crossed mount walk limit', async () => {
  const commandLimits = { [ALL_COMMANDS]: new Limit({ walkLimit: 2 }) }
  const ws = new Workspace(
    {
      '/data': new Mount(new RAMVFS(), { mode: MountMode.WRITE }),
      '/data/inner': new Mount(new RAMVFS(), { mode: MountMode.WRITE, commandLimits }),
    },
    {},
  )
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell(
      "printf 'print(1)\\n' > /data/inner/a.py" +
        " && printf 'print(2)\\n' > /data/inner/b.py" +
        " && printf 'print(3)\\n' > /data/inner/c.py",
    )
    const dec = new TextDecoder()
    const result = await ws.shell("ast-grep run -l py -p 'print($A)' /data")
    expect([dec.decode(result.stdout), dec.decode(result.stderr), result.exitCode]).toEqual([
      '',
      'ast-grep: /data/inner: stopped after 2 files (walk_limit); narrow the path\n',
      1,
    ])
  } finally {
    await ws.close()
  }
})

// A RAM folder whose search answers which files hold a text, as a service's
// content search does, and which records each file it reads.
class SearchableRAMVFS extends RAMVFS {
  readonly reads: string[] = []

  override filesContaining(path: PathSpec, text: string): Promise<PathSpec[] | null> {
    const under = `${path.mountPath.replace(/\/$/, '')}/`
    const dec = new TextDecoder()
    const found = [...this.store.files.entries()]
      .filter(([key, data]) => key.startsWith(under) && dec.decode(data).includes(text))
      .map(([key]) => mountedPath(path, key))
    return Promise.resolve(found)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.mountPath)
    return super.read(path, handed, offset, size, signal)
  }
}

// A run under a folder asks the mount's search for its pattern's fixed text,
// the text ast-grep rules a file out by before it parses it, and never reads
// a file the search rules out (only b.py holds `value`); a fixed text that is
// not plain ASCII is not asked, so every file is read.
it.each([
  ["'value = $V'", 'src/b.py:1:value = 1\n', ['/src/b.py']],
  [`"'é'"`, "src/c.py:1:y = 'é'\n", ['/src/a.py', '/src/b.py', '/src/c.py']],
])('reads only the files the mount search leaves: %s', async (pattern, stdout, reads) => {
  const vfs = new SearchableRAMVFS()
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    ws.registerCli('ast-grep', AST_GREP)
    await ws.shell(
      'mkdir -p /data/src' +
        " && printf 'print(1)\\n' > /data/src/a.py" +
        " && printf 'value = 1\\n' > /data/src/b.py" +
        ' && printf "y = \'\\303\\251\'\\n" > /data/src/c.py',
    )
    vfs.reads.length = 0
    const dec = new TextDecoder()
    const result = await ws.shell(`cd /data && ast-grep run -l py -p ${pattern} src`)
    expect([dec.decode(result.stdout), dec.decode(result.stderr), result.exitCode]).toEqual([
      stdout,
      '',
      0,
    ])
    expect(vfs.reads.filter((key) => key.endsWith('.py')).sort()).toEqual(reads)
  } finally {
    await ws.close()
  }
})

it('leaves the machine above the mount asleep', async () => {
  const files = new FakeFiles({ '/.ignore': 'a.py\n', '/sgconfig.yml': 'ruleDirs: [\n' })
  const box = new ScriptedMachine('box', files.answer)
  const ws = new Workspace(
    { '/': new MachineVFS({ root: '/' }), '/workspace': new RAMVFS() },
    { mode: MountMode.WRITE, machines: { box }, env: { PATH: '/usr/bin' } },
  )
  try {
    ws.registerCli('ast-grep', AST_GREP)
    const setup = await ws.shell(
      "mkdir /workspace/d && printf 'print(1)\\n' > /workspace/d/a.py && printf 'print(2)\\n' > /workspace/d/b.py",
    )
    expect(setup.exitCode).toBe(0)
    const before = box.execCalls
    const result = await ws.shell("ast-grep run -l py -p 'print($A)' --files-with-matches d", {
      cwd: '/workspace',
    })
    expect(result.stderrText).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText.split('\n').filter(Boolean).sort()).toEqual(['d/a.py', 'd/b.py'])
    expect(box.execCalls).toBe(before)
  } finally {
    await ws.close()
  }
})
