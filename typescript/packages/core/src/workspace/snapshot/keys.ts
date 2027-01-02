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

export const StateKey = Object.freeze({
  VERSION: 'version',
  MIRAGE_VERSION: 'mirage_version',
  MOUNTS: 'mounts',
  SESSIONS: 'sessions',
  ENV: 'env',
  DEFAULT_SESSION_ID: 'default_session_id',
  IO: 'io',
  CACHE: 'cache',
  HISTORY: 'history',
  JOBS: 'jobs',
  LINES: 'lines',
  PROCESS_RECORDS: 'process_records',
  FINGERPRINTS: 'fingerprints',
  LIVE_ONLY_MOUNTS: 'live_only_mounts',
  NODES: 'nodes',
  TOOLS: 'tools',
  WRITE: 'write',
  PROFILES: 'profiles',
  PROFILE: 'profile',
  PROCESSES: 'processes',
  COMMAND_LIMITS: 'command_limits',
  MAX_MEMORY: 'max_memory',
  MAX_ENV: 'max_env',
  MAX_BODY_BYTES: 'max_body_bytes',
  NETWORK: 'network',
  SYSTEM_TIME: 'system_time',
  CODE_MODE: 'code_mode',
  CODE_MODE_LIMITS: 'code_mode_limits',
} as const)

export const MountKey = Object.freeze({
  INDEX: 'index',
  PREFIX: 'prefix',
  MODE: 'mode',
  READ: 'read',
  TTL: 'ttl',
  WRITE: 'write',
  VFS_CLASS: 'vfs_class',
  VFS_REF: 'vfs_ref',
  SYNC: 'sync',
  INDEX_CONFIG: 'index_config',
  VFS_STATE: 'vfs_state',
  ANCHOR: 'anchor',
  COMMAND_LIMITS: 'command_limits',
} as const)

export const CacheKey = Object.freeze({
  LIMIT: 'limit',
  MAX_DRAIN_BYTES: 'max_drain_bytes',
  ENTRIES: 'entries',
  KEY: 'key',
  DATA: 'data',
  FINGERPRINT: 'fingerprint',
  TTL: 'ttl',
  CACHED_AT: 'cached_at',
  SIZE: 'size',
} as const)

export const JobKey = Object.freeze({
  PROCESS: 'process',
  ID: 'id',
  COMMAND: 'command',
  CWD: 'cwd',
  SIGNAL: 'signal',
  STDOUT: 'stdout',
  STDERR: 'stderr',
  EXIT_CODE: 'exit_code',
  CREATED_AT: 'created_at',
  ENDED_AT: 'ended_at',
  SESSION_ID: 'session_id',
  LINE: 'line',
  GROUP: 'group',
} as const)

/** An MCP CLI's tool list as a snapshot carries it, spelled as Python's and as MCP spells it. */
export const MCPKey = Object.freeze({
  SERVER: 'server',
  TITLE: 'title',
  TOOLS: 'tools',
  NAME: 'name',
  DESCRIPTION: 'description',
  INPUT_SCHEMA: 'input_schema',
  ANNOTATIONS: 'annotations',
  DEFINITION: 'definition',
  RESOURCES: 'resources',
  PROMPTS: 'prompts',
  DISCOVER: 'discover',
} as const)

/** A GraphQL CLI's operations as a snapshot carries them, spelled as Python's. */
export const GraphQLKey = Object.freeze({
  DOCUMENT: 'document',
  OPERATIONS: 'operations',
  NAME: 'name',
  OPERATION_ID: 'operation_id',
  DESCRIPTION: 'description',
  SELECTION: 'selection',
  WRITE: 'write',
  INPUT_SCHEMA: 'input_schema',
  OUTPUT_SCHEMA: 'output_schema',
} as const)

/** An OpenAPI CLI's operations as a snapshot carries them, spelled as Python's. */
export const OpenAPIKey = Object.freeze({
  TITLE: 'title',
  OPERATIONS: 'operations',
  NAME: 'name',
  OPERATION_ID: 'operation_id',
  DESCRIPTION: 'description',
  METHOD: 'method',
  PATH: 'path',
  INPUT_SCHEMA: 'input_schema',
  OUTPUT_SCHEMA: 'output_schema',
  BINDINGS: 'bindings',
  BODY: 'body',
} as const)

export const VFSStateKey = Object.freeze({
  TYPE: 'type',
  CONFIG: 'config',
  NEEDS_OVERRIDE: 'needs_override',
  FILES: 'files',
  DIRS: 'dirs',
  MODIFIED: 'modified',
} as const)

export const FingerprintKey = Object.freeze({
  PATH: 'path',
  MOUNT_PREFIX: 'mount_prefix',
  FINGERPRINT: 'fingerprint',
  REVISION: 'revision',
} as const)

export const ToolKey = Object.freeze({
  NAME: 'name',
  CODE_MODE: 'code_mode',
  MCP_ENABLED: 'mcp_enabled',
  SHELL_ENABLED: 'shell_enabled',
  MCP_ONLY: 'mcp_only',
  ALIAS: 'alias',
  SPEC: 'spec',
  CONFIG: 'config',
  SCRIPT: 'script',
  PROGRAM: 'program',
  MACHINE: 'machine',
  RUNTIME: 'runtime',
  MCP: 'mcp',
  GRAPHQL: 'graphql',
  OPENAPI: 'openapi',
  FUNCTIONS: 'functions',
} as const)

export const ScriptKey = Object.freeze({
  SOURCE: 'source',
  LANGUAGE: 'language',
  MODULE: 'module',
} as const)
