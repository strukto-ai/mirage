import { SharedInput } from '../io/async_line_iterator.ts'
import type { BytePipe } from '../io/pipe.ts'
import type { ByteSource, IOResult } from '../io/types.ts'
import type { JobTable } from '../execution/job/index.ts'
import type { ProcessHandle } from '../execution/process/handle.ts'
import type { Ask, Claimant, CommandContext, Deny, Occurrence, Route } from '../policy/types.ts'
import type { CodeControl } from '../runtime/types.ts'
import type { JobConsole } from '../shell/console/index.ts'
import type { TSNodeLike } from '../shell/types.ts'
import type { SessionState } from './session/session.ts'

export type ProcessSubLine = (
  text: string,
  options?: {
    stdin?: ByteSource | null
    sink?: JobConsole
    signal?: AbortSignal
    started?: (process: ProcessHandle, session: SessionState) => void
  },
) => Promise<IOResult>

/**
 * The one program writing a pipe a pipeline stage reads: the pipe, as the
 * stage is handed it; the program's words, null for one only known when it
 * runs; and the folder the pipeline started in, which the program runs from
 * whatever folder its reader moves to. `machine` is the machine the program
 * runs on, asked once for the pipe (`placed`): null before it is asked, and
 * for a program Mirage runs itself.
 */
export interface PipeWriter {
  readonly pipe: ByteSource
  readonly words: readonly (string | null)[]
  readonly cwd: string
  placed: boolean
  machine: string | null
  /**
   * Whether the config names that machine for the program (`configPins`),
   * rather than Mirage picking it; asked with `machine`.
   */
  pinned: boolean
  /**
   * The writer of the pipe the program reads in turn, whose machine its run
   * prefers, so it is placed as it runs (`gen | filter | sink`); null for a
   * first stage reading no pipe.
   */
  readonly upstream: PipeWriter | null
}

/**
 * What the command gate said, asked dry, about a test a construct evaluates
 * itself and then handed to the host to run: the test's own gate reads it in
 * place of asking again, so a policy's `preCommand` is asked once per run.
 * Mirrors Python's DryGate.
 */
export interface DryGate {
  /** The test's name and words. */
  readonly command: readonly string[]
  /** The test and its line, null outside a line. */
  readonly claimant: Claimant | null
  /** The context the chain was shown, its answer and every answer it came from. */
  readonly answer: readonly [CommandContext, Deny | Ask | null, (Deny | Ask | Route)[]]
}

/** Temporary state of one evaluation; never part of a session record. */
export class ExecutionFrame {
  // What the running statement's words have to say; the statement and where it
  // writes that, around its own redirects, null to keep it for the statement's
  // end; and what it wrote there already (`speak`).
  diagnostics: (string | Uint8Array)[] = []
  errors: readonly [TSNodeLike, JobConsole] | null = null
  spoken: Uint8Array[] = []
  cmdsubSeq = 0
  cmdsubStatus = 0
  processSub: ((node: TSNodeLike, executeLine: ProcessSubLine) => Promise<string>) | null = null
  // The cancel channel for work running under this evaluation: killing a
  // background job aborts it, and the mount layer folds it into the signal
  // handed to runtimes. fork() carries it so a job's whole subtree shares
  // one channel. Python needs no equivalent: kill cancels the asyncio task
  // and cancellation is ambient.
  abortSignal: AbortSignal | null = null
  lineTimeout: number | null = null
  // The process whose shell the evaluation runs in (a line, a subshell, a
  // pipeline stage, a nested shell, a job that runs commands of its own),
  // each program of which a signal the shell ignores still reaches; null
  // where the evaluation is one program run in place (`sleep 3 &`).
  shell: ProcessHandle | null = null
  codeControl: CodeControl | undefined
  // The report lines of the jobs a signal ended that the running command
  // reaped, which go out after its stderr, around a redirect of its own; a
  // command substitution's shell, and the shells it forks, make none
  // (`substitution`).
  reports: Uint8Array[] = []
  substitution = false
  // The processes the running command's substitutions started, each with the
  // `/dev/fd` path a `<( )` gave it, null for a `$( )`, which its program
  // reads; the commands a command runs (a function's body) keep its `<( )`,
  // as bash's inherit the descriptor.
  writers: (readonly [string | null, number])[] = []
  // The pipes of the `<( )` the running nodes hold open, which a command they
  // run may read by path (`f <(cmd)` running `cat "$1"`).
  substitutionPipes: BytePipe[] = []
  // The pipe a pipeline stage reads, which a program the stage starts reads
  // too while its standard input is still that pipe.
  stdin: ByteSource | null = null
  // What a `$( )` or `<( )` in the running node's words reads.
  fd0: ByteSource | null = null
  // The input a substitution only inherited (`forProgram`).
  inherited: SharedInput | null = null
  // The one program that writes that pipe (`gen | tee log`), null when the
  // stage before is anything else, and in a pipeline with no process table:
  // what the stage writes is about the machine that program runs on. A child
  // shell that reads the same pipe keeps it (`gen | (tee log)`).
  stdinWriter: PipeWriter | null = null
  // The id of the command a job or a pipeline stage runs as a whole, or one a
  // subshell is replaced by, whose redirects its shell never puts back: it ends
  // with the command, so bash keeps no copy of what they replace.
  ending: number | null = null
  // The job list of a pipeline stage that is one command, which lists its
  // shell's jobs until the command runs (`dropsJobs`).
  stageJobs: JobTable | null = null
  // The machines holding each folder a command of the line stood in, by
  // folder, asked once for the whole line and shared by every frame it forks
  // (`folderHolders`).
  folderHolders = new Map<string, string[]>()
  // What the gate said about the test a construct handed over, until that
  // test's own gate takes it.
  dryGate: DryGate | null = null

