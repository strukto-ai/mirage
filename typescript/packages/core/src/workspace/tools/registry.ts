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

import type { BackendClient } from '../../core/api/base.ts'
import { GraphQLClient } from '../../core/graphql/client.ts'
import { OpenAPIClient } from '../../core/openapi/client.ts'
import { buildCli as graphqlCommand } from '../../commands/cli/graphql/index.ts'
import { buildCli as openapiCommand } from '../../commands/cli/openapi/index.ts'
import { GraphQLConfig } from '../../core/graphql/config.ts'
import { parseOpenAPIConfig } from '../../core/openapi/config.ts'
import { requiresCli } from '../../core/openapi/request.ts'
import { parseConfigWithSchema, refuseRepeatedFields } from '../../vfs/secrets.ts'
import { MCPClient, buildCli as mcpCommand } from '../../commands/cli/mcp/index.ts'
import { cliSpecFor } from '../../commands/cli/specs.ts'
import { CLI, type StructuredSource } from '../../commands/cli/types.ts'
import { BUILTIN_SPECS } from '../../commands/spec/builtins.ts'
import { type MCPConfig, parseMCPConfig } from '../../core/mcp/config.ts'
import type { MachineHandle } from '../../machine/handle.ts'
import { errorSummary } from '../../secrets/summary.ts'
import { snakeToCamel } from '../../utils/normalize.ts'
import { JOB_BUILTINS, KEYWORDS, NAMESPACE_COMMANDS, SHELL_NAMES } from '../lookup/constants.ts'
import * as z from 'zod'

import { Activity } from '../../utils/activity.ts'
import { SystemClock, type Clock } from '../../utils/clock.ts'
import type {
  ToolRegistration,
  CLIInstall,
  StructuredInstall,
  ToolInstall,
  ResolvedToolInterfaces,
} from './types.ts'
import { ABORT_JOIN_MS } from '../../utils/constants.ts'
import { compareCodePoints } from '../../stdlib/str.ts'
import { abortable } from '../../stdlib/asyncio.ts'

export function toolName(install: ToolInstall): string {
  return install.sourceName ?? install.name
}

export function sourceOf(install: ToolInstall): StructuredSource | null {
  return 'cli' in install ? install.cli.source : install.source
}

export function commandFor(source: StructuredSource, name: string, shell: boolean): CLI | null {
  if ('tools' in source) return shell ? mcpCommand({ ...source, server: name }) : null
  if ('document' in source) return shell ? graphqlCommand(source) : null
  return shell || source.operations.some(requiresCli) ? openapiCommand(source, shell) : null
}

export function checkSourceName(name: string): void {
  if (!name || /\s/.test(name))
    throw new Error(`invalid tool source name: '${name}' must be a single word`)
  if (name === '.' || name === '..' || name.includes('/'))
    throw new Error(`invalid tool source name: '${name}'`)
}

export function checkInterfaces(
  name: string,
  shell: string | boolean,
  codeMode: boolean,
  mcp: boolean,
): void {
  if (!shell && !codeMode && !mcp)
    throw new Error(
      `tools entry '${name}': enable at least one of cli, mcp or code_mode in interfaces`,
    )
}

/** Identity of one set of registrations, shared by bound call views. */
export type ToolRevision = Readonly<Record<string, never>>

class Installs extends Map<string, ToolInstall> {
  revision: ToolRevision = {}
}

/**
 * Installed tools sharing one namespace and lifecycle.
 *
 * Fully separate from the mount registry: a CLI exists because it was
 * installed (YAML `tools:` section or registerCli), never because
 * storage was mounted. Install is fail-loud: a bad name, a colliding
 * name, or a config the spec's configModel rejects throws at install
 * time, so a workspace that loads has only valid entries.
 *
 * The lifecycle is host-side only, and must stay that way: install and
 * uninstall are called by the program embedding mirage, never by a line
 * the agent types, so an agent cannot take away the tools it was given.
 * Do not add an `install`/`uninstall` shell builtin. What an agent can
 * do is shadow a head word with a shell function, which is bash's own
 * rule, reversible with `unset -f`, bypassable with `command <name>`,
 * and visible through `type -a`. Pinning a head word against that
 * belongs in the policy layer's `preCommand`, since it is a
 * per-deployment call rather than a property of the registry.
 *
 * `machines` holds the workspace's machines by name, for an MCP server
 * whose command one of them runs; the workspace sets it.
 */
