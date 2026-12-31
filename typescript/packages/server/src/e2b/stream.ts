import { BytePipe } from '@struktoai/mirage-core/io/pipe'
import { encodeBase64 } from '@struktoai/mirage-core/stdlib/base64'
import type { ShellExecution } from '@struktoai/mirage-core/workspace/shell_execution'
import { HttpError } from '../errors.ts'
import type { RouteReply } from '../routes.ts'
import { encodeMessage, endStream, type StartCommand } from './connect.ts'
import * as constants from './constants.ts'
import { connectCode } from './errors.ts'
import type { CommandEnd, DataHooks, EndCommand, LiveProcess, Sandbox } from './sandbox.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import { ABORT_JOIN_MS } from '@struktoai/mirage-core/utils/constants'
import { atDeadline, hasAborted, runWithDeadline } from '@struktoai/mirage-core/stdlib/asyncio'

const logger = getLogger('mirage.server.e2b.stream')

export function remainingSeconds(deadline: number | null): number | null {
  return deadline === null ? null : Math.max(0, deadline - performance.now()) / 1000
}

export function processResponse(
  sandbox: Sandbox,
  command: StartCommand,
  deadlineAt: number | null,
  pid: number,
  closed: AbortSignal,
  reply: RouteReply,
  hooks: DataHooks,
): RouteReply {
  const canceled = new AbortController()
  const connection = AbortSignal.any([closed, canceled.signal])
  const deadline = new AbortController()
  let grace: ReturnType<typeof setTimeout> | undefined
  let ending = false
  const closeStalledStream = (): void => {
    if (ending) return
    grace ??= setTimeout(() => {
      stall()
    }, ABORT_JOIN_MS)
  }
  const expire = (): void => {
    deadline.abort(new DOMException(constants.DEADLINE_MESSAGE, 'TimeoutError'))
    closeStalledStream()
  }
  const signal = AbortSignal.any([connection, deadline.signal, sandbox.stopped])
  let execution: ShellExecution | undefined

  async function* events(): AsyncGenerator<Uint8Array> {
    if (hasAborted(connection)) return
    const timeout = remainingSeconds(deadlineAt)
    if (timeout === 0) {
      yield endStream('deadline_exceeded', constants.DEADLINE_MESSAGE)
      return
    }
    const disarm = timeout === null ? undefined : atDeadline(timeout, expire)
    let process: LiveProcess | undefined
    let endCommand: EndCommand | undefined
    let endedWith: Promise<HttpError | undefined> | undefined
    const ended = (end: CommandEnd): Promise<HttpError | undefined> => {
      const run = endCommand
      if (run === undefined) return Promise.resolve(undefined)
      endedWith ??= Promise.resolve()
        .then(() => run(end))
        .then(
          () => undefined,
          (error: unknown) => {
            // An end that gave up on the admission signal refuses nothing.
            if (signal.aborted && error === signal.reason) {
              logger.debug?.(`sandbox command end aborted: ${String(error)}`)
              return undefined
            }
            if (error instanceof HttpError) return error
            logger.error?.('sandbox command end failed:', error)
            return new HttpError('internal', 'command failed')
          },
        )
      return endedWith
    }
    let exitCode: number | undefined
    let last: { end: CommandEnd; frames: Uint8Array[] } | undefined
    const stdin = command.stdin ? new BytePipe() : undefined
    try {
      try {
        execution = await runWithDeadline(timeout, expire, async () => {
          if (sandbox.stopped.aborted) {
            throw new DOMException('command canceled', 'AbortError')
          }
          if (hooks.command !== undefined) endCommand = await hooks.command(command, signal)
          if (signal.aborted) throw new DOMException('command canceled', 'AbortError')
          return sandbox.workspace.shell(command.line, {
            sessionId: sandbox.workspace.defaultSessionId,
            cwd: command.cwd ?? constants.HOME,
            env: { ...sandbox.envVars, ...command.envs },
            ...(stdin === undefined ? {} : { stdin: stdin.stream() }),
            signal,
            stream: true,
          })
        })
        void execution.wait().then(
          (result) => {
            exitCode = result.exitCode
          },
          () => undefined,
        )
        if (sandbox.stopped.aborted) execution.cancel()
        process = { command, execution, stdin, killed: false }
        sandbox.processes.set(pid, process)
        execution.onSettled(() => {
          sandbox.processes.delete(pid)
          stdin?.closeReader()
        })
        yield encodeMessage({ start: { pid } })
        for await (const event of execution.events) {
          if (signal.aborted) break
          yield encodeMessage({ data: { [event.stream]: encodeBase64(event.data) } })
        }
        const result = await execution.wait()
        if (sandbox.stopped.aborted) {
          last = { end: { kind: 'canceled' }, frames: [endStream('canceled', 'command canceled')] }
        } else if (deadline.signal.aborted || remainingSeconds(deadlineAt) === 0) {
          last = {
            end: { kind: 'deadline' },
            frames: [endStream('deadline_exceeded', constants.DEADLINE_MESSAGE)],
          }
        } else {
          last = {
            end: { kind: 'exited', exitCode: result.exitCode },
            frames: [
              encodeMessage({ end: { exitCode: result.exitCode, exited: true, status: 'exited' } }),
              endStream(),
            ],
          }
        }
      } catch (error) {
        if (process?.killed === true) {
          last = {
            end: { kind: 'killed' },
            frames: [
              encodeMessage({ end: { exitCode: 137, exited: true, status: 'signal: killed' } }),
              endStream(),
            ],
          }
        } else if (deadline.signal.aborted) {
          last = {
            end: { kind: 'deadline' },
            frames: [endStream('deadline_exceeded', constants.DEADLINE_MESSAGE)],
          }
        } else if (hasAborted(connection)) {
          last = { end: { kind: 'canceled' }, frames: [] }
        } else if (
          sandbox.stopped.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          last = { end: { kind: 'canceled' }, frames: [endStream('canceled', 'command canceled')] }
        } else if (error instanceof HttpError) {
          last = {
            end: { kind: 'failed' },
            frames: [endStream(connectCode(error.status), error.message)],
          }
        } else {
          logger.error?.('sandbox command failed:', error)
          last = { end: { kind: 'failed' }, frames: [endStream('internal', 'command failed')] }
        }
      } finally {
        stdin?.closeReader()
        await execution?.close()
      }
      ending = true
      clearTimeout(grace)
      const refused = await ended(last.end)
      disarm?.()
      if (hasAborted(connection)) return
      if (refused === undefined) yield* last.frames
      else yield endStream(connectCode(refused.status), refused.message)
    } finally {
      await ended(
        last?.end ??
          (exitCode !== undefined
            ? { kind: 'exited', exitCode }
            : {
                kind:
                  process?.killed === true
                    ? 'killed'
                    : deadline.signal.aborted
                      ? 'deadline'
                      : 'canceled',
              }),
      )
      disarm?.()
    }
  }

  const revoke = (): void => {
    execution?.cancel()
    closeStalledStream()
  }
  const source = events()
  let open = true
  const finish = (error?: unknown): void => {
    if (!open) return
    open = false
    if (error !== undefined && !connection.aborted && !sandbox.stopped.aborted) {
      logger.debug?.(
        `sandbox command transport closed ${error instanceof Error ? error.message : String(error as unknown)}`,
      )
    }
    clearTimeout(grace)
    sandbox.stopped.removeEventListener('abort', revoke)
    closed.removeEventListener('abort', disconnect)
    canceled.abort()
    void source.return(undefined).catch((cause: unknown) => {
      logger.debug?.(`sandbox command events closed ${String(cause)}`)
    })
  }
  let stall = (): void => undefined
  let disconnect = (): void => undefined
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stall = () => {
        if (!open) return
        const error = new DOMException('command stream stalled', 'AbortError')
        controller.error(error)
        finish(error)
      }
      disconnect = () => {
        if (!open) return
        controller.error(closed.reason)
        finish()
      }
    },
    async pull(controller) {
      let next: IteratorResult<Uint8Array>
      try {
        next = await source.next()
      } catch (error) {
        if (open) controller.error(error)
        finish(error)
        return
      }
      if (!open) return
      if (next.done === true) {
        controller.close()
        finish()
      } else {
        controller.enqueue(next.value)
      }
    },
    cancel() {
      finish()
    },
  })
  if (sandbox.stopped.aborted) revoke()
  else sandbox.stopped.addEventListener('abort', revoke, { once: true })
  if (closed.aborted) disconnect()
  else closed.addEventListener('abort', disconnect, { once: true })
  return reply.type(constants.CONNECT_STREAM).send(body)
}
