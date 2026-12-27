import { expect, it, vi } from 'vitest'
import type { Context } from '../../config.ts'
import { ByteSpool, setSpoolFactory } from '../../../io/spool.ts'
import { turn, YieldBudget } from '../../../io/yield_budget.ts'
import { OpenStream } from '../../../rs/stream.ts'
import { onLog } from '../../../test-utils.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { patchGeneric } from './patch.ts'

const DEC = new TextDecoder()

it('releases stalled patch input on abort', async () => {
  const controller = new AbortController()
  const close = vi.fn(() => Promise.resolve({ done: true, value: undefined }))
  const stdin = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          controller.abort()
          return new Promise<never>(() => undefined)
        },
        return: close,
      }
    },
  }
  const ctx = {
    flags: {},
    cwd: PathSpec.fromStrPath('/'),
    stdin,
    signal: controller.signal,
  } as unknown as Context
  const unused = () => Promise.reject(new Error('unexpected file access'))
  const changes = { mkdir: unused, unlink: unused, rmdir: unused }
  await expect(
    patchGeneric([], ctx, unused, unused, unused, changes, unused),
  ).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(close).toHaveBeenCalledOnce()
})

it.each([
  ['scan', 'unconditional'],
  ['exact', 'unconditional'],
  ['loose', 'unconditional'],
  ['exact', 'staged'],
] as const)('stops patch at a matching pause (%s, %s)', async (kind, write) => {
  const ram = new RAMVFS()
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE, write })
  const controller = new AbortController()
  const reason = new Error('cancel patch')
  const original = kind === 'scan' ? 'x\n'.repeat(20000) : 'a' + ' '.repeat(262144) + 'b\n'
  const before = kind === 'exact' ? original : 'a b\n'
  const flags = kind === 'loose' ? '-fl' : '-f'
  const paused: OpenStream[] = []
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested stream
  const drain = OpenStream.prototype.drain
  try {
    await ws.vfs.write('/data/early', 'old\n')
    await ws.vfs.write('/data/busy', original)
    await ws.vfs.write(
      '/data/p',
      '--- early\n+++ early\n@@ -1 +1 @@\n-old\n+done\n' +
        '--- busy\n+++ busy\n@@ -1 +1 @@\n-' +
        before +
        '+new\n',
    )
    const writes: [string, boolean][] = []
    const commit = ram.write.bind(ram)
    vi.spyOn(ram, 'write').mockImplementation((path, ...args) => {
      writes.push([path.virtual, controller.signal.aborted])
      return commit(path, ...args)
    })
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested budget
    const run = YieldBudget.prototype.run
    const budget = vi.spyOn(YieldBudget.prototype, 'run')
    const spy = vi.spyOn(OpenStream.prototype, 'drain').mockImplementation(function (
      this: OpenStream,
    ) {
      const data = drain.call(this)
      if (this.busy()) {
        paused.push(this)
        if (kind === 'exact') {
          // Abort when the collector checks the chunk it just received.
          // Its budget throws the caller's reason directly.
          budget.mockImplementationOnce(function (this: YieldBudget) {
            controller.abort(reason)
            return run.call(this)
          })
        } else controller.abort()
      }
      return data
    })
    try {
      await expect(
        ws.shell(`cd /data && patch ${flags} -i p`, { signal: controller.signal }),
      ).rejects.toMatchObject(
        kind === 'exact' ? { name: 'AbortError', cause: reason } : { name: 'AbortError' },
      )
    } finally {
      spy.mockRestore()
      budget.mockRestore()
    }
    expect(paused.map((stream) => stream.live)).toEqual([false])
    expect(writes).toEqual(write === 'staged' ? [] : [['/data/early', false]])
    expect(DEC.decode(await ws.vfs.read('/data/early'))).toBe(
      write === 'staged' ? 'old\n' : 'done\n',
    )
    expect(DEC.decode(await ws.vfs.read('/data/busy'))).toBe(original)
    expect(await ws.vfs.exists('/data/busy.orig')).toBe(false)
    expect(await ws.vfs.exists('/data/busy.rej')).toBe(false)
    expect(DEC.decode((await ws.shell('echo ok')).stdout)).toBe('ok\n')
  } finally {
    await ws.close()
  }
})

