import { expect, it } from 'vitest'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MountMode, type PathSpec } from '../../types.ts'
import { Channel, JobConsole } from '../../shell/console/index.ts'
import { Workspace } from '../workspace/workspace.ts'
import { inRequest } from '../../io/web/request.ts'

function barrier(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((ready) => {
    resolve = ready
  })
  return { promise, resolve }
}

class BarrierVFS extends RAMVFS {
  readonly release = barrier()
  readonly started = barrier()
  readonly closed = barrier()
  constructor() {
    super()
    this.store.files.set('/source', new TextEncoder().encode('firstlast'))
  }
  override async *read(_path: PathSpec): AsyncGenerator<Uint8Array> {
    try {
      this.started.resolve()
      yield new TextEncoder().encode('first')
      await this.release.promise
      yield new TextEncoder().encode('last')
    } finally {
      this.closed.resolve()
    }
  }
}
class FirstByte extends JobConsole {
  readonly first = barrier()
  out = ''
  err = ''
  override emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (channel === Channel.STDOUT) {
      this.out += new TextDecoder().decode(data)
      if (data.byteLength > 0) this.first.resolve()
    } else this.err += new TextDecoder().decode(data)
    return Promise.resolve()
  }
}
async function assertReleased(ws: Workspace): Promise<void> {
  expect((await ws.shell('echo /dev/fd/*')).stdoutText).toBe('/dev/fd/*\n')
}
function workspace(data = new RAMVFS()): Workspace {
  return new Workspace({ '/data': data }, { mode: MountMode.WRITE })
}
it.each(['cat <(cat /data/source)', 'cat < <(cat /data/source)', 'cat /data/source > >(cat)'])(
  'delivers the first byte before producer completion: %s',
  async (command) => {
    const data = new BarrierVFS()
    const sink = new FirstByte()
    const ws = workspace(data)
    let settled = false
    const running = ws.shell(command, { sink }).finally(() => {
      settled = true
    })
    try {
      await sink.first.promise
      expect(sink.out).toBe('first')
      expect(settled).toBe(false)
      data.release.resolve()
      const io = await running
      expect(io.exitCode).toBe(0)
      expect([sink.out, sink.err]).toEqual(['firstlast', ''])
      await assertReleased(ws)
    } finally {
      data.release.resolve()
      await running
      await ws.close()
    }
  },
)
it.each(['head -c 1 <(cat /data/source)', 'head -c 1 < <(cat /data/source)'])(
  'releases an early reader even while the producer ignores cancellation: %s',
  async (command) => {
    const data = new BarrierVFS()
    const ws = workspace(data)
    try {
      const io = await ws.shell(command)
      expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([0, 'f', ''])
      await assertReleased(ws)
      data.release.resolve()
      await data.closed.promise
    } finally {
      data.release.resolve()
      await ws.close()
    }
  },
)
it.each(['cat <(cat /data/source)', 'cat /data/source > >(cat)'])(
  'cancels children and releases descriptors: %s',
  async (command) => {
    const data = new BarrierVFS()
    const ws = workspace(data)
    const abort = new AbortController()
    const running = ws.shell(command, { signal: abort.signal })
    const rejection = expect(running).rejects.toMatchObject({ name: 'AbortError' })
    try {
      await data.started.promise
      abort.abort()
      data.release.resolve()
      await rejection
      await data.closed.promise
      await assertReleased(ws)
    } finally {
      data.release.resolve()
      await ws.close()
    }
  },
)
it.each([
  ['head -c 1 <(head -c 200000 /dev/zero)', [0, '\0', '']],
  ['cat <(cat <(echo nested))', [0, 'nested\n', '']],
  [': <(cat /dev/zero); echo after', [0, 'after\n', '']],
  ['printf data > >(cat > /dev/null); echo after:$?', [0, 'after:0\n', '']],
  ['head -c 200000 /dev/zero > >(head -c 1 > /dev/null); echo st:$?', [0, 'st:141\n', '']],
  ["printf '%0200000d' 0 > >(head -c 1 > /dev/null); echo after", [141, '', '']],
  [
    'f() { ln -s "$1" /data/p; printf %200000s x > /data/p; }; f >(head -c 1 > /dev/null); echo after',
    [141, '', ''],
  ],
  ["printf 'outer\\n' | cat <(echo one) - <(echo two)", [0, 'one\nouter\ntwo\n', '']],
  ['exec 3< <(printf a); echo st:$?; cat <&3; exec 3<&-', [0, 'st:0\na', '']],
  [
    'exec 3<> <(printf a); echo st:$?',
    [
      0,
      'st:2\n',
      'bash: line 1: exec: a process substitution opened for reading and writing: not supported\n',
    ],
  ],
  [': <(sleep .05; echo late >&2) | cat; sleep .3; echo end', [0, 'end\n', 'late\n']],
  ['x=$( { : <(sleep .05; echo cap >&2); } 2>&1 ); echo "[$x]"', [0, '[cap]\n', '']],
  ['{ : <(sleep .05; echo piped >&2); } 2>&1 | cat; echo end', [0, 'piped\nend\n', '']],
  [
    ': <(sleep .05; echo kept >&2); exec 2>/data/log; sleep .2; exec 2>&1; echo "log=[$(cat /data/log)]"',
    [0, 'log=[]\n', 'kept\n'],
  ],
  [
    'x=$( { : <(exec 2>/dev/null; sleep .3; touch /data/held); } 2>&1 ); [ -e /data/held ] && echo waited || echo closed; sleep .5',
    [0, 'closed\n', ''],
  ],
])('releases its descriptors: %s', async (command, expected) => {
  const ws = workspace()
  try {
    const io = await ws.shell(command)
    expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual(expected)
    await assertReleased(ws)
  } finally {
    await ws.close()
  }
})

it("joins an unread producer once its line has run, a child shell's too, on an edge runtime", async () => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  const io = await inRequest(() =>
    ws.shell(
      ': <(until [ -e /ready ]; do sleep .01; done; echo late > /done); touch /ready; (: <(sleep .05; echo late); wait "$!"; echo closed:$?); (: <(sleep .1; echo nested > /nested))',
    ),
  )
  expect(new TextDecoder().decode(io.stdout)).toBe('closed:141\n')
  const done = await ws.shell('cat /done /nested')
  expect(new TextDecoder().decode(done.stdout)).toBe('late\nnested\n')
})

it.each([
  ['echo hi | cat <(cat)', 'hi\n'],
  ['echo hi | { cat <(cat); }', 'hi\n'],
  ['echo hi | { cat <(true); cat; }', 'hi\n'],
  ['cat <(cat)', ''],
])('hands an input substitution the input of its shell: %s', async (command, expected) => {
  const ws = workspace()
  try {
    expect((await ws.shell(command)).stdoutText).toBe(expected)
  } finally {
    await ws.close()
  }
})
