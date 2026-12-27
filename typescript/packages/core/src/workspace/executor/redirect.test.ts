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

import type { Handed } from '../../vfs/types.ts'
import { EvaluationContext } from '../evaluation.ts'
import { describe, expect, it, vi } from 'vitest'
import { SharedInput } from '../../io/async_line_iterator.ts'
import { ByteSpool } from '../../io/spool.ts'
import { DeviceInput, IOResult, materialize, type ByteSource } from '../../io/types.ts'
import { Redirect, RedirectKind } from '../../shell/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../types.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import {
  makeIntegrationWS,
  run,
  runExit,
  runResult,
} from '../../../tests/workspace/fixtures/integration_fixture.ts'
import { SessionState } from '../session/session.ts'
import { ExecutionNode } from '../types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import type { ExecuteNodeFn } from './command/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { JobRoute, PipeRecorder, handleRedirect } from './redirect.ts'
import { soleStream } from './create.ts'
import { Channel, JobConsole } from '../../shell/console/index.ts'
import { FileDescription, Recorder } from '../../shell/descriptors.ts'
import { FaultRAM, onLog } from '../../test-utils.ts'
import { configureLogging } from '../../utils/log.ts'
import { shellLines, simulate } from '../../../tests/sim/driver.ts'

function encode(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function decode(b: Uint8Array | null): string {
  return b === null ? '' : new TextDecoder().decode(b)
}

const STUB_NODE: TSNodeLike = {
  type: 'command',
  text: 'x',
  children: [],
  namedChildren: [],
  isNamed: true,
}

describe('handleRedirect > / >>', () => {
  it('> writes stdout to a file (dispatch write)', async () => {
    const writes: { path: string; data: Uint8Array }[] = []
    const dispatch = vi.fn<DispatchFn>((op, path, args) => {
      if (
        (op === 'write' || op === 'pwrite') &&
        (args?.[0] as Uint8Array | undefined)?.byteLength
      ) {
        writes.push({ path: path.virtual, data: args?.[0] as Uint8Array })
      }
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([encode('hello'), new IOResult(), new ExecutionNode()])
    const redirects = [new Redirect({ fd: 1, target: '/ram/out.txt', kind: RedirectKind.STDOUT })]
    const [stdout, io] = await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(stdout).toBeNull()
    expect(io.exitCode).toBe(0)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.path).toBe('/ram/out.txt')
    expect(decode(writes[0]?.data ?? null)).toBe('hello')
  })

  it('a streamed redirect leaves a file its command wrote', async () => {
    // `> f` is opened before the command runs; one that writes f itself and
    // prints nothing keeps what it wrote.
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('shuf -i 1-1 -o /out > /out')
      expect((await ws.shell('cat /out')).stdoutText).toBe('1\n')
    } finally {
      await ws.close()
    }
  })

  it.each([
    "seq 1 2000 | awk '{print}' > /data/out",
    'seq 1 2000 | sed s/1/x/ > /data/out',
    'seq 1 2000 | tee /data/copy > /data/out',
    '{ seq 1 1000; seq 1001 2000; } > /data/out',
    'for i in 1 2; do seq 1 1000; done > /data/out',
    'f() { seq 1 2000; }; f > /data/out',
  ])('%s goes into its file as it is written', async (line) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const emit = vi.spyOn(Recorder.prototype, 'emit')
    try {
      await ws.shell('mkdir -p /data')
      emit.mockClear()
      expect((await ws.shell(line)).exitCode).toBe(0)
      const held = emit.mock.calls.filter(
        ([channel], i) =>
          emit.mock.contexts[i] instanceof PipeRecorder && channel === Channel.STDOUT,
      )
      expect(held).toEqual([])
      expect((await ws.shell('wc -l /data/out')).stdoutText).toBe('2000 /data/out\n')
    } finally {
      emit.mockRestore()
      await ws.close()
    }
  })

  it.each([
    ['{ seq 3; wc -l < /data/f; } > /data/f', 0, '1\n2\n3\n3\n', ''],
    ['{ echo A; head -n 1 /data/link; } > /data/f', 0, 'A\nA\n', ''],
    ['{ echo A; echo B >> /data/f; echo C; } > /data/f', 0, 'A\nC\n', ''],
    [
      'for f in /data/a /data/f; do cat $f; done > /data/f',
      1,
      'a\n',
      'cat: /data/f: input file is output file\n',
    ],
    [
      '{ echo A; grep A /data/link; } > /data/f',
      2,
      'A\n',
      'grep: /data/link: input file is also the output\n',
    ],
    ['f() { seq 3; return 4; }; f > /data/f', 4, '1\n2\n3\n', ''],
    ['( echo A; exit 3 ) > /data/f', 3, 'A\n', ''],
    [
      '{ echo A; wc -c < /data/f; echo B; wc -c < /data/f; echo C; } > /data/f',
      0,
      'A\n2\nB\n6\nC\n',
      '',
    ],
    ['{ echo BBBB >> /data/f; echo A; } > /data/f', 0, 'A\nBB\n', ''],
    [
      '( echo A; grep A /data/f ) > /data/f',
      2,
      'A\n',
      'grep: /data/f: input file is also the output\n',
    ],
    ['( echo A; cat /data/f ) > /data/f', 1, 'A\n', 'cat: /data/f: input file is output file\n'],
    ['( echo A; exec > /data/g; cat /data/f ) > /data/f', 0, 'A\n', ''],
  ])(
    'an op on a streamed file finds what was written: %s',
    async (line, status, content, stderr) => {
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('mkdir -p /data; echo a > /data/a; ln -s /data/f /data/link')
        const io = await ws.shell(line)
        expect(io.exitCode).toBe(status)
        expect(io.stderrText).toBe(stderr)
        expect((await ws.shell('cat /data/f')).stdoutText).toBe(content)
      } finally {
        await ws.close()
      }
    },
  )

  it.each<[string, Record<string, string | null>]>([
    [
      '{ echo a; mv /data/lnk2 /data/lnk; echo b; } > /data/lnk',
      { '/data/open': 'a\nb\n', '/data/other': 'keep\n' },
    ],
    [
      '{ echo a; ln -sfn other /data/lnk; echo b; } > /data/lnk',
      { '/data/open': 'a\nb\n', '/data/other': 'keep\n' },
    ],
    [
      '{ echo A; ln -s open /data/x; mv /data/x /data/lnk; echo C; } > /data/lnk',
      { '/data/open': 'A\nC\n' },
    ],
    [
      '{ echo AAAA; rm /data/lnk; echo C; } > /data/lnk',
      { '/data/open': 'AAAA\nC\n', '/data/lnk': null },
    ],
    [
      'mkdir /data/s/t; ln -s /data/s/t /data/tl;' +
        ' { echo A; wc -l < /data/tl/../f; echo B; } > /data/tl/../f',
      { '/data/s/f': 'A\n1\nB\n', '/data/f': 'z\n' },
    ],
    [
      'mkdir -p /data/d /data/o/t; ln -s /data/d /data/q; ln -s /data/o/t /data/x;' +
        ' { echo A; mv -T /data/q/../x /data/q; echo B; } > /data/o/x',
      { '/data/o/x': 'A\nB\n' },
    ],
    ['{ echo AAAA; rm /data/f; echo C; } > /data/f', { '/data/f': null }],
    [
      '{ echo AAAA; mv /data/f /data/g; echo C; } > /data/f',
      { '/data/f': null, '/data/g': 'AAAA\nC\n' },
    ],
    [
      '{ echo A; mv /data/f /data/g; mv /data/g /data/h; echo B; } > /data/f',
      { '/data/f': null, '/data/h': 'A\nB\n' },
    ],
    [
      '{ echo A; mv /data/other /data/open; echo C; } > /data/lnk',
      { '/data/open': 'keep\n', '/data/other': null },
    ],
    ['{ echo A; rm /data/f; ls /nonexist; echo C; } > /data/f 2>&1', { '/data/f': null }],
    [
      '{ echo A; mv /data/f /data/g; wc -l < /data/g; echo B; } > /data/f',
      { '/data/f': null, '/data/g': 'A\n1\nB\n' },
    ],
    [
      '{ echo A; mv /data/f /data/g; date +x; echo B; } > /data/f',
      { '/data/f': null, '/data/g': 'A\nx\nB\n' },
    ],
    [
      '{ echo A; mv /data/f /data/g; echo B; } >> /data/f',
      { '/data/f': null, '/data/g': 'z\nA\nB\n' },
    ],
    [
      '{ echo A; mv /data/s /data/s2; echo C; } > /data/s/f',
      { '/data/s/f': null, '/data/s2/f': 'A\nC\n' },
    ],
    ['{ echo A; rm -r /data/s; echo C; } > /data/s/f', { '/data/s/f': null }],
    ['{ echo AAAA; rm /data/f; echo new > /data/f; echo C; } > /data/f', { '/data/f': 'new\n' }],
    ['{ echo AAAA; mv /data/other /data/f; echo C; } > /data/f', { '/data/f': 'keep\n' }],
    ['{ echo AAAA; mv /data/f /e/g; echo C; } > /data/f', { '/data/f': null, '/e/g': 'AAAA\n' }],
    ['{ echo AAAA; cp /data/other /data/f; echo C; } > /data/f', { '/data/f': 'keep\nC\n' }],
  ])('a streamed redirect writes the file it opened: %s', async (line, files) => {
    const ws = new Workspace({ '/': new RAMVFS(), '/e/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        'mkdir -p /data/s; echo keep > /data/other; echo o > /data/open;' +
          ' ln -s open /data/lnk; ln -s other /data/lnk2; echo z > /data/f',
      )
      const io = await ws.shell(line)
      expect(io.exitCode).toBe(0)
      expect(io.stderrText).toBe('')
      for (const [path, content] of Object.entries(files)) {
        const read = await ws.shell(`cat ${path}`)
        if (content === null) expect(read.exitCode, path).toBe(1)
        else expect(read.stdoutText, path).toBe(content)
      }
    } finally {
      await ws.close()
    }
  })

  it.each<[string, number, string, string, string]>([
    [
      '{ echo x; mv /data/f /data/g; cat /data/g; } > /data/f',
      1,
      'cat: /data/g: input file is output file\n',
      '/data/g',
      'x\n',
    ],
    [
      '( echo x; { mv /data/f /data/g; cat /data/g; }; ) > /data/f',
      1,
      'cat: /data/g: input file is output file\n',
      '/data/g',
      'x\n',
    ],
    [
      '{ echo A; rm /data/f; echo new > /data/f; cat /data/f; } > /data/f',
      0,
      '',
      '/data/f',
      'new\n',
    ],
    [
      '{ echo A; mv /data/f /data/nope/g; echo C; } > /data/f',
      0,
      "mv: cannot move '/data/f' to '/data/nope/g': No such file or directory\n",
      '/data/f',
      'A\nC\n',
    ],
  ])(
    'a streamed redirect is judged by the file it writes: %s',
    async (line, status, stderr, path, content) => {
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        await ws.shell('mkdir -p /data; echo z > /data/f')
        const io = await ws.shell(line)
        expect(io.exitCode).toBe(status)
        expect(io.stderrText).toBe(stderr)
        expect((await ws.shell(`cat ${path}`)).stdoutText).toBe(content)
      } finally {
        await ws.close()
      }
    },
  )

  // A read before the first byte leaves the file empty, so what comes after
  // still lands as one stream, not as blocks a store would rewrite the file
  // for one after another.
  it('a read of an empty target keeps its one stream', async () => {
    const pwrite = vi.spyOn(RAMVFS.prototype, 'pwrite')
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /data')
      const io = await ws.shell('{ wc -c < /data/f > /dev/null; seq 1 300000; } > /data/f')
      expect(io.exitCode).toBe(0)
      expect(pwrite).not.toHaveBeenCalled()
      expect((await ws.shell('wc -l < /data/f')).stdoutText.trim()).toBe('300000')
    } finally {
      pwrite.mockRestore()
      await ws.close()
    }
  })

  // Another description streaming the same file keeps the claim, so a
  // resumed writer takes windows instead of replacing what that stream writes.
  it('a resumed writer into a file another streams takes windows', async () => {
    const pwrite = vi.spyOn(RAMVFS.prototype, 'pwrite')
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir -p /data')
      const { dispatcher } = ws as unknown as { dispatcher: { dispatch: DispatchFn } }
      const other = new FileDescription(PathSpec.fromStrPath('/data/f'))
      const io = await soleStream(dispatcher.dispatch, other, () =>
        ws.shell('{ wc -c < /data/f > /dev/null; seq 1 3000; } > /data/f'),
      )
      expect(io.exitCode).toBe(0)
      expect(pwrite).toHaveBeenCalled()
      expect((await ws.shell('wc -l < /data/f')).stdoutText.trim()).toBe('3000')
    } finally {
      pwrite.mockRestore()
      await ws.close()
    }
  })

  it('cat and grep refuse their own output file as GNU does', async () => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo x > /f')
      let io = await ws.shell('cat /f >> /f')
      expect([io.exitCode, io.stderrText]).toEqual([1, 'cat: /f: input file is output file\n'])
      expect((await ws.shell('grep -c x /f >> /f')).exitCode).toBe(0)
      io = await ws.shell('grep x /f >> /f')
      expect([io.exitCode, io.stderrText]).toEqual([2, 'grep: /f: input file is also the output\n'])
      expect((await ws.shell('cat /f')).stdoutText).toBe('x\n1\n')
      expect((await ws.shell('cat /f > /f')).exitCode).toBe(0)
      expect((await ws.shell('cat /f')).stdoutText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('>> dispatches append without reading the target', async () => {
    const writes: { path: string; data: Uint8Array }[] = []
    const dispatch = vi.fn<DispatchFn>((op, path, args) => {
      if (op === 'read')
        return Promise.resolve<[unknown, IOResult]>([encode('pre-'), new IOResult()])
      if (op === 'append' && (args?.[0] as Uint8Array | undefined)?.byteLength)
        writes.push({ path: path.virtual, data: args?.[0] as Uint8Array })
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([encode('new'), new IOResult(), new ExecutionNode()])
    const redirects = [
      new Redirect({ fd: 1, target: '/ram/log.txt', kind: RedirectKind.STDOUT, append: true }),
    ]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(decode(writes[0]?.data ?? null)).toBe('new')
    expect(dispatch.mock.calls.map(([op]) => op)).toEqual(['append', 'append'])
  })
})

describe('handleRedirect < (stdin)', () => {
  it('< reads a file and feeds it as stdin to the command', async () => {
    const dispatch = vi.fn<DispatchFn>((op) => {
      if (op === 'read')
        return Promise.resolve<[unknown, IOResult]>([encode('file-contents'), new IOResult()])
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    let receivedStdin: Uint8Array | null = null
    const execute: ExecuteNodeFn = async (_n, _s, stdin) => {
      receivedStdin = await materialize(stdin)
      return Promise.resolve([null, new IOResult(), new ExecutionNode()])
    }
    const redirects = [new Redirect({ fd: 0, target: '/ram/input.txt', kind: RedirectKind.STDIN })]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(receivedStdin).not.toBeNull()
    expect(decode(receivedStdin)).toBe('file-contents')
  })
})

describe('handleRedirect < from a character device', () => {
  // ripgrep searches stdin only when a file, FIFO or socket is attached, so
  // the command is told when `<` names a device; it still reads as empty.
  async function stdinFor(read: Uint8Array, type: FileType): Promise<[unknown, string[]]> {
    const ops: string[] = []
    const dispatch = vi.fn<DispatchFn>((op) => {
      ops.push(op)
      if (op === 'read') return Promise.resolve<[unknown, IOResult]>([read, new IOResult()])
      return Promise.resolve<[unknown, IOResult]>([
        new FileStat({ name: 'n', type }),
        new IOResult(),
      ])
    })
    let received: unknown = null
    const execute: ExecuteNodeFn = async (_n, _s, stdin) => {
      received = stdin
      return Promise.resolve([null, new IOResult(), new ExecutionNode()])
    }
    const redirects = [new Redirect({ fd: 0, target: '/dev/null', kind: RedirectKind.STDIN })]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 't' })),
    )
    return [received, ops]
  }

  it('marks a device as a DeviceInput that reads as empty', async () => {
    const [stdin] = await stdinFor(new Uint8Array(0), FileType.CHAR_DEVICE)
    expect(stdin).toBeInstanceOf(DeviceInput)
    expect((stdin as Uint8Array).length).toBe(0)
  })

  it('leaves an empty regular file plain', async () => {
    const [stdin] = await stdinFor(new Uint8Array(0), FileType.FILE)
    expect(stdin).toBeInstanceOf(SharedInput)
    expect(stdin).not.toBeInstanceOf(DeviceInput)
  })

  it('stats nothing when the read holds content', async () => {
    const [, ops] = await stdinFor(encode('x'), FileType.CHAR_DEVICE)
    expect(ops).toEqual(['read'])
  })
})

