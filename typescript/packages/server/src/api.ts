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

import type { ResourceStore } from '@struktoai/mirage-core/resources/base'
import type { S3Config } from '@struktoai/mirage-core/vfs/s3/config'
import type { AuthConfig } from './auth/config.ts'
import { registerMcpRoutes, type McpEndpoint } from './mcp/http.ts'
import type { WorkspaceRegistry } from './registry.ts'
import { registerRpcRoutes } from './rpc/http.ts'
import { router as registerAsksRoutes } from './routers/asks.ts'
import { router as registerJobsRoutes } from './routers/jobs.ts'
import { router as registerLinesRoutes } from './routers/lines.ts'
import { router as registerMachinesRoutes } from './routers/machines.ts'
import { router as registerProcessesRoutes } from './routers/processes.ts'
import { router as registerDocumentsRoutes } from './routers/documents.ts'
import { router as registerHealthRoutes } from './routers/health.ts'
import { router as registerOauthRoutes } from './routers/oauth.ts'
import { router as registerPoliciesRoutes } from './routers/policies.ts'
import { router as registerSessionsRoutes } from './routers/sessions.ts'
import { router as registerShellRoutes } from './routers/shell.ts'
import { router as registerTemplatesRoutes } from './routers/templates.ts'
import { entryRouter as registerEntryRoutes, ROUTES as ENTRY_ROUTES } from './routers/entries.ts'
import { router as registerToolsRoutes } from './routers/tools.ts'
import { router as registerVfsRoutes } from './routers/vfs.ts'
import { router as registerWorkspacesRoutes } from './routers/workspaces.ts'
import type { RouteApp, ServerHost } from './routes.ts'

export { isStopped } from './routers/workspaces.ts'

export interface ApiDeps {
  registry: WorkspaceRegistry
  host: ServerHost
  auth: AuthConfig
  /** When the server started, in seconds since the epoch. */
  startedAt: number
  /** What `POST /v1/daemon/shutdown` runs. */
  exit: () => void
  snapshotStore: S3Config | undefined
  /** Saved configs; undefined serves no `/v1/templates` and creates from no template. */
  resources?: ResourceStore | undefined
}

/**
 * Register every HTTP route of the server API on `app`, on any host: the
 * Node daemon and a web `Request`/`Response` host register the same set.
 * Answers the MCP endpoint, which the host closes when it closes.
 */
export function registerApi(app: RouteApp, deps: ApiDeps): McpEndpoint {
  const { registry, host } = deps
  const jobs = registry.jobs
  registerHealthRoutes(app, { registry, startedAt: deps.startedAt, exit: deps.exit })
  registerOauthRoutes(app, { auth: deps.auth })
  registerWorkspacesRoutes(app, {
    registry,
    host,
    snapshotStore: deps.snapshotStore,
    resources: deps.resources,
  })
  if (deps.resources !== undefined) {
    registerTemplatesRoutes(app, { resources: deps.resources, registry })
    registerPoliciesRoutes(app, { resources: deps.resources, registry })
    for (const kind of Object.keys(ENTRY_ROUTES) as (keyof typeof ENTRY_ROUTES)[]) {
      registerEntryRoutes(app, kind, { resources: deps.resources, registry, host })
    }
  }
  registerSessionsRoutes(app, { registry, loadProfile: (profile) => host.loadProfile(profile) })
  registerDocumentsRoutes(app, { registry })
  registerAsksRoutes(app, { registry })
  registerLinesRoutes(app, { registry, jobs })
  registerJobsRoutes(app, { registry })
  registerProcessesRoutes(app, { registry })
  registerMachinesRoutes(app, { registry })
  registerShellRoutes(app, { registry, jobs })
  const mcp = registerMcpRoutes(app, deps)
  registerRpcRoutes(app, registry, jobs, mcp)
  registerToolsRoutes(app, { mcp })
  registerVfsRoutes(app, { registry })
  return mcp
}
