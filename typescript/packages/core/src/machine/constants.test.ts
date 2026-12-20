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

import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CGROUP_HOME,
  CGROUP_LINE,
  CGROUP_MARK,
  ENCODE_OUTPUT,
  MIRAGE_FUSE_FIND,
  MIRAGE_FUSE_LINE,
  MIRAGE_FUSE_PACKAGE,
  MIRAGE_FUSE_VERSION,
  MOUNT_GUARD,
  PROCESS,
  PROGRAM_CHECK,
  NOT_RUNNING_STATUS,
  RUN_PROGRAM_AT,
  RUN_WRAPPER_JOINED,
  SSHFS_LINE,
  SSHFS_OPTIONS,
  SSHFS_UNSIZED_OPTIONS,
  TOOLS_PATH,
  darwinStart,
  decodeOutput,
  envArgv,
  envInput,
  isRun,
  mountField,
  machineDirLine,
  runArgv,
  runCgroup,
  runDoneMark,
  runExitMark,
  runTag,
  scanLine,
  signalLine,
  stopLine,
  tagCgroup,
  pipeLine,
  wrapLine,
} from './constants.ts'
import { HANGUP_SIGNAL } from '../execution/job/constants.ts'
import { FSPROTO_VERSION } from '../mount/constants.ts'

const PRELUDE = `/bin/sh -c 'CDPATH= cd -- "$1" || exit 126; shift; exec "$@"' sh `

// A run's wrapper hands its program the words and the tag unchanged, and says
// how the program ended on stderr after all the program wrote.
it('gives a run its words and says how its program ended', () => {
  const program = [
    'sh',
    '-c',
    `printf "%s|" "$@" "$${PROCESS}"; echo err >&2; exit 3`,
    'sh',
    'a b',
    '',
  ]
  const argv = runArgv('w:7', 'n1', program)
  expect([argv.slice(RUN_PROGRAM_AT), runTag(argv)]).toEqual([program, 'w:7'])
  const done = spawnSync(argv[0] ?? '', argv.slice(1))
  const ended = new TextDecoder().decode(runDoneMark('n1'))
  expect([done.status, done.stdout.toString()]).toEqual([3, `a b||w:7|${ended}3\n`])
  const mark = new TextDecoder().decode(runExitMark('n1'))
  expect(done.stderr.toString().endsWith(`err\n${mark}3\n`)).toBe(true)
})

// A run carries the umask the session set to its program, and leaves the
// machine's own where the session set none.
it("starts a run's program under the session's umask", () => {
  const program = ['sh', '-c', 'umask; printf "%s|" "$@"', 'sh', 'a b']
  const masked = runArgv('w:7', 'n1', program, undefined, false, 0o077)
  expect([masked.slice(RUN_PROGRAM_AT), runTag(masked)]).toEqual([program, 'w:7'])
  const done = spawnSync(masked[0] ?? '', masked.slice(1))
  const ended = new TextDecoder().decode(runDoneMark('n1'))
  expect(done.stdout.toString()).toBe(`0077\na b|${ended}0\n`)
  const own = spawnSync('sh', ['-c', 'umask 0027; exec "$@"', 'sh', ...runArgv('w', 'n', program)])
  const left = new TextDecoder().decode(runDoneMark('n'))
  expect(own.stdout.toString()).toBe(`0027\na b|${left}0\n`)
})

// A tag's runs share a folder of groups, one group a run; a byte a path cannot
// hold reads as _, so no tag names a folder outside the home.
it("puts a run's group in its tag's folder", () => {
  expect(tagCgroup('w1:9')).toBe(`${CGROUP_HOME}/w1:9`)
  expect(tagCgroup('a/../b c')).toBe(`${CGROUP_HOME}/a_.._b_c`)
  expect(runCgroup('w1:9', 'n1')).toBe(`${CGROUP_HOME}/w1:9/n1`)
  const argv = runArgv('w1:9', 'n1', ['true'], undefined, false, null, runCgroup('w1:9', 'n1'))
  expect([argv.slice(RUN_PROGRAM_AT), runTag(argv)]).toEqual([['true'], 'w1:9'])
})

