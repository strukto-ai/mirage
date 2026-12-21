import { turn } from '../../io/yield_budget.ts'
import { hasAborted, makeAbortError } from '../../utils/abort.ts'
import { parseShellAsync } from '../../rs/shell.ts'
import { parseProgram } from './parse.ts'
import { ParsedProgram } from './program.ts'
import type { ShellNode } from '../types.ts'

/** A line and its asynchronous jobs share ownership of incidental parses. */
export class ParseScope {
  private references = 1
  private readonly programs: ParsedProgram[] = []
  private released = false

  parse(command: string, aliases: ReadonlySet<string> = new Set(), extglob = true): ShellNode {
    if (this.references === 0) throw new Error('parse scope is released')
    const program = parseProgram(command, aliases, extglob)
    this.programs.push(program)
    return program.root
  }

  async parseLine(
    command: string,
    aliases: ReadonlySet<string>,
    extglob: boolean,
    signal?: AbortSignal,
  ): Promise<ShellNode> {
    if (this.references === 0) throw new Error('parse scope is released')
    const tree = await parseShellAsync(command, aliases, extglob, signal)
    try {
      // Service timers that became due in the final batch or table copy.
      await turn('timer')
      if (hasAborted(signal)) throw makeAbortError(signal)
      if (this.references === 0) throw new Error('parse scope is released')
      const program = new ParsedProgram(command, tree.rootNode)
      this.programs.push(program)
      return program.root
    } catch (error) {
      tree.dispose()
      throw error
    }
  }

  fork(): ParseScope {
    return new ParseScope()
  }

  retain(): () => void {
    if (this.references === 0) throw new Error('parse scope is released')
    this.references += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.drop()
    }
  }

  release(): void {
    if (this.released) return
    this.released = true
    this.drop()
  }

  private drop(): void {
    this.references -= 1
    if (this.references !== 0) return
    for (const program of this.programs) program.release()
    this.programs.length = 0
  }
}
