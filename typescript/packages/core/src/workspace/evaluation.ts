import type { BytePipe } from '../io/pipe.ts'
import type { ByteSource } from '../io/types.ts'
import type { ShellVars } from '../rs/session.ts'
import { ExecutionFrame } from './frame.ts'
import type { SessionState } from './session/session.ts'

/** One evaluator's state, separate from the session stored by its manager. */
export class EvaluationContext {
  constructor(
    readonly session: SessionState,
    readonly frame = new ExecutionFrame(),
    readonly parent: EvaluationContext | null = null,
  ) {}

  /** An evaluation on a fork of this session: a job or a stage. */
  fork(): EvaluationContext {
    const session = this.session.fork()
    this.session.lend(session)
    return new EvaluationContext(session, this.frame.fork(), this)
  }

  /**
   * The pipes of the `<( )` open where this evaluation runs, which a command
   * may read by path or descriptor: those its running nodes hold
   * (`ExecutionFrame.substitutionPipes`) and those a shell's descriptor kept
   * (`exec 3< <(cmd)`), its parents' too.
   */
  substitutionPipes(): BytePipe[] {
    const kept = [...this.session.substitutions, ...this.session.heldSubstitutions]
    return [
      ...this.frame.substitutionPipes,
      ...kept.filter((child) => child.endpoint.readable).map((child) => child.endpoint.pipe),
      ...(this.parent?.substitutionPipes() ?? []),
    ]
  }
}

/**
 * A child shell's evaluation: the session's subshell and a new frame.
 * `records` is the child's variables when a running expansion made them;
 * null copies the session's. `stdin` is the input the child reads in its
 * parent's place (`ExecutionFrame.fork`).
 */
export function childContext(
  context: EvaluationContext,
  records: ShellVars | null = null,
  stdin: ByteSource | null = null,
): EvaluationContext {
  return new EvaluationContext(
    context.session.subshell(records),
    context.frame.fork(stdin),
    context,
  )
}
