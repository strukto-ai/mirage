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
export { BackendClient, ConfigClient } from './core/api/base.ts'
export { ResponseCache } from './core/api/responses.ts'
export type { RedisCacheConfig } from './cache/file/config.ts'
export type { RedisIndexConfig } from './cache/index/config.ts'
export { RedisIndexCacheStore } from './cache/index/redis.ts'
export { functionsCli } from './commands/cli/functions/index.ts'
export { mcpCli } from './commands/cli/mcp/index.ts'
export { openapiCli } from './commands/cli/openapi/index.ts'
export { registerCliSpec } from './commands/cli/specs.ts'
export { CLI, CLIHandler } from './commands/cli/types.ts'
export { command } from './commands/registry.ts'
export type { CommandFnResult, Context } from './commands/types.ts'
export { Argument, CommandSpec, specOf, SPECS } from './commands/spec/index.ts'
export { MemoryOAuthClientProvider } from './auth/oauth/refresh.ts'
export type { Auth } from './auth/types.ts'
export { eisdir, enoent, enotdir } from './errors/fs.ts'
export { MissingPathError } from './errors/fs.ts'
export { EventHub, RAMEventQueue } from './events/index.ts'
export { IOResult } from './io/types.ts'
export { checkMountSync } from './machine/sync/config.ts'
export { SyncModeNotImplementedError } from './machine/sync/errors.ts'
export type {
  MountSyncConfig,
  MountSyncInput,
  MountSyncMode,
  ScratchPolicy,
} from './machine/sync/types.ts'
export { Outcome, Scope } from './policy/index.ts'
export type {
  Action,
  CommandContext,
  ExecuteResultContext,
  Policy,
  VfsContext,
  VfsResultContext,
} from './policy/index.ts'
export { Runtime } from './runtime/base.ts'
export { EXTERNAL_COMMANDS } from './runtime/constants.ts'
export { LINE_EXECUTOR, PROCESS_EXECUTOR } from './runtime/mixin.ts'
export type { LineExecutorMixin, ProcessExecutorMixin } from './runtime/mixin.ts'
export { buildRuntime } from './runtime/table.ts'
export { ScriptSource } from './runtime/types.ts'
export type { FilesystemOperation, OutputFn, RunResult } from './runtime/types.ts'
export { JobConsole } from './shell/console/index.ts'
export {
  ContentType,
  DEFAULT_READ_TTL,
  DirListing,
  DriftPolicy,
  FileChangeKind,
  FileEvent,
  FileStat,
  FileType,
  Limit,
  ListingVersion,
  MetadataFields,
  MountBackend,
  MountMode,
  OnExceed,
  PathSpec,
  ReadPolicy,
  VFSName,
  WritePolicy,
} from './types.ts'
export type { FileEntry, FileRead, FileSearchQuery, ReadSpec } from './types.ts'
export { SearchMode, SearchSyntax } from './types.ts'
export type { FileSearchControls, ReadDirOptions } from './vfs/types.ts'
export { configureLogging } from './utils/log.ts'
export type { LogSink } from './utils/log.ts'
export { snakeToCamel } from './utils/normalize.ts'
export { AirtableVFS } from './vfs/airtable/airtable.ts'
export { VFS } from './vfs/base.ts'
export { DevVFS } from './vfs/dev/dev.ts'
export { OneDriveVFS } from './vfs/onedrive/onedrive.ts'
export { OutlookVFS } from './vfs/outlook/outlook.ts'
export { MachineVFS } from './vfs/machine/machine.ts'
export { RAMVFS } from './vfs/ram/ram.ts'
export { secretStr } from './vfs/secrets.ts'
export { SharePointVFS } from './vfs/sharepoint/sharepoint.ts'
export {
  checkMutationContract,
  checkReadContract,
  runWithVersions,
  type MutationFixture,
  type ReadFixture,
} from './vfs/testing.ts'
export { NamespaceStore } from './workspace/mount/namespace/store.ts'
export { ContentDriftError } from './workspace/snapshot/drift.ts'
export { toStateDict } from './workspace/snapshot/state.ts'
export { RAMWorkspaceStateStore } from './workspace/store/ram.ts'
export { S3WorkspaceStateStore } from './workspace/store/s3.ts'
export { DeferredTools } from './agents/deferred.ts'
export { codeMode } from './workspace/agent/operations.ts'
export { CodeModeLimits } from './workspace/code_mode/config.ts'
export { Tool } from './tools/base.ts'
export { CLITool, GraphQLTool, MCPTool, OpenAPITool } from './tools/sources.ts'
export { Session, Workspace } from './workspace/workspace/workspace.ts'
export type { MountSpec, SessionExecuteOptions } from './workspace/workspace/types.ts'

export { IOConfig } from './io/config.ts'
export { ShellExecution } from './workspace/shell_execution.ts'
