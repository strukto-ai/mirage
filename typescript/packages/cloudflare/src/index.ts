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

export { Tool } from '@struktoai/mirage-core/tools/base'
export { CLITool, GraphQLTool, MCPTool, OpenAPITool } from '@struktoai/mirage-core/tools/sources'
export type { Auth } from '@struktoai/mirage-core/auth/types'
export { inRequest } from '@struktoai/mirage-core/io/web/request'
export { MountMode } from '@struktoai/mirage-core/types'
export { configureLogging, type LogSink } from '@struktoai/mirage-core/utils/log'
export { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
export { SqlVFS, type SqlVFSOptions } from '@struktoai/mirage-core/vfs/sql/sql'
export { SqlRecordClient } from '@struktoai/mirage-core/workspace/record/sql'
export {
  SqlWorkspaceStateStore,
  type SqlWorkspaceStateStoreOptions,
} from '@struktoai/mirage-core/workspace/store/sql'
export { codeMode } from '@struktoai/mirage-core/workspace/agent/operations'
export {
  CodeModeLimits,
  WorkspaceSettings,
} from '@struktoai/mirage-core/workspace/code_mode/config'
export { RedisVFS, type RedisVFSOptions } from './vfs/redis/redis.ts'
export { RedisStore, type RedisStoreOptions } from './vfs/redis/store.ts'
export type { Connect, SocketLike } from './vfs/redis/resp.ts'
export {
  D1SqlDriver,
  DurableObjectSqlDriver,
  type D1DatabaseLike,
  type DurableObjectStorageLike,
  type DurableObjectSyncStorageLike,
} from './sql.ts'
export { createApp, type CloudflareApp, type CloudflareAppOptions } from './app.ts'
export { Workspace } from './host.ts'
export type { ContainerConfig } from '@struktoai/mirage-core/machine/cloudflare_container/config'
export { ContainerMachine } from '@struktoai/mirage-core/machine/cloudflare_container/handle'
export {
  ContainerRelay,
  relayFetch,
  type RelayedContainer,
  type RelayNamespace,
} from './machine/container/relay.ts'