export class ToolRegistry {
  machines: ReadonlyMap<string, MachineHandle> = new Map()
  private invoked?: CLIInstall
  private readonly installs = new Installs()
  private readonly retiring = new Map<ToolInstall, Promise<void>>()
  private shutdown = new AbortController()
  private clocksBound = false

  /**
   * @param peers the mounts' clients, which an install may share an account with.
   * @param clock the workspace's clock, which each install's client reads
   *   time and waits on.
   */
  constructor(
    private readonly peers: () => readonly BackendClient[] = () => [],
    private readonly clock: Clock = new SystemClock(),
  ) {}

  /**
   * Check the shared namespace used by command policies.
   */
  checkName(name: string, kind = 'CLI'): void {
    if (name === '' || /\s/.test(name)) {
      throw new Error(`${kind} name '${name}' must be a single word`)
    }
    if (SHELL_NAMES.has(name) || JOB_BUILTINS.has(name)) {
      throw new Error(`${kind} name '${name}' collides with a shell builtin`)
    }
    // A reserved word never reaches dispatch (the parser consumes it), so
    // an install under one would be unreachable rather than wrong.
    if (KEYWORDS.has(name)) {
      throw new Error(`${kind} name '${name}' is a shell keyword`)
    }
    if (NAMESPACE_COMMANDS.has(name) || Object.hasOwn(BUILTIN_SPECS, name)) {
      throw new Error(`${kind} name '${name}' collides with a general command`)
    }
  }

  /** Install prepared entries synchronously during setup or a live update. */
  installEntries(entries: Readonly<Record<string, ToolRegistration>>): void {
    for (const [name, { spec, config, interfaces }] of Object.entries(entries)) {
      const alias = interfaces?.alias ?? name
      const options = { ...interfaces, sourceName: name }
      if (typeof spec === 'string' || spec instanceof CLI) {
        this.install(alias, typeof spec === 'string' ? cliSpecFor(spec) : spec, config, options)
        continue
      }
      const cli = commandFor(spec, name, interfaces?.shell ?? !('tools' in spec))
      if (cli) this.install(alias, cli, config, options)
      else this.installSource(alias, spec, config ?? {}, options)
    }
  }

  /** Apply the entire batch and check policies before yielding. */
  async extend(
    entries: Readonly<Record<string, ToolRegistration>>,
    changed: () => void,
  ): Promise<void> {
    const before = new Set(this.installs.keys())
    try {
      this.installEntries(entries)
      changed()
    } catch (error) {
      const failed = new ToolRegistry()
      for (const [name, install] of this.installs) {
        if (before.has(name)) continue
        failed.installs.set(name, install)
        this.installs.delete(name)
      }
      this.installs.revision = {}
      await failed.close()
      throw error
    }
  }

  /**
   * Install a CLI under a head word. The name must be a single word and
   * must not collide with another installed CLI, a shell builtin, or a
   * general command (a runtime capture of the same name is fine: the
   * policy steers per line).
   */
  install(
    name: string,
    spec: CLI,
    config: Record<string, unknown> | null = null,
    options: Partial<Omit<ResolvedToolInterfaces, 'alias'>> & { sourceName?: string } = {},
  ): CLIInstall {
    const {
      codeMode = spec.program === null,
      mcp = false,
      shell: shellEnabled = true,
      sourceName = spec.source && 'tools' in spec.source ? spec.source.server : undefined,
    } = options
    this.checkInstall(name, codeMode, mcp, 'CLI', sourceName)
    if (typeof shellEnabled !== 'boolean') throw new Error(`CLI '${name}': shell must be a boolean`)
    checkInterfaces(name, shellEnabled, codeMode, mcp)
    const validated = this.validateConfig(name, spec, config)
    const install: CLIInstall = {
      name,
      cli: spec,
      config: validated,
      client: this.prepared(spec.client(validated), spec.source),
      shellEnabled,
      ...(sourceName !== undefined && sourceName !== name ? { sourceName } : {}),
      activity: new Activity(),
      codeMode,
      mcp,
    }
    this.register(install)
    return install
  }

