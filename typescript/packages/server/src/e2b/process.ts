import { PipeClosed } from '@struktoai/mirage-core/io/errors'
import { PIPE_CAPACITY } from '@struktoai/mirage-core/io/constants'
import { decodeBase64 } from '@struktoai/mirage-core/stdlib/base64'
import * as z from '@struktoai/mirage-core/zod'
import { HttpError } from '../errors.ts'
import { MAX_REQUEST_PART } from '../constants.ts'
import type { RouteApp, RouteReply, RouteRequest } from '../routes.ts'
import { readBody, readJsonBody, unaryContentType } from './body.ts'
import { decodeStart, endStream, type StartCommand } from './connect.ts'
import * as constants from './constants.ts'
import { InvalidConnectRequest, UnsupportedProcessOption } from './errors.ts'
import { processResponse, remainingSeconds } from './stream.ts'
import type { DataHooks, Sandbox } from './sandbox.ts'
import { atDeadline } from '@struktoai/mirage-core/stdlib/asyncio'

const PROCESS_PATHS = new Set([
  constants.START,
  ...constants.CONTROL_METHODS.map((method) => constants.PROCESS_PREFIX + method),
])
const List = z.object({})
const Selector = z.object({
  process: z.object({ pid: z.number().int().min(1).max(0xffffffff), tag: z.null().optional() }),
})
const BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/
const Input = z.object({
  input: z.object({
    stdin: z.string().regex(BASE64),
    pty: z.null().optional(),
  }),
})
const KillSignal = z.object({ signal: z.union([z.literal(9), z.literal('SIGNAL_SIGKILL')]) })

export function isProcessStart(method: string, path: string): boolean {
  return method === 'POST' && path === constants.START
}

export function isProcessRequest(method: string, path: string): boolean {
  return method === 'POST' && PROCESS_PATHS.has(path)
}

function requestDeadline(request: RouteRequest): number | null {
  const raw = request.headers['connect-timeout-ms']
  if (raw === undefined) return null
  if (!/^\d{1,10}$/.test(raw)) {
    throw new HttpError('invalid_request', 'invalid Connect timeout')
  }
  return performance.now() + Number(raw)
}

function inputBytes(body: unknown): Uint8Array | null {
  const input = Input.safeParse(body)
  if (!input.success) return null
  try {
    return decodeBase64(input.data.input.stdin.replaceAll('-', '+').replaceAll('_', '/'))
  } catch (error) {
    if (!(error instanceof DOMException)) throw error
    return null
  }
}

function processInfo(pid: number, { line, cwd, envs }: StartCommand) {
  return {
    pid,
    config: {
      cmd: '/bin/bash',
      args: ['-l', '-c', line],
      envs,
      ...(cwd === null ? {} : { cwd }),
    },
  }
}

function failure(reply: RouteReply, status: number, code: string, message: string): RouteReply {
  return reply.code(status).send({ code, message })
}

async function control(
  sandbox: Sandbox,
  method: (typeof constants.CONTROL_METHODS)[number],
  body: unknown,
  reply: RouteReply,
  signal: AbortSignal,
): Promise<RouteReply> {
  if (method === 'List') {
    if (!List.safeParse(body).success) {
      return failure(reply, 400, 'invalid_argument', 'expected a command request')
    }
    const processes = [...sandbox.processes].flatMap(([pid, process]) =>
      process.killed ? [] : [processInfo(pid, process.command)],
    )
    return reply.send({ processes })
  }
  const selector = Selector.safeParse(body)
  if (!selector.success) return failure(reply, 400, 'invalid_argument', 'expected a command PID')
  const process = sandbox.processes.get(selector.data.process.pid)
  if (process === undefined || process.killed) {
    return failure(reply, 404, 'not_found', 'command not found')
  }
  if (method === 'SendSignal') {
    if (!KillSignal.safeParse(body).success) {
      return failure(reply, 501, 'unimplemented', 'only SIGKILL is supported')
    }
    process.killed = true
    process.execution.cancel()
    process.stdin?.closeReader()
    return reply.send({})
  }
  const { stdin } = process
  if (stdin === undefined || stdin.closedReader) {
    return failure(reply, 400, 'failed_precondition', 'command stdin is closed')
  }
  if (method === 'CloseStdin') {
    stdin.end()
    process.stdin = undefined
    return reply.send({})
  }
  const data = inputBytes(body)
  if (data === null) return failure(reply, 400, 'invalid_argument', 'expected base64 stdin bytes')
  if (data.length + stdin.bufferedBytes > PIPE_CAPACITY) {
    return failure(reply, 429, 'resource_exhausted', 'command stdin buffer is full')
  }
  try {
    await stdin.write(data, signal)
  } catch (error) {
    if (!(error instanceof PipeClosed)) throw error
    return failure(reply, 400, 'failed_precondition', 'command stdin is closed')
  }
  return reply.send({})
}

