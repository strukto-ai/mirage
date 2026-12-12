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

import { join, resolve } from 'node:path'
import { PACKAGE } from '../paths.ts'

/** The environment variable a fake reads a bearer-token pattern from. */
export const RUN_TOKEN_ENV = 'MIRAGE_RUN_TOKEN_PATTERN'
/** A bearer token that names its run and tenant (`runToken`). */
export const RUN_TOKENS = '^run:(?<run>[^:]+):(?<tenant>[^:]+)$'

/** What `command` takes beyond the service and its fixture root. */
export interface CommandOptions {
  /** The port the fake listens on; 0, the default, picks a free one. */
  port?: number
  /** The fixture it starts with; `v1` when left out. */
  fixture?: string
  /** The service's own flags and their values, such as `['--mcp-port', '0']`. */
  flags?: string[]
}

/**
 * The command line that serves one fake: the program, then its arguments.
 * Run it from `PACKAGE`; the first line it prints is `<SERVICE>_URL=<origin>`.
 *
 * @param service the service, as `mirageworld list` names it.
 * @param fixtureRoot the folder the fake reads its fixtures from,
 *   `<root>/<service>/<name>/`; with none it starts on an empty world. A
 *   relative one is the caller's, so it is resolved before `PACKAGE` becomes
 *   the working directory.
 */
export function command(
  service: string,
  fixtureRoot?: string,
  options: CommandOptions = {},
): [string, string[]] {
  return [
    join(PACKAGE, 'node_modules', '.bin', 'tsx'),
    [
      join(PACKAGE, 'src', 'cli.ts'),
      'serve',
      service,
      '--port',
      String(options.port ?? 0),
      ...(fixtureRoot === undefined ? [] : ['--fixture-root', resolve(fixtureRoot)]),
      ...(options.fixture === undefined ? [] : ['--fixture', options.fixture]),
      ...(options.flags ?? []),
    ],
  ]
}