  installSource(
    name: string,
    source: StructuredSource,
    config: MCPConfig | Record<string, unknown> | null,
    options: Partial<Omit<ResolvedToolInterfaces, 'alias' | 'shell'>> & {
      sourceName?: string
    } = {},
  ): StructuredInstall {
    const { codeMode = true, mcp = 'tools' in source, sourceName } = options
    const kind = 'tools' in source ? 'MCP server' : 'tool'
    this.checkInstall(name, codeMode, mcp, kind, sourceName)
    checkInterfaces(name, false, codeMode, mcp)
    let validated: StructuredInstall['config']
    let client: BackendClient
    try {
      if ('tools' in source) {
        validated = parseMCPConfig(config ?? {})
        client = this.prepared(new MCPClient(validated), source)
      } else if ('document' in source) {
        refuseRepeatedFields(config ?? {})
        validated = parseConfigWithSchema(GraphQLConfig, config ?? {})
        client = new GraphQLClient(validated)
      } else {
        const api = parseOpenAPIConfig(config ?? {})
        validated = api
        client = new OpenAPIClient(api)
      }
    } catch (error) {
      if (error instanceof z.ZodError) throw new Error(`${kind} '${name}': ${errorSummary(error)}`)
      throw error
    }
    const install: StructuredInstall = {
      name,
      source,
      config: validated,
      client,
      activity: new Activity(),
      codeMode,
      mcp,
      ...(sourceName !== undefined && sourceName !== name ? { sourceName } : {}),
    }
    this.register(install)
    return install
  }

  /**
   * The machine that runs an MCP server's command; null for a server reached
   * by URL or a machine the workspace does not have.
   */
  machineFor(config: MCPConfig): MachineHandle | null {
    if (typeof config.machine !== 'string') return null
    return this.machines.get(config.machine) ?? null
  }

  /**
   * `client`, given the machine its MCP server's command runs on and what the
   * server said it speaks as its tools were listed.
   */
  private prepared(client: BackendClient, source: StructuredSource | null): BackendClient {
    if (client instanceof MCPClient) {
      client.machine = this.machineFor(client.config)
      if (source !== null && 'tools' in source) client.discover = source.discover ?? null
    }
    return client
  }

  bySource(name: string): ToolInstall | undefined {
    for (const install of this.installs.values()) {
      if (toolName(install) === name) return install
    }
    return undefined
  }

  private checkInstall(
    name: string,
    codeMode: boolean,
    mcp: boolean,
    kind: string,
    sourceName?: string,
  ): void {
    if (this.installs.has(name)) throw new Error(`${kind} name '${name}' is already installed`)
    const key = sourceName ?? name
    checkSourceName(key)
    if (this.bySource(key)) throw new Error(`tool '${key}' is already installed`)
    this.checkName(name, kind)
    if (typeof codeMode !== 'boolean')
      throw new Error(`${kind} '${name}': codeMode must be a boolean`)
    if (typeof mcp !== 'boolean') throw new Error(`${kind} '${name}': mcp must be a boolean`)
  }

  private register(install: ToolInstall): void {
    const { client } = install
    client.join?.([...this.peers(), ...[...this.installs.values()].map((i) => i.client)])
    if (this.clocksBound) client.bindClock?.(this.clock, install)
    this.installs.set(install.name, install)
    this.installs.revision = {}
  }