// A program whose group cannot be made or joined (no cgroup tree there, or one
// gone under it) runs anyway, in none, and says how it ended.
it('runs a program that cannot join its group anyway', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-cgroup-'))
  try {
    writeFileSync(join(dir, 'file'), '')
    const group = join(dir, 'file', 'w1:9', 'n1')
    const program = ['sh', '-c', 'printf "%s|" "$@"; exit 3', 'sh', 'a b']
    const argv = runArgv('w1:9', 'n1', program, undefined, false, null, group)
    const done = spawnSync(argv[0] ?? '', argv.slice(1))
    const ended = new TextDecoder().decode(runDoneMark('n1'))
    expect([done.status, done.stdout.toString()]).toEqual([3, `a b|${ended}3\n`])
    const mark = new TextDecoder().decode(runExitMark('n1'))
    expect(done.stderr.toString().endsWith(`${mark}3\n`)).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The wrapper keeps its words positional, so a name the program's environment
// carries, `g` among them, reaches the program as given.
it('sets no name the program inherits', () => {
  const program = ['sh', '-c', 'printf "[%s]" "$g"']
  const argv = runArgv('w:7', 'n1', program, undefined, false, null, '/no/such/group')
  const done = spawnSync(argv[0] ?? '', argv.slice(1), { env: { ...process.env, g: 'mine' } })
  expect(done.stdout.toString().startsWith('[mine]')).toBe(true)
})

// A hangup reaches only the run's session (setsid leaves it, nohup ignores
// it), so the stop line for one never ends a tag's groups whole.
it("ends a tag's groups whole only for a stop", () => {
  expect(stopLine('w1:9')).toContain(tagCgroup('w1:9'))
  expect(stopLine('w1:9', 2)).toContain('cgroup.kill')
  expect(stopLine('w1:9', HANGUP_SIGNAL)).not.toContain('cgroup.kill')
})

function joinsCgroups(): boolean {
  if (!existsSync('/proc/self')) return false
  const done = spawnSync('/bin/sh', ['-c', CGROUP_LINE], { timeout: 30_000 })
  return done.stdout.toString().includes(CGROUP_MARK)
}

// Where runs join groups (root or passwordless sudo over a writable cgroup v2
// tree, as on a CI runner), a stop by tag ends what the tag no longer marks: a
// child that cleared its environment and left the session, which the /proc
// scan alone cannot find, and a program that ignores TERM.
it.skipIf(!joinsCgroups())('ends what left the tag through its group', async () => {
  const tag = `${crypto.randomUUID().replaceAll('-', '')}:9`
  const nonce = crypto.randomUUID().replaceAll('-', '')
  const line = "trap '' TERM; env -i setsid sleep 300 & echo $!; echo ready; exec sleep 301"
  const argv = runArgv(
    tag,
    nonce,
    ['/bin/sh', '-c', line],
    undefined,
    false,
    null,
    runCgroup(tag, nonce),
  )
  const run = spawn(argv[0] ?? '', argv.slice(1), { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = new Promise<void>((resolve) => {
    run.once('exit', () => {
      resolve()
    })
  })
  let said = ''
  const ready = new Promise<void>((resolve) => {
    run.stdout.on('data', (chunk: Buffer) => {
      said += chunk.toString()
      if (said.includes('ready\n')) resolve()
    })
  })
  try {
    await ready
    const hidden = said.split('\n')[0] ?? ''
    const procs = readFileSync(join(runCgroup(tag, nonce), 'cgroup.procs'), 'utf8')
    expect(procs.split('\n')).toContain(hidden)
    const done = spawnSync('/bin/sh', ['-c', stopLine(tag)], { timeout: 10_000 })
    expect(done.status).toBe(0)
    await exited
    expect([existsSync(`/proc/${hidden}`), existsSync(tagCgroup(tag))]).toEqual([false, false])
  } finally {
    run.kill('SIGKILL')
  }
})

// A joined run (`2>&1`) writes the program's stderr into its stdout where the
// program writes it, so the two keep its order; the wrapper's own pid and exit
// lines stay on stderr, and the check that reports a program the machine
// cannot run speaks on stdout too, as bash's redirect makes it.
it('writes the stderr of a joined run into its stdout in order', () => {
  const argv = runArgv(
    'w:7',
    'n1',
    ['sh', '-c', 'echo out1; echo err >&2; echo out2'],
    undefined,
    true,
  )
  expect(isRun(argv) && argv[2] === RUN_WRAPPER_JOINED).toBe(true)
  const done = spawnSync(argv[0] ?? '', argv.slice(1))
  const ended = new TextDecoder().decode(runDoneMark('n1'))
  expect(done.stdout.toString()).toBe(`out1\nerr\nout2\n${ended}0\n`)
  const mark = new TextDecoder().decode(runExitMark('n1'))
  expect(done.stderr.toString().replace(mark, '')).not.toContain('err')
  const missing = runArgv('w:7', 'n1', ['no-such-program-x'], ['bash: x: ', 'nope', ''], true)
  const gone = spawnSync(missing[0] ?? '', missing.slice(1))
  expect([gone.status, gone.stdout.toString()]).toEqual([127, `bash: x: nope\n${ended}127\n`])
})

// A program a signal ended gets no line at the end of its stdout, which may
// have no reader left; its status still comes on stderr.
it('ends the stdout of a run a signal ended with nothing', () => {
  const argv = runArgv('w:7', 'n1', ['sh', '-c', 'echo out; kill -9 $$'])
  const done = spawnSync(argv[0] ?? '', argv.slice(1))
  expect([done.status, done.stdout.toString()]).toEqual([137, 'out\n'])
  const mark = new TextDecoder().decode(runExitMark('n1'))
  expect(done.stderr.toString().endsWith(`${mark}137\n`)).toBe(true)
})

// How the program check reports `path`: its status and stderr.
function checked(path: string): [number | null, string] {
  const done = spawnSync('/bin/sh', [
    '-c',
    PROGRAM_CHECK,
    'sh',
    'x: ',
    'command not found',
    '',
    path,
  ])
  return [done.status, done.stderr.toString()]
}

// A path that names nothing the user can see is reported by its nearest folder
// that exists, as exec reports it: a file there is not a directory, a folder
// the user cannot search denies it, and only a folder that can be searched and
// lacks it makes the program missing.
it('reports a program path by its nearest folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'mirage-check-'))
  const locked = join(root, 'locked')
  try {
    writeFileSync(join(root, 'file'), '')
    expect(checked(join(root, 'file', 'x'))).toEqual([126, 'x: Not a directory\n'])
    expect(checked(join(root, 'gone', 'x'))).toEqual([127, 'x: No such file or directory\n'])
    if (process.getuid?.() === 0) return
    mkdirSync(join(locked, 'sub'), { recursive: true })
    chmodSync(locked, 0)
    expect(checked(join(locked, 'sub', 'x'))).toEqual([126, 'x: Permission denied\n'])
    expect(checked(join(locked, 'x'))).toEqual([126, 'x: Permission denied\n'])
  } finally {
    if (existsSync(locked)) chmodSync(locked, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

// The folder the line picks with `home` and `spare` for HOME and TMPDIR, under
// a umask that would leave a new folder group-writable.
function folderFor(home: string, spare: string, prefixes: readonly string[]): string {
  const done = spawnSync(
    '/bin/sh',
    ['-c', `umask 002; ${machineDirLine(prefixes)}printf %s "$d"`],
    { env: { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: spare } },
  )
  expect(done.status, done.stderr.toString()).toBe(0)
  return done.stdout.toString()
}

// Mirage's folder is the user's alone, made or tightened to 700, and never
// under a workspace prefix, which a mount there would cover, nor a symlink.
it("keeps Mirage's folder private and off every workspace prefix", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mirage-dir-')))
  try {
    const [work, spare, home] = [join(root, 'work'), join(root, 'spare'), join(root, 'home')]
    mkdirSync(join(work, 'home'), { recursive: true })
    mkdirSync(spare)
    mkdirSync(home)
    const folder = join(spare, `.mirage-${String(process.getuid?.() ?? 0)}`)
    mkdirSync(folder)
    chmodSync(folder, 0o775)
    expect(folderFor(join(work, 'home'), spare, [work])).toBe(folder)
    expect(statSync(folder).mode & 0o777).toBe(0o700)
    symlinkSync(work, join(home, '.mirage'))
    expect(folderFor(home, spare, [])).toBe(folder)
    unlinkSync(join(home, '.mirage'))
    expect(folderFor(home, spare, [work])).toBe(join(home, '.mirage'))
    expect(statSync(join(home, '.mirage')).mode & 0o777).toBe(0o700)
    symlinkSync(join(work, 'home'), join(root, 'linked'))
    expect(folderFor(join(root, 'linked'), spare, [work])).toBe(folder)
    expect(existsSync(join(work, 'home', '.mirage'))).toBe(false)
    symlinkSync(root, join(root, 'alias'))
    expect(
      folderFor(join(root, 'alias', 'work', 'home'), spare, [join(root, 'alias', 'work')]),
    ).toBe(folder)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('pipeLine', () => {
  it.each([
    [undefined, null, 'exec sftp'],
    [{}, null, 'exec sftp'],
    [{ A: '1' }, null, "exec env 'A=1' '/bin/sh' '-c' 'exec sftp'"],
    [{}, '/w', `exec ${PRELUDE}'/w' '/bin/sh' '-c' 'exec sftp'`],
  ])('runs as given unless it sets env or cwd (%j, %j)', (env, cwd, line) => {
    expect(pipeLine('exec sftp', env, cwd)).toBe(line)
  })

  it('replaces the shell that reads it', () => {
    const line = `${pipeLine('echo in', { A: '1' })}\necho after`
    expect(spawnSync('/bin/sh', ['-c', line]).stdout.toString()).toBe('in\n')
  })

  it('starts its command in cwd with env', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mirage-pipe-')))
    try {
      const line = pipeLine('printf "%s %s" "$(pwd -P)" "$A"', { A: '1' }, dir)
      expect(spawnSync('/bin/sh', ['-c', line]).stdout.toString()).toBe(`${dir} 1`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('wrapLine', () => {
  it('dresses cwd, env, and the argv', () => {
    expect(wrapLine(['echo', 'hi'], { A: '1' }, '/w')).toBe(`${PRELUDE}'/w' env 'A=1' 'echo' 'hi'`)
  })

  it('quotes hostile values', () => {
    expect(wrapLine(['/bin/sh', '-c', "echo 'hi'"], { M: 'two words' }, '/a b')).toBe(
      `${PRELUDE}'/a b' env 'M=two words' '/bin/sh' '-c' 'echo '\\''hi'\\'''`,
    )
  })

  it('runs env with no assignments only where no prelude execs the program', () => {
    expect(wrapLine(['pwd'], {}, '/')).toBe(`${PRELUDE}'/' 'pwd'`)
    expect(wrapLine(['pwd'], {}, null)).toBe("env 'pwd'")
  })

  it('hands the program its argv unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-argv-'))
    try {
      const argv = ['/bin/sh', '-c', 'printf "[%s]\\n" "$@"', 'sh', 'a b', '$(x)', '']
      const done = spawnSync('/bin/sh', ['-c', wrapLine(argv, {}, dir)])
      expect([done.status, done.stdout.toString()]).toEqual([0, '[a b]\n[$(x)]\n[]\n'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('still runs the line under a PATH that holds no sh', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-path-'))
    try {
      const wrapped = wrapLine(['/bin/sh', '-c', '/bin/echo ok'], { PATH: dir }, dir)
      const done = spawnSync('/bin/sh', ['-c', wrapped])
      expect([done.status, done.stdout.toString()]).toEqual([0, 'ok\n'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function stat(pid: number): string[] {
  let text: string
  try {
    text = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
  } catch {
    return ['X']
  }
  return text
    .slice(text.lastIndexOf(')') + 1)
    .trim()
    .split(/\s+/)
}

function ended(pid: number): boolean {
  return ['Z', 'X'].includes(stat(pid)[0] ?? 'X')
}

// A run's program may ignore TERM, and the config may set a PATH that
// holds no grep: the stop line still ends every process of the run.
describe.skipIf(!existsSync('/proc/self'))('stopLine', () => {
  it.each([[undefined], ['/nowhere']])(
    'ends a run that ignores TERM (PATH %s)',
    async (path) => {
      const tag = `${crypto.randomUUID().replaceAll('-', '')}:9`
      const program = spawn(
        '/bin/sh',
        ['-c', 'trap "" TERM; echo ready; while :; do sleep 1; done'],
        {
          env: { ...process.env, [PROCESS]: tag },
        },
      )
      const ready = new Promise<void>((resolve) => {
        program.stdout.once('data', () => {
          resolve()
        })
      })
      const ended = new Promise<string | null>((resolve) => {
        program.once('exit', (_code, signal) => {
          resolve(signal)
        })
      })
      try {
        await ready
        const done = spawnSync('/bin/sh', ['-c', stopLine(tag)], {
          env: path === undefined ? process.env : { PATH: path },
          timeout: 10_000,
        })
        expect(done.status).toBe(0)
        expect(await ended).toBe('SIGKILL')
      } finally {
        program.kill('SIGKILL')
      }
    },
    15_000,
  )

  // A program may answer TERM by starting another process of the run and
  // exiting: the stop line's wait ends with the processes it signalled, and
  // its scan before the KILL still finds what was started meanwhile.
  it('kills what the run started after TERM', async () => {
    const tag = `${crypto.randomUUID().replaceAll('-', '')}:9`
    const program = spawn(
      '/bin/sh',
      [
        '-c',
        'trap \'sh -c "$1" & exit 0\' TERM; echo ready; while :; do sleep 1; done',
        'sh',
        'echo $$; trap "" TERM; while :; do sleep 1; done',
      ],
      { env: { ...process.env, [PROCESS]: tag } },
    )
    let said = ''
    const lines = (count: number): Promise<string[]> =>
      new Promise((resolve) => {
        const check = (): void => {
          const got = said.split('\n')
          if (got.length > count) {
            program.stdout.off('data', grow)
            resolve(got)
          }
        }
        const grow = (chunk: Buffer): void => {
          said += chunk.toString()
          check()
        }
        program.stdout.on('data', grow)
        check()
      })
    let started = 0
    try {
      await lines(1)
      const done = spawnSync('/bin/sh', ['-c', stopLine(tag)], { timeout: 10_000 })
      started = Number((await lines(2))[1])
      const deadline = Date.now() + 5_000
      while (!ended(started) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect([done.status, ended(started)]).toEqual([0, true])
    } finally {
      if (started > 0 && !ended(started)) process.kill(started, 'SIGKILL')
      program.kill('SIGKILL')
    }
  }, 15_000)

  // A hangup reaches only what is still in the run's session, and nothing is
  // killed after it: a setsid daemon and a child that ignores HUP keep
  // running, as a dropped terminal leaves them.
  it('spares what left the run, or ignores a hangup', async () => {
    const tag = `${crypto.randomUUID().replaceAll('-', '')}:9`
    const program = spawn(
      '/bin/sh',
      [
        '-c',
        "setsid sleep 300 & echo $!; (trap '' HUP; exec sleep 301) & echo $!; " +
          'while :; do sleep 1; done',
      ],
      { env: { ...process.env, [PROCESS]: tag }, detached: true },
    )
    const left = await new Promise<number[]>((resolve) => {
      let text = ''
      program.stdout.on('data', (d: Buffer) => {
        text += d.toString()
        const pids = text.split('\n').filter(Boolean).map(Number)
        if (pids.length >= 2) resolve(pids.slice(0, 2))
      })
    })
    const ended = new Promise<string | null>((resolve) => {
      program.once('exit', (_code, signal) => {
        resolve(signal)
      })
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const root = { pid: program.pid ?? 0, started: 0, exited: null }
      const done = spawnSync('/bin/sh', ['-c', stopLine(tag, 1, root)], { timeout: 10_000 })
      expect(done.status).toBe(0)
      expect(await ended).toBe('SIGHUP')
      for (const pid of left) expect(() => process.kill(pid, 0)).not.toThrow()
    } finally {
      spawnSync('/bin/sh', ['-c', stopLine(tag)], { timeout: 10_000 })
      program.kill('SIGKILL')
    }
  }, 15_000)

  // Once the run's program has exited, a hangup still spares what setsid
  // moved out of the session, even once that session's leader has exited
  // too (a zombie or reaped), and a stopped process is continued so the
  // hangup ends it.
  it('keeps to the session once the program is gone', async () => {
    const tag = `${crypto.randomUUID().replaceAll('-', '')}:9`
    const program = spawn(
      '/bin/sh',
      [
        '-c',
        'setsid sleep 300 & echo k $!; sleep 301 & echo h $!; sleep 302 & echo s $!; ' +
          "setsid sh -c 'sleep 303 & echo o $!'; " +
          'sh -c \'setsid sh -c "sleep 304 & echo z \\$!" & exec sleep 305\' &',
      ],
      { env: { ...process.env, [PROCESS]: tag }, detached: true },
    )
    const labelled = new Promise<Map<string, number>>((resolve) => {
      let text = ''
      program.stdout.on('data', (d: Buffer) => {
        text += d.toString()
        const lines = text.split('\n').slice(0, -1).filter(Boolean)
        if (lines.length >= 5) {
          resolve(new Map(lines.map((l) => [l.split(' ')[0] ?? '', Number(l.split(' ')[1])])))
        }
      })
    })
    const exited = new Promise((resolve) => program.once('exit', resolve))
    const [pids] = await Promise.all([labelled, exited])
    const pid = (label: string): number => pids.get(label) ?? 0
    const leader = Number(stat(pid('z'))[3])
    for (let i = 0; i < 50 && stat(leader)[0] !== 'Z'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    try {
      expect(stat(leader)[0]).toBe('Z')
      process.kill(pid('s'), 'SIGSTOP')
      const root = { pid: program.pid ?? 0, started: 0, exited: null }
      const done = spawnSync('/bin/sh', ['-c', stopLine(tag, 1, root)], { timeout: 10_000 })
      expect(done.status).toBe(0)
      for (let i = 0; i < 50 && !(ended(pid('h')) && ended(pid('s'))); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      expect(ended(pid('h')) && ended(pid('s'))).toBe(true)
      expect(['k', 'o', 'z'].filter((label) => ended(pid(label)))).toEqual([])
    } finally {
      spawnSync('/bin/sh', ['-c', stopLine(tag)], { timeout: 10_000 })
    }
  }, 15_000)

  // A tag names one process: the stop line for w:9 leaves the run of w:90
  // running.
  it('matches its process tag whole', async () => {
    const workspace = crypto.randomUUID().replaceAll('-', '')
    const program = spawn('/bin/sh', ['-c', 'echo ready; while :; do sleep 1; done'], {
      env: { ...process.env, [PROCESS]: `${workspace}:90` },
    })
    try {
      await new Promise<void>((resolve) => {
        program.stdout.once('data', () => {
          resolve()
        })
      })
      const done = spawnSync('/bin/sh', ['-c', stopLine(`${workspace}:9`)], { timeout: 10_000 })
      expect(done.status).toBe(NOT_RUNNING_STATUS)
      expect(program.exitCode).toBeNull()
    } finally {
      program.kill('SIGKILL')
    }
  }, 15_000)

  // A box that holds no process of the run says so, apart from one whose
  // processes it stopped.
  it('answers a run it does not hold', () => {
    const done = spawnSync('/bin/sh', ['-c', stopLine(crypto.randomUUID().replaceAll('-', ''))], {
      timeout: 10_000,
    })
    expect(done.status).toBe(NOT_RUNNING_STATUS)
  })
})

// The temporary directories the guard's tables live in, removed after each test.
const tables: string[] = []

function guarded(table: string, ...entries: string[]): ReturnType<typeof spawnSync> {
  return spawnSync(
    '/bin/sh',
    [
      '-c',
      MOUNT_GUARD,
      'sh',
      '',
      'command not found',
      '',
      table,
      ...entries,
      '--',
      '/bin/echo',
      'ran',
    ],
    {
      env: { PATH: '/nowhere' },
      encoding: 'utf8',
      timeout: 10_000,
    },
  )
}

function expected(prefix: string, source: string, kind: string): string[] {
  return [mountField(prefix), mountField(source, true), kind, `lost ${prefix}`]
}

function tableDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-mounts-'))
  tables.push(dir)
  return dir
}

function tableOf(rows: string): string {
  const table = join(tableDir(), 'mounts')
  writeFileSync(table, rows)
  return table
}

describe('MOUNT_GUARD', () => {
  afterEach(() => {
    for (const dir of tables.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('escapes what the kernel escapes', () => {
    expect(mountField('/a b\tc\nd\\e#')).toBe('/a\\040b\\011c\\012d\\134e#')
    expect(mountField('m:/a b#', true)).toBe('m:/a\\040b\\043')
  })

  // The guard runs the program once every mount it expects is on top, read
  // through the kernel's escapes, with only sh's builtins on the PATH.
  it('runs the program over its mounts', () => {
    const table = tableOf(
      'mirage-x:/my\\040notes /my\\040notes fuse.sshfs rw 0 0\n' + 'tmpfs /a\\134b tmpfs rw 0 0\n',
    )
    const done = guarded(
      table,
      ...expected('/my notes', 'mirage-x:/my notes', 'fuse.sshfs'),
      ...expected('/a\\b', 'tmpfs', 'tmpfs'),
    )
    expect([done.status, done.stdout, done.stderr]).toEqual([0, 'ran\n', ''])
  })

  // The kernel escapes a # in a source, never in a mountpoint; an older mount
  // under ours is no matter.
  it.each([
    ['hash', 'mirage-x:/a\\043b /a#b fuse.sshfs rw 0 0\n', '/a#b', 'mirage-x:/a#b'],
    [
      'over an older mount',
      'tmpfs /data tmpfs rw 0 0\nmirage-x:/data /data fuse.sshfs rw 0 0\n',
      '/data',
      'mirage-x:/data',
    ],
  ])('runs over the top mount (%s)', (_name, rows, prefix, source) => {
    const done = guarded(tableOf(rows), ...expected(prefix, source, 'fuse.sshfs'))
    expect([done.status, done.stdout, done.stderr]).toEqual([0, 'ran\n', ''])
  })

  // The guard's own names never reach the program's environment.
  it('hands the program its environment', () => {
    const words = ['t', 'f', 's', 'm', 'k', 'o']
    const done = spawnSync(
      '/bin/sh',
      [
        '-c',
        MOUNT_GUARD,
        'sh',
        '',
        'command not found',
        '',
        tableOf('mirage-x:/data /data fuse.sshfs rw 0 0\n'),
        ...expected('/data', 'mirage-x:/data', 'fuse.sshfs'),
        '--',
        '/usr/bin/env',
      ],
      {
        env: { PATH: '/nowhere', ...Object.fromEntries(words.map((w) => [w, `keep-${w}`])) },
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    expect(done.status).toBe(0)
    const lines = done.stdout.split('\n')
    for (const w of words) expect(lines).toContain(`${w}=keep-${w}`)
  })

  it('checks every mount', () => {
    const done = guarded(
      tableOf('mirage-x:/data /data fuse.sshfs rw 0 0\n'),
      ...expected('/data', 'mirage-x:/data', 'fuse.sshfs'),
      ...expected('/a\\b', 'tmpfs', 'tmpfs'),
    )
    expect([done.status, done.stdout, done.stderr]).toEqual([126, '', 'lost /a\\b\n'])
  })

  it.each([
    ['gone', ''],
    ['another source', 'mirage-y:/data /data fuse.sshfs rw 0 0\n'],
    ['another type', 'mirage-x:/data /data tmpfs rw 0 0\n'],
    ['covered', 'mirage-x:/data /data fuse.sshfs rw 0 0\ntmpfs /data tmpfs rw 0 0\n'],
  ])('refuses a mount not on top (%s)', (_name, rows) => {
    const done = guarded(tableOf(rows), ...expected('/data', 'mirage-x:/data', 'fuse.sshfs'))
    expect([done.status, done.stdout, done.stderr]).toEqual([126, '', 'lost /data\n'])
  })

  it('refuses without a mount table', () => {
    const missing = join(tableDir(), 'missing')
    const done = guarded(missing, ...expected('/data', 'mirage-x:/data', 'fuse.sshfs'))
    expect([done.status, done.stdout, done.stderr]).toEqual([126, '', 'lost /data\n'])
  })
})

// A line the machine's own shell writes (no encoder there) is not base64
// and comes back as it is, between the decoded lines; a blank line adds
// nothing.
describe('decodeOutput', () => {
  it('keeps a plain line as it is', () => {
    const text = 'YQ==\r\nmirage: no base64\n\nAP8=\n'
    expect([...decodeOutput(text)]).toEqual([
      ...new TextEncoder().encode('amirage: no base64\n'),
      0,
      255,
    ])
  })
  it('keeps a plain line longer in bytes than in characters', () => {
    expect(new TextDecoder().decode(decodeOutput('mirage: é€'))).toBe('mirage: é€\n')
  })
})

// A sandbox without dd or base64 runs nothing: the script says so in plain
// text and exits 127.
describe('ENCODE_OUTPUT', () => {
  it('runs nothing in a sandbox without the encoder', () => {
    const empty = mkdtempSync(join(tmpdir(), 'mirage-noenc-'))
    try {
      const script = ENCODE_OUTPUT.replaceAll(TOOLS_PATH, empty)
      const done = spawnSync('/bin/sh', ['-c', script, 'sh', '/bin/sh', '-c', 'echo ran'], {
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect([done.status, done.stdout, done.stderr]).toEqual([
        127,
        '',
        'mirage: the machine needs dd and base64 to return output\n',
      ])
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  })
})

describe('SSHFS_UNSIZED_OPTIONS', () => {
  it('keeps no attributes and the rest as SSHFS_OPTIONS does', () => {
    const rest = SSHFS_OPTIONS.split(',').filter((o) => o !== 'attr_timeout=1')
    expect(new Set(SSHFS_UNSIZED_OPTIONS.split(','))).toEqual(new Set([...rest, 'attr_timeout=0']))
  })
})

describe('SSHFS_OPTIONS', () => {
  it('keeps names and attributes a second and never contents', () => {
    expect(SSHFS_OPTIONS.split(',')).toEqual(
      expect.arrayContaining([
        'attr_timeout=1',
        'entry_timeout=1',
        'negative_timeout=1',
        'dir_cache=no',
        'direct_io',
      ]),
    )
  })
})

// Stand-ins for the tools SSHFS_LINE calls, on a PATH of their own: sudo runs
// what it is given when SUDO_OK is set, apt-get installs sshfs only once its
// lists were updated, and every call is logged.
const FAKE_TOOLS: Record<string, string> = {
  id: '#!/bin/sh\necho "${FAKE_UID:-1000}"\n',
  sudo: '#!/bin/sh\n[ -n "$SUDO_OK" ] || exit 1\n[ "$1" = -n ] && shift\n[ "$1" = true ] && exit 0\nexec "$@"\n',
  env: '#!/bin/sh\nwhile case "$1" in *=*) true;; *) false;; esac; do export "$1"; shift; done\nexec "$@"\n',
  'apt-get':
    '#!/bin/sh\necho "apt-get $*" >> "$LOG"\n' +
    'case " $* " in *" update "*) : > "$TOOLS/lists"; exit 0;; esac\n' +
    '[ -f "$TOOLS/lists" ] || exit 100\n' +
    'printf \'#!/bin/sh\\n\' > "$TOOLS/sshfs"\n' +
    '/bin/chmod +x "$TOOLS/sshfs"\n',
}

describe('SSHFS_LINE', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const tools = (names: string[], files: string[] = []): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-sshfs-'))
    dirs.push(dir)
    for (const name of names) {
      writeFileSync(join(dir, name), FAKE_TOOLS[name] ?? '')
      chmodSync(join(dir, name), 0o755)
    }
    for (const name of files) {
      writeFileSync(join(dir, name), '#!/bin/sh\n')
      chmodSync(join(dir, name), 0o755)
    }
    writeFileSync(join(dir, 'log'), '')
    return dir
  }

  const line = (dir: string, env: Record<string, string> = {}): [number | null, string[]] => {
    const done = spawnSync('/bin/sh', ['-c', SSHFS_LINE], {
      env: { PATH: dir, TOOLS: dir, LOG: join(dir, 'log'), ...env },
    })
    const log = readFileSync(join(dir, 'log'), 'utf8')
    return [done.status, log.split('\n').filter((row) => row !== '')]
  }

  it('leaves a machine that has sshfs alone', () => {
    expect(line(tools(['id', 'apt-get'], ['sshfs']))).toEqual([0, []])
  })
  it('installs through sudo from fresh lists', () => {
    expect(line(tools(['id', 'sudo', 'env', 'apt-get']), { SUDO_OK: '1' })).toEqual([
      0,
      [
        'apt-get -y -qq install --no-install-recommends sshfs',
        'apt-get -y -qq update',
        'apt-get -y -qq install --no-install-recommends sshfs',
      ],
    ])
  })
  it('installs as root without sudo', () => {
    const dir = tools(['id', 'env', 'apt-get'], ['lists'])
    expect(line(dir, { FAKE_UID: '0' })).toEqual([
      0,
      ['apt-get -y -qq install --no-install-recommends sshfs'],
    ])
  })
  it.each([
    ['no sudo', ['id', 'sudo', 'env', 'apt-get'], {}],
    ['no package manager', ['id', 'sudo', 'env'], { SUDO_OK: '1' }],
  ])('fails when it cannot install: %s', (_, names, env) => {
    expect(line(tools(names), env)).toEqual([1, []])
  })
})

// Stand-ins for the downloads MIRAGE_FUSE_LINE makes, on a PATH of their own:
// each logs its call and prints the package, curl only its first 60 bytes when
// told to cut the download short.
const FUSE = `#!/bin/sh\necho "mirage-fuse 0 fsproto ${String(FSPROTO_VERSION)}"\n`
const FAKE_INSTALLERS: Record<string, string> = {
  curl:
    '#!/bin/sh\necho "curl $*" >> "$LOG"\n' +
    '[ -z "$CUT" ] || { /usr/bin/head -c 60 "$PACKAGE"; exit 18; }\n' +
    '/bin/cat "$PACKAGE"\n',
  wget: '#!/bin/sh\necho "wget $*" >> "$LOG"\n/bin/cat "$PACKAGE"\n',
}

describe('MIRAGE_FUSE_LINE', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const machine = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-fuse-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'bin'))
    writeFileSync(join(dir, 'log'), '')
    return dir
  }

  const line = (
    dir: string,
    names: string[],
    env: Record<string, string> = {},
  ): [number | null, string[]] => {
    for (const name of names) {
      writeFileSync(join(dir, 'bin', name), FAKE_INSTALLERS[name] ?? '')
      chmodSync(join(dir, 'bin', name), 0o755)
    }
    const done = spawnSync('/bin/sh', ['-c', MIRAGE_FUSE_LINE], {
      env: { PATH: join(dir, 'bin'), HOME: join(dir, 'home'), LOG: join(dir, 'log'), ...env },
    })
    const log = readFileSync(join(dir, 'log'), 'utf8')
    return [done.status, log.split('\n').filter((row) => row !== '')]
  }

  it('is the npm spelling of this release', () => {
    const cargo = readFileSync(join(import.meta.dirname, '../../../../../rust/Cargo.toml'), 'utf8')
    expect(cargo).toContain(`\nversion = "${MIRAGE_FUSE_VERSION}"\n`)
  })
  it('leaves a machine that has it alone', () => {
    const dir = machine()
    writeFileSync(join(dir, 'bin', 'mirage-fuse'), FUSE)
    chmodSync(join(dir, 'bin', 'mirage-fuse'), 0o755)
    expect(line(dir, ['curl', 'wget'])).toEqual([0, []])
  })
  it('replaces one speaking another fsproto', () => {
    const dir = machine()
    const stale = join(dir, 'home', '.mirage', 'bin', 'mirage-fuse')
    mkdirSync(join(dir, 'home', '.mirage', 'bin'), { recursive: true })
    writeFileSync(stale, '#!/bin/sh\necho "mirage-fuse 0 fsproto 0"\n')
    chmodSync(stale, 0o755)
    const [code, calls] = line(dir, ['curl'], { PACKAGE: packaged(dir) })
    expect([code, calls.length]).toEqual([0, 1])
    expect(readFileSync(stale, 'utf8')).not.toContain('fsproto 0')
  })
  it('takes the PATH one past a stale home one', () => {
    const dir = machine()
    const home = join(dir, 'home')
    const stale = join(home, '.mirage', 'bin', 'mirage-fuse')
    mkdirSync(join(home, '.mirage', 'bin'), { recursive: true })
    writeFileSync(stale, '#!/bin/sh\necho "mirage-fuse 0 fsproto 0"\n')
    chmodSync(stale, 0o755)
    const fuse = join(dir, 'bin', 'mirage-fuse')
    writeFileSync(fuse, FUSE)
    chmodSync(fuse, 0o755)
    expect(line(dir, [])).toEqual([0, []])
    const found = spawnSync('/bin/sh', ['-c', `${MIRAGE_FUSE_FIND}printf %s "$f"`], {
      env: { PATH: join(dir, 'bin'), HOME: home },
      encoding: 'utf8',
    })
    expect(found.stdout).toBe(fuse)
  })
  function packaged(dir: string): string {
    mkdirSync(join(dir, 'package', 'bin'), { recursive: true })
    writeFileSync(join(dir, 'package', 'package.json'), '{}')
    writeFileSync(join(dir, 'package', 'bin', 'mirage-fuse'), FUSE, { mode: 0o755 })
    const PACKAGE = join(dir, 'package.tgz')
    expect(spawnSync('tar', ['-czf', PACKAGE, '-C', dir, 'package']).status).toBe(0)
    for (const name of ['mkdir', 'tar', 'gzip']) {
      const path = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout
      symlinkSync(path.trim(), join(dir, 'bin', name))
    }
    return PACKAGE
  }
  it.each([
    ['curl', '-fsSL'],
    ['wget', '-qO-'],
  ])('unpacks the npm package with %s', (tool, flags) => {
    const dir = machine()
    const PACKAGE = packaged(dir)
    expect(line(dir, [tool], { PACKAGE })).toEqual([0, [`${tool} ${flags} ${MIRAGE_FUSE_PACKAGE}`]])
    expect(readdirSync(join(dir, 'home', '.mirage'))).toEqual(['bin'])
  })
  it('takes wget after a download cut short', () => {
    const dir = machine()
    const PACKAGE = packaged(dir)
    const [code, calls] = line(dir, ['curl', 'wget'], { PACKAGE, CUT: '1' })
    expect([code, calls.map((call) => call.split(' ')[0])]).toEqual([0, ['curl', 'wget']])
  })
  it('fails with nothing to install with', () => {
    expect(line(machine(), [])).toEqual([1, []])
  })
})

const onMac = process.platform === 'darwin' ? describe : describe.skip

function sh(line: string): { status: number; stdout: string } {
  const done = spawnSync('/bin/sh', ['-c', line], { encoding: 'utf8' })
  return { status: done.status ?? 1, stdout: done.stdout }
}

// The tag, pid and parent of each row a scan prints.
function scanned(stdout: string): [string, number, number][] {
  return stdout
    .split('\n')
    .filter((row) => row.startsWith('M '))
    .map((row) => {
      const [, tag = '', pid = '', ppid = ''] = row.split(' ')
      return [tag, Number(pid), Number(ppid)]
    })
}

async function settled(child: ReturnType<typeof spawn>): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode
  return new Promise((resolve) =>
    child.on('exit', (code) => {
      resolve(code)
    }),
  )
}

onMac('a Mac', () => {
  it('knows a run by its program and what runs under it', async () => {
    const tagged = { ...process.env, [PROCESS]: 'w1:9' }
    const untagged = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name !== PROCESS),
    )
    const wrapper = spawn('/bin/sh', ['-c', '/bin/sleep 30', 'sh', `${PROCESS}=w1:9`], {
      env: untagged,
    })
    const other = spawn('/bin/sh', ['-c', 'exec /bin/sleep 31'], {
      env: { ...process.env, [PROCESS]: 'w1:90' },
    })
    const program = spawn('/bin/sh', ['-c', '/bin/sleep 32 & wait'], { env: tagged })
    try {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const pid = program.pid ?? 0
      const started = Number(sh(darwinStart(String(pid))).stdout)
      const rows = scanned(sh(scanLine('w1', new Map([[pid, ['w1:9', started]]]))).stdout)
      expect(
        new Set(rows.map(([tag, row, parent]) => `${tag} ${String(parent === pid || row)}`)),
      ).toEqual(new Set([`w1:9 ${String(pid)}`, 'w1:9 true']))
      expect(sh(signalLine({ pid, started: started + 100 }, 0)).status).toBe(NOT_RUNNING_STATUS)
      expect(sh(signalLine({ pid, started }, 0)).status).toBe(0)
      expect(sh(stopLine('w1:9', 15, { pid, started })).status).toBe(0)
      await settled(program)
      expect(sh(stopLine('w1:9', 15, { pid, started })).status).toBe(NOT_RUNNING_STATUS)
      for (const child of [wrapper, other]) {
        expect(sh(`ps -o state= -p ${String(child.pid ?? 0)}`).stdout.trim()).toMatch(/^[^Z]/)
      }
    } finally {
      for (const child of [wrapper, other, program]) child.kill('SIGKILL')
      await Promise.all([wrapper, other, program].map((child) => settled(child)))
    }
  })

  it('stops what outlives the program', async () => {
    const untagged = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name !== PROCESS),
    )
    const dir = mkdtempSync(join(tmpdir(), 'mirage-stop-'))
    const pidfile = join(dir, 'child')
    const program = spawn(
      '/bin/sh',
      [
        '-c',
        '/bin/sh -c \'trap "" TERM; echo $$ > "$1"; while :; do /bin/sleep 0.05; done\' sh "$0" & wait',
        pidfile,
      ],
      { env: untagged },
    )
    let child = 0
    try {
      for (let i = 0; i < 50 && child === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        child = Number(sh(`cat '${pidfile}' 2>/dev/null`).stdout.trim())
      }
      const pid = program.pid ?? 0
      const started = Number(sh(darwinStart(String(pid))).stdout)
      expect(sh(stopLine('w1:9', 15, { pid, started })).status).toBe(0)
      await settled(program)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(sh(`kill -0 ${String(child)}`).status).not.toBe(0)
    } finally {
      program.kill('SIGKILL')
      await settled(program)
      if (child) sh(`kill -KILL ${String(child)}`)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('ENV_PRELUDE', () => {
  it('sets each value exactly and passes on the rest of the input', () => {
    const env = {
      PEM: '-----BEGIN-----\nab\'c"d $HOME `id` \\n\\\n\n',
      EMPTY: '',
      mirage_line: 'kept',
      SPACE: '  a  ',
    }
    const script = 'printf "%s|" "$PEM" "$EMPTY" "$mirage_line" "$SPACE"; cat'
    const [program = '', ...args] = envArgv(env, ['/bin/sh', '-c', script])
    const done = spawnSync(program, args, {
      input: Buffer.concat([envInput(env), Buffer.from('rest\n')]),
    })
    expect(done.status).toBe(0)
    expect(done.stdout.toString()).toBe(`${Object.values(env).join('|')}|rest\n`)
    expect(envArgv({}, ['true'])).toEqual(['true'])
  })

  it.each(['/bin/sh', 'bash'])('leaves a name the shell cannot set, under %s', (shell) => {
    const dir = mkdtempSync(join(tmpdir(), 'env-prelude-'))
    try {
      const env = {
        TOKEN: 'sample-token',
        '$(touch pwned)': 'x',
        'a.b': 'sample-secret',
        '-p': 'x',
        UID: '0',
        SEEN: 'yes',
      }
      const [, ...args] = envArgv(env, ['/bin/sh', '-c', 'printf "%s" "$SEEN"'])
      const done = spawnSync(shell, args, { input: envInput(env), cwd: dir })
      expect([done.status, done.stdout.toString()]).toEqual([0, 'yes'])
      expect(done.stderr.toString()).toContain('$(touch pwned)')
      expect(done.stderr.toString()).toContain('a.b')
      expect(done.stderr.toString()).toContain('-p')
      expect(done.stderr.toString()).not.toContain('sample-secret')
      expect(done.stderr.toString()).not.toContain('sample-token')
      expect(existsSync(join(dir, 'pwned'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['/bin/sh', 'bash'])('never runs a value bash counts as a number, under %s', (shell) => {
    const dir = mkdtempSync(join(tmpdir(), 'env-prelude-'))
    try {
      const value = 'a[$(touch ran)]'
      const plain = { RANDOM: value, SRANDOM: value, mirage_env: 'kept' }
      const env = { OPTIND: value, ...plain }
      const [, ...args] = envArgv(env, ['env'])
      const done = spawnSync(shell, args, { input: envInput(env), cwd: dir })
      const listed = done.stdout.toString().split('\n')
      for (const [name, set] of Object.entries(plain)) expect(listed).toContain(`${name}=${set}`)
      expect(existsSync(join(dir, 'ran'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('hands no script to a command whose image exports its names', () => {
    const env = { SEEN: 'yes' }
    const script = 'printf "%s|%s|%s" "$SEEN" "${mirage_env-unset}" "${mirage_line-unset}"'
    const [program = '', ...args] = envArgv(env, ['/bin/sh', '-c', script])
    const done = spawnSync(program, args, {
      input: envInput(env),
      env: { ...process.env, mirage_env: 'image', mirage_line: 'image' },
    })
    expect(done.stdout.toString()).toBe('yes|unset|unset')
  })

  it('runs nothing when its input ends before its variables do', () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-prelude-'))
    try {
      const env = { SEEN: 'yes' }
      const [program = '', ...args] = envArgv(env, ['touch', 'ran'])
      for (const cut of [envInput(env).subarray(0, -1), envInput(env).subarray(0, -3)]) {
        expect(spawnSync(program, args, { input: cut, cwd: dir }).status).toBe(126)
      }
      expect(existsSync(join(dir, 'ran'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