/** How a data route reaches the sandbox its request runs against. */
export type SandboxOf = (request: RouteRequest) => Sandbox

async function startProcess(
  sandboxOf: SandboxOf,
  hooksOf: (request: RouteRequest) => DataHooks,
  allocatePid: (sandbox: Sandbox) => number,
  req: RouteRequest,
  reply: RouteReply,
): Promise<RouteReply> {
  const uploadDeadline = new AbortController()
  const expire = (): void => {
    uploadDeadline.abort(new DOMException(constants.DEADLINE_MESSAGE, 'TimeoutError'))
  }
  let disarm: (() => void) | undefined
  try {
    const sandbox = sandboxOf(req)
    const contentType = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== constants.CONNECT_STREAM) {
      return failure(reply, 415, 'invalid_argument', 'expected Connect JSON')
    }
    const deadline = requestDeadline(req)
    const remaining = remainingSeconds(deadline)
    if (remaining === 0) expire()
    else if (remaining !== null) disarm = atDeadline(remaining, expire)
    const command = decodeStart(
      await readBody(
        req,
        AbortSignal.any([req.closed, uploadDeadline.signal, sandbox.stopped]),
        MAX_REQUEST_PART,
        'command request too large',
      ),
    )
    if (remainingSeconds(deadline) === 0) {
      return reply
        .type(constants.CONNECT_STREAM)
        .send(endStream('deadline_exceeded', constants.DEADLINE_MESSAGE))
    }
    return processResponse(
      sandbox,
      command,
      deadline,
      allocatePid(sandbox),
      req.closed,
      reply,
      hooksOf(req),
    )
  } catch (error) {
    if (uploadDeadline.signal.aborted && error === uploadDeadline.signal.reason) {
      return reply
        .type(constants.CONNECT_STREAM)
        .send(endStream('deadline_exceeded', constants.DEADLINE_MESSAGE))
    }
    if (error instanceof UnsupportedProcessOption) {
      return failure(reply, 501, 'unimplemented', error.message)
    }
    if (!(error instanceof InvalidConnectRequest)) throw error
    throw new HttpError('invalid_request', 'invalid Connect start request', { cause: error })
  } finally {
    disarm?.()
  }
}

async function controlProcess(
  sandboxOf: SandboxOf,
  method: (typeof constants.CONTROL_METHODS)[number],
  req: RouteRequest,
  reply: RouteReply,
): Promise<RouteReply> {
  const deadlineSignal = new AbortController()
  const expire = (): void => {
    deadlineSignal.abort(new DOMException(constants.DEADLINE_MESSAGE, 'TimeoutError'))
  }
  let disarm: (() => void) | undefined
  try {
    const sandbox = sandboxOf(req)
    if (unaryContentType(req, constants.CONNECT_STREAM) !== 'application/json') {
      return failure(reply, 415, 'invalid_argument', 'expected Connect JSON')
    }
    const deadline = requestDeadline(req)
    const remaining = remainingSeconds(deadline)
    if (remaining === 0) expire()
    else if (remaining !== null) disarm = atDeadline(remaining, expire)
    const signal = AbortSignal.any([sandbox.stopped, req.closed, deadlineSignal.signal])
    signal.throwIfAborted()
    const body = await readJsonBody(req, signal, constants.MAX_CONTROL_BODY)
    sandbox.stopped.throwIfAborted()
    if (remainingSeconds(deadline) === 0) expire()
    signal.throwIfAborted()
    return await control(sandbox, method, body, reply, signal)
  } catch (error) {
    if (deadlineSignal.signal.aborted) {
      return failure(reply, 504, 'deadline_exceeded', constants.DEADLINE_MESSAGE)
    }
    throw error
  } finally {
    disarm?.()
  }
}

/** The command stream and the controls for commands a sandbox still runs. */
export function registerProcessRoutes(
  app: RouteApp,
  sandboxOf: SandboxOf,
  hooksOf: (request: RouteRequest) => DataHooks,
): void {
  let nextPid = 0
  function allocatePid(sandbox: Sandbox): number {
    do {
      nextPid = (nextPid % 0xffffffff) + 1
    } while (sandbox.processes.has(nextPid))

    return nextPid
  }
  app.post(
    constants.START,
    { rawBody: true },
    startProcess.bind(undefined, sandboxOf, hooksOf, allocatePid),
  )
  for (const method of constants.CONTROL_METHODS) {
    app.post(
      constants.PROCESS_PREFIX + method,
      { rawBody: true },
      controlProcess.bind(undefined, sandboxOf, method),
    )
  }
}