  private validateConfig(name: string, spec: CLI, config: Record<string, unknown> | null): unknown {
    // A config that is not an object is refused by type, rather than having
    // its entries read as unknown keys. One the schema already parsed is
    // still an object with the schema's own keys, so it parses again to
    // the same config, as the python arm takes an instance of its model. A
    // mount config on the same account (a gdrive config handed to gws) is
    // an object too: a mount-only key it carries is refused like any
    // unknown key, as python refuses a subclass field the caller set.
    if (config !== null && (typeof config !== 'object' || Array.isArray(config))) {
      const kind = Array.isArray(config) ? 'array' : typeof config
      throw new Error(`CLI '${name}': config must be an object, got ${kind}`)
    }
    if (spec.script !== null) {
      // A script spec has no configModel: the mapping passes through
      // as-is for the program to consume.
      return config !== null && Object.keys(config).length > 0 ? { ...config } : null
    }
    if (spec.configModel === null) {
      if (config !== null && Object.keys(config).length > 0) {
        throw new Error(
          `CLI '${name}': config given but '${spec.spec.name}' declares no configModel`,
        )
      }
      return null
    }
    const model = spec.configModel
    if (model instanceof z.ZodObject) {
      // The same snake_case YAML config block serves Python and TS alike
      // (the VFS registries already promise this), and the pydantic
      // arm is snake_case-native, so a key that camelizes onto a declared
      // field is delivered there. Keys that resolve to no field keep the
      // caller's spelling: an unknown key is then reported as typed, and
      // a loose schema's passthrough data stays verbatim like pydantic
      // extra="allow". hasOwn, not `in`: the shape is a plain object, so
      // `in` would read 'constructor'/'toString' off Object.prototype as
      // declared fields, and fromEntries keeps a '__proto__' key an own
      // property instead of silently reassigning the prototype.
      const pairs: [string, unknown][] = []
      const taken = new Set<string>()
      for (const [key, value] of Object.entries(config ?? {})) {
        const camel = snakeToCamel(key)
        const target = Object.hasOwn(model.shape, camel) ? camel : key
        // Both spellings of one field is ambiguous, and pydantic already
        // rejects it (the camelCase one is an unknown key there), so the
        // zod arm must not silently keep whichever came last.
        if (taken.has(target)) {
          throw new Error(`CLI '${name}': config key '${key}' duplicates field '${target}'`)
        }
        taken.add(target)
        pairs.push([target, value])
      }
      const norm = Object.fromEntries(pairs)
      // Unknown keys fail loud (a typo'd YAML key must not be silently
      // ignored), mirroring the Python pydantic arm; a schema that
      // declares its own extra-key policy (strict/passthrough/catchall)
      // enforces it through parse instead, like pydantic extra="allow".
      if (model.def.catchall === undefined) {
        const unknown = [...taken].filter((k) => !Object.hasOwn(model.shape, k))
        if (unknown.length > 0) {
          throw new Error(
            `CLI '${name}': unknown config keys: ${unknown.sort(compareCodePoints).join(', ')}`,
          )
        }
      }
      try {
        return model.parse(norm)
      } catch (err) {
        // An account CLI's config is where a fetched credential lands, the
        // same as a mount's: field and code only, never zod's rendering of
        // the refused value. Mirrors the python registry's `error_summary`.
        if (err instanceof z.ZodError) throw new Error(`CLI '${name}': ${errorSummary(err)}`)
        throw err
      }
    }
    const result = model(config ?? {})
    // The snapshot stores the normalized config and replays it through
    // the normalizer, so the output must be a JSON-shaped mapping (or
    // null), matching the Python side's model-instance contract.
    if (result !== null && (typeof result !== 'object' || Array.isArray(result))) {
      throw new Error(`CLI '${name}': configModel must return an object or null`)
    }
    return result
  }

  /**
   * Hand every install's client the workspace clock, once the workspace is
   * built; an install made later takes it at once. Each install holds on its
   * own, so removing one leaves another that shares its client holding.
   * Mirrors Python's `ToolRegistry.bind_clocks`.
   *
   * @throws Error when another workspace holds a client on another clock;
   *   nothing stays bound.
   */
  bindClocks(): void {
    try {
      for (const install of this.installs.values()) {
        install.client.bindClock?.(this.clock, install)
      }
    } catch (err) {
      this.releaseClocks()
      throw err
    }
    this.clocksBound = true
  }