describe('handleRedirect <<< (herestring)', () => {
  it('<<< feeds text+newline as stdin, strips surrounding quotes', async () => {
    const dispatch = vi.fn<DispatchFn>(() =>
      Promise.resolve<[unknown, IOResult]>([null, new IOResult()]),
    )
    let receivedStdin: Uint8Array | null = null
    const execute: ExecuteNodeFn = async (_n, _s, stdin) => {
      if (stdin instanceof Uint8Array) receivedStdin = stdin
      return Promise.resolve([null, new IOResult(), new ExecutionNode()])
    }
    const redirects = [
      new Redirect({ fd: 0, target: '"hello world"', kind: RedirectKind.HERESTRING }),
    ]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(decode(receivedStdin)).toBe('hello world\n')
  })
})

describe('handleRedirect 2>&1', () => {
  it('merges stderr into the file when 2>&1 follows the file redirect', async () => {
    // `cmd > f 2>&1` — fd2 follows fd1 into the file.
    const writes: { data: Uint8Array }[] = []
    const dispatch = vi.fn<DispatchFn>(async (op, _p, args) => {
      if (op !== 'write' && op !== 'pwrite') return [null, new IOResult()]
      const data = await materialize(args?.[0] as ByteSource)
      if (data.byteLength > 0) writes.push({ data })
      return [null, new IOResult()]
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([
        encode('out-'),
        new IOResult({ stderr: encode('err-') }),
        new ExecutionNode(),
      ])
    const redirects = [
      new Redirect({ fd: 1, target: '/ram/combined', kind: RedirectKind.STDOUT }),
      new Redirect({ fd: 2, target: 1, kind: RedirectKind.STDERR_TO_STDOUT }),
    ]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(decode(writes[0]?.data ?? null)).toBe('out-err-')
  })

  it('keeps stderr on the original stdout when 2>&1 precedes the file redirect', async () => {
    // `cmd 2>&1 > f` — fd2 was pointed at the ORIGINAL stdout before
    // fd1 moved to the file; only stdout lands in the file.
    const writes: { data: Uint8Array }[] = []
    const dispatch = vi.fn<DispatchFn>((op, _p, args) => {
      if ((op === 'write' || op === 'pwrite') && (args?.[0] as Uint8Array | undefined)?.byteLength)
        writes.push({ data: args?.[0] as Uint8Array })
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([
        encode('out-'),
        new IOResult({ stderr: encode('err-') }),
        new ExecutionNode(),
      ])
    const redirects = [
      new Redirect({ fd: 2, target: 1, kind: RedirectKind.STDERR_TO_STDOUT }),
      new Redirect({ fd: 1, target: '/ram/only', kind: RedirectKind.STDOUT }),
    ]
    const [stdout] = await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(decode(writes[0]?.data ?? null)).toBe('out-')
    expect(decode((stdout as Uint8Array | null) ?? null)).toBe('err-')
  })
})

describe('handleRedirect &> (both to file)', () => {
  it('writes stdout+stderr combined to the target', async () => {
    const writes: { data: Uint8Array; path: string }[] = []
    const dispatch = vi.fn<DispatchFn>(async (op, p, args) => {
      if (op !== 'write' && op !== 'pwrite') return [null, new IOResult()]
      const data = await materialize(args?.[0] as ByteSource)
      if (data.byteLength > 0) writes.push({ path: p.virtual, data })
      return [null, new IOResult()]
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([encode('OUT'), new IOResult({ stderr: encode('ERR') }), new ExecutionNode()])
    const redirects = [new Redirect({ fd: -1, target: '/ram/all.log', kind: RedirectKind.STDOUT })]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(writes[0]?.path).toBe('/ram/all.log')
    expect(decode(writes[0]?.data ?? null)).toBe('OUTERR')
  })
})

describe('handleRedirect accepts PathSpec targets', () => {
  it('pre-resolved PathSpec target passes through ensureScope', async () => {
    const writes: { data: Uint8Array }[] = []
    const dispatch = vi.fn<DispatchFn>((op, _p, args) => {
      if ((op === 'write' || op === 'pwrite') && (args?.[0] as Uint8Array | undefined)?.byteLength)
        writes.push({ data: args?.[0] as Uint8Array })
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([encode('ok'), new IOResult(), new ExecutionNode()])
    const scope = PathSpec.fromStrPath('/ram/f')
    const redirects = [new Redirect({ fd: 1, target: scope, kind: RedirectKind.STDOUT })]
    await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect(decode(writes[0]?.data ?? null)).toBe('ok')
  })
})

// A trailing redirect binds to the command it follows, whatever the parse
// wrapped it around: a pipeline in an &&/|| list, a list the parse pulled
// into a pipeline's first stage, a pipeline pulled in the same way, and a
// `!`. Every row is GNU bash 5.2 in debian:stable-slim; PS prints $? and
// PIPESTATUS.
const PS = '; echo "rc=$? ps=${PIPESTATUS[*]}"'
const BINDS: [string, string, string, number][] = [
  ["true && printf 'x\\n' | cat < /data/b.txt", '1\n2\n3\n', '', 0],
  ["true && printf 'x\\n' | wc -l < /dev/null", '0\n', '', 0],
  ["false || printf 'x\\n' | cat < /dev/null", '', '', 0],
  ["(cd /data && printf 'x\\n' | cat < b.txt)", '1\n2\n3\n', '', 0],
  ["true && printf 'x\\n' | cat | cat < /data/b.txt", '1\n2\n3\n', '', 0],
  ["false && true || printf 'x\\n' | cat < /data/b.txt", '1\n2\n3\n', '', 0],
  [
    "true && printf 'x\\n' | cat < /nonexistent" + PS,
    'rc=1 ps=0 1\n',
    'bash: line 1: /nonexistent: No such file or directory\n',
    0,
  ],
  ["true && printf 'x\\n' | cat < /data/b.txt && echo after", '1\n2\n3\nafter\n', '', 0],
  ["f() { true && printf 'x\\n' | cat < /data/b.txt; }; f", '1\n2\n3\n', '', 0],
  [
    'true && { echo e1 >&2; echo o; } | { cat; echo e2 >&2; } 2> /data/e; echo ---; cat /data/e',
    'o\n---\ne2\n',
    'e1\n',
    0,
  ],
  ['false || { echo e1 >&2; echo o; } | { cat; echo e2 >&2; } 2>&1', 'o\ne2\n', 'e1\n', 0],
  ["true && printf 'x\\n' | cat <<EOF\nH\nEOF", 'H\n', '', 0],
  ["true && { printf 'x\\n' | cat; } < /data/b.txt", 'x\n', '', 0],
  ["true && (printf 'x\\n' | cat) < /data/b.txt", 'x\n', '', 0],
  ["true && printf 'x\\n' | cat < /data/b.txt | tr 3 Z" + PS, '1\n2\nZ\nrc=0 ps=0 0 0\n', '', 0],
  ["false && printf 'x\\n' | cat < /data/b.txt | cat" + PS, 'rc=1 ps=1\n', '', 0],
  ['false && cat <<EOF | tr a-z A-Z\nhi\nEOF\n' + PS.slice(2), 'rc=1 ps=1\n', '', 0],
  ["printf 'x\\n' | false && cat < /data/b.txt | tr 1 X" + PS, 'rc=1 ps=0 1\n', '', 0],
  ['(set -e; false && cat < /data/b.txt | tr 1 X; echo survived)', 'survived\n', '', 0],
  ["printf 'x\\n' | cat < /data/b.txt | cat" + PS, '1\n2\n3\nrc=0 ps=0 0 0\n', '', 0],
  ["! printf 'x\\n' | cat < /data/b.txt | cat" + PS, '1\n2\n3\nrc=1 ps=0 0 0\n', '', 0],
  ['! cat < /data/b.txt | tr 1 X' + PS, 'X\n2\n3\nrc=1 ps=0 0\n', '', 0],
  ['! false | true > /dev/null' + PS, 'rc=1 ps=1 0\n', '', 0],
  [
    '! cat < /nonexistent' + PS,
    'rc=0 ps=1\n',
    'bash: line 1: /nonexistent: No such file or directory\n',
    0,
  ],
  ['true && { echo e >&2; echo o; } |& cat > /data/p; cat /data/p', 'e\no\n', '', 0],
]

describe('a trailing redirect binds to the command it follows', () => {
  it.each(BINDS)('%s', async (line, stdout, stderr, code) => {
    const { ws } = makeIntegrationWS({ 'b.txt': '1\n2\n3\n' })
    try {
      const [exit, out, err] = await runResult(ws, line)
      // A reader that never reads the pipe, cat taking its input elsewhere or
      // false, leaves the producer unread. It may finish before the pipe
      // closes, or receive SIGPIPE, as GNU bash does, whether or not the
      // reader opened its input.
      const allowed =
        (line.includes('| cat <') || line.includes('| false')) && stdout.includes('ps=0 ')
          ? [stdout, stdout.replace('ps=0 ', 'ps=141 ')]
          : [stdout]
      expect(allowed).toContain(out)
      expect([err, exit]).toEqual([stderr, code])
    } finally {
      await ws.close()
    }
  })
})

describe('fd-table routing end-to-end', () => {
  it('bare > file creates an empty file', async () => {
    const { ws } = makeIntegrationWS()
    try {
      expect(await runExit(ws, '> /data/bare')).toBe(0)
      expect(await runExit(ws, 'test -f /data/bare')).toBe(0)
      expect(await run(ws, 'cat /data/bare')).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('multiple stdout redirects truncate all, write last', async () => {
    const { ws, data } = makeIntegrationWS()
    try {
      const read = vi.spyOn(data, 'read').mockRejectedValue(new Error('read refused'))
      const pwrite = vi.spyOn(data, 'pwrite').mockRejectedValue(new Error('pwrite needs read'))
      expect(await runExit(ws, 'echo body > /data/m1 > /data/m2')).toBe(0)
      expect(read).not.toHaveBeenCalled()
      expect(pwrite).not.toHaveBeenCalled()
      read.mockRestore()
      pwrite.mockRestore()
      expect(await run(ws, 'cat /data/m1')).toBe('')
      expect(await run(ws, 'cat /data/m2')).toBe('body\n')
      expect(
        await runExit(ws, 'printf x > /data/m1 2> "$(printf tail > /data/m1; echo /data/m2)"'),
      ).toBe(0)
      expect(await run(ws, 'cat /data/m1')).toBe('xail')
      await ws.shell('ln -s /data/m1 /data/alias; ln -s /data /data/parent')
      for (const path of ['/data/m1', '/data/alias', '/data/parent/m1']) {
        for (const redirects of [`2>/data/m1 >${path}`, `>${path} 2>/data/m1`]) {
          expect(await runExit(ws, `printf '%d\\n' abc ${redirects}`)).toBe(1)
          expect(await run(ws, 'cat /data/m1')).toContain('abc')
          const writes = vi.spyOn(data, 'pwrite')
          try {
            expect(
              await runExit(
                ws,
                '{ printf ab >&2; printf cd >&2; printf ef >&2;' +
                  ' printf X; printf Y; printf G >&2; printf H >&2;' +
                  ` printf Z; } ${redirects}`,
              ),
            ).toBe(0)
            expect(writes.mock.calls.map(([, bytes, offset]) => [decode(bytes), offset])).toEqual([
              ['XY', 0],
              ['GH', 6],
              ['Z', 2],
            ])
          } finally {
            writes.mockRestore()
          }
          expect(await run(ws, 'cat /data/m1')).toBe('XYZdefGH')
        }
      }
    } finally {
      await ws.close()
    }
  })

  it('2> file creates the file even when stderr is empty', async () => {
    const { ws } = makeIntegrationWS()
    try {
      await ws.shell('echo fine 2> /data/errs')
      expect(await runExit(ws, 'test -f /data/errs')).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('>&2 before 2>> keeps stdout on the original stderr', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'echo a >&2 2>> /data/elog')
      expect(exit).toBe(0)
      expect(out).toBe('')
      expect(err).toBe('a\n')
      expect(await run(ws, 'cat /data/elog')).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('applies the file redirect nested inside a heredoc', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out] = await runResult(ws, 'cat <<END > /data/hd\nwritten\nEND')
      expect(exit).toBe(0)
      expect(out).toBe('')
      expect(await run(ws, 'cat /data/hd')).toBe('written\n')
    } finally {
      await ws.close()
    }
  })

  it('&>> appends both streams', async () => {
    const { ws } = makeIntegrationWS()
    try {
      await ws.shell('echo one &> /data/acc')
      await ws.shell('echo three &>> /data/acc')
      expect(await run(ws, 'cat /data/acc')).toBe('one\nthree\n')
    } finally {
      await ws.close()
    }
  })
})

describe('handleRedirect numeric targets', () => {
  it('routes a close or dup by the descriptor claimed, not the operator', async () => {
    const { ws } = makeIntegrationWS()
    try {
      expect(await runResult(ws, 'cat /data/missing 2<&-; echo code=$?')).toEqual([
        0,
        'code=1\n',
        '',
      ])
      expect(await runResult(ws, 'echo x 1<&-; echo code=$?')).toEqual([
        0,
        'code=1\n',
        'bash: line 1: echo: write error: Bad file descriptor\n',
      ])
      expect(await runResult(ws, 'cat /data/missing 2<&1; echo code=$?')).toEqual([
        0,
        'cat: /data/missing: No such file or directory\ncode=1\n',
        '',
      ])
    } finally {
      await ws.close()
    }
  })

  it('reads a bare 0 touching the operator as the descriptor', async () => {
    const { ws } = makeIntegrationWS({ 'a.txt': 'a' })
    try {
      expect(await runResult(ws, 'echo x 0>&-; echo code=$?')).toEqual([0, 'x\ncode=0\n', ''])
      expect(await runResult(ws, 'cat 0</data/a.txt; echo code=$?')).toEqual([0, 'acode=0\n', ''])
      expect(await runResult(ws, 'echo 0 >&-; echo code=$?')).toEqual([
        0,
        'code=1\n',
        'bash: line 1: echo: write error: Bad file descriptor\n',
      ])
      expect(await runResult(ws, 'exec 2<&-; cat /data/missing; echo code=$?')).toEqual([
        0,
        'code=1\n',
        '',
      ])
      expect(await runResult(ws, 'exec 0>&-; echo x; echo code=$?')).toEqual([0, 'x\ncode=0\n', ''])
    } finally {
      await ws.close()
    }
  })
})

/** A store that fails once it has sent the first part of a file. */
class StopsAnswering extends RAMVFS {
  override read(): Promise<ByteSource> {
    return Promise.resolve(
      // eslint-disable-next-line @typescript-eslint/require-await
      (async function* () {
        yield encode('first\n')
        throw new Error('503 Service Unavailable')
      })(),
    )
  }
}

describe('a redirect-only substitution of a file that cannot be read', () => {
  // bash 5.2.37 reads nothing of a directory and says nothing of it.
  it.each([
    ['x=$(</dir); echo "[$x] $?"', '[] 0\n', ''],
    ['echo "<$(</dir)>"', '<>\n', ''],
    ['exec 3</dir; x=$(</dev/fd/3); echo "[$x] $?"', '[] 0\n', ''],
    ['x=$(</dir) || echo or; echo after', 'after\n', ''],
    ['x=$(cat </dir); echo "[$x] $?"', '[] 1\n', 'cat: -: Is a directory\n'],
    [
      'x=$(</far/f); echo "[$x] $?"',
      '[first] 1\n',
      'bash: line 1: /far/f: 503 Service Unavailable\n',
    ],
    [
      'exec 3</far/f; x=$(</dev/fd/3); echo "[$x] $?"',
      '[first] 1\n',
      'bash: line 1: /dev/fd/3: 503 Service Unavailable\n',
    ],
  ])('leaves it what came: %s', async (line, said, err) => {
    const far = new StopsAnswering()
    far.store.files.set('/f', encode('x'))
    const ws = new Workspace({ '/': new RAMVFS(), '/far': far }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(`mkdir /dir; ${line}`)
      expect([io.stdoutText, io.exitCode]).toEqual([said, 0])
      expect(io.stderrText).toBe(err)
    } finally {
      await ws.close()
    }
  })

  it('ends its line past max_memory', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.WRITE, maxMemory: '24MB', maxEnv: null },
    )
    try {
      await ws.shell("head -c 14000000 /dev/zero | tr '\\0' a > /big")
      const io = await ws.shell('x=$(</big); echo after')
      expect([io.stdoutText, io.exitCode]).toEqual(['', 1])
      expect(io.stderrText).toContain('memory exhausted')
    } finally {
      await ws.close()
    }
  })
})

// GNU bash 5.2.37 pinned: both `cat < missing` and `echo x > /nosuchdir/f`
// answer "bash: line 1: <target>: No such file or directory", exit 1, and
// never name the command.
describe('handleRedirect missing < source', () => {
  it('is shell-attributed, not command-attributed', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'cat < /data/missing')
      expect(exit).toBe(1)
      expect(out).toBe('')
      expect(err).toBe('bash: line 1: /data/missing: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  it('does not run the command', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'echo hi < /data/missing')
      expect(exit).toBe(1)
      expect(out).toBe('')
      expect(err).toBe('bash: line 1: /data/missing: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  it('keeps the rest of the line running', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'cat < /data/missing; echo next')
      expect(exit).toBe(0)
      expect(out).toBe('next\n')
      expect(err).toBe('bash: line 1: /data/missing: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  // A host that never set up logging (AWS Lambda reports console.error as
  // ERROR) sees nothing; one that turns debug on gets console.debug (Lambda's
  // DEBUG) or its own sink, never an error.
  const PROBE = 'redirect probe found nothing at /data/missing.txt'
  const MISSING = [1, '', 'bash: line 1: /data/missing.txt: No such file or directory\n']

  function spyConsole() {
    return {
      debug: vi.spyOn(console, 'debug').mockImplementation(() => undefined),
      info: vi.spyOn(console, 'info').mockImplementation(() => undefined),
      log: vi.spyOn(console, 'log').mockImplementation(() => undefined),
      warn: vi.spyOn(console, 'warn').mockImplementation(() => undefined),
      error: vi.spyOn(console, 'error').mockImplementation(() => undefined),
    }
  }

  it('prints nothing about the probe with no logging set up', async () => {
    const { ws } = makeIntegrationWS()
    const printed = spyConsole()
    try {
      expect(await runResult(ws, 'wc -l < /data/missing.txt')).toEqual(MISSING)
      for (const spy of Object.values(printed))
        expect(spy).not.toHaveBeenCalledWith(expect.stringContaining('redirect probe'))
      expect(printed.error).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      await ws.close()
    }
  })

  it('logs the probe through console.debug once debug is on', async () => {
    const { ws } = makeIntegrationWS()
    const printed = spyConsole()
    const previous = configureLogging({ level: 'debug' })
    try {
      expect(await runResult(ws, 'wc -l < /data/missing.txt')).toEqual(MISSING)
      expect(printed.debug).toHaveBeenCalledWith(expect.stringContaining(PROBE))
      expect(printed.error).not.toHaveBeenCalled()
    } finally {
      configureLogging(previous)
      vi.restoreAllMocks()
      await ws.close()
    }
  })

  it("hands the probe to the host's sink with its logger name", async () => {
    const { ws } = makeIntegrationWS()
    const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const previous = configureLogging({ level: 'debug', sink })
    try {
      expect(await runResult(ws, 'wc -l < /data/missing.txt')).toEqual(MISSING)
      expect(sink.debug).toHaveBeenCalledWith(expect.stringContaining(PROBE), {
        logger: 'mirage.workspace.executor.redirect',
      })
      expect(sink.error).not.toHaveBeenCalled()
    } finally {
      configureLogging(previous)
      await ws.close()
    }
  })

  it('short-circuits && and runs ||', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [andExit, andOut] = await runResult(ws, 'cat < /data/missing && echo YES')
      expect(andExit).toBe(1)
      expect(andOut).toBe('')
      const [orExit, orOut] = await runResult(ws, 'cat < /data/missing || echo OR')
      expect(orExit).toBe(0)
      expect(orOut).toBe('OR\n')
    } finally {
      await ws.close()
    }
  })

  it('leaves the rest of the pipeline running', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'cat < /data/missing | wc -l')
      expect(exit).toBe(0)
      expect(out.trim()).toBe('0')
      expect(err).toBe('bash: line 1: /data/missing: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  it('reports the target as typed, not resolved', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, , err] = await runResult(ws, 'cd /data && cat < missing')
      expect(exit).toBe(1)
      expect(err).toBe('bash: line 1: missing: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  it('stops at the first failing redirect', async () => {
    const { ws } = makeIntegrationWS({ good: 'PRE' })
    try {
      const [exit, , err] = await runResult(ws, 'cat < /data/missing < /data/good')
      expect(exit).toBe(1)
      expect(err).toBe('bash: line 1: /data/missing: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  it('skips a later output redirect', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit] = await runResult(ws, 'echo hi < /data/missing > /data/late')
      expect(exit).toBe(1)
      expect(await runExit(ws, 'test -e /data/late')).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it("fails on a store's own read error, in its words", async () => {
    const dispatch = vi.fn(() =>
      Promise.reject(new Error('backend exploded')),
    ) as unknown as DispatchFn
    const executeNode = vi.fn() as unknown as ExecuteNodeFn
    const redirects = [new Redirect({ fd: 0, target: '/data/missing', kind: RedirectKind.STDIN })]
    const [, io] = await handleRedirect(
      executeNode,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
      null,
      null,
    )
    expect([io.exitCode, decode(await materialize(io.stderr))]).toEqual([
      1,
      'bash: /data/missing: backend exploded\n',
    ])
    expect(executeNode).not.toHaveBeenCalled()
  })
})

describe('handleRedirect unwritable > target', () => {
  it('is shell-attributed, not command-attributed or backend prose', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'echo x > /nodir/f')
      expect(exit).toBe(1)
      expect(out).toBe('')
      expect(err).toBe('bash: line 1: /nodir/f: No such file or directory\n')
    } finally {
      await ws.close()
    }
  })

  it('keeps the rest of the line running', async () => {
    const { ws, data } = makeIntegrationWS()
    try {
      const [exit, out, err] = await runResult(ws, 'echo x > /nodir/f; echo next')
      expect(exit).toBe(0)
      expect(out).toBe('next\n')
      expect(err).toBe('bash: line 1: /nodir/f: No such file or directory\n')
      const diagnostic = vi.fn()
      const stopLog = onLog('mirage.workspace.executor.redirect', 'debug', diagnostic)
      const originalWrite = data.write.bind(data)
      const originalPwrite = data.pwrite.bind(data)
      try {
        for (const [code, reason] of [
          ['EACCES', 'Permission denied'],
          ['ENOSPC', 'No space left on device'],
        ] as const) {
          const error = Object.assign(new Error(reason), { code })
          let failing = new Set(['/data/out', '/data/err'])
          const write = vi.spyOn(data, 'write').mockImplementation(async (path, source) => {
            const bytes = await materialize(source)
            if (bytes.byteLength > 0 && failing.has(path.virtual)) throw error
            await originalWrite(path, bytes)
          })
          const pwrite = vi
            .spyOn(data, 'pwrite')
            .mockImplementation(async (path, bytes, offset) => {
              if (bytes.byteLength > 0 && failing.has(path.virtual)) throw error
              await originalPwrite(path, bytes, offset)
            })
          try {
            for (const redirects of ['> /data/out 2>&1', '> /data/out 2> /data/err']) {
              expect(await runResult(ws, `echo hi ${redirects}; echo rc=$?; echo next`)).toEqual([
                0,
                'rc=1\nnext\n',
                '',
              ])
            }
            expect(diagnostic).toHaveBeenCalledWith(
              expect.stringContaining('redirect error reporting failed'),
            )
            diagnostic.mockClear()
            expect(await runResult(ws, 'echo hi > /data/out; echo next')).toEqual([
              0,
              'next\n',
              `bash: line 1: /data/out: ${reason}\n`,
            ])
            failing = new Set(['/data/err'])
            for (const redirects of ['> /data/out 2> /data/err', '2> /data/err > /data/out']) {
              expect(await runResult(ws, `printf '%d\\n' abc ${redirects}; echo rc=$?`)).toEqual([
                0,
                'rc=1\n',
                '',
              ])
              expect(await run(ws, 'cat /data/out')).toBe('0\n')
            }
            expect(await runResult(ws, "printf '%d\\n' abc 2> /data/err; echo rc=$?")).toEqual([
              0,
              '0\nrc=1\n',
              '',
            ])
          } finally {
            write.mockRestore()
            pwrite.mockRestore()
          }
        }
      } finally {
        stopLog()
      }
    } finally {
      await ws.close()
    }
  })

  it('short-circuits && and runs ||', async () => {
    const { ws } = makeIntegrationWS()
    try {
      const [andExit, andOut] = await runResult(ws, 'echo x > /nodir/f && echo YES')
      expect(andExit).toBe(1)
      expect(andOut).toBe('')
      const [orExit, orOut] = await runResult(ws, 'echo x > /nodir/f || echo OR')
      expect(orExit).toBe(0)
      expect(orOut).toBe('OR\n')
    } finally {
      await ws.close()
    }
  })

  it.each(['echo x >> /nodir/f', 'echo x 2> /nodir/f', '> /nodir/f'])(
    'spells %s the same way',
    async (line) => {
      const { ws } = makeIntegrationWS()
      try {
        const [exit, , err] = await runResult(ws, line)
        expect(exit).toBe(1)
        expect(err).toBe('bash: line 1: /nodir/f: No such file or directory\n')
      } finally {
        await ws.close()
      }
    },
  )

  it('stops at the first failure and skips the later target', async () => {
    // GNU: `echo x > /nodir/f > /data/out` reports /nodir/f once and
    // never creates /data/out.
    const { ws } = makeIntegrationWS()
    try {
      const [exit, , err] = await runResult(ws, 'echo x > /nodir/f > /data/out')
      expect(exit).toBe(1)
      expect(err).toBe('bash: line 1: /nodir/f: No such file or directory\n')
      expect(await runExit(ws, 'test -e /data/out')).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it.each(['>', '2>', '3>'])('keeps a target opened before the failing %s', async (redirect) => {
    // GNU: `echo y > /data/out2 > /nodir/g` already truncated
    // /data/out2, so it survives as an empty file.
    const { ws } = makeIntegrationWS()
    try {
      const [exit, , err] = await runResult(ws, `echo y > /data/out2 ${redirect} /nodir/g`)
      expect(exit).toBe(1)
      expect(err).toBe('bash: line 1: /nodir/g: No such file or directory\n')
      expect(await runExit(ws, 'test -e /data/out2')).toBe(0)
      const [, out] = await runResult(ws, 'cat /data/out2')
      expect(out).toBe('')
    } finally {
      await ws.close()
    }
  })

  it("fails on a store's own append error, in its words", async () => {
    const dispatch = vi.fn<DispatchFn>((op) => {
      if (op === 'append') return Promise.reject(new Error('backend exploded'))
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([encode('hi'), new IOResult(), new ExecutionNode()])
    const redirects = [
      new Redirect({ fd: 1, target: '/ram/out.txt', kind: RedirectKind.STDOUT, append: true }),
    ]
    const [, io] = await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect([io.exitCode, decode(await materialize(io.stderr))]).toEqual([
      1,
      'bash: /ram/out.txt: backend exploded\n',
    ])
  })

  it("fails on a store's own write error, in its words", async () => {
    const dispatch = vi.fn<DispatchFn>((op) => {
      if (op === 'write') return Promise.reject(new Error('backend exploded'))
      return Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    })
    const execute: ExecuteNodeFn = () =>
      Promise.resolve([encode('hi'), new IOResult(), new ExecutionNode()])
    const redirects = [new Redirect({ fd: 1, target: '/ram/out.txt', kind: RedirectKind.STDOUT })]
    const [, io] = await handleRedirect(
      execute,
      dispatch,
      STUB_NODE,
      redirects,
      new EvaluationContext(new SessionState({ sessionId: 'test' })),
    )
    expect([io.exitCode, decode(await materialize(io.stderr))]).toEqual([
      1,
      'bash: /ram/out.txt: backend exploded\n',
    ])
  })
})

describe('descriptor zero duplication', () => {
  it.each([
    ['echo x 1>&0', '', 'bash: line 1: echo: write error: Bad file descriptor\n', 1],
    // A self-dup never reopens a closed descriptor, transient or
    // persistent; a file redirect on it does.
    [
      'touch /data/marker 1>&- 1>&1 2>&1; echo rc=$? >&2; test -e /data/marker; echo e=$? >&2',
      '',
      'bash: line 1: 1: Bad file descriptor\nrc=1\ne=1\n',
      0,
    ],
    [
      'exec 1>&-; touch /data/marker 1>&1 2>&1; echo rc=$? >&2; test -e /data/marker; echo e=$? >&2',
      '',
      'bash: line 1: 1: Bad file descriptor\nrc=1\ne=1\n',
      0,
    ],
    [
      'touch /data/marker 1>&- 1>&1 >/data/f 2>&1; echo rc=$? >&2; test -e /data/marker; echo e=$? >&2',
      '',
      'rc=0\ne=0\n',
      0,
    ],
    ['echo x 2>&0 1>&2', '', '', 1],
    ['echo x 0>&1 1>&0', 'x\n', '', 0],
    ['echo x 1>&0 0>&1', '', 'bash: line 1: echo: write error: Bad file descriptor\n', 1],
    ['echo x 1>&0 2>&1', '', '', 1],
    // A dup from a descriptor closed earlier on the line refuses the
    // line, and the command never runs; a self-dup stays a no-op.
    [
      'touch /data/marker 0<&- 1<&0; test -e /data/marker',
      '',
      'bash: line 1: 0: Bad file descriptor\n',
      1,
    ],
    ['echo hi 1>&- 2>&1', '', 'bash: line 1: 1: Bad file descriptor\n', 1],
    ['cat 0<&- 0<&0 </data/a.txt', 'a', '', 0],
    // `>&word` on a descriptor other than 1 is bash's ambiguous redirect,
    // refused before the command runs; bare and on 1 it is the both-streams
    // file.
    [
      'touch /data/marker 3>&/data/foo; test -e /data/marker || test -e /data/foo',
      '',
      'bash: line 1: /data/foo: ambiguous redirect\n',
      1,
    ],
    [
      'echo x 2>&/data/foo; test -e /data/foo',
      '',
      'bash: line 1: /data/foo: ambiguous redirect\n',
      1,
    ],
    ['( echo out; echo err >&2 ) 1>&/data/both; cat /data/both', 'out\nerr\n', '', 0],
    // An output redirect leaves its descriptor write-only.
    ['cat 1>/data/out 0<&1; wc -c < /data/out', '0\n', 'cat: -: Bad file descriptor\n', 0],
    [
      'echo x 1>&0 2>/data/err; cat /data/err',
      'bash: line 1: echo: write error: Bad file descriptor\n',
      '',
      0,
    ],
    ['echo x 0>/data/out 1>&0; cat /data/out', 'x\n', '', 0],
    ['cat </data/a.txt 1<&0 0<&1 1>/data/out; cat /data/out', 'a', '', 0],
    // bash 5.2: stdout is open for writing only, so the read fails.
    ['cat </data/a.txt 0<&1', '', 'cat: -: Bad file descriptor\n', 1],
    // A descriptor `exec` closed for the shell refuses a dup from it too;
    // a redirect that opens it or a rebinding takes it back.
    [
      'exec 1>&-; touch /data/marker 2>&1; echo rc=$? >&2; test -e /data/marker; echo e=$? >&2',
      '',
      'bash: line 1: 1: Bad file descriptor\nrc=1\ne=1\n',
      0,
    ],
    [
      'exec 0<&-; touch /data/marker 1<&0; echo rc=$? >&2; test -e /data/marker; echo e=$? >&2',
      '',
      'bash: line 1: 0: Bad file descriptor\nrc=1\ne=1\n',
      0,
    ],
    ['exec 1>&-; true 1>&1; echo rc=$? >&2', '', 'rc=0\n', 0],
    [
      'exec 1>&-; touch /data/marker >/data/f 2>&1; echo rc=$? >&2; test -e /data/marker; echo e=$? >&2',
      '',
      'rc=0\ne=0\n',
      0,
    ],
    [
      'exec 1>&-; exec 1>&2; touch /data/marker 2>&1; echo rc=$?; test -e /data/marker; echo e=$?',
      '',
      'rc=0\ne=0\n',
      0,
    ],
    ['exec 2>&-; touch /data/marker 1>&2; test -e /data/marker; echo e=$?', 'e=1\n', '', 0],
  ])('tracks direction and order: %s', async (line, out, err, code) => {
    const { ws } = makeIntegrationWS({ 'a.txt': 'a' })
    try {
      expect(await runResult(ws, line)).toEqual([code, out, err])
    } finally {
      await ws.close()
    }
  })
})

it('opens a standard descriptor in the other direction', async () => {
  // bash accepts `exec 0>f` (fd 0 write-only: a read is EBADF) and `exec
  // 1<f` / `exec 2<f` (the stream read-only: a write fails), pinned on
  // 5.2; the file itself stays what the redirect made it.
  const { ws } = makeIntegrationWS({ input: 'original\n', source: 'readable\n' })
  try {
    const zero = await ws.shell(
      '( exec 0>/data/input; echo rc=$?; cat; echo rc=$?; read v; echo rc=$? )',
    )
    expect(zero.stdoutText).toBe('rc=0\nrc=1\nrc=1\n')
    expect(zero.stderrText).toContain('cat: -: Bad file descriptor')
    expect((await ws.shell('cat /data/input')).stdoutText).toBe('')
    const one = await ws.shell('( exec 1</data/source; echo hi; echo rc=$? >&2 )')
    expect(one.stdoutText).toBe('')
    expect(one.stderrText).toBe('bash: line 1: echo: write error: Bad file descriptor\nrc=1\n')
    const two = await ws.shell('( exec 2</data/source; echo hi >&2; echo rc=$? )')
    expect(two.stdoutText).toBe('rc=1\n')
  } finally {
    await ws.close()
  }
})

it('persists an explicit stdin file redirect', async () => {
  const { ws } = makeIntegrationWS({ input: 'readable\n' })
  try {
    await ws.shell('exec 0</data/input')
    expect((await ws.shell('read value; echo $value')).stdoutText).toBe('readable\n')
  } finally {
    await ws.close()
  }
})

describe('descriptor identities survive dups', () => {
  // bash 5.2 on debian:stable-slim with stdin from /dev/null: a stream
  // opened for reading keeps the file through a dup (`exec 1<f; exec 0<&1`)
  // and answers a transient `<&1`; fd 0 opened for writing takes a
  // transient `>&0`, appending as bash's shared offset does.
  it.each([
    ['printf x >/data/f; exec 1</data/f; exec 0<&1; cat >&2', '', 'x', 0],
    // A stream aliased onto stdin's read end reads what stdin reads, and
    // keeps the file a `exec <f` bound even after `exec 0<&-`.
    ['printf x >/data/f; exec </data/f; exec 1<&0; cat <&1 >&2; echo rc=$? >&2', '', 'xrc=0\n', 0],
    [
      'printf x >/data/f; exec </data/f; exec 1<&0; exec 0<&-; cat <&1 >&2; echo rc=$? >&2',
      '',
      'xrc=0\n',
      0,
    ],
    ['printf x >/data/f; exec </data/f; exec 2<&0; cat <&2 >&2', '', '', 1],
    ['printf x | { exec 1<&0; cat <&1 >&2; }; echo rc=$? >&2', '', 'xrc=0\n', 0],
    ['printf xy >/data/f; exec 1</data/f; exec 0<&1; exec 1>&-; cat >&2', '', 'xy', 0],
    ['printf x >/data/f; exec 1</data/f; exec 0<&1; exec 1>&2; cat', '', 'x', 0],
    ['printf x >/data/f; exec 2</data/f; exec 0<&2; cat >&2', '', '', 1],
    ['printf x >/data/f; exec 1</data/f; cat <&1 >&2; echo rc=$? >&2', '', 'xrc=0\n', 0],
    // A dup is another descriptor on the same open file: a read through
    // either moves the one offset, whatever fd 0 was bound to in between,
    // and each open starts its own.
    [
      'printf \'a\\nb\\n\' >/data/f; exec </data/f; exec 1<&0; read x; exec 0<&1; read y; echo "[$x][$y]" >&2',
      '',
      '[a][b]\n',
      0,
    ],
    [
      'printf \'a\\nb\\n\' >/data/f; exec 1</data/f; read x <&1; read y <&1; echo "[$x][$y]" >&2',
      '',
      '[a][b]\n',
      0,
    ],
    [
      'printf \'a\\nb\\n\' >/data/f; exec 1</data/f; exec 0<&1; read x; exec 1</data/f; exec 0<&1; read y; echo "[$x][$y]" >&2',
      '',
      '[a][a]\n',
      0,
    ],
    [
      'printf \'a\\nb\\n\' >/data/f; exec </data/f; exec 1<&0; exec </data/f; read x; read y; exec 0<&1; read z; echo "[$x][$y][$z]" >&2',
      '',
      '[a][b][a]\n',
      0,
    ],
    [
      "printf 'a\\n' >/data/f; exec 1</data/f; cat <&1 >&2; cat <&1 >&2; echo rc=$? >&2",
      '',
      'a\nrc=0\n',
      0,
    ],
    [
      'printf \'a\\nb\\n\' >/data/f; exec 1</data/f; ( read x <&1; echo "[$x]" >&2 ); read y <&1; echo "[$y]" >&2',
      '',
      '[a]\n[b]\n',
      0,
    ],
    [
      'printf \'a\\nb\\nc\\n\' >/data/f; exec 1</data/f; exec 0<&1; read x; read y <&1; read z; echo "[$x][$y][$z]" >&2',
      '',
      '[a][b][c]\n',
      0,
    ],
    [
      'printf \'a\\nb\\n\' >/data/f; ( exec 2</data/f; exec 1<&2; read x <&1; read y <&2; echo "[$x][$y]" >/data/o ); cat /data/o',
      '[a][b]\n',
      '',
      0,
    ],
    [
      'printf \'a\\nb\\n\' >/data/f; ( exec 1</data/f; exec 2>&1; read x <&2; read y <&1; echo "[$x][$y]" >/data/o ); cat /data/o',
      '[a][b]\n',
      '',
      0,
    ],
    [
      "printf 'a\\n' >/data/f; printf 'p\\n' | ( exec 1<&0; exec </data/f; exec 0<&1; read x; echo \"[$x]\" >&2 )",
      '',
      '[p]\n',
      0,
    ],
    [
      'printf \'a\\n\' >/data/f; exec 1</data/f; rm /data/f; read x <&1; echo "[$x]" >&2',
      '',
      '[a]\n',
      0,
    ],
    ['exec 0>/data/f; echo x >&0; echo y >&0; cat /data/f', 'x\ny\n', '', 0],
    ['exec 0>/data/f; { echo a; echo b; } >&0; cat /data/f', 'a\nb\n', '', 0],
    ['exec 0>/data/f; echo x >&0; exec 0<&-; cat /data/f', 'x\n', '', 0],
    ['exec 0>/data/f; echo x >&0; exec 1>&0; echo y; exec 1>&2; cat /data/f >&2', '', 'x\ny\n', 0],
    ['exec 0>/data/f; echo x 1>&0 2>&0; cat /data/f', 'x\n', '', 0],
    ['exec 0<&1; echo x >&0', 'x\n', '', 0],
    [
      'echo x >&0; echo rc=$?',
      'rc=1\n',
      'bash: line 1: echo: write error: Bad file descriptor\n',
      0,
    ],
  ])('%s', async (line, out, err, code) => {
    const { ws } = makeIntegrationWS()
    try {
      expect(await runResult(ws, line)).toEqual([code, out, err])
    } finally {
      await ws.close()
    }
  })
})

describe('handleRedirect trailing slash', () => {
  it('refuses a slashed target before the command runs', async () => {
    // GNU bash 5.2: open(2) with O_CREAT answers `missing/` with EISDIR
    // before looking anything up, so the line prints `missing/: Is a
    // directory`, exits 1, and the command never runs; a plain file behind
    // the slash gets the same answer and keeps its bytes.
    const { ws } = makeIntegrationWS({ reg: 'y' })
    for (const line of [
      'echo hi > /data/missing/',
      'echo hi >> /data/missing/',
      'echo hi > /data/reg/',
      'echo hi >> /data/reg/',
      'touch /data/marker > /data/missing/',
    ]) {
      const [code, , err] = await runResult(ws, line)
      const target = line.split(' ').pop() ?? ''
      expect([code, err], line).toEqual([1, `bash: line 1: ${target}: Is a directory\n`])
    }
    expect(await runExit(ws, 'test -e /data/missing')).toBe(1)
    expect(await runExit(ws, 'test -e /data/marker')).toBe(1)
    expect(await run(ws, 'cat /data/reg')).toBe('y')
  })

  it('keeps the opens before a slashed refusal', async () => {
    // bash opens left to right, so `> a > missing/` has created `a`
    // (empty) by the time the second open refuses.
    const { ws } = makeIntegrationWS()
    const [code, , err] = await runResult(ws, 'echo hi > /data/a > /data/missing/')
    expect([code, err]).toEqual([1, 'bash: line 1: /data/missing/: Is a directory\n'])
    expect(await runExit(ws, 'test -f /data/a')).toBe(0)
    expect(await run(ws, 'cat /data/a')).toBe('')
  })

  it('reports an earlier failed open ahead of a later refusal', async () => {
    // bash stops at the first open it cannot perform, so a redirect under
    // an absent parent is reported ahead of a slashed or noclobbered
    // target written after it, and nothing is created.
    const { ws } = makeIntegrationWS({ reg: 'y' })
    for (const line of [
      'echo hi > /data/nodir/f > /data/missing/',
      'set -C; echo hi > /data/nodir/f > /data/reg',
    ]) {
      const [code, , err] = await runResult(ws, line)
      expect([code, err], line).toEqual([
        1,
        'bash: line 1: /data/nodir/f: No such file or directory\n',
      ])
    }
    expect(await runExit(ws, 'test -e /data/nodir')).toBe(1)
    expect(await runExit(ws, 'test -e /data/missing')).toBe(1)
    expect(await run(ws, 'cat /data/reg')).toBe('y')
  })
})

describe('stdin from a character device end-to-end', () => {
  it('leaves rg the cwd, while an empty file is still stdin', async () => {
    // ripgrep 14.1.1 searches stdin only when a file, FIFO or socket is
    // attached: /dev/null is neither, so rg searches the cwd.
    const { ws } = makeIntegrationWS()
    try {
      await ws.shell("printf 'hit\\n' > /data/x.txt && printf '' > /data/e")
      expect(await run(ws, 'cd /data && rg hit < /dev/null')).toBe('x.txt:hit\n')
      expect(await runResult(ws, 'cd /data && rg hit < /data/e')).toEqual([1, '', ''])
      expect(await run(ws, 'cat < /dev/null')).toBe('')
    } finally {
      await ws.close()
    }
  })
})

class FailingVFS extends RAMVFS {
  closed = false

  constructor() {
    super()
    this.store.files.set('/bad', new TextEncoder().encode('firstrest'))
  }
  override async *read(path: PathSpec): AsyncGenerator<Uint8Array> {
    try {
      yield await Promise.resolve(new TextEncoder().encode('first'))
      throw Object.assign(new Error(path.virtual), { code: 'EACCES', virtualPath: path.virtual })
    } finally {
      this.closed = true
    }
  }
}

it('closes an input rebound by exec when restoring a redirect', async () => {
  const files = new FailingVFS()
  const ws = new Workspace({ '/data': files }, { mode: MountMode.WRITE })
  try {
    expect((await ws.shell('{ exec 1</data/bad; } >/data/out')).exitCode).toBe(0)
    expect(files.closed).toBe(true)
  } finally {
    await ws.close()
  }
})

it('fails only the redirect when a file read fails midway', async () => {
  const ws = new Workspace({ '/data': new FailingVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell('cat < /data/bad; echo after:$?')
    expect([io.exitCode, io.stdoutText]).toEqual([0, 'firstafter:1\n'])
    expect(io.stderrText).toContain('Permission denied')
  } finally {
    await ws.close()
  }
})

/**
 * A store whose uploads fail with its own error, no fs code: a Drive 503 or
 * an S3 client's error on commit.
 */
class RejectingVFS extends RAMVFS {
  constructor(
    private readonly error: Error,
    private readonly emptyOk = false,
    private readonly reads = false,
    private readonly stats = false,
  ) {
    super()
    this.store.files.set('/r.txt', encode('old\n'))
  }
  override stat(path: PathSpec): Promise<FileStat> {
    if (this.stats) return Promise.reject(this.error)
    return super.stat(path)
  }
  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (this.reads) return Promise.reject(this.error)
    return super.read(path, handed, offset, size)
  }
  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    const whole = await materialize(data)
    if (this.emptyOk && whole.byteLength === 0) return super.write(path, whole)
    throw this.error
  }
  override async append(path: PathSpec, data: ByteSource): Promise<void> {
    const whole = await materialize(data)
    if (this.emptyOk && whole.byteLength === 0) return super.append(path, whole)
    throw this.error
  }
  override pwrite(): Promise<void> {
    return Promise.reject(this.error)
  }
}

function rejecting(vfs: RejectingVFS): Workspace {
  const src = new RAMVFS()
  src.store.files.set('/s', encode('src\n'))
  return new Workspace({ '/data': vfs, '/src': src }, { mode: MountMode.WRITE })
}

describe('a redirect the store refuses', () => {
  // bash 5.2 in debian:stable-slim: a target it cannot open fails the
  // command that owns it with status 1, before any later `2>` of that
  // command applies, and the list goes on.
  const refused = 'bash: line 1: /data/r.txt: upload refused: 503\n'
  it.each([
    ['echo once > /data/r.txt 2>/dev/null; echo "s=$?"', 's=1\n', refused],
    ['echo once 2>/dev/null > /data/r.txt; echo "s=$?"', 's=1\n', ''],
    ['echo once > /data/r.txt; echo "s=$?"', 's=1\n', refused],
    ['cat /src/s > /data/r.txt; echo "s=$?"', 's=1\n', refused],
    ['echo once >> /data/r.txt || echo ran', 'ran\n', refused],
    ['exec 3> /data/r.txt; echo "s=$?"', 's=1\n', refused],
  ])('fails only its command: %s', async (line, stdout, stderr) => {
    const ws = rejecting(new RejectingVFS(new Error('upload refused: 503')))
    try {
      const io = await ws.shell(line)
      expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([0, stdout, stderr])
    } finally {
      await ws.close()
    }
  })

  it.each(['cat /src/s > /data/r.txt', 'cat /src/s >> /data/r.txt'])(
    'fails only its command past the open: %s',
    async (line) => {
      const ws = rejecting(new RejectingVFS(new Error('upload refused: 503'), true))
      try {
        const io = await ws.shell(`${line}; echo "s=$?"`)
        expect([io.stdoutText, io.stderrText]).toEqual(['s=1\n', refused])
      } finally {
        await ws.close()
      }
    },
  )

  it.each(['<', '<>'])('fails only its command on a refused read: %s', async (op) => {
    const ws = rejecting(new RejectingVFS(new Error('download refused: 503'), false, true))
    try {
      const io = await ws.shell(`cat ${op} /data/r.txt; echo "s=$?"`)
      expect([io.stdoutText, io.stderrText]).toEqual([
        's=1\n',
        'bash: line 1: /data/r.txt: download refused: 503\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('fails only its command when the noclobber probe is refused', async () => {
    // bash 5.2: `set -C; echo x > f` refuses an existing f on the command
    // alone, with status 1, and the list goes on.
    const ws = rejecting(new RejectingVFS(new Error('stat refused: 503'), false, false, true))
    try {
      const io = await ws.shell('set -C; echo x > /data/r.txt; echo "s=$?"')
      expect([io.stdoutText, io.stderrText]).toEqual([
        's=1\n',
        'bash: line 1: /data/r.txt: stat refused: 503\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('goes on when exec cannot write its own diagnostic', async () => {
    // bash 5.2 writes the diagnostic of `exec 2>e 3>bad` into e, then goes
    // on with the line; a store refusing that write loses only it.
    const ws = new Workspace(
      {
        '/data': new RejectingVFS(new Error('upload refused: 503'), true),
        '/bad': new RejectingVFS(new Error('upload refused: 503')),
      },
      { mode: MountMode.WRITE },
    )
    const debug = vi.fn()
    const stopLog = onLog('mirage.workspace.executor.builtins.exec.exec', 'debug', debug)
    const printed = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const io = await ws.shell('exec 2>/data/e 3>/bad/r.txt; echo after')
      expect([io.exitCode, io.stdoutText]).toEqual([0, 'after\n'])
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('exec write failed for /data/e'))
      expect(printed).not.toHaveBeenCalledWith(expect.stringContaining('exec write failed'))
      expect(error).not.toHaveBeenCalled()
    } finally {
      stopLog()
      printed.mockRestore()
      error.mockRestore()
      await ws.close()
    }
  })

  it.each([
    'echo once > /data/r.txt; echo after',
    'echo once > /data/r.txt 2>/dev/null; echo after',
    'exec 3> /data/r.txt; echo after',
  ])('still ends the line on a timeout: %s', async (line) => {
    const ws = rejecting(new RejectingVFS(new CommandTimeoutError('write', 1)))
    try {
      const io = await ws.shell(line)
      expect([io.exitCode, io.stdoutText]).toEqual([124, ''])
    } finally {
      await ws.close()
    }
  })
})

const refuseDispatch: DispatchFn = () => Promise.reject(new Error('unexpected dispatch'))

it('preserves the timeout when output recovery fails', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  const captured: ByteSpool[] = []
  const emit = vi
    .spyOn(PipeRecorder.prototype, 'emit')
    .mockRejectedValue(new CommandTimeoutError('line', 0.2))
  const read = vi.spyOn(ByteSpool.prototype, 'read').mockImplementation(function (this: ByteSpool) {
    captured.push(this)
    return Promise.reject(Object.assign(new Error('spool lost a write'), { code: 'EIO' }))
  })
  try {
    const io = await ws.shell('echo once > /data/r.txt; echo after')
    expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([
      124,
      '',
      'line: timed out after 0.2s\n',
    ])
    expect(captured.length).toBeGreaterThan(0)
    expect(captured.every((spool) => spool.closed)).toBe(true)
  } finally {
    emit.mockRestore()
    read.mockRestore()
    await ws.close()
  }
})

describe('JobRoute.release', () => {
  it('lands a job write still under way when the route releases', async () => {
    const landed: string[] = []
    const stdout = new FileDescription(PathSpec.fromStrPath('/f'))
    stdout.emit = async (data) => {
      await Promise.resolve()
      landed.push(new TextDecoder().decode(data))
    }
    const recorder = new Recorder()
    const route = new JobRoute(
      recorder,
      new Map([[1, stdout]]),
      new JobConsole(),
      refuseDispatch,
      new SessionState({ sessionId: 's' }),
    )
    route.record(recorder)
    const writing = route.emit(Channel.STDOUT, new TextEncoder().encode('job\n'))
    await route.release()
    await writing
    expect(landed).toEqual(['job\n'])
  })
})

describe('a job writing while its redirect commits', () => {
  it.each(['echo second', 'echo second >&3'])('lands after the commit: %s', async (job) => {
    const data = new RAMVFS()
    const write = data.write.bind(data)
    vi.spyOn(data, 'write').mockImplementation(async (path, source) => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      await write(path, source)
    })
    const ws = new Workspace({ '/': data }, { mode: MountMode.WRITE })
    try {
      await ws.shell(`{ echo first; (sleep .05; ${job}) & } > /f 3>&1; wait`)
      expect((await ws.shell('cat /f')).stdoutText).toBe('first\nsecond\n')
    } finally {
      await ws.close()
    }
  })
})

// Each live channel fails on its own: a stdout file that refuses its upload
// leaves the stderr streaming into a healthy file untouched, and the first
// failure is the one reported.
describe('a live redirect channel', () => {
  it('keeps streaming when the other channel fails', async () => {
    const bad = new FileDescription(PathSpec.fromStrPath('/bad'))
    const good = new FileDescription(PathSpec.fromStrPath('/good'))
    const landed = new Map<string, string>()
    const dispatch = (async (_op: string, scope: PathSpec, args: unknown[]) => {
      if (scope.virtual === '/bad') throw new Error('upload refused')
      landed.set(scope.virtual, new TextDecoder().decode(await materialize(args[0] as ByteSource)))
      return [null, new IOResult()]
    }) as unknown as DispatchFn
    const session = new SessionState({ sessionId: 't' })
    const recorder = new PipeRecorder(dispatch, session, new Map(), new Map(), null, false)
    recorder.streamTo(bad)
    recorder.streamTo(good, Channel.STDERR)
    await recorder.emit(Channel.STDOUT, encode('out\n'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await recorder.emit(Channel.STDOUT, encode('more\n'))
    await recorder.emit(Channel.STDERR, encode('err\n'))
    await recorder.finishWriter()
    expect(Object.fromEntries(landed)).toEqual({ '/good': 'err\n' })
    expect(recorder.files.failure?.[0]).toBe(bad)
    expect(String(recorder.files.failure?.[1])).toContain('upload refused')
  })
})

describe('a first write across workspaces', () => {
  it('streams while another workspace streams the same path', async () => {
    let entered = (): void => undefined
    const started = new Promise<void>((resolve) => (entered = resolve))
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    class Held extends RAMVFS {
      override async write(
        path: PathSpec,
        data: ByteSource,
        signal?: AbortSignal,
        handed?: Handed,
        atomic = false,
      ): Promise<void> {
        if (!(data instanceof Uint8Array && data.byteLength === 0)) {
          entered()
          await released
        }
        await super.write(path, data, signal, handed, atomic)
      }
    }
    const plain = new RAMVFS()
    vi.spyOn(plain, 'pwrite').mockRejectedValue(new Error('windowed'))
    const first = new Workspace({ '/data': new Held() }, { mode: MountMode.WRITE })
    const second = new Workspace({ '/data': plain }, { mode: MountMode.WRITE })
    const held = first.shell('seq 1 3 > /data/out')
    try {
      await started
      const io = await second.shell('seq 1 3 > /data/out; cat /data/out')
      expect([io.exitCode, io.stdoutText]).toEqual([0, '1\n2\n3\n'])
    } finally {
      release()
      await held
      await first.close()
      await second.close()
    }
  })

  it('takes the windows while a workspace sharing its store streams', async () => {
    let entered = (): void => undefined
    const started = new Promise<void>((resolve) => (entered = resolve))
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    let holding = false
    class Held extends RAMVFS {
      override async write(
        path: PathSpec,
        data: ByteSource,
        signal?: AbortSignal,
        handed?: Handed,
        atomic = false,
      ): Promise<void> {
        if (!holding && !(data instanceof Uint8Array && data.byteLength === 0)) {
          holding = true
          entered()
          await released
        }
        await super.write(path, data, signal, handed, atomic)
      }
    }
    const shared = new Held()
    const first = new Workspace({ '/data': shared }, { mode: MountMode.WRITE })
    const second = new Workspace({ '/data': shared }, { mode: MountMode.WRITE })
    const held = first.shell('seq 1 5 > /data/out')
    try {
      await started
      const io = await second.shell('seq 7 8 > /data/out; cat /data/out')
      expect([io.exitCode, io.stdoutText]).toEqual([0, '7\n8\n'])
    } finally {
      release()
      await held
      await first.close()
      await second.close()
    }
  })
})

describe('a redirected compound', () => {
  it.each<[string, string]>([
    ['{ echo d; sleep 30\n} 2>&1', 'stdout'],
    ['( echo d; sleep 30 ) 2>/dev/null', 'stdout'],
    ['for i in 1; do echo d; sleep 30; done 2>&1', 'stdout'],
    ['while true; do echo d; sleep 30; done 2>&1', 'stdout'],
    ['if true; then echo d; sleep 30; fi 2>&1', 'stdout'],
    ['f() { echo d; sleep 30; }; f 2>&1', 'stdout'],
    ['{ echo d >&3; sleep 30; } 3>&1', 'stdout'],
    ['true && { echo d; sleep 30; } 2>&1', 'stdout'],
    ['echo x | { echo d; sleep 30; } 2>&1', 'stdout'],
    ['{ echo d >&2; sleep 30; } >/dev/null', 'stderr'],
    ['{ { echo d; sleep 30; } >&3; } 3>&1 2>&1', 'stdout'],
  ])('streams what it prints: %j', async (line, stream) => {
    const ws = new Workspace({})
    try {
      const execution = await ws.shell(line, { stream: true })
      try {
        const first = await Promise.race([
          execution.events[Symbol.asyncIterator]().next(),
          new Promise<never>((_, reject) =>
            setTimeout(() => {
              reject(new Error('no output yet'))
            }, 5000),
          ),
        ])
        if (first.done === true) throw new Error('no output')
        const event = first.value
        expect([event.stream, new TextDecoder().decode(event.data)]).toEqual([stream, 'd\n'])
      } finally {
        await execution.close()
      }
    } finally {
      await ws.close()
    }
  })
})

// Under `trap '' PIPE` a builtin's write into a pipe whose reader has gone
// fails with 1 and the shell goes on, its own redirects or not; the write
// error goes to its own stderr, lost when that is the closed pipe (bash
// 5.2.37 on debian:stable-slim). Mirrors Python's
// test_an_ignored_pipe_fails_a_redirected_builtins_write.
describe('an ignored PIPE', () => {
  it.each([
    'echo more 2>/dev/null',
    "printf 'more\\n' 2>/dev/null",
    'echo more 2>&1',
    'f 2>/dev/null',
    '{ echo more; } 2>/dev/null',
    '{ echo more; } 2>&1',
  ])('fails a redirected builtin write: %s', async (write) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      const io = await ws.shell(
        `(trap '' PIPE; f() { echo more; }; echo bye; while :; do ${write}` +
          ' || { echo "st=$?" >&3; break; }; done)' +
          ' 3>&2 | head -c1 >/dev/null; echo "${PIPESTATUS[*]}"',
      )
      expect([io.stdoutText, io.stderrText]).toEqual(['0 0\n', 'st=1\n'])
    } finally {
      await ws.close()
    }
  })
})

// Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_redirect.py.
it.each([
  [
    [
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
    ],
    'mkdir d; echo a > d/g; echo rc=$?',
    'rc=1\n',
    'bash: line 1: d/g: Permission denied\n',
    0,
  ],
  [
    [
      ['append', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
    ],
    'mkdir d; echo a >> d/g; echo rc=$?',
    'rc=1\n',
    'bash: line 1: d/g: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tee g < f; echo rc=$?",
    'rc=1\n',
    'bash: line 1: f: Permission denied\n',
    0,
  ],
  [
    [
      ['append', '/g', 'EACCES'],
      ['write', '/g', 'EACCES'],
    ],
    'printf a > h; mv h g; echo b >> g; echo rc=$?; cat g',
    'rc=1\na',
    'bash: line 1: g: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; tr a b < f; echo rc=$?",
    'rc=1\n',
    'bash: line 1: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; while read l; do echo $l; done < f; echo rc=$?",
    'rc=1\n',
    'bash: line 1: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; cat < f; echo rc=$?",
    'rc=1\n',
    'bash: line 1: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; echo $(cat f); echo rc=$?",
    '\nrc=0\n',
    'cat: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; mapfile -t a < f; echo rc=$?",
    'rc=1\n',
    'bash: line 1: f: Permission denied\n',
    0,
  ],
  [
    [['unlink', '/f', 'EACCES']],
    'printf abc > f; { rm f; printf def >> f; stat -c %s -; } < f',
    '6\n',
    "rm: cannot remove 'f': Permission denied\n",
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

// Outputs from bash 5.2 and GNU coreutils 9.7 (debian:stable-slim): a
// descriptor holds the file it opened, whatever the line does to the name
// after. Mirrors test_an_input_keeps_the_file_its_redirect_opened.
it.each([
  [
    'printf abc > f; { mv f saved; mkdir f; stat -c %F -; test -f /dev/stdin; echo rc=$?; cat; } < f',
    'regular file\nrc=0\nabc',
  ],
  ["printf abc > f; { rm f; stat -c '%F %s' -; wc -c; } < f", 'regular file 3\n3\n'],
  [
    "printf abc > f; { mv f g; printf xyzw > f; stat -c '%F %s' -; wc -c; } < f",
    'regular file 3\n3\n',
  ],
  [
    'mkdir d; { rmdir d; printf abc > d; stat -c %F -; test -d /dev/stdin; echo rc=$?; } < d',
    'directory\nrc=0\n',
  ],
  [
    '{ printf abc > n; stat -c %F -; test -c /dev/stdin; echo rc=$?; } < /dev/null',
    'character special file\nrc=0\n',
  ],
  [
    "printf abc > f; { mv f saved; printf def >> saved; stat -c '%F %s' -; } < f",
    'regular file 6\n',
  ],
  ['printf abc > f; { chmod 600 f; mv f g; chmod 640 g; stat -c %a -; } < f', '640\n'],
  [
    "mkdir d; printf abc > d/f; { mv d e; printf def >> e/f; stat -c '%F %s' -; } < d/f",
    'regular file 6\n',
  ],
  ["printf abc > f; printf xyzw > g; { mv g f; stat -c '%F %s' -; } < f", 'regular file 3\n'],
  ['printf abc > f; printf xyzw > g; { mv g f; stat -c %s -; } < g', '4\n'],
  ["printf abc > f; { rm f; printf longer > f; chmod 600 f; stat -c '%s %a' -; } < f", '3 644\n'],
  ["mkdir d; printf abc > d/f; { rm -r d; stat -c '%F %s' -; } < d/f", 'regular file 3\n'],
  ['mkdir d; { mv d e; stat -c %F -; rmdir e; stat -c %F -; } < d', 'directory\ndirectory\n'],
  ['printf abc > f; ln -s f l; { mv f g; printf de >> g; stat -c %s -; } < l', '5\n'],
  ['printf abc > f; { printf def >> f; rm f; stat -c %s -; } <> f', '6\n'],
  [
    "printf abc > f; touch other; { rm other; printf def >> f; touch -d '2001-02-03 04:05:06' f; chmod 604 f; TZ=UTC stat -c '%s %a %y' -; } < f",
    '6 604 2001-02-03 04:05:06.000000000 +0000\n',
  ],
])('%s keeps the file its redirect opened', async (line, stdout) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, '', 0])
  } finally {
    await ws.close()
  }
})

// A redirect moves the shell's own fd 0 and puts it back after, so an
// `exec <` under it ends with it. Outputs from bash 5.2.
it.each([
  ['echo hi | { { exec < f; } < g; cat; }', 'hi\n'],
  ['echo hi | { h() { exec < f; }; h < g; cat; }', 'hi\n'],
  ['echo hi | { trap cat ERR; { exec < f; } < g; false; }', 'hi\n'],
  ['echo hi | { { exec < f; cat; } <<< here; cat; }', 'file\nhi\n'],
  ['exec < f; { exec < g; } < g; cat', 'file\n'],
  ['exec < f; { exec <&-; } < g; cat', 'file\n'],
  ['echo hi | { { exec <&-; } < g; cat; }', 'hi\n'],
  ['exec < f; { exec 0<&1; } < g; cat', 'file\n'],
  ['exec < f; { x=$(cat); echo "[$x]"; } < g; x=$(cat); echo "[$x]"', '[gee]\n[file]\n'],
  ['exec <&-; { cat; } < g; cat 2> /dev/null; echo $?', 'gee\n1\n'],
  // A descriptor copied onto itself is no redirect; one named by its path is.
  ['exec < f; { exec < g; } 0<&0; cat', 'gee\n'],
  ['exec < f; { exec < g; } 0<&0-; cat', 'gee\n'],
  ['exec 5> o; { echo x >&5; } 5>&5-; echo y >&5; cat o', 'x\ny\n'],
  ['echo hi | { { exec < g; } <&0; cat; }', 'gee\n'],
  ['{ exec > o; } 1>&1; echo x; cat o >&2', ''],
  ['exec < f; { exec < g; } < /dev/stdin; cat', 'file\n'],
  ['echo hi | { { exec < g; } < /dev/stdin; cat; }', 'hi\n'],
  ['exec < f; { exec <&-; } < /dev/stdin; cat', 'file\n'],
])('ends an exec with the redirect of stdin around it: %s', async (line, stdout) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data; echo file > f; echo gee > g')
    expect((await ws.shell(line)).stdoutText).toBe(stdout)
  } finally {
    await ws.close()
  }
})

// A shell forked for one redirected command never puts the redirects back, so
// its EXIT action writes, reads and ends under them. One around the command
// puts them back first. Pinned on bash 5.2.
it.each<[string, string]>([
  ["{ trap 'echo bye' EXIT; echo a; } >f | cat; cat f", 'a\nbye\n'],
  ["{ trap 'echo bye' EXIT; exit 3; } >f | cat; cat f", 'bye\n'],
  [
    "{ set -e; trap 'echo bye' EXIT; echo a; false; } >f | cat; echo ${PIPESTATUS[0]}; cat f",
    '1\na\nbye\n',
  ],
  [
    "g() { { trap 'echo bye' EXIT; return 3; } >f | cat; echo ${PIPESTATUS[0]}; }; g; cat f",
    '3\nbye\n',
  ],
  ["{ trap 'exit 4' EXIT; } >f | cat; echo ${PIPESTATUS[0]}", '4\n'],
  ["{ trap 'exit 4' EXIT; exit 3; } >f | cat; echo ${PIPESTATUS[0]}", '4\n'],
  ["printf '1\n2\n' | { trap cat EXIT; read x; } >f | cat; cat f", '2\n'],
  ['{ trap cat EXIT; } <<< in | cat', 'in\n'],
  ["trap 'echo bye' EXIT >f | cat; cat f", 'bye\n'],
  ["f() { trap 'echo bye' EXIT; }; f >f | cat; cat f", 'bye\n'],
  ["{ trap 'echo bye >&3' EXIT; } 3>f | cat; cat f", 'bye\n'],
  ["{ trap 'echo bye' EXIT; } >f & wait; cat f", 'bye\n'],
  ["{ { trap 'echo bye' EXIT; } >f; } | cat; cat f", 'bye\n'],
  ["( { trap 'echo bye' EXIT; } >f ); cat f", 'bye\n'],
])('an EXIT action keeps the redirects its shell was forked with: %s', async (line, out) => {
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS(), line),
  )
  expect(outcome[0]?.slice(0, 2)).toEqual([out, ''])
})

const FULL = 'bash: line 1: f: Disk quota exceeded\n'
const SHUT = ': write error: Bad file descriptor\n'

// A write of the command's that failed is told of, and fails the command,
// before its EXIT action runs; one of the action's own leaves the status,
// unless `set -e` held as it was made.
// Pinned on bash 5.2, `>/dev/full` for the store that refuses the bytes.
it.each<[string, string, string]>([
  ["{ trap 'echo s$? >&2' EXIT; echo hi; } >f", '1 0', `${FULL}s1\n`],
  ["{ trap 'exit 5' EXIT; echo hi; } >f", '5 0', FULL],
  ["{ set -e; trap 'echo s$? >&2' EXIT; echo hi; false; } >f", '1 0', `${FULL}s1\n`],
  ["{ trap 'echo bye' EXIT; } >f", '0 0', FULL],
  ["{ trap 'echo bye' EXIT; echo hi; } >f", '1 0', FULL + FULL],
  ["{ set -e; trap 'echo bye; exit 6' EXIT; } >f", '1 0', FULL],
  ["{ set -e; trap 'echo bye; set +e; exit 6' EXIT; } >f", '1 0', FULL],
  ["{ trap 'echo bye; set -e; exit 6' EXIT; } >f", '6 0', FULL],
  ["{ set -e; trap '! echo bye; exit 6' EXIT; } >f", '6 0', FULL],
  ["{ set -e; trap 'echo a; stat f >/dev/null; set +e; echo bye; exit 6' EXIT; } >f", '6 0', FULL],
  ["{ trap 'echo s$? >&2; exit 6' EXIT; exec 2>&1; } >f", '6 0', ''],
  ["{ trap 'echo s$? >&2' EXIT; echo hi; } 2>&1 >f", `${FULL}s1\n1 0`, ''],
  ["{ set -e; trap 'echo bye; exit 6' EXIT; echo hi; false; } >f 2>&1", '1 0', ''],
  ["{ set -e; trap 'echo bye' EXIT; kill $BASHPID; sleep 1; } >f", '143 0', FULL],
  ['{ exec printf hey; } >f', '1 0', FULL],
  ["f() { trap 'echo s$? >&2' EXIT; echo hi; }; f >f", '1 0', `${FULL}s1\n`],
  ["{ trap 'echo s$? >&2' EXIT; echo hi; } >&-", '1 0', `{${SHUT}s1\n`],
  ["{ trap 'exit 5' EXIT; echo hi; } >&-", '5 0', `{${SHUT}`],
  ["{ trap 'echo bye' EXIT; } >&-", '0 0', `{${SHUT}`],
  ["{ set -e; trap 'echo bye; set +e; exit 6' EXIT; } >&-", '1 0', `{${SHUT}`],
  ["{ trap 'echo bye; set -e; exit 6' EXIT; } >&-", '6 0', `{${SHUT}`],
  ['{ exec echo hi; } >&-', '1 0', `echo${SHUT}`],
])("an EXIT action finds how its command's writes ended: %s", async (line, out, err) => {
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS({ capacity: 2 }), `${line} | cat; echo "\${PIPESTATUS[*]}"`),
  )
  expect(outcome[0]?.slice(0, 2)).toEqual([`${out}\n`, err])
})

// The failure is told to a pipe nobody reads, so SIGPIPE ends the shell, once
// its action ran; one that ignores PIPE goes on (bash 5.2).
it.each<[string, string, string]>([
  ['', '>f', 's1\n141\n'],
  ['', '>&-', 's1\n141\n'],
  ["trap '' PIPE; ", '>f', 's1\n5\n'],
  ["trap '' PIPE; ", '>&-', 's1\n5\n'],
])(
  "an EXIT action runs when its command's failure meets a closed pipe: %s%s",
  async (shell, closed, said) => {
    const line =
      `${shell}{ { trap 'echo s$? >o; exit 5' EXIT; sleep 1; echo too much; } ${closed} | cat; ` +
      'echo ${PIPESTATUS[0]} >>o; } 2>&1 | true; cat o'
    const { outcome } = await simulate(
      1,
      shellLines(() => new RAMVFS({ capacity: 8 }), line),
    )
    expect(outcome[0]?.slice(0, 2)).toEqual([said, ''])
  },
)

it('a closed stdout keeps nothing written to it', async () => {
  const session = new SessionState({ sessionId: 't' })
  const dispatch = vi.fn() as unknown as DispatchFn
  const recorder = new PipeRecorder(dispatch, session, new Map(), new Map(), null, true)
  recorder.shut = true
  await recorder.emit(Channel.STDOUT, new Uint8Array())
  expect(recorder.unwritten).toBe(false)
  await recorder.emit(Channel.STDOUT, encode('lost'))
  await recorder.emit(Channel.STDERR, encode('kept'))
  expect(recorder.unwritten).toBe(true)
  expect(await recorder.take()).toEqual([[Channel.STDERR, encode('kept')]])
})

// The message of its action's write meets a pipe nobody reads (bash 5.2).
it('a job that dies telling of a failed write ends by the signal', async () => {
  const job = "{ trap 'echo bye; exit 5' EXIT; sleep 1; }"
  const line = `{ ${job} >&- & sleep 2; jobs >o; } 2>&1 | true; cat o`
  const { outcome } = await simulate(
    1,
    shellLines(() => new RAMVFS(), line),
  )
  expect(outcome[0]?.[0]).toBe(`[1]+  Broken pipe             ${job} 1>&-\n`)
})

/** Takes eight bytes in a file and refuses the rest, as a disk that is filling up. */
class Filling extends RAMVFS {
  override async write(
    path: PathSpec,
    data: ByteSource,
    signal?: AbortSignal,
    handed?: Handed,
    atomic = false,
  ): Promise<void> {
    const body = await materialize(data)
    await super.write(path, body.slice(0, 8), signal, handed, atomic)
    this.refuse(body)
  }

  override async append(path: PathSpec, data: ByteSource): Promise<void> {
    const body = await materialize(data)
    await super.append(path, body.slice(0, 8))
    this.refuse(body)
  }

  private refuse(body: Uint8Array): void {
    if (body.byteLength > 8)
      throw Object.assign(new Error('No space left on device'), { code: 'ENOSPC' })
  }
}

// One commit takes both writes, and the store stops inside the second or the
// first; a job's write ends no shell but its own. Pinned on bash 5.2, `ulimit
// -f` for the disk.
it.each<[string, string, string]>([
  ['>f', "trap 'echo a; set +e; echo too much; exit 6' EXIT", '6 0'],
  ['>f', "trap 'echo too much; set +e; echo a; exit 6' EXIT", '1 0'],
  ['>>f', "trap 'echo too much; set +e; echo a; exit 0' EXIT", '1 0'],
  [
    '>f',
    "trap 'false; echo cleaned >&2; exit 6' EXIT; echo a; set +e; echo too much",
    'cleaned\n6 0',
  ],
  [
    '>>f',
    "trap 'false; echo cleaned >&2; exit 6' EXIT; echo too much & wait; set +e",
    'cleaned\n6 0',
  ],
])('set -e acts on the writes the store did not take: %s %s', async (operator, body, said) => {
  const line =
    `echo 1234567 >f; { set -e; ${body}; } 2>&1 ${operator} | cat; ` + 'echo "${PIPESTATUS[*]}"'
  const { outcome } = await simulate(
    1,
    shellLines(() => new Filling(), line),
  )
  expect(outcome[0]?.[0]).toBe(`bash: line 1: f: No space left on device\n${said}\n`)
})

/** Takes a write whole and fails all the same, as a service whose answer is lost. */
class Unanswered extends RAMVFS {
  override async write(
    path: PathSpec,
    data: ByteSource,
    signal?: AbortSignal,
    handed?: Handed,
    atomic = false,
  ): Promise<void> {
    const body = await materialize(data)
    await super.write(path, body, signal, handed, atomic)
    if (body.byteLength > 0) throw Object.assign(new Error('Input/output error'), { code: 'EIO' })
  }
}

it('set -e acts on a write whose answer was lost', async () => {
  const line = "{ set -e; trap 'echo a; exit 0' EXIT; } 2>&1 >f | cat; " + 'echo "${PIPESTATUS[*]}"'
  const { outcome } = await simulate(
    1,
    shellLines(() => new Unanswered(), line),
  )
  expect(outcome[0]?.[0]).toBe('bash: line 1: f: Input/output error\n1 0\n')
})
