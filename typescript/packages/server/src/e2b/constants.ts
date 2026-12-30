import { PIPE_CAPACITY } from '@struktoai/mirage-core/io/constants'
import { FileType } from '@struktoai/mirage-core/types'

export const HOME = '/home/user'
export const ENVD_PORT = '49983'

export const PROCESS_PREFIX = '/process.Process/'
export const START = PROCESS_PREFIX + 'Start'
export const CONTROL_METHODS = ['List', 'SendInput', 'CloseStdin', 'SendSignal'] as const
export const CONNECT_STREAM = 'application/connect+json'
export const DEADLINE_MESSAGE = 'command deadline exceeded'
export const MAX_CONTROL_BODY = 2 * PIPE_CAPACITY

export const CREATE = '/v2/sandboxes'
export const CONNECT = '/v2/sandboxes/:id/connect'
export const KILL = '/sandboxes/:id'
export const SET_TIMEOUT = '/sandboxes/:id/timeout'
export const HEALTH = '/health'
export const FILES = '/files'
export const RPC_PREFIX = '/filesystem.Filesystem/'
export const METHODS = ['Stat', 'ListDir', 'MakeDir', 'Move', 'Remove'] as const
export type FileMethod = (typeof METHODS)[number]
export const UNSUPPORTED_LIFECYCLE_ROUTES = [
  ['GET', CREATE],
  ['GET', '/sandboxes'],
  ['GET', KILL],
  ['GET', '/sandboxes/:id/metrics'],
  ['POST', '/sandboxes/:id/pause'],
  ['POST', '/sandboxes/:id/resume'],
] as const
export const UNSUPPORTED_RPC_PATHS = [
  RPC_PREFIX + 'WatchDir',
  RPC_PREFIX + 'CreateWatcher',
  RPC_PREFIX + 'GetWatcherEvents',
  RPC_PREFIX + 'RemoveWatcher',
  PROCESS_PREFIX + 'Connect',
  PROCESS_PREFIX + 'Update',
  PROCESS_PREFIX + 'StreamInput',
]
export const RPC_PATHS: ReadonlySet<string> = new Set([
  ...METHODS.map((method) => RPC_PREFIX + method),
  ...UNSUPPORTED_RPC_PATHS,
])

export const BASE_TEMPLATE = 'base'
export const DEFAULT_TIMEOUT = 300
export const ENVD_VERSION = '0.5.6'

/** Fastify's default: the largest body a route reads unless it names its own. */
export const BODY_LIMIT = 1024 * 1024
export const BODY_METHODS: ReadonlySet<string> = new Set([
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
])

/**
 * The sandbox owner when the auth mode names no account. An E2B sandbox
 * always has an owner; without accounts the server's workspaces keep null.
 */
export const DEFAULT_OWNER = 'default'
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024

export const TYPES: Partial<Record<FileType, string>> = {
  [FileType.FILE]: 'FILE_TYPE_FILE',
  [FileType.DIRECTORY]: 'FILE_TYPE_DIRECTORY',
  [FileType.SYMLINK]: 'FILE_TYPE_SYMLINK',
}
