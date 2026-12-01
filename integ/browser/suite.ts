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

import { AST_GREP } from '@struktoai/mirage-browser/clis/ast_grep'
import { OFFICECLI } from '@struktoai/mirage-browser/clis/office'
import { PDFINFO, PDFTOTEXT } from '@struktoai/mirage-browser/clis/pdf'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { Channel } from '@struktoai/mirage-core/shell/console/index'
import { asyncContextIsolatesTasks } from '@struktoai/mirage-core/utils/async_context'
import { CLI, CLIHandler } from '@struktoai/mirage-core/commands/cli/types'
import { CommandSpec } from '@struktoai/mirage-core/commands/spec/types'
import { IOResult } from '@struktoai/mirage-core/io/types'
import { DiffRequest } from '@struktoai/mirage-core/rs/diff_worker'
import {
  buildRuntime,
  JobConsole,
  MountMode,
  RAMVFS,
  S3VFS,
  Workspace,
  type S3Config,
} from '@struktoai/mirage-browser'
import {
  bindMount,
  compare,
  runCase,
  type Case,
  type ExecWorkspace,
} from '../runners/typescript/execution.ts'
import substitutionScope from '../bash/cmdsub/scope.json'
import targetCatalog from '../targets.json'
import assignmentRedirect from '../bash/assign/redirect.json'
import unset from '../bash/builtin/unset.json'
import substitutionStatus from '../bash/cmdsub/status.json'
import commandFunction from '../bash/command/function.json'
import commandRun from '../bash/command/run.json'
import jobsBackground from '../bash/jobs/bg.json'
import jobsOutput from '../bash/jobs/output.json'
import nestedSyntax from '../bash/quoted/nested_subshell.json'
import quotingSyntax from '../bash/syntax/quoting.json'
import pipelineStatus from '../bash/param/pipestatus.json'
import traps from '../bash/trap/exit.json'
import processStreams from '../bash/procsub/stream.json'
import rgShared from '../unix/rg/shared_engine.json'
import diffShared from '../unix/diff/shared_engine.json'
import printfBasic from '../bash/printf/basic.json'
import printfAssignments from '../bash/printf/vflag.json'
import printfShared from '../bash/printf/shared.json'
import printfOptions from '../unix/printf/unknown_option.json'
import officeCorpus from '../cli/office.json'
import pdfCorpus from '../cli/pdf.json'
import { POLICY_CHECKS } from './policy.ts'

export interface Outcome {
  name: string
  error?: string
}

type Check = (ws: Workspace) => Promise<void>

const DEC = new TextDecoder()

function workspace(): Workspace {
  return new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
}

