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

import { describe, expect, it } from 'vitest'
import { applyFindActions } from './find_action_dispatch.ts'
import { parseFindExpression } from '../../rs/find.ts'
import { IOResult } from '../../io/types.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { MountRegistry } from '../mount/registry.ts'
import type { ExecuteFn } from '../expand/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { SharedStdin } from '../../io/stream.ts'
import { Channel, JobConsole } from '../../shell/console/index.ts'
import { dispatched } from '../../test-utils.ts'
import { ScriptedMachine, ok } from '../../../tests/fixtures/machine.ts'

function shellWs(): Workspace {
  const root = new RAMVFS()
  const ws = new Workspace({ '/': root }, { mode: MountMode.WRITE })
  ws.createSession('s')
  return ws
}

describe('find actions', () => {
  it('substitutes the -exec head before looking it up', async () => {
    // GNU substitutes the match into the words and only then execs, so
    // `-exec {} \;` runs each match itself rather than looking up `{}`.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/fh/s; printf 'echo ran\\n' > /data/fh/s/x; chmod 700 /data/fh/s/x; cd /data/fh; find s -type f -exec {} \\; ; echo rc=$?",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('ran\nrc=0\n')
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('runs a batched -exec again once its command line is full', async () => {
    // findutils 4.10 fills a command line to 128 KiB, each word and its NUL,
    // the command's own words included: the long word leaves 27 bytes, four
    // names of six, so six names run as four, then two.
    const ws = new Workspace({ '/a': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    ws.createSession('s')
    try {
      await ws.shell('touch /a/a1 /a/a2 /a/a3 /a/a4 /a/a5 /a/a6', { sessionId: 's' })
      const r = await ws.shell(
        `find /a -type f -exec sh -c "echo \\$#; : $(printf '%0131024d' 0)" sh {} +`,
        { sessionId: 's' },
      )
      expect([r.stdoutText, r.stderrText, r.exitCode]).toEqual(['4\n2\n', '', 0])
    } finally {
      await ws.close()
    }
  })

  const fullAtFour = `-exec sh -c "echo \\$#; : $(printf '%0131024d' 0)" sh {} +`
  const cannotFit = 'find: cannot fit single argument within argument list size limit\n'

  it('runs a full batch before the rows after it', async () => {
    // findutils 4.10 runs a batch the moment the next name does not fit, in
    // the middle of the walk: a -print ahead of the -exec shows that name
    // before the batch's output, one after it shows the name after.
    const ws = new Workspace({ '/a': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    ws.createSession('s')
    try {
      await ws.shell('touch /a/a1 /a/a2 /a/a3 /a/a4 /a/a5 /a/a6', { sessionId: 's' })
      const names = [1, 2, 3, 4, 5, 6].map((i) => `/a/a${String(i)}\n`)
      const first = await ws.shell(`find /a -type f -print ${fullAtFour}`, { sessionId: 's' })
      expect([first.stdoutText, first.stderrText, first.exitCode]).toEqual([
        `${names.slice(0, 5).join('')}4\n${names.slice(5).join('')}2\n`,
        '',
        0,
      ])
      const after = await ws.shell(`find /a -type f ${fullAtFour} -print`, { sessionId: 's' })
      expect([after.stdoutText, after.stderrText, after.exitCode]).toEqual([
        `${names.slice(0, 4).join('')}4\n${names.slice(4).join('')}2\n`,
        '',
        0,
      ])
    } finally {
      await ws.close()
    }
  })

  it('runs an -execdir batch as the walk leaves its directory', async () => {
    // findutils 4.10 runs what -execdir gathered in one directory once a row
    // from another directory comes, ahead of that row's -print.
    const ws = new Workspace({ '/a': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    ws.createSession('s')
    try {
      await ws.shell('mkdir -p /a/d/B && touch /a/d/a1 /a/d/B/b1 /a/d/z1', { sessionId: 's' })
      const r = await ws.shell('cd /a && find d -print -execdir echo X {} +', { sessionId: 's' })
      expect([r.stdoutText, r.stderrText, r.exitCode]).toEqual([
        'd\nX ./d\nd/B\nX ./B\nd/B/b1\nX ./b1\nd/a1\nd/z1\nX ./a1 ./z1\n',
        '',
        0,
      ])
    } finally {
      await ws.close()
    }
  })

  it('ends find on a name with no room in an empty batch', async () => {
    // findutils 4.10 refuses a batched command whose own words fill the line
    // before it walks, so a line with no match fails too. A name too long for
    // an empty batch ends find there, another -exec's pending batch unrun; one
    // that overflows a batch starts the next unchecked.
    const ws = new Workspace({ '/a': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    ws.createSession('s')
    const long = `/a/${'z'.repeat(30)}`
    const words = `"$(printf '%070000d' 0)" "$(printf '%070000d' 0)"`
    try {
      await ws.shell(`touch /a/a1 ${long}`, { sessionId: 's' })
      const none = await ws.shell(`find /a -name none -exec sh -c : sh ${words} {} +`, {
        sessionId: 's',
      })
      expect([none.stdoutText, none.stderrText, none.exitCode]).toEqual(['', cannotFit, 1])
      const ended = await ws.shell(`find ${long} /a/a1 -print -exec echo X {} + ${fullAtFour}`, {
        sessionId: 's',
      })
      expect([ended.stdoutText, ended.stderrText, ended.exitCode]).toEqual([
        `${long}\n`,
        cannotFit,
        1,
      ])
      const next = await ws.shell(`find /a/a1 ${long} ${fullAtFour}`, { sessionId: 's' })
      expect([next.stdoutText, next.stderrText, next.exitCode]).toEqual(['1\n1\n', '', 0])
    } finally {
      await ws.close()
    }
  })

  it('refuses a command too wide for the line before it walks', async () => {
    // findutils 4.10 refuses it while it parses: no start point is walked,
    // so a missing one says nothing and a -print before it prints nothing,
    // and only the references and warnings typed before it are read.
    const ws = new Workspace({ '/a': [new RAMVFS(), MountMode.WRITE] }, { mode: MountMode.WRITE })
    ws.createSession('s')
    const wide = `-exec sh -c : sh "$(printf '%070000d' 0)" "$(printf '%070000d' 0)" {} +`
    try {
      await ws.shell('touch /a/a1', { sessionId: 's' })
      for (const [line, stderr] of [
        [`find /a/missing /a -print ${wide}`, cannotFit],
        [
          `find /a -printf '\\q' ${wide} -printf '\\z' -bogus`,
          `find: warning: unrecognized escape \`\\q'\n${cannotFit}`,
        ],
        [`find /a -newer /a/missing ${wide}`, "find: '/a/missing': No such file or directory\n"],
        [`find /a ${wide} -newer /a/missing`, cannotFit],
      ] as const) {
        const result = await ws.shell(line, { sessionId: 's' })
        expect([result.stdoutText, result.stderrText, result.exitCode], line).toEqual([
          '',
          stderr,
          1,
        ])
      }
    } finally {
      await ws.close()
    }
  })

  it("drops a deleted row's node meta", async () => {
    // A chmod that lives in the namespace overlay goes with the row, as
    // it does through `rm`, so a later file at the same name does not
    // inherit the removed one's mode.
    const ws = shellWs()
    try {
      await ws.shell('mkdir -p /data/m; touch /data/m/f /data/m/d', { sessionId: 's' })
      await ws.namespace.setAttrs('/data/m/f', { mode: 0o600 })
      await ws.namespace.setAttrs('/data/m/d', { mode: 0o700 })
      expect(ws.namespace.metaFor('/data/m/f')).not.toBeNull()
      const r = await ws.shell('find /data/m -name f -delete; echo rc=$?', { sessionId: 's' })
      expect(r.stdoutText).toBe('rc=0\n')
      expect(ws.namespace.metaFor('/data/m/f')).toBeNull()
      expect(ws.namespace.metaFor('/data/m/d')).not.toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('runs a program a function shadows', async () => {
    // execvp never sees a shell function, so `cat(){ ...; }` neither
    // hides the program from find nor runs in its place.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/sh; printf 'content\\n' > /data/sh/f; cd /data/sh; cat() { echo BAD; }; find . -type f -exec cat {} \\; ; echo rc=$?",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('content\nrc=0\n')
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('removes a directory with rmdir', async () => {
    // `find emptydir -delete` removes the directory as `rmdir emptydir`
    // does, and a file as `rm file` does, so the dispatcher judges each as
    // that op.
    const ws = shellWs()
    const seen = dispatched(ws)
    try {
      const r = await ws.shell(
        'mkdir -p /data/rd/e; touch /data/rd/f; find /data/rd/f -delete; find /data/rd/e -delete; test -d /data/rd/e; echo $?',
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('1\n')
      expect(seen).toContainEqual(['unlink', '/data/rd/f'])
      expect(seen).toContainEqual(['rmdir', '/data/rd/e'])
    } finally {
      await ws.close()
    }
  })

  it("hands find's stdin to its -exec children", async () => {
    // GNU's children inherit find's stdin, and a pipe feeds one reader:
    // the first child takes it and the next reads EOF.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        'mkdir -p /data/fi/d; touch /data/fi/d/a /data/fi/d/b; cd /data/fi; printf x | find d -maxdepth 0 -exec cat \\; ; echo rc=$?; printf y | find d -type f -exec cat \\; ; echo rc=$?; printf z | find d -maxdepth 0 -exec true \\; -exec cat \\; ; echo rc=$?; printf abc | find d -maxdepth 0 -exec head -c 1 \\; -exec cat \\; ; echo rc=$?',
        { sessionId: 's' },
      )
      // A child that never reads (`true`) leaves the bytes for the next,
      // and one that reads part (`head -c 1`) leaves the rest.
      expect(r.stdoutText).toBe('xrc=0\nyrc=0\nzrc=0\nabcrc=0\n')
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('runs a program an alias shadows', async () => {
    // An alias is as invisible to execvp as a function: the program runs.
    const ws = shellWs()
    try {
      await ws.shell("shopt -s expand_aliases; alias cat='echo BAD'", { sessionId: 's' })
      const r = await ws.shell(
        "mkdir -p /data/al; printf 'content\\n' > /data/al/f; cd /data/al; find . -type f -exec cat {} \\; ; echo rc=$?; command cat f",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('content\nrc=0\ncontent\n')
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('renders the stat find already holds for -ls', async () => {
    // GNU findutils 4.9: a start point is statted when the walk opens and
    // any other row only for a test that needs the inode, so `find d/f
    // -delete -ls` and `find d -name g -size -1k -delete -ls` list the row
    // they removed (exit 0) while `-type f -delete -ls` reports it gone.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        'mkdir -p /data/dl; touch /data/dl/f /data/dl/g; cd /data; find dl/f -delete -ls; echo rc=$?; find dl -name g -size -1k -delete -ls; echo rc=$?; find dl -type d -delete -ls; echo rc=$?; test -e dl; echo e=$?',
        { sessionId: 's' },
      )
      const lines = r.stdoutText.split('\n').filter((l) => l !== '')
      const rows = lines.filter((l) => / dl(\/[fg])?$/.test(l))
      expect(rows.map((row) => row.slice(row.lastIndexOf(' ') + 1))).toEqual(['dl/f', 'dl/g', 'dl'])
      expect(
        rows[0]
          ?.split(/\s+/)
          .filter((w) => w !== '')[2]
          ?.startsWith('-'),
      ).toBe(true)
      expect(
        rows[2]
          ?.split(/\s+/)
          .filter((w) => w !== '')[2]
          ?.startsWith('d'),
      ).toBe(true)
      expect(lines.filter((l) => l.startsWith('rc=') || l.startsWith('e='))).toEqual([
        'rc=0',
        'rc=0',
        'rc=0',
        'e=1',
      ])
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('renders -printf rows through the format with stats', async () => {
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/pf/sub; printf 'hello\\n' > /data/pf/a.txt; printf 'hi\\n' > /data/pf/sub/b.txt; find /data/pf -printf '%p %y %d\\n'; find /data/pf -name a.txt -printf '%f %s\\n'",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe(
        '/data/pf d 0\n/data/pf/a.txt f 1\n/data/pf/sub d 1\n/data/pf/sub/b.txt f 2\na.txt 6\n',
      )
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('runs -printf per row, in order, beside the other actions', async () => {
    // GNU findutils 4.10: each row runs the -a chain in the order written,
    // a failing `-exec ;` ends it before a later -printf, and a batched
    // `-exec +` runs once after every row.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/pa; echo hi > /data/pa/a; echo yo > /data/pa/b; cd /data; find pa -type f -printf '%p\\n' -exec cat {} \\; ; find pa -type f -exec cat {} \\; -printf '%f\\n'; find pa -type f -printf '%p ' -print; find pa -type f -printf '%f ' -printf '%s\\n'; find pa -type f -exec grep -q hi {} \\; -printf 'hit %p\\n'; find pa -type f -printf '%f\\n' -exec echo batch {} +",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe(
        [
          'pa/a',
          'hi',
          'pa/b',
          'yo',
          'hi',
          'a',
          'yo',
          'b',
          'pa/a pa/a',
          'pa/b pa/b',
          'a 3',
          'b 3',
          'hit pa/a',
          'a',
          'b',
          'batch pa/a pa/b',
          '',
        ].join('\n'),
      )
      expect(r.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('measures -printf %P and %d from the start point a row came from', async () => {
    // GNU: `find d d/sub` walks d/sub twice, once under each start point.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/pp/sub; echo g > /data/pp/sub/g; cd /data; find pp pp/sub -type f -printf '%P %d|' -print",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('sub/g 2|pp/sub/g\ng 1|pp/sub/g\n')
    } finally {
      await ws.close()
    }
  })

  it('orders -printf rows under -depth', async () => {
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/pd/s; touch /data/pd/f /data/pd/s/g; cd /data; find pd -depth -printf '%p\\n'",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('pd/f\npd/s/g\npd/s\npd\n')
    } finally {
      await ws.close()
    }
  })

  it('renders the stat find already holds for -printf', async () => {
    // GNU stats a row once: -printf reads a row an earlier -delete removed
    // only when a test or an earlier -printf statted it first, and
    // otherwise reports it gone and exits 1. A format with no stat
    // directive never looks.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        "mkdir -p /data/ps; cd /data; echo 1 > ps/f; find ps -type f -delete -printf '%s %p\\n'; echo rc=$?; echo 1 > ps/f; find ps -type f -delete -printf '%p\\n'; echo rc=$?; echo 1 > ps/f; find ps -type f -printf '%s|' -delete -printf '%s\\n'; echo rc=$?; echo 1 > ps/f; find ps -size -2k -type f -delete -printf '%s\\n'; echo rc=$?",
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('rc=1\nps/f\nrc=0\n2|2\nrc=0\n2\nrc=0\n')
      expect(r.stderrText).toBe("find: 'ps/f': No such file or directory\n")
    } finally {
      await ws.close()
    }
  })

  it('runs the -exec head as a program', async () => {
    // execvp answers `printf` with coreutils printf, which has no -v: the
    // word is the format, and it warns about the arguments the format
    // leaves over. A nested shell the line starts is a shell again, so its
    // printf assigns.
    const ws = shellWs()
    try {
      const r = await ws.shell(
        'mkdir -p /data/fp; touch /data/fp/f; cd /data/fp; find . -type f -exec printf -v x hi \\; ; echo "[$x]"; find . -type f -exec sh -c \'printf -v y hi; echo "[$y]"\' \\; ; printf -v z hi; echo "[$z]"',
        { sessionId: 's' },
      )
      expect(r.stdoutText).toBe('-v[]\n[hi]\n[hi]\n')
      expect(r.stderrText).toBe("printf: warning: ignoring excess arguments, starting with 'x'\n")
    } finally {
      await ws.close()
    }
  })

  it('reads a slow stdin incrementally for a child', async () => {
    // A source that never ends must still feed `head -c 1` its byte: the
    // cursor pulls a chunk at a time rather than waiting for EOF.
    async function* endless(): AsyncIterable<Uint8Array> {
      yield new TextEncoder().encode('ab')
      await new Promise<void>(() => undefined)
    }
    const shared = new SharedStdin(endless())
    expect(new TextDecoder().decode((await shared.next()).value as Uint8Array)).toBe('ab')
  })
})

it('keeps a directory with an unmatched link', async () => {
  const ws = shellWs()
  try {
    await ws.shell('mkdir /d; ln -s nowhere /d/link')
    const result = await ws.shell('find /d -type d -delete')
    expect(result.exitCode).toBe(1)
    expect(result.stderrText).toBe("find: cannot delete '/d': Directory not empty\n")
    expect(ws.namespace.isLink('/d/link')).toBe(true)
  } finally {
    await ws.close()
  }
})

describe('find -execdir, -fprint, -quit and -files0-from', () => {
  // Pinned against findutils 4.10 on debian:stable-slim; the reference orders the rows
  // by directory reads, mirage by name.
  const setup =
    "mkdir -p /w/d/sub; printf 'a\\n' > /w/d/a.txt; printf 'bb\\n' > /w/d/b.txt; " +
    'printf x > /w/d/sub/c.txt; cd /w'
  it.each([
    ['find d -name "*.txt" -execdir echo {} \\;', './a.txt\n./b.txt\n./c.txt\n', '', 0],
    ['find d -name "*.txt" -execdir echo {} +', './a.txt ./b.txt\n./c.txt\n', '', 0],
    ['find d/sub -execdir pwd \\;', '/w/d\n/w/d/sub\n', '', 0],
    ['find d -name a.txt -fprint out; cat out', 'd/a.txt\n', '', 0],
    ['find d -name zz -fprint out; cat out; echo rc=$?', 'rc=0\n', '', 0],
    ['find d -fprint nodir/out', '', "find: 'nodir/out': No such file or directory\n", 1],
    ["find d -name a.txt -fprintf out '%f %s\\n'; cat out", 'a.txt 2\n', '', 0],
    ['find d -name a.txt -fprint /dev/stdout', 'd/a.txt\n', '', 0],
    ["find d -name '*.txt' -print -quit", 'd/a.txt\n', '', 0],
    ['find d d -name b.txt -print -quit', 'd/b.txt\n', '', 0],
    ['find d -quit -print', '', '', 0],
    ['find d/a.txt -print -quit -exec echo RAN {} \\;', 'd/a.txt\n', '', 0],
    ['find d -depth -print -quit', 'd/a.txt\n', '', 0],
    ['find d -type f -size +2c -print -quit', 'd/b.txt\n', '', 0],
    ['find d -name a.txt -o -size +2c', 'd\nd/a.txt\nd/b.txt\nd/sub\n', '', 0],
    ['find d -prune -size -1k -print', '', '', 0],
    [
      "touch ./-files0-from; printf './-files0-from\\0' > list; find -name -files0-from -files0-from list",
      './-files0-from\n',
      '',
      0,
    ],
    [
      'find -files0-from ""',
      '',
      "find: cannot open '' for reading: No such file or directory\n",
      1,
    ],
    [
      'find d/a.txt -fprint out -exec mv out saved \\;; ls out',
      '',
      "ls: cannot access 'out': No such file or directory\n",
      2,
    ],
    ["printf 'd/a.txt\\0d/sub\\0' | find -files0-from - -maxdepth 0", 'd/a.txt\nd/sub\n', '', 0],
    [
      "printf 'd/a.txt\\0\\0' > list; find -files0-from list",
      'd/a.txt\n',
      "find: 'list':2: invalid zero-length file name\n",
      1,
    ],
    [
      "printf 'd/a.txt\\0\\0' | find -files0-from -",
      'd/a.txt\n',
      "find: '(standard input)':2: invalid zero-length file name\n",
      1,
    ],
    [
      'find d -files0-from list',
      '',
      "find: extra operand 'd'\nfind: file operands cannot be combined with -files0-from\n",
      1,
    ],
    [
      'find -files0-from nolist',
      '',
      "find: cannot open 'nolist' for reading: No such file or directory\n",
      1,
    ],
    [
      'find -files0-from d/a.txt/',
      '',
      "find: cannot open 'd/a.txt/' for reading: Not a directory\n",
      1,
    ],
    ["find d -fls ''", '', "find: '': No such file or directory\n", 1],
  ])('%s', async (line, stdout, stderr, code) => {
    const ws = shellWs()
    try {
      await ws.shell(setup, { sessionId: 's' })
      const r = await ws.shell(line, { sessionId: 's' })
      expect([r.stdoutText, r.stderrText, r.exitCode]).toEqual([stdout, stderr, code])
    } finally {
      await ws.close()
    }
  })
})

describe('-exec streams its children output', () => {
  async function lines(line: string): Promise<[string, string, number]> {
    const ws = shellWs()
    try {
      await ws.shell('mkdir -p /d && touch /d/a /d/b', { sessionId: 's' })
      const r = await ws.shell(line, { sessionId: 's' })
      return [r.stdoutText, r.stderrText, r.exitCode]
    } finally {
      await ws.close()
    }
  }

  it('runs on past a reader that stops', async () => {
    // head closing its input stops the child it was reading, and find goes on
    // as GNU's does: each later child runs, writes into the closed pipe and
    // dies of SIGPIPE, which find reports; its own status stays 0
    // (findutils 4.10 on debian:stable-slim).
    expect(
      await lines(
        `find /d/a /d/b -exec sh -c 'echo "$1" >> /ran; exec yes "$1"' sh {} \\; | head -n1; echo "\${PIPESTATUS[@]}"; cat /ran`,
      ),
    ).toEqual(['/d/a\n0 0\n/d/a\n/d/b\n', "find: 'sh' terminated by signal 13\n".repeat(2), 0])
  })

  it.each([
    [
      'trap "" PIPE; echo second; exit 141',
      'bash: line 1: echo: write error: Broken pipe\nreached-c\n',
    ],
    ['echo second; echo after-b >&2', "find: 'bash' terminated by signal 13\nreached-c\n"],
    ['seq 100000', 'reached-c\n'],
    ['exec seq 100000', "find: 'bash' terminated by signal 13\nreached-c\n"],
    ['trap "echo x" EXIT; exit 0', "find: 'bash' terminated by signal 13\nreached-c\n"],
    ['trap "sleep 0" EXIT; echo second', "find: 'bash' terminated by signal 13\nreached-c\n"],
  ])('reports a signal only for a run that died of it: %s', async (run, stderr) => {
    // A run dies of SIGPIPE when its own write meets the closed pipe, or the
    // program it execs does; one that handled the write, or exits 141 because
    // a program it ran died, failed with that status, and says nothing more.
    // The first run is cut short as its reader leaves, so the second starts
    // with that reader gone (findutils 4.10 and bash 5.2.37 on
    // debian:stable-slim). Mirrors Python's
    // test_exec_reports_a_signal_only_for_a_run_that_died_of_it.
    expect(
      await lines(
        `touch /d/c; b='${run}'; find /d/a /d/b /d/c -exec bash -c "case \\\${1##*/} in a) yes | head -c 1000000;; b) $b;; c) echo reached-c >&2;; esac" bash {} \\; | head -n1; echo "\${PIPESTATUS[*]}"`,
      ),
    ).toEqual(['y\n0 0\n', stderr, 0])
  })

  it('reports a signal for a program on a machine', async () => {
    // A machine's program takes the run's process, so its death is the run's:
    // each run's write meets the closed pipe, and find names the signal for
    // each (findutils 4.10 on debian:stable-slim). Mirrors Python's
    // test_exec_reports_a_signal_for_a_program_on_a_machine.
    const dev = new ScriptedMachine('dev', () => ok('y\n'.repeat(100000)))
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE, machines: { dev } })
    try {
      ws.createSession('s')
      await ws.shell('mkdir -p /d && touch /d/a /d/b', { sessionId: 's' })
      const r = await ws.shell(
        `find /d/a /d/b -exec tool {} \\; | head -n1; echo "\${PIPESTATUS[*]}"`,
        { sessionId: 's' },
      )
      expect([r.stdoutText, r.stderrText, r.exitCode]).toEqual([
        'y\n0 0\n',
        "find: 'tool' terminated by signal 13\n".repeat(2),
        0,
      ])
    } finally {
      await ws.close()
    }
  })

  it('keeps the stderr of a child a reader stopped', async () => {
    // A child the reader stopped still says what it wrote to stderr, as GNU's
    // child writes it straight to find's stderr.
    expect(
      await lines(`find /d/a -exec sh -c 'echo warning >&2; exec yes' \\; | head -n1`),
    ).toEqual(['y\n', "warning\nfind: 'sh' terminated by signal 13\n", 0])
  })

  it('fails find on a batch cut short', async () => {
    // A batch the reader cut short died of SIGPIPE, which fails find as
    // GNU's does (findutils 4.10 exits 1).
    expect(
      await lines('find /d/a /d/b -exec yes {} + | head -n1; echo "${PIPESTATUS[@]}"'),
    ).toEqual(['/d/a /d/b\n1 0\n', "find: 'yes' terminated by signal 13\n", 0])
  })

  it("says a child's stderr after its own output", async () => {
    // Each child's stderr goes out after its stdout and before the next
    // child's, as GNU's children write straight to find's streams.
    expect(
      await lines(`find /d/a /d/b -exec sh -c 'echo out "$1"; echo err "$1" >&2' sh {} \\; 2>&1`),
    ).toEqual(['out /d/a\nerr /d/a\nout /d/b\nerr /d/b\n', '', 0])
  })

  it('keeps rows and children in order', async () => {
    // find's own rows and a child's output keep the order they were made
    // in, though the child's output streams past the rows held.
    expect(
      await lines('find /d/a /d/b -print -exec echo ran {} \\; -fprint /dev/stderr 2>&1'),
    ).toEqual(['/d/a\nran /d/a\n/d/a\n/d/b\nran /d/b\n/d/b\n', '', 0])
  })

  it('settles when the walk a reader left is aborted', async () => {
    // The reader leaves on the first run's output, and the walk goes on to
    // the next row, which meets the invocation's abort: find still closes,
    // so its result settles rather than waiting on a walk that failed.
    const stop = new AbortController()
    const executeFn: ExecuteFn = async (_line, opts) => {
      await opts.sink?.emit(Channel.STDOUT, new TextEncoder().encode('ran\n'))
      stop.abort()
      return new IOResult()
    }
    const io = new IOResult({
      records: ['/d/a', '/d/b'].map((path) => ({ path: PathSpec.fromStrPath(path), run: 0 })),
    })
    const stdout = await applyFindActions(
      new Uint8Array(),
      io,
      parseFindExpression(['-exec', 'run', '{}', ';']),
      new MountRegistry({ '/': new RAMVFS() }, MountMode.WRITE),
      '/',
      { executeFn, signal: stop.signal },
    )
    const rows = (stdout as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = (await rows.next()).value as Uint8Array
    expect(new TextDecoder().decode(first)).toBe('ran\n')
    await expect(rows.return?.(undefined)).rejects.toThrow()
    expect(io.output?.settled).toBe(true)
  })

  it('runs -files0-from on past a reader that stops', async () => {
    expect(
      await lines(
        `printf '/d/a\\0/d/b\\0' | find -files0-from - -exec sh -c 'echo "$1" >> /ran; exec yes "$1"' sh {} \\; | head -n1; cat /ran`,
      ),
    ).toEqual(['/d/a\n/d/a\n/d/b\n', "find: 'sh' terminated by signal 13\n".repeat(2), 0])
  })
})

// findutils 4.10 asks before each -ok and -okdir run on stderr, the head word
// as typed, '...' and the row as printed, with no newline; it reads the answer
// off its own input, keeping a read's rest for the next question and giving
// none back, runs on a line starting y or Y with the command's standard input
// closed, takes anything else, the end of input or an input it cannot read as
// no, never fails for it, and refuses a + terminator.
describe('-ok asks before each run as find does', () => {
  it.each([
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo hi {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? hi a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'n\\n' | find a/f -ok echo hi {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'yes\\n' | find a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'Y\\n' | find a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf ' y\\n' | find a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf '\\n' | find a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'yx\\n' | find a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      'cd /d; mkdir a; printf x > a/f; find a/f -ok echo {} \\; < /dev/null 2>&1; echo rc=$?',
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      'cd /d; mkdir a; printf x > a/f; printf y | find a/f -ok echo {} \\; 2>&1; echo rc=$?',
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo {} \\; 2>/dev/null; echo rc=$?",
      'a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo {} \\; -print 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\na/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'n\\n' | find a/f -ok echo {} \\; -print 2>&1; echo rc=$?",
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\nmore\\n' | find a/f -ok cat \\; 2>&1; echo rc=$?",
      '< cat ... a/f > ? cat: -: Bad file descriptor\ncat: closing standard input: Bad file descriptor\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -okdir echo hi {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? hi ./f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -okdir pwd \\; 2>&1; echo rc=$?",
      '< pwd ... a/f > ? /d/a\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a -okdir echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a > ? ./a\n< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\ny\\n' | find a -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a > ? a\n< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'n\\ny\\n' | find a -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a > ? < echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo {} + 2>&1; echo rc=$?",
      "find: missing argument to `-ok'\nrc=1\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -okdir echo {} + 2>&1; echo rc=$?",
      "find: missing argument to `-okdir'\nrc=1\n",
      '',
      0,
    ],
    ['cd /d; find . -ok 2>&1; echo rc=$?', "find: missing argument to `-ok'\nrc=1\n", '', 0],
    ['cd /d; find . -okdir 2>&1; echo rc=$?', "find: missing argument to `-okdir'\nrc=1\n", '', 0],
    [
      'cd /d; find . -ok \\; 2>&1; echo rc=$?',
      "find: invalid argument `;' to `-ok'\nrc=1\n",
      '',
      0,
    ],
    ['cd /d; find . -ok echo 2>&1; echo rc=$?', "find: missing argument to `-ok'\nrc=1\n", '', 0],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo x{}y {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? xa/fy a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok nosuchcmd {} \\; 2>&1; echo rc=$?",
      "< nosuchcmd ... a/f > ? find: 'nosuchcmd': No such file or directory\nrc=0\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok sh -c 'echo \"$1\"; exit 3' sh {} \\; 2>&1; echo rc=$?",
      '< sh ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo 'a b' {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a b a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -okdir echo {} \\; -okdir echo again {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? ./f\n< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\nn\\n' | find a/f -ok echo one \\; -ok echo two \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? one\n< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo {} \\; | od -c | head -3",
      '0000000   a   /   f  \\n\n0000004\n',
      '< echo ... a/f > ? ',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo {} \\; 2>&1 >/dev/null | od -c | head -3",
      '0000000   <       e   c   h   o       .   .   .       a   /   f       >\n0000020       ?    \n0000023\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\nrest\\n' | { find a/f -ok echo {} \\; ; cat; } 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'n\\n' | find a/f -ok echo {} \\; 2>&1 | od -c | head -3",
      '0000000   <       e   c   h   o       .   .   .       a   /   f       >\n0000020       ?    \n0000023\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > 'a/b c'; printf 'y\\n' | find a -type f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/b c > ? a/b c\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > \"a/it's\"; printf 'y\\n' | find a -type f -ok echo {} \\; 2>&1; echo rc=$?",
      "< echo ... a/it's > ? a/it's\nrc=0\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf 'y\\n' | find . -maxdepth 0 -okdir echo {} \\; 2>&1; echo rc=$?",
      '< echo ... . > ? ./.\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\nfoo\\n' | find a/f -ok echo {} \\; -exec cat \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok 'my cmd' {} \\; 2>&1; echo rc=$?",
      "< my cmd ... a/f > ? find: 'my cmd': No such file or directory\nrc=0\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok sh -c 'cat <&3' \\; 3<a/f 2>&1; echo rc=$?",
      '< sh ... a/f > ? xrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok cat - \\; 2>&1; echo rc=$?",
      '< cat ... a/f > ? cat: -: Bad file descriptor\ncat: closing standard input: Bad file descriptor\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok wc -c \\; 2>&1; echo rc=$?",
      "< wc ... a/f > ? 0\nwc: 'standard input': Bad file descriptor\nwc: -: Bad file descriptor\nrc=0\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok cd {} \\; 2>&1; echo rc=$?",
      "< cd ... a/f > ? find: 'cd': No such file or directory\nrc=0\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; f(){ echo fn; }; printf 'y\\n' | find a/f -ok f {} \\; 2>&1; echo rc=$?",
      "< f ... a/f > ? find: 'f': No such file or directory\nrc=0\n",
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | LC_ALL=C.UTF-8 find a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'Yes please\\n' | find a/f -okdir echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? ./f\nrc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y' | find a/f -ok echo 1 \\; -ok echo 2 \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? 1\n< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f -ok echo {} \\; -fprint out 2>&1; echo rc=$?; cat out",
      '< echo ... a/f > ? a/f\nrc=0\na/f\n',
      '',
      0,
    ],
    [
      "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a/f a/f -ok echo {} \\; 2>&1; echo rc=$?",
      '< echo ... a/f > ? a/f\n< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      'cd /d; mkdir a; printf x > a/f; find a/f -ok echo {} \\; <&- 2>&1; echo rc=$?',
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
    [
      'cd /d; mkdir a; printf x > a/f; find a/f -ok echo {} \\; -print <&- 2>&1; echo rc=$?',
      '< echo ... a/f > ? rc=0\n',
      '',
      0,
    ],
  ])('%s', async (line, stdout, stderr, code) => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const io = await ws.shell(line)
    await ws.close()
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, code])
  })
})

// A streaming caller that notes when a line's stderr has asked an -ok
// question.
class Asked extends JobConsole {
  private ask: () => void = () => undefined
  readonly asked = new Promise<void>((resolve) => (this.ask = resolve))

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    await super.emit(channel, data)
    if (channel === Channel.STDERR && new TextDecoder().decode(data).endsWith('> ? ')) this.ask()
  }
}

describe('-ok asks before it reads the answer', () => {
  // find puts its question out before it reads the answer, so whoever types
  // the answer sees the question first: the answer here arrives only once
  // the question has reached the caller, so a find that read first would
  // wait on it for good.
  it('answers once the question is out', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell('mkdir /d/a; printf x > /d/a/f')
    const caller = new Asked()
    async function* typed(): AsyncGenerator<Uint8Array> {
      await caller.asked
      yield new TextEncoder().encode('y\n')
    }
    const io = await ws.shell('find /d/a/f -ok echo {} \\;', { stdin: typed(), sink: caller })
    await ws.close()
    const decode = (data: Uint8Array): string => new TextDecoder().decode(data)
    expect(decode(await caller.snapshot(Channel.STDERR))).toBe('< echo ... /d/a/f > ? ')
    expect(decode(await caller.snapshot(Channel.STDOUT))).toBe('/d/a/f\n')
    expect(io.exitCode).toBe(0)
  })
})

it('writes the other -fprint files past one its backend gave up', async () => {
  class GivesUp extends RAMVFS {
    override write(...args: Parameters<RAMVFS['write']>): Promise<void> {
      const [path, data] = args
      if (path.virtual === '/d/one' && data instanceof Uint8Array && data.length > 0)
        return Promise.reject(new DOMException('gave up', 'AbortError'))
      return super.write(...args)
    }
  }
  const ws = new Workspace({ '/d': new GivesUp() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('mkdir /d/in; touch /d/in/a')
    const io = await ws.shell('find /d/in -name a -fprint /d/one -fprint /d/two; cat /d/two')
    expect(io.stdoutText).toBe('/d/in/a\n')
    expect(io.stderrText).toMatch(/^find: '\/d\/one': .*gave up\n$/)
  } finally {
    await ws.close()
  }
})