it('preserves a diagnostic write error when cleanup fails', async () => {
  const ctx = {
    flags: {},
    cwd: PathSpec.fromStrPath('/'),
    stdin: new TextEncoder().encode('invalid\n'),
  } as Context
  const unused = () => Promise.reject(new Error('unexpected file access'))
  const changes = { mkdir: unused, unlink: unused, rmdir: unused }
  const failure = new Error('diagnostic write failed')
  const debug = vi.fn()
  const stop = onLog('mirage.commands.builtin.generic.patch', 'debug', debug)
  const append = vi.spyOn(ByteSpool.prototype, 'append').mockRejectedValueOnce(failure)
  const close = vi
    .spyOn(ByteSpool.prototype, 'close')
    .mockRejectedValueOnce(new Error('private scratch path'))
  try {
    await expect(patchGeneric([], ctx, unused, unused, unused, changes, unused)).rejects.toBe(
      failure,
    )
    expect(close).toHaveBeenCalledOnce()
    expect(debug).toHaveBeenCalledExactlyOnceWith('patch: failed to close diagnostics')
  } finally {
    close.mockRestore()
    append.mockRestore()
    stop()
  }
})

it('discards staged patch writes on abort before diagnostic handoff', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, write: 'staged' })
  const controller = new AbortController()
  try {
    await ws.vfs.write('/data/a', 'old\n')
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested spool
    const output = ByteSpool.prototype.output
    const stop = vi.spyOn(ByteSpool.prototype, 'output').mockImplementationOnce(async function (
      this: ByteSpool,
      offset,
    ) {
      const data = await output.call(this, offset)
      controller.abort()
      return data
    })
    try {
      await expect(
        ws.shell('cd /data && patch', {
          stdin: new TextEncoder().encode('--- a\n+++ a\n@@ -1 +1 @@\n-old\n+new\n'),
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      stop.mockRestore()
    }
    expect(DEC.decode(await ws.vfs.read('/data/a'))).toBe('old\n')
  } finally {
    await ws.close()
  }
})

it('discards staged rejects when cancelled diagnostics fail to close', async () => {
  const ram = new RAMVFS()
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE, write: 'staged' })
  const controller = new AbortController()
  const busy = 'x'.repeat(262144) + '\n'
  const close = vi.fn(() => Promise.reject(new Error('scratch close failed')))
  try {
    await ws.vfs.write('/data/early', 'old\n')
    await ws.vfs.write('/data/busy', busy)
    await ws.vfs.write(
      '/data/p',
      '--- early\n+++ early\n@@ -1 +1 @@\n-missing\n+done\n' +
        ('noise: ' + 'z'.repeat(1024) + '\n').repeat(1026) +
        '--- busy\n+++ busy\n@@ -1 +1 @@\n-' +
        busy +
        '+changed\n',
    )
    setSpoolFactory(() =>
      Promise.resolve({
        write() {
          controller.abort()
          return Promise.resolve()
        },
        read: () => Promise.reject(new Error('unexpected scratch read')),
        close,
      }),
    )
    const write = vi.spyOn(ram, 'write')
    const release = vi.spyOn(OpenStream.prototype, 'close')
    try {
      await expect(
        ws.shell('cd /data && patch --verbose -f -o - -r rejects -i p', {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' })
      expect(close).toHaveBeenCalledOnce()
      expect(release.mock.contexts.length).toBeGreaterThanOrEqual(2)
      expect(release.mock.contexts.every((s) => s instanceof OpenStream && !s.live)).toBe(true)
      expect(write).not.toHaveBeenCalled()
      expect(await ws.vfs.exists('/data/rejects')).toBe(false)
    } finally {
      release.mockRestore()
    }
  } finally {
    setSpoolFactory(null)
    await ws.close()
  }
})

it('joins a patch write already in flight at abort', async () => {
  const ram = new RAMVFS()
  const ws = new Workspace({ '/data': ram }, { mode: MountMode.WRITE })
  const controller = new AbortController()
  const events: string[] = []
  try {
    await ws.vfs.write('/data/a', 'old\n')
    await ws.vfs.write('/data/b', 'old\n')
    const write = ram.write.bind(ram)
    vi.spyOn(ram, 'write').mockImplementationOnce(async (...args) => {
      controller.abort()
      await turn()
      await write(...args)
      events.push('written')
    })
    const patch = ['a', 'b']
      .map((f) => '--- ' + f + '\n+++ ' + f + '\n@@ -1 +1 @@\n-old\n+new\n')
      .join('')
    const run = ws.shell('cd /data && patch', {
      stdin: new TextEncoder().encode(patch),
      signal: controller.signal,
    })
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    events.push('aborted')
    expect(events).toEqual(['written', 'aborted'])
    expect(DEC.decode(await ws.vfs.read('/data/a'))).toBe('new\n')
    expect(DEC.decode(await ws.vfs.read('/data/b'))).toBe('old\n')
  } finally {
    await ws.close()
  }
})

async function shell(line: string): Promise<[number, string, string]> {
  const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell('cd /data && ' + line)
    return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
  } finally {
    await ws.close()
  }
}

const ROWS: [string, string, [number, string, string]][] = [
  [
    'output_that_cannot_open',
    "printf 'a\\nb\\nc\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1,3 +1,3 @@\\n a\\n-b\\n+X\\n c\\n' > p; patch -o sub/out < p; echo rc=$?",
    [0, 'rc=2\n', "patch: **** Can't create file sub/out : No such file or directory\n"],
  ],
  [
    'backup',
    "printf 'a\\nb\\nc\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1,3 +1,3 @@\\n a\\n-b\\n+X\\n c\\n' > p; patch -b f p; echo rc=$?; cat f.orig f",
    [0, 'patching file f\nrc=0\na\nb\nc\na\nX\nc\n', ''],
  ],
  [
    'reject_that_cannot_open',
    "printf 'a\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1 +1 @@\\n-z\\n+A\\n' > q; patch -f -r sub/r f q; echo rc=$?",
    [
      0,
      'patching file f\nHunk #1 FAILED at 1.\n1 out of 1 hunk FAILED -- saving rejects to file sub/r\nrc=2\n',
      "patch: **** Can't create file sub/r : No such file or directory\n",
    ],
  ],
]

it.each(ROWS)('patch option %s', async (_name, line, expected) => {
  expect(await shell(line)).toEqual(expected)
})

// Outputs from GNU patch 2.8 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_patch.py.
it.each([
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch f < p; cat f",
    'patching file f\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -R g < p; cat g",
    'patching file g\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --dry-run f < p; cat f",
    'checking file f\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -o out f < p; cat out",
    'patching file out (read from f)\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -i p f; cat f",
    'patching file f\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -b f < p; cat f.orig",
    'patching file f\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch f < p; patch f < p; echo rc=$?",
    'patching file f\npatching file f\nReversed (or previously applied) patch detected!  Assume -R? [n] \nApply anyway? [n] \nSkipping patch.\n1 out of 1 hunk ignored -- saving rejects to file f.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -N f < p; patch -N f < p; echo rc=$?",
    'patching file f\npatching file f\nReversed (or previously applied) patch detected!  Skipping patch.\n1 out of 1 hunk ignored -- saving rejects to file f.rej\nrc=1\n',
    '',
    0,
  ],
  ['patch nope < /dev/null; echo rc=$?', 'rc=0\n', '', 0],
  [
    "printf 'junk\\n' > p; patch f < p; echo rc=$?",
    'rc=2\n',
    'patch: **** Only garbage was found in the patch input.\n',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -s f < p; cat f",
    'a\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; patch -i nope f; echo rc=$?",
    'rc=2\n',
    "patch: **** Can't open patch file nope : No such file or directory\n",
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > f; patch -i d f; echo rc=$?",
    'rc=2\n',
    'patch: **** read error : Is a directory\n',
    0,
  ],
  [
    "printf 'a\\n' > f; printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch f p; cat f",
    'patching file f\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch f p extra; echo rc=$?",
    'rc=2\n',
    "patch: extra: extra operand\npatch: Try 'patch --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > g; diff -u /dev/null g > p; rm g; patch < p; echo rc=$?; cat g",
    'patching file g\nrc=0\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; diff -u f /dev/null > p; patch -E < p; echo rc=$?; ls",
    'patching file f\nrc=0\np\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; diff -u f /dev/null > p; patch < p; echo rc=$?; ls; wc -c < f",
    'patching file f\nrc=0\np\n',
    'bash: line 1: f: No such file or directory\n',
    1,
  ],
  [
    "mkdir d; printf 'a\\nb\\nc\\n' > d/f; printf 'a\\nx\\nc\\n' > g; diff -u d/f g > p; patch -d d -p0 f < p; echo rc=$?; cat d/f",
    'patching file f\nrc=0\na\nx\nc\n',
    '',
    0,
  ],
  [
    "mkdir -p a/x b/x; printf '1\\n' > a/x/f; printf '2\\n' > b/x/f; diff -u a/x/f b/x/f > p; mkdir -p c/x; printf '1\\n' > c/x/f; cd c; patch -p1 < ../p; echo rc=$?; cat x/f",
    'patching file x/f\nrc=0\n2\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -o - f < p",
    'a\nx\nc\n',
    'patching file - (read from f)\n',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -b -z .bak f < p; cat f.bak",
    'patching file f\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -b -V numbered f < p; ls",
    'patching file f\nf\nf.~1~\ng\np\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -B pre/ f < p; echo rc=$?",
    'patching file f\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -R f < p; echo rc=$?",
    'patching file f\nUnreversed patch detected!  Ignore -R? [n] \nApply anyway? [n] \nSkipping patch.\n1 out of 1 hunk ignored -- saving rejects to file f.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -f -R f < p; echo rc=$?",
    'patching file f\nHunk #1 FAILED at 1.\n1 out of 1 hunk FAILED -- saving rejects to file f.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -t f < p; patch -t f < p; echo rc=$?",
    'patching file f\npatching file f\nReversed (or previously applied) patch detected!  Assuming -R.\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --forward f < p; patch --forward f < p; echo rc=$?",
    'patching file f\npatching file f\nReversed (or previously applied) patch detected!  Skipping patch.\n1 out of 1 hunk ignored -- saving rejects to file f.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a b\\nb\\nc\\n' > f; printf 'a b\\nx\\nc\\n' > g; diff -u f g > p; printf 'a  b\\nb\\nc\\n' > f; patch -l f < p; echo rc=$?; cat f",
    'patching file f\nrc=0\na  b\nx\nc\n',
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f; printf '1\\n2\\nX\\n4\\n5\\n6\\n' > g; diff -u f g > p; printf '0\\n1\\n2\\n3\\n4\\n5\\n6\\n' > f; patch f < p; echo rc=$?; cat f",
    'patching file f\nHunk #1 succeeded at 2 with fuzz 1 (offset 1 line).\nrc=0\n0\n1\n2\nX\n4\n5\n6\n',
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f; printf '1\\n2\\nX\\n4\\n5\\n6\\n' > g; diff -u f g > p; printf '1\\nZ\\n3\\n4\\n5\\n6\\n' > f; patch -F0 f < p; echo rc=$?",
    'patching file f\nHunk #1 FAILED at 1.\n1 out of 1 hunk FAILED -- saving rejects to file f.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f; printf '1\\n2\\nX\\n4\\n5\\n6\\n' > g; diff -u f g > p; printf '1\\nZ\\n3\\n4\\n5\\n6\\n' > f; patch -F3 f < p; echo rc=$?; cat f",
    'patching file f\nHunk #1 succeeded at 1 with fuzz 3.\nrc=0\n1\nZ\nX\n4\n5\n6\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --verbose f < p | head -3",
    'Hmm...  Looks like a unified diff to me...\nThe text leading up to this was:\n--------------------------\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --quiet f < p; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -u f < p; cat f",
    'patching file f\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --bogus f < p; echo rc=$?",
    'rc=2\n',
    "patch: unrecognized option '--bogus'\npatch: Try 'patch --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -p x f < p; echo rc=$?",
    'rc=2\n',
    'patch: **** strip count x is not a number\n',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; mkdir d; patch d < p; echo rc=$?",
    'File d is not a regular file -- refusing to patch\n1 out of 1 hunk ignored -- saving rejects to file d.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; ln -s f l; patch l < p; echo rc=$?; cat f",
    'File l is not a regular file -- refusing to patch\n1 out of 1 hunk ignored -- saving rejects to file l.rej\nrc=1\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch nope < p; echo rc=$?",
    'patching file nope\nHunk #1 FAILED at 1.\nCannot stat file nope, skipping backup\n1 out of 1 hunk FAILED -- saving rejects to file nope.rej\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; sed -i 's#^+++ g#+++ f#' p; patch < p; echo rc=$?; cat f",
    'patching file f\nrc=0\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'diff --git a/f b/f\\nold mode 100644\\nnew mode 100755\\n' > p; printf 'a\\n' > f; patch -p1 < p; echo rc=$?; ls -l f | cut -c1-10",
    'patching file f\nrc=0\n-rwxr-xr-x\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; printf 'diff --git a/f b/g\\nsimilarity index 100%%\\nrename from f\\nrename to g\\n' > p; patch -p1 < p; echo rc=$?; ls",
    'patching file g (renamed from f)\nrc=0\ng\np\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'diff --git a/f b/f\\ndeleted file mode 100644\\n--- a/f\\n+++ /dev/null\\n@@ -1,2 +0,0 @@\\n-a\\n-b\\n' > p; patch -p1 < p; echo rc=$?; ls",
    'patching file f\nrc=0\np\n',
    '',
    0,
  ],
  [
    "printf 'diff --git a/n b/n\\nnew file mode 100644\\n--- /dev/null\\n+++ b/n\\n@@ -0,0 +1 @@\\n+x\\n' > p; patch -p1 < p; echo rc=$?; cat n",
    'patching file n\nrc=0\nx\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; printf 'a\\nb\\nc\\n' > h; diff -u h g >> p; patch < p; echo rc=$?",
    'patching file f\npatching file h\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; printf -- '--- f\\n+++ f\\n@@ -1 +1 @@\\n-a\\n+b\\n\\\\ No newline at end of file\\n' > p; patch f < p; echo rc=$?; od -c f | head -1",
    'patching file f\nrc=0\n0000000   b\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --dry-run -R f < p; echo rc=$?",
    'checking file f\nUnreversed patch detected!  Ignore -R? [n] \nApply anyway? [n] \nSkipping patch.\n1 out of 1 hunk ignored\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --reject-file=- f < p; echo rc=$?",
    'patching file f\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -o out f < p; patch -o out f < p; echo rc=$?; cat out",
    'patching file out (read from f)\npatching file out (read from f)\nrc=0\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch -o nope/out f < p; echo rc=$?",
    'rc=2\n',
    "patch: **** Can't create file nope/out : No such file or directory\n",
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --reverse g < p; cat g",
    'patching file g\na\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --input=p f; cat f",
    'patching file f\na\nx\nc\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g > p; patch --input p --strip 0 f; cat f",
    'patching file f\na\nx\nc\n',
    '',
    0,
  ],
])('answers %s as GNU patch does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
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