  /**
   * Let go of the workspace clock on every install's client, as the
   * workspace closes or fails to come to be. Mirrors Python's
   * `ToolRegistry.release_clocks`.
   */
  releaseClocks(): void {
    this.clocksBound = false
    for (const install of this.installs.values()) install.client.releaseClock?.(install)
  }

  /**
   * Remove an installed CLI now and close its client once the lines running
   * on it and their output streams are done; its head word stops resolving
   * (127) at once.
   */
  async uninstall(name: string, changed?: () => void): Promise<void> {
    const install = this.installs.get(name)
    if (install === undefined) {
      throw new Error(`CLI name '${name}' is not installed`)
    }
    this.installs.delete(name)
    this.installs.revision = {}
    const closing = this.track(install, retire(install, this.shutdown.signal))
    changed?.()
    await closing
  }

  /**
   * Close every install's client, including the ones still being removed,
   * as the workspace closes; one failed close does not skip the rest.
   *
   * The workspace aborts its lines before this runs, so a leaf still on an
   * install is unwinding (or ignoring its abort): it gets `ABORT_JOIN_MS` to
   * settle before its client goes, rather than meeting a closed client
   * mid-request, and no longer, so one that never settles cannot hold the
   * workspace open. Each close is tracked, as a removal is, so a second close
   * waits for the clients the first is still closing.
   */
  async close(): Promise<void> {
    const shutdown = this.shutdown
    this.shutdown = new AbortController()
    shutdown.abort()
    const installs = [...this.installs.values()]
    this.installs.clear()
    this.installs.revision = {}
    for (const install of installs) void this.track(install, closeAfterGrace(install))
    const results = await Promise.allSettled([...this.retiring.values()])
    const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []))
    if (failures.length > 0)
      throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'CLI close failed')
  }

  /** Keep `closing` in `retiring` until it settles, so `close` waits for it. */
  private track(install: ToolInstall, closing: Promise<void>): Promise<void> {
    const tracked = closing.finally(() => {
      this.retiring.delete(install)
    })
    this.retiring.set(install, tracked)
    return tracked
  }

  /** Bind a tool's literal command to its original install, even if hidden. */
  forCall(install: CLIInstall): ToolRegistry {
    const view = Object.create(this) as ToolRegistry
    view.invoked = install
    return view
  }

  /** The head reserved for this tool call, even after removal. */
  get invokedName(): string | undefined {
    return this.invoked?.name
  }

  /** Look up an installation by head word. */
  get(name: string): CLIInstall | null {
    const install = this.installs.get(name)
    if (this.invoked?.name === name) return install === this.invoked ? this.invoked : null
    return install !== undefined && 'cli' in install && install.shellEnabled !== false
      ? install
      : null
  }

  /** Look up a command or a native server without copying the catalog. */
  registration(name: string): ToolInstall | undefined {
    return this.installs.get(name)
  }

  get revision(): ToolRevision {
    return this.installs.revision
  }

  /** Snapshot of every tool registration. */
  registrations(): Map<string, ToolInstall> {
    return new Map(this.installs)
  }

  /** Snapshot of the installed CLIs keyed by head word. */
  items(): Map<string, CLIInstall> {
    const result = new Map<string, CLIInstall>()
    for (const [name, install] of this.installs) {
      if ('cli' in install && install.shellEnabled !== false) result.set(name, install)
    }
    return result
  }

  /** The installed head words. */
  names(): ReadonlySet<string> {
    return new Set(this.items().keys())
  }
}

async function retire(install: ToolInstall, shutdown: AbortSignal): Promise<void> {
  try {
    try {
      await abortable(install.activity.wait(), shutdown)
    } catch (error) {
      if (!shutdown.aborted) throw error
      await closeAfterGrace(install)
      return
    }
    await install.client.close?.()
  } finally {
    install.client.releaseClock?.(install)
  }
}

async function closeAfterGrace(install: ToolInstall): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      install.activity.wait(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ABORT_JOIN_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
  try {
    await install.client.close?.()
  } finally {
    install.client.releaseClock?.(install)
  }
}