  /**
   * What the gate said about `command` where `claimant` stands, asked dry by
   * the construct that handed it over; null when what was handed over is
   * about another command. Either way it is gone after, so it answers one run.
   */
  takeDryGate(
    command: readonly string[],
    claimant: Claimant | null,
  ): readonly [CommandContext, Deny | Ask | null, (Deny | Ask | Route)[]] | null {
    const held = this.dryGate
    this.dryGate = null
    if (
      held?.command.length !== command.length ||
      held.command.some((word, at) => word !== command[at])
    ) {
      return null
    }
    let mine: Occurrence | null = held.claimant?.occurrence ?? null
    let theirs: Occurrence | null = claimant?.occurrence ?? null
    while (
      mine !== null &&
      theirs !== null &&
      mine.source === theirs.source &&
      mine.start === theirs.start &&
      mine.end === theirs.end
    ) {
      mine = mine.parent
      theirs = theirs.parent
    }
    return mine === null && theirs === null ? held.answer : null
  }

  /**
   * A child evaluation's frame. `stdin` is the input a child shell reads in
   * its parent's place (a subshell, a pipeline's first stage), whose writer
   * the child keeps when it is the pipe this frame's stage reads; null for
   * one whose programs read none of it (a substitution, a job). It shares the
   * machines the line found holding its folders.
   */
  fork(stdin: ByteSource | null = null): ExecutionFrame {
    const child = new ExecutionFrame()
    child.stdinWriter = this.pipeWriterOf(stdin)
    child.inherited = this.inherited
    child.abortSignal = this.abortSignal
    child.lineTimeout = this.lineTimeout
    child.shell = this.shell
    child.codeControl = this.codeControl
    child.substitution = this.substitution
    if (this.routing !== undefined) child.routing = this.routing
    if (this.runsOnMachine !== undefined) child.runsOnMachine = this.runsOnMachine
    child.folderHolders = this.folderHolders
    return child
  }

  /**
   * The program writing the pipe this frame's stage reads, while `stdin` is
   * still that pipe; null once a redirect, a here-document or a closed
   * descriptor replaced it.
   *
   * @param stdin the input a command reads.
   */
  pipeWriterOf(stdin: ByteSource | null): PipeWriter | null {
    const given = stdin instanceof SharedInput ? stdin.lines.input : stdin
    return this.stdinWriter !== null && given === this.stdinWriter.pipe ? this.stdinWriter : null
  }

  /**
   * What a program or a CLI is given of `stdin`: nothing of the input a
   * substitution only inherited. Many take all of their input whether they
   * need it or not, which would end the loop around the substitution
   * (`while read f; do n=$(git log "$f"); done`).
   *
   * @param stdin the input its command reads.
   * @param session its shell, whose own `exec <` input it is given.
   */
  forProgram(stdin: ByteSource | null, session: SessionState | null): ByteSource | null {
    if (session !== null && stdin === session.execStdin) return stdin
    // shortcut: none at all, until programs read only what they ask for.
    let source: unknown = stdin
    while (this.inherited !== null && source instanceof SharedInput) {
      if (source.lines === this.inherited.lines) return null
      source = source.lines.input
    }
    return stdin
  }

  /**
   * Start a substitution's frame on the input it inherits. What `exec <`
   * opened is its session's own, programs' included.
   *
   * @param stdin what the shell expanding it reads.
   * @param session the substitution's session.
   */
  inherit(stdin: ByteSource | null, session: SessionState): void {
    if (stdin instanceof SharedInput && stdin !== session.execStdin) this.inherited = stdin
  }
}