function equal(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

async function shell(
  ws: Workspace,
  command: string,
  options: Parameters<Workspace['shell']>[1] = {},
): Promise<[number, string, string]> {
  const result = await ws.shell(command, options)
  return [result.exitCode, result.stdoutText, result.stderrText]
}

async function aborted(running: Promise<unknown>): Promise<string> {
  try {
    await running
  } catch (error) {
    return error instanceof Error ? error.name : String(error)
  }
  return 'settled'
}

async function settle(ready: () => Promise<boolean>): Promise<void> {
  const deadline = performance.now() + 5000
  while (!(await ready())) {
    if (performance.now() > deadline) throw new Error('timed out waiting for the line to start')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function battery(): [string, Check][] {
  const files = [
    traps,
    processStreams,
    rgShared,
    diffShared,
    printfBasic,
    printfAssignments,
    printfShared,
    printfOptions,
    substitutionScope,
    assignmentRedirect,
    unset,
    substitutionStatus,
    commandRun,
    commandFunction,
    jobsBackground,
    jobsOutput,
    nestedSyntax,
    quotingSyntax,
    pipelineStatus,
  ]
  return files.flatMap((file) =>
    (file.cases as unknown as Case[]).map((c): [string, Check] => [
      c.id,
      async (ws) => {
        const bound = bindMount(c, '/data')
        const run = await runCase(ws as unknown as ExecWorkspace, bound)
        equal(compare(bound, run.exitCode, run.out, run.err, run.elapsed, run.checkOut), [])
      },
    ]),
  )
}

/** The files of each fixture folder the office and pdf cases seed `/docs` with. */
const FIXTURE_FILES: Record<string, string[]> = {
  'office/v1': ['deck.pptx', 'lines.xlsx', 'memo.docx'],
  'office/hostile': ['large-slide.pptx', 'orphan.docx', 'paras.docx'],
  'pdf/v1': [
    'cjk.pdf',
    'far.pdf',
    'locked.pdf',
    'notes.pdf',
    'report.pdf',
    'scan.pdf',
    'secret.pdf',
  ],
  'pdf/hostile': ['form.pdf'],
}

interface DocsTarget {
  id: string
  max_memory?: number
  mounts: { path: string; fixture?: string }[]
}

/**
 * A case's workspace as its target sets it: the fixture `/docs` holds, its
 * files, and the target's max_memory when it caps one.
 */
function docsOf(c: Case): { fixture: string; files: string[]; maxMemory?: number } {
  const target = (targetCatalog.targets as DocsTarget[]).find((t) => c.targets.includes(t.id))
  const fixture = target?.mounts.find((m) => m.path === '/docs')?.fixture ?? ''
  const files = FIXTURE_FILES[fixture]
  if (files === undefined) throw new Error(`${c.id}: no files listed for fixture ${fixture}`)
  return {
    fixture,
    files,
    ...(target?.max_memory !== undefined ? { maxMemory: target.max_memory } : {}),
  }
}

/**
 * The office CLI's corpus cases, each on a workspace of its own with its
 * target's mounts and the Office files the page's server serves seeded.
 */
function officeBattery(): [string, Check][] {
  return (officeCorpus.cases as unknown as Case[]).map((c): [string, Check] => [
    c.id,
    async () => {
      const docs = docsOf(c)
      const ws = new Workspace(
        { '/scratch': new RAMVFS(), '/docs': new RAMVFS() },
        {
          mode: MountMode.WRITE,
          ...(docs.maxMemory !== undefined ? { maxMemory: docs.maxMemory } : {}),
        },
      )
      try {
        ws.registerCli(OFFICECLI.spec.name, OFFICECLI)
        for (const name of docs.files) {
          const response = await fetch(`/${docs.fixture}/${name}`)
          if (!response.ok)
            throw new Error(`/${docs.fixture}/${name} answered ${String(response.status)}`)
          const stdin = new Uint8Array(await response.arrayBuffer())
          equal(await shell(ws, `tee /docs/${name} > /dev/null`, { stdin }), [0, '', ''])
        }
        const run = await runCase(ws as unknown as ExecWorkspace, c)
        equal(compare(c, run.exitCode, run.out, run.err, run.elapsed, run.checkOut), [])
      } finally {
        await ws.close()
      }
    },
  ])
}

/**
 * The pdftotext and pdfinfo corpus cases, each on a workspace of its own
 * with its target's mounts and the PDF files the page's server serves
 * seeded.
 */
function pdfBattery(): [string, Check][] {
  return (pdfCorpus.cases as unknown as Case[]).map((c): [string, Check] => [
    c.id,
    async () => {
      const docs = docsOf(c)
      const ws = new Workspace(
        { '/scratch': new RAMVFS(), '/docs': new RAMVFS() },
        {
          mode: MountMode.WRITE,
          ...(docs.maxMemory !== undefined ? { maxMemory: docs.maxMemory } : {}),
        },
      )
      try {
        ws.registerCli('pdftotext', PDFTOTEXT)
        ws.registerCli('pdfinfo', PDFINFO)
        for (const name of docs.files) {
          const response = await fetch(`/${docs.fixture}/${name}`)
          if (!response.ok)
            throw new Error(`/${docs.fixture}/${name} answered ${String(response.status)}`)
          const stdin = new Uint8Array(await response.arrayBuffer())
          equal(await shell(ws, `tee /docs/${name} > /dev/null`, { stdin }), [0, '', ''])
        }
        const run = await runCase(ws as unknown as ExecWorkspace, c)
        equal(compare(c, run.exitCode, run.out, run.err, run.elapsed, run.checkOut), [])
      } finally {
        await ws.close()
      }
    },
  ])
}

const CHECKS: [string, Check][] = [
  [
    'ast-grep uses the browser workspace and recovers after a parser refusal',
    async (ws) => {
      ws.registerCli('ast-grep', AST_GREP)
      ws.registerCli('sg-large', AST_GREP, { max_memory: '32MB' })
      await ws.vfs.write(
        '/data/functions.ts',
        new TextEncoder().encode('export function f(x:number){return x+1}\n'.repeat(6000)),
      )
      equal(
        await shell(
          ws,
          'sg-large run -k function_declaration --files-with-matches /data/functions.ts',
        ),
        [0, '/data/functions.ts\n', ''],
      )
      await ws.vfs.write(
        '/data/example.ts',
        new TextEncoder().encode('export function f(){foo(1)}\n'),
      )
      await ws.vfs.write('/data/dense.ts', new TextEncoder().encode('foo(1);\n'.repeat(100000)))
      equal(await shell(ws, "ast-grep -p 'foo($X)' /data/dense.ts"), [
        1,
        '',
        'ast-grep: parser resource limit exceeded\n',
      ])
      equal(await shell(ws, "ast-grep -p 'foo($X)' /data/example.ts"), [
        0,
        '/data/example.ts:1:export function f(){foo(1)}\n',
        '',
      ])
    },
  ],
  ...POLICY_CHECKS,
  [
    'diff workers are reused, expire while idle and belong to their workspace',
    async (ws) => {
      const NativeWorker = globalThis.Worker
      const started: Worker[] = []
      const stopped = new Set<Worker>()
      globalThis.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          started.push(this)
        }

        override terminate(): void {
          super.terminate()
          stopped.add(this)
        }
      }
      const peer = workspace()
      try {
        const command = 'echo a > /data/a; echo b > /data/b; diff /data/a /data/b'
        const expected = [1, '1c1\n< a\n---\n> b\n', '']
        equal(await shell(ws, command), expected)
        equal(await shell(ws, 'diff /data/a /data/b'), expected)
        equal(started.length, 1)
        equal(await shell(peer, command), expected)
        equal(started.length, 2)
        await peer.close()
        equal(stopped.size, 1)
        equal(await shell(ws, 'diff /data/a /data/b'), expected)
        equal(started.length, 2)
        await settle(async () => stopped.size === 2)
        equal(await shell(ws, 'diff /data/a /data/b'), expected)
        equal(started.length, 3)
        await ws.close()
        equal(stopped.size, 3)
      } finally {
        await Promise.allSettled([ws.close(), peer.close()])
        globalThis.Worker = NativeWorker
      }
    },
  ],
  [
    'diff reports unavailable workers and recovers when creation becomes available',
    async (ws) => {
      const NativeWorker = globalThis.Worker
      let attempts = 0
      globalThis.Worker = new Proxy(NativeWorker, {
        construct() {
          attempts += 1
          throw new DOMException('worker creation denied', 'SecurityError')
        },
      })
      try {
        const denied = await shell(ws, 'echo a > /data/a; echo b > /data/b; diff /data/a /data/b')
        equal(denied.slice(0, 2), [2, ''])
        equal(denied[2].includes('worker creation denied'), true)
        equal(attempts, 1)
      } finally {
        globalThis.Worker = NativeWorker
      }
      equal(await shell(ws, 'diff /data/a /data/b'), [1, '1c1\n< a\n---\n> b\n', ''])
    },
  ],
  [
    'an active diff can be cancelled while the page remains responsive and reused',
    async (ws) => {
      equal(await shell(ws, 'echo a > /data/a; echo b > /data/b'), [0, '', ''])
      const encode = new TextEncoder()
      await ws.vfs.write(
        '/data/old',
        encode.encode(
          Array.from({ length: 100_000 }, (_, index) => `old-${String(index)}\n`).join(''),
        ),
      )
      await ws.vfs.write(
        '/data/new',
        encode.encode(
          Array.from({ length: 100_000 }, (_, index) => `new-${String(index)}\n`).join(''),
        ),
      )
      const NativeWorker = globalThis.Worker
      const abort = new AbortController()
      let cancel: ReturnType<typeof setTimeout> | undefined
      let armed = false
      let ticks = 0
      let terminations = 0
      const timer = setInterval(() => {
        ticks += 1
      }, 1)
      globalThis.Worker = class extends NativeWorker {
        override postMessage(message: unknown, transfer: Transferable[]): void
        override postMessage(message: unknown, options?: StructuredSerializeOptions): void
        override postMessage(
          message: unknown,
          options?: Transferable[] | StructuredSerializeOptions,
        ): void {
          if (Array.isArray(options)) super.postMessage(message, options)
          else super.postMessage(message, options)
          if (
            typeof message !== 'object' ||
            message === null ||
            !('name' in message) ||
            message.name !== 'diffDispatch' ||
            !('args' in message) ||
            !Array.isArray(message.args)
          )
            return
          const request = DiffRequest.safeParse(message.args[0])
          if (request.success && request.data.kind === 'end' && request.data.index === 1) {
            armed = true
            ticks = 0
            cancel = setTimeout(() => abort.abort(), 15)
          }
        }

        override terminate(): void {
          super.terminate()
          terminations += 1
        }
      }
      try {
        equal(
          await aborted(shell(ws, 'diff /data/old /data/new', { signal: abort.signal })),
          'AbortError',
        )
        equal(armed, true)
        equal(ticks > 0, true)
        equal(terminations, 1)
        equal(await shell(ws, 'diff /data/a /data/b'), [1, '1c1\n< a\n---\n> b\n', ''])
      } finally {
        clearTimeout(cancel)
        clearInterval(timer)
        abort.abort()
        await ws.close()
        globalThis.Worker = NativeWorker
      }
    },
  ],
  [
    'cancelling rg on a long line releases the search',
    async (ws) => {
      await ws.vfs.write(
        '/data/rg-long',
        new TextEncoder().encode('a'.repeat(4 * 1024 * 1024) + '!\n'),
      )
      equal(await shell(ws, "rg 'event=[0-9]+.*status=fail' /data/rg-long"), [1, '', ''])
      const branches = Array.from({ length: 16 }, (_, index) => 'a'.repeat(index + 1)).join('|')
      const multiline = `^(${branches}|\\n)+b?$`
      await ws.vfs.write('/data/rg-multi-control', new TextEncoder().encode('aaa\naaa\n'))
      equal(await shell(ws, `rg -U -c '${multiline}' /data/rg-multi-control`), [0, '1\n', ''])
      // The lazy DFA reads the line in milliseconds; recording $1 over the
      // whole 4 MB match keeps the PikeVM busy past the cancel.
      for (const command of [
        `rg -r '$1' '^(${branches})+!$' /data/rg-long`,
        `rg -U -r '$1' '^(${branches}|\\n)+!$' /data/rg-long`,
      ]) {
        const abort = new AbortController()
        const running = ws.shell(command, { signal: abort.signal })
        setTimeout(() => abort.abort(), 25)
        equal(await aborted(running), 'AbortError')
        equal(await shell(ws, 'echo alive'), [0, 'alive\n', ''])
      }
    },
  ],
  [
    'overlapping sessions own their process-substitution descriptors',
    async (ws) => {
      ws.createSession('pipe-peer')
      let release!: () => void
      let enterBoth!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const both = new Promise<void>((resolve) => {
        enterBoth = resolve
      })
      let entered = 0
      ws.registerCli(
        'pipepause',
        new CLI({
          spec: new CommandSpec({ name: 'pipepause' }),
          handlers: {
            '': new CLIHandler({
              fn: async () => {
                if (++entered === 2) enterBoth()
                await held
                return [null, new IOResult()]
              },
            }),
          },
        }),
      )
      const left = shell(ws, 'cat <(pipepause; echo left) > >(cat)')
      const right = shell(ws, 'cat <(pipepause; echo right) > >(cat)', { sessionId: 'pipe-peer' })
      try {
        await both
        release()
        equal(await left, [0, 'left\n', ''])
        equal(await right, [0, 'right\n', ''])
        equal(await shell(ws, 'echo /dev/fd/*'), [0, '/dev/fd/*\n', ''])
      } finally {
        release()
        await Promise.allSettled([left, right])
      }
    },
  ],
  [
    'suspended sessions retain their permissions, umask and glob settings',
    async (ws) => {
      const loose = ws.createSession('loose')
      const tight = ws.createSession('tight', {
        profile: SessionProfile({
          mounts: { '/data': 'r' },
          paths: { hide: ['/data/private'] },
        }),
      })
      loose.umask = 0o022
      loose.shopts.dotglob = true
      loose.shopts.extglob = true
      tight.umask = 0o077
      let releaseLoose!: () => void
      let releaseTight!: () => void
      let enterBoth!: () => void
      const looseHeld = new Promise<void>((resolve) => {
        releaseLoose = resolve
      })
      const tightHeld = new Promise<void>((resolve) => {
        releaseTight = resolve
      })
      const bothEntered = new Promise<void>((resolve) => {
        enterBoth = resolve
      })
      let entered = 0
      ws.registerCli(
        'pause',
        new CLI({
          spec: new CommandSpec({ name: 'pause' }),
          handlers: {
            '': new CLIHandler({
              fn: async (_accessor, _paths, _texts, ctx) => {
                if (++entered === 2) enterBoth()
                await (ctx.env?.LABEL === 'loose' ? looseHeld : tightHeld)
                return [null, new IOResult()]
              },
            }),
          },
        }),
      )
      try {
        for (const name of ['a', 'b', '.hidden', 'private'])
          await ws.vfs.write(`/data/${name}`, name)
        const wide = shell(
          ws,
          'pause; mkdir /data/new; stat -c %a /data/new; echo /data/*; echo /data/@(a|b); p="/data/@(a|b)"; echo hi > $p',
          { sessionId: loose.sessionId, env: { LABEL: 'loose' } },
        )
        const narrow = shell(ws, 'pause; echo /data/*; mkdir /data/denied', {
          sessionId: tight.sessionId,
        })
        await bothEntered
        releaseLoose()
        const output = await wide
        releaseTight()
        const denied = await narrow
        equal(output.slice(0, 2), [
          1,
          '755\n/data/.hidden /data/a /data/b /data/new /data/private\n/data/a /data/b\n',
        ])
        equal(output[2].includes('ambiguous redirect'), true)
        equal(denied.slice(0, 2), [1, '/data/a /data/b /data/new\n'])
        equal(denied[2].includes('Read-only file system'), true)
      } finally {
        releaseLoose()
        releaseTight()
      }
    },
  ],
  [
    'bundled computation workers execute searches, jq, sort and diff',
    async (ws) => {
      equal(await shell(ws, "printf 'bbb\\n' | rg --count-matches 'a*|b+'"), [0, '4\n', ''])
      equal(await shell(ws, "printf 'abc\\n' | grep b"), [0, 'abc\n', ''])
      equal(await shell(ws, "printf '2\\n1\\n' | sort -n"), [0, '1\n2\n', ''])
      equal(await shell(ws, 'printf \'{"x":7}\' | jq .x'), [0, '7\n', ''])
      equal(await shell(ws, 'echo a > /data/a; echo b > /data/b; diff /data/a /data/b'), [
        1,
        '1c1\n< a\n---\n> b\n',
        '',
      ])
    },
  ],
  [
    'a run of costly grep -P searches can be interrupted between them',
    async (ws) => {
      const controller = new AbortController()
      const running = aborted(
        shell(ws, "seq 2000 | sed 's/.*/aaaaaaaaaaaaaaaaaax/' | grep -cP '^(a|a)+\\1c|x$'", {
          signal: controller.signal,
        }),
      )
      const timer = setTimeout(() => controller.abort(), 250)
      try {
        equal(await running, 'AbortError')
        equal(await shell(ws, 'echo ready'), [0, 'ready\n', ''])
      } finally {
        clearTimeout(timer)
        controller.abort()
      }
    },
  ],
  [
    'a slow back-reference grep can be interrupted',
    async (ws) => {
      const controller = new AbortController()
      const running = aborted(
        shell(ws, "printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!\\n' | grep -E '^(a*)*\\1b$'", {
          signal: controller.signal,
        }),
      )
      const timer = setTimeout(() => controller.abort(), 250)
      try {
        equal(await running, 'AbortError')
        equal(await shell(ws, 'echo ready'), [0, 'ready\n', ''])
      } finally {
        clearTimeout(timer)
        controller.abort()
      }
    },
  ],

  [
    'a page has no task-local async context',
    async () => {
      equal(asyncContextIsolatesTasks, false)
    },
  ],
  [
    'a suspended substitution keeps its writes off the parent',
    async (ws) => {
      let enter!: () => void, release!: () => void
      const entered = new Promise<void>((resolve) => {
        enter = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      ws.registerCli(
        'stall',
        new CLI({
          spec: new CommandSpec({ name: 'stall' }),
          handlers: {
            '': new CLIHandler({
              fn: async () => {
                enter()
                await gate
                return [null, new IOResult()]
              },
            }),
          },
        }),
      )
      const abort = new AbortController()
      const timeout = setTimeout(() => abort.abort(), 5000)
      const running = shell(ws, 'X=parent; value=$(X=child; stall; echo "$X"); echo "$X:$value"', {
        signal: abort.signal,
      })
      try {
        await Promise.race([
          entered,
          running.then(() => {
            throw new Error('substitution finished before reaching its gate')
          }),
        ])
        equal(ws.getSession(ws.defaultSessionId).env.X, 'parent')
        release()
        equal(await running, [0, 'parent:child\n', ''])
      } finally {
        release()
        clearTimeout(timeout)
        await Promise.allSettled([running])
      }
    },
  ],
  [
    'per-call env stays with its call under concurrency',
    async (ws) => {
      const [left, right] = await Promise.all([
        shell(ws, "sleep 0.01; eval 'echo $LABEL'; echo $(echo $LABEL)", {
          env: { LABEL: 'left' },
        }),
        shell(ws, "eval 'echo $LABEL'; sleep 0.02; echo $(echo $LABEL)", {
          env: { LABEL: 'right' },
        }),
      ])
      equal(
        [left, right],
        [
          [0, 'left\nleft\n', ''],
          [0, 'right\nright\n', ''],
        ],
      )
      equal(await shell(ws, 'echo ${LABEL-unset}'), [0, 'unset\n', ''])
    },
  ],
  [
    'two sessions meet and run their own exit traps',
    async (ws) => {
      ws.createSession('peer')
      const wait = (file: string): string =>
        `for i in $(seq 500); do [ -f /data/${file} ] && break; sleep 0.01; done`
      const met = await Promise.all([
        shell(ws, `echo left > /data/meet-left; ${wait('meet-right')}; cat /data/meet-right`),
        shell(ws, `echo right > /data/meet-right; ${wait('meet-left')}; cat /data/meet-left`, {
          sessionId: 'peer',
        }),
      ])
      equal(met, [
        [0, 'right\n', ''],
        [0, 'left\n', ''],
      ])
      const trap = (file: string): string =>
        `bash -c 'trap "sleep .01; echo $LABEL > /data/${file}" EXIT; echo body:$LABEL'`
      const bodies = await Promise.all([
        shell(ws, trap('trap-left'), { env: { LABEL: 'left' } }),
        shell(ws, trap('trap-right'), { env: { LABEL: 'right' }, sessionId: 'peer' }),
      ])
      equal(bodies, [
        [0, 'body:left\n', ''],
        [0, 'body:right\n', ''],
      ])
      equal(await shell(ws, 'cat /data/trap-left /data/trap-right; trap -p'), [
        0,
        'left\nright\n',
        '',
      ])
    },
  ],
  [
    'a background evaluation keeps its own fork',
    async (ws) => {
      equal(
        await shell(
          ws,
          `X=parent; { X=child; eval 'echo "$X"'; echo "$(echo "$X")"; } & wait; echo "$X"`,
        ),
        [0, 'child\nchild\nparent\n', ''],
      )
    },
  ],
  [
    'an aborted wait leaves the background job running',
    async (ws) => {
      await shell(ws, 'sleep 30 &')
      const abort = new AbortController()
      const waiting = ws.shell('wait', { signal: abort.signal })
      abort.abort()
      equal(await aborted(waiting), 'AbortError')
      equal(ws.jobTable.get(1, ws.defaultSessionId)?.state, 'running')
    },
  ],
  [
    'closing the workspace settles a running job and its console',
    async (ws) => {
      await shell(ws, 'sleep 30 &')
      const job = ws.jobTable.get(1, ws.defaultSessionId)
      if (job === null) throw new Error('missing job')
      const finished = job.console.waitFinished()
      await ws.close()
      await finished
      equal([job.state, job.signal], ['exited', 9])
    },
  ],
  [
    'cancelling a line stops it before its next write',
    async (ws) => {
      const sink = new JobConsole()
      const abort = new AbortController()
      const running = ws.shell('echo ready; sleep 30; echo BAD > /data/cancelled', {
        sink,
        signal: abort.signal,
      })
      await settle(async () => DEC.decode(await sink.snapshot(Channel.STDOUT)) === 'ready\n')
      abort.abort()
      equal(await aborted(running), 'AbortError')
      equal((await shell(ws, 'test -e /data/cancelled'))[0], 1)
      await sink.close()
    },
  ],
  [
    'a session sees no link into what it hides, and tests as test does',
    async (ws) => {
      await ws.vfs.write('/data/secret.txt', 'S3CR3T\n')
      await ws.vfs.write('/data/ok.txt', 'ok\n')
      await shell(ws, 'ln -s /data/secret.txt /data/lnk')
      const veil = ws.createSession('veil', {
        profile: SessionProfile({ paths: { hide: ['/data/secret.txt'] } }),
      })
      const seal = ws.createSession('seal', {
        profile: SessionProfile({
          commands: { '*': { decision: 'deny', reason: 'sealed', paths: ['/data/secret.txt'] } },
        }),
      })
      equal(
        await shell(
          ws,
          'readlink -f /data/lnk; [ -e /data/secret.txt ]; echo $?; [[ -L /data/lnk ]]; echo $?; ls /data',
          { sessionId: veil.sessionId },
        ),
        [0, '/data/lnk\n1\n1\nok.txt\n', ''],
      )
      equal(await shell(ws, 'rm -f /data/*; ls /data', { sessionId: veil.sessionId }), [0, '', ''])
      equal(await shell(ws, 'readlink /data/lnk'), [0, '/data/secret.txt\n', ''])
      equal(await shell(ws, '[ -e /data/secret.txt ]; echo $?', { sessionId: seal.sessionId }), [
        1,
        '',
        '[: /data/secret.txt: Permission denied\n',
      ])
    },
  ],
  ...battery(),
  ...officeBattery(),
  ...pdfBattery(),
]

/**
 * QuickJS as a page runs it: quickjs-ng's WASI build on a worker whose file
 * calls cross the page's service worker bridge. A file it writes lands,
 * its input arrives as a pipe hands it over, and a deadline stops a guest
 * that never yields.
 */
async function quickjsCheck(home: string): Promise<void> {
  const ws = new Workspace(
    { '/data': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [buildRuntime('quickjs', { config: { home } })],
    },
  )
  try {
    equal(await shell(ws, "node -e 'console.log(6 * 7)'"), [0, '42\n', ''])
    equal(await shell(ws, `node -e "std.writeFile('/data/k', 'kept')"; cat /data/k`), [
      0,
      'kept',
      '',
    ])
    equal(await shell(ws, "seq 100000 | node -e 'print(std.in.getline())'"), [0, '1\n', ''])
    equal(await shell(ws, "timeout 1 node -e 'for (;;) {}'; echo $?"), [0, '124\n', ''])
    equal(await shell(ws, "node -e 'console.log(1)'"), [0, '1\n', ''])
  } finally {
    await ws.close()
  }
}

/**
 * An object store as a page reaches it, through signed URLs, alone and with
 * a policy listening on the page's gateway. A delete answered 204 comes back
 * with an empty body stream in Chrome where Node gives none.
 */
async function s3Check(config: S3Config): Promise<void> {
  for (const policies of [[], [{ postNetwork: () => null }]]) {
    const ws = new Workspace(
      { '/s3': new S3VFS({ ...config, keyPrefix: `browser-${crypto.randomUUID()}/` }) },
      { mode: MountMode.WRITE, policies },
    )
    try {
      equal(await shell(ws, 'echo hi > /s3/a.txt; cat /s3/a.txt'), [0, 'hi\n', ''])
      equal(await shell(ws, 'rm /s3/a.txt'), [0, '', ''])
      equal(await shell(ws, '[ -e /s3/a.txt ]; echo $?'), [0, '1\n', ''])
    } finally {
      await ws.close()
    }
  }
}

/**
 * Run every check on a workspace of its own, recording each outcome,
 * QuickJS's when the page serves its module under `quickjsHome`, and an
 * object store's when `s3` names one.
 */
export async function runSuite(
  quickjsHome: string | null = null,
  s3: S3Config | null = null,
): Promise<Outcome[]> {
  const outcomes: Outcome[] = []
  for (const [name, check] of CHECKS) {
    const ws = workspace()
    try {
      await check(ws)
      outcomes.push({ name })
    } catch (error) {
      outcomes.push({ name, error: error instanceof Error ? error.message : String(error) })
    } finally {
      await ws.close()
    }
  }
  if (quickjsHome !== null) {
    const name = 'QuickJS runs on a worker over the page bridge'
    try {
      await quickjsCheck(quickjsHome)
      outcomes.push({ name })
    } catch (error) {
      outcomes.push({ name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  if (s3 !== null) {
    const name = 'an object store round-trips through the page gateway'
    try {
      await s3Check(s3)
      outcomes.push({ name })
    } catch (error) {
      outcomes.push({ name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return outcomes
}
