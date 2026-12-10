import { Buffer } from 'node:buffer'
import { CHUNK_SIZE } from '@struktoai/mirage-core/io/cooperative'
import type { StreamName } from '@struktoai/mirage-core/io/types'
import type { ShellExecution } from '@struktoai/mirage-core/workspace/shell_execution'
import type { LineRequest, RequestTable } from './requests.ts'
import { streamOf, type RouteReply } from './routes.ts'
import { UploadStdin } from './stdin.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.server.stream')

export const PAYLOAD_SIZE = CHUNK_SIZE / 2

/**
 * One output event as wire records, a line each, every one holding at most
 * PAYLOAD_SIZE bytes of it. Mirrors Python's `record`.
 */
export function record(stream: StreamName, data: Uint8Array): Uint8Array {
  const lines: string[] = []
  for (let offset = 0; offset < data.byteLength; offset += PAYLOAD_SIZE) {
    const part = Buffer.from(data.subarray(offset, offset + PAYLOAD_SIZE)).toString('base64')
    lines.push(JSON.stringify({ stream, data: part }) + '\n')
  }
  return Buffer.from(lines.join(''))
}

/**
 * Stream one job and retain its existing owner through disconnect cleanup.
 * The job opens the line's execution and waits for its status; the body
 * reads the execution's events and sends each as its records, so a caller
 * that reads slowly holds the line back. The final record goes out as soon
 * as the job settles: stdin the line did not read never ends a line, as
 * `ssh host cmd` returns while its input is still open. The body then ends
 * only once the rest of the upload is discarded or the caller hangs up, so
 * the caller finishes sending before the connection closes. Mirrors
 * Python's `ShellResponse`.
 */
export function shellResponse(
  execution: Promise<ShellExecution | null>,
  jobs: RequestTable,
  job: LineRequest,
  reply: RouteReply,
  closed: AbortSignal,
  failed: Promise<unknown>,
  stdin: UploadStdin | Uint8Array | undefined,
): RouteReply {
  const completed = jobs
    .drain(job.id)
    .then(() => jobs.wait(job.id))
    .finally(() => {
      job.stdin?.closeReader()
    })
  void completed.catch((error: unknown) => {
    logger.error?.('streamed shell completion failed', error)
  })
  let shell: ShellExecution | null = null
  void execution.then((opened) => {
    shell = opened
  })
  const disconnected = (): void => {
    // The job is cancelled first, so it ends as cancelled rather than as
    // the failure its closed execution would report.
    jobs.cancel(job.id)
    void shell?.close()
    if (stdin instanceof UploadStdin)
      void stdin.discard().catch((error: unknown) => {
        logger.error?.('stdin cleanup failed', error)
      })
  }
  closed.addEventListener('abort', disconnected, { once: true })
  // A caller can hang up while the route waits for the workspace's lease,
  // before this listener: its signal has aborted already and fires no more.
  if (closed.aborted) disconnected()
  let uploadError: unknown
  void failed.then((error) => {
    uploadError = error
    if (error !== undefined) {
      logger.debug?.(
        `streamed shell upload failed ${error instanceof Error ? error.message : String(error as unknown)}`,
      )
      disconnected()
    }
  })
  async function* body(): AsyncGenerator<Uint8Array> {
    try {
      if (job.stdin !== undefined) {
        yield Buffer.from(JSON.stringify({ line_id: job.id.value }) + '\n')
      }
      const opened = await execution
      if (opened !== null) {
        try {
          for await (const event of opened.events) yield record(event.stream, event.data)
        } catch (error) {
          // The line failed or was stopped: its status says so in the
          // final record.
          logger.debug?.(`streamed shell output ended ${String(error)}`)
        }
      }
      const result = await completed
      if (stdin instanceof UploadStdin && stdin.error !== undefined) uploadError = stdin.error
      yield Buffer.from(
        JSON.stringify({
          status:
            uploadError !== undefined
              ? 'failed'
              : result.line.record.signal !== null
                ? 'canceled'
                : result.error !== null
                  ? 'failed'
                  : 'done',
          result: uploadError === undefined ? result.result : null,
          error:
            uploadError === undefined
              ? result.error
              : uploadError instanceof Error
                ? uploadError.message
                : 'Upload failed',
        }) + '\n',
      )
      if (stdin instanceof UploadStdin) await stdin.discard()
      await failed
    } finally {
      if (stdin instanceof UploadStdin) await stdin.discard()
      jobs.cancel(job.id)
      try {
        await jobs.drain(job.id)
      } finally {
        await (await execution)?.close()
        closed.removeEventListener('abort', disconnected)
      }
    }
  }
  return reply
    .header('connection', 'close')
    .type('application/x-ndjson')
    .send(streamOf(body(), disconnected))
}
