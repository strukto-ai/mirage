# AGENTS.md

MIRAGE is a virtual terminal for AI agents: a bash-compatible shell over one
virtual filesystem that mounts anything (object stores, SaaS, databases,
disk) at a prefix. It is the control plane between an agent and its data:
every backend is reached through one async-native op dispatcher, with an
index, a read-through cache and per-mount policy in the path, so a listing
costs one request and a refused action never reaches the service. It is
implemented in Python and in TypeScript with the same layout and the same
semantics.

## Development

### Commands

- Python lives in `python/` (`mirage/`, `tests/`). Setup:
  `cd python && uv sync --all-extras`. Add dependencies with
  `uv add`. Test: `uv run pytest`.
- TypeScript lives in `typescript/`: `packages/core`, the runtime halves
  `node`, `browser` and `cloudflare`, `cli`, `server`, `dsh`, `opencode`,
  and one package per agent adapter (`claude-agent-sdk`,
  `claude-managed-agents`, `langchain`, `mastra`, `openai-agents`, `pi`,
  `pi-durable`, `vercel`). `pnpm install`, `pnpm build`, `pnpm typecheck`,
  `pnpm test`. Rebuild the dists after a merge; integ and the examples
  import them.
- Rust lives in `rust/`, one Cargo workspace plus the separate
  `rust/ast-grep` crate: `mirage-rs` holds the command streams both hosts
  run, laid out like `python/mirage/` (each module where its Python twin
  sits: `commands/builtin/generic/sed`, `workspace/executor`,
  `shell/parse`), `rust/python` is its PyO3 module (`mirage._rs`, which
  maturin builds into mirage-ai: `uv sync` builds it and rebuilds it after
  a Rust change)
  and `rust/wasm` the module the TypeScript core embeds
  (`typescript/packages/core/scripts/embed-rs.mjs`, run by `prepare`,
  `build`, `test` and `typecheck`). Both need cargo on `PATH`;
  `rust/rust-toolchain.toml` pins it. Test: `cargo test --workspace` in
  `rust/`. `scripts/gen_unicode_width.py` (Unicode's data files) and
  `scripts/gen_rust_notices.py` (`cargo about` 0.9.2) regenerate their
  outputs; CI fails when either is stale.
- Rust lint: pre-commit skips it. Before pushing, in `rust/` run
  `cargo fmt --all` and
  `cargo clippy --workspace --all-targets --locked -- -D warnings`, then
  `cargo fmt --manifest-path ast-grep/Cargo.toml` and
  `cargo clippy --manifest-path ast-grep/Cargo.toml --locked -- -D warnings`.
  CI runs these and a wasm32 clippy.
- Lint: `./python/.venv/bin/pre-commit run --all-files` from the repo root
  (the venv binary, so `examples/` is included). Most Gates scripts are
  not hooks; CI runs them.
- Examples run from the repo root with the venv interpreter:
  `./python/.venv/bin/python examples/python/vfs/s3/s3.py`. For examples
  listed in the test workflows, CI checks output against `integ/truth/`;
  update the matching truth file when changing their output.

### Gates

CI runs all of these (coverage, knip and integ in the test workflows, the
rest in its Pre-commit job). Run the gates a change touches before
pushing, as CI does: Python scripts with `./python/.venv/bin/python`,
TypeScript ones with `node --experimental-strip-types`.

- `scripts/check_layout_parity.py --strict`: module sets of `mirage/<pkg>/`
  against the TypeScript twin; the count must equal the committed baseline.
  Exceptions live in `scripts/parity/layout_exceptions.json` with a reason.
- `scripts/check_symbol_parity.py --strict`: the top-level names of each
  module pair, the same ratchet over `scripts/parity/symbol_exceptions.json`.
  A module constant uses the short name (`BUILDER`, `PROMPT`, `IO`); a file
  needing several imports them as namespaces (`import * as column`).
- `scripts/gen_specs.py` and `typescript/scripts/gen-specs.ts` generate
  temporary parity manifests (`MIRAGE_SPEC_DIR`, default `.cache/spec/`);
  `scripts/check_spec_parity.py` diffs command specs, CLI trees and handler
  policies, VFS registries and config fields across the two languages.
- `scripts/check_barrel_surface.py`: every `core` export has a consumer.
- `scripts/check_import_direction.py --strict`: backends (`auth`,
  `cache`, `core`, `utils`, `view`, `vfs`) never import commands or the
  workspace; a command never touches a VFS object; a CLI imports only its
  own service's client; no runtime import cycle; a Mirage module imported
  under `TYPE_CHECKING` only in a package barrel. Excuses live in
  `scripts/parity/import_exceptions.json`, with the baseline counts of
  files on type-only, deferred and Rust cycles, which must match in both
  directions; an excuse whose import is gone also fails.
- `scripts/check_dead_code.py --strict`: an unused Python name fails; an
  excuse goes in its exceptions file with a reason. knip does the same for
  TypeScript exports and files.
- `scripts/check_error_codes.py`: the server's error codes in Python,
  TypeScript and `docs/openapi.yaml` match.
- `scripts/gen_cli_docs.py --check`, `scripts/gen_command_docs.py --check`
  and `typescript/scripts/check-cli-docs.ts`: generated command and CLI docs
  are current.
- Other CI checks: `scripts/check_vfs_md_parity.py`,
  `scripts/check_path_collisions.py`,
  `scripts/check_normalize_renames.py`, `scripts/check_skip_hooks.py`,
  `scripts/check_cli_cold_start.py`, `scripts/check_sdk_cold_start.py`,
  `scripts/gen_rg_types.py` (from `scripts/rg_types.toml`) and
  `scripts/ci_test_legs/check.py` (every TypeScript package is claimed by a
  `test:leg:*` script).
- Unit coverage: each package keeps the floor in
  `scripts/coverage/baseline.json`; untested new code can drop it under.
- `integ/`: one JSON case corpus runs on both hosts against the same targets
  and goldens. Any change in observable shell behavior adds a case.
  A pull request runs only the integ jobs whose path filter matches (charted
  in `integ/README.md`), so adding, moving or renaming a module updates the
  filters in `test_integ.yml` and that chart.

### Pull requests

- **Do not add a changeset**, including for a TypeScript API change.
  `typescript/.changeset/` stays as it is for now: the public interface is
  still moving, so a per-PR version note describes a surface that changes
  again before it ships. Nothing gates on one. The release notes get
  written once the interface settles.
- Title: `type(scope): summary` (`fix`, `feat`, `perf`, `test`,
  `refactor`, `docs`, `ci`).
- Labels: one `type:*` (only `feat`, `fix`, `refactor` and `docs`
  exist) and a `module:*` per area touched.
- Most test workflows run only for pull requests into `main`, so a pull
  request stacked on another branch skips them until it targets `main`.
  `Nextcloud full` also runs on other target branches when its workflow
  or `.github/actions/nextcloud-tune/action.yml` changes.

### Licensing

Mirage is Apache-2.0 and may ship commercially, so all of it stays
permissively licensed.

- Dependencies are MIT, Apache-2.0, BSD, ISC, Zlib, Unicode-3.0 or alike,
  never GPL, LGPL, AGPL or MPL. Check before adding one; `cargo deny`
  (`rust/deny.toml`) gates the Rust tree, and
  `scripts/check_dependency_licenses.py` the Python and npm trees. Those
  still carry the packages `licenses/dependency_exceptions.toml` lists,
  each with its reason; a new one fails the check.
- Every published package ships a copy of the root `LICENSE`, and its
  `THIRD_PARTY_NOTICES` where it bundles third-party code.
  `scripts/check_release_artifacts.py` checks the package directories on
  every pull request and the built wheels, sdists and npm tarballs before
  a release.
- Match GNU's behaviour, never its code: do not translate, copy or
  paraphrase GNU, gnulib or glibc source, or any copyleft code. Work from
  POSIX, the GNU manuals and the pinned image's output. Ship no table
  captured from their code; derive it from the primary source, as
  `scripts/gen_unicode_width.py` reads Unicode's data files.
- Code adapted from a permissive project (uutils is MIT) keeps a header
  naming the source and version, its license text in `licenses/third_party/`,
  and for Rust an `ADAPTED` entry in `scripts/gen_rust_notices.py`.

### Patterns

Modules split by role, the same in both languages: `types.py` (shapes
only), `errors.py`, `config.py` (knobs; fail loud on unknown fields),
`constants.py`, `mixin.py` (stateless capability mixins, detected with
`isinstance`), `base.py` (the ABC and nothing else). A constant or
exception class a change adds for other modules goes in its package's
`constants` or `errors`; one that only serves a type or function in its
own module stays beside it.

- Keep Python and TypeScript mirrored. Change both sides; the more correct
  side wins. `typescript/packages/core` takes no Node-only or
  browser-only API.
- Async-native (`aiofiles`, `redis.asyncio`, `aioboto3`). Never call
  `asyncio.run()` where a loop may already be running.
- Imports at the top of the file. A cycle means the dependency direction is
  wrong; fix the design.
- Package `__init__.py` barrels resolve names on first use (PEP 562
  `__getattr__` over an `_EXPORTS` table, `TYPE_CHECKING` imports for the
  checker), so importing a leaf never loads its package. Imports stay at the
  top of the file except on cold-start boundaries: heavy CLI verbs (`mcp`,
  `workspace create`), optional dependency trees on the SDK cold path
  (`# noqa: PLC0415 - cold start` in Python, dynamic `import(...)` in
  TypeScript), and most TypeScript built-in CLI verb handlers (`lazyVerb` in
  `commands/cli/types.ts`, plus `office`'s catalog help) and Octokit in
  `auth/github_app.ts` and `core/github/transport.ts`. `scripts/check_cli_cold_start.py` and
  `scripts/check_sdk_cold_start.py` gate both hosts.
- Never swallow an exception. Log it at debug (see Production) or let it
  propagate.
- Never annotate as `object`. Use `FlagValue`, `JsonValue`, `str | PathSpec`,
  `BackendClient`, `IndexCacheStore | None`, `StatFn`, or a one-member `Enum` for a
  sentinel.
- A virtual path is a `PathSpec` wherever possible, never a raw string;
  backend keys, URLs
  and host paths stay `str`. `scripts/check_test_pathspec.py` fails a
  test that passes a bare string where a `PathSpec` is expected.
- A nested function must close over its enclosing scope; otherwise it goes to
  module level.
- Tests mirror `mirage/` 1:1, with no `__init__.py` under `tests/`.
- A new backend test prefers a fault the integ fake (`integ/server/`)
  answers over a stubbed method; to patch a backend command, patch through
  `cmd.__wrapped__.__globals__`.
- A new test waits on a file or an injected clock rather than a fixed
  sleep.
- Docstrings type their Args. No comment at the top of a file beyond the
  license header (and an adapted-code header), no per-line comments, few
  prints. Do not rename files or add READMEs unless asked. No backward
  compatibility.
- `FileStat.size` is the rendered byte length or `None`, never a
  storage-side number.

### User-exposed surfaces

Change these deliberately, in both languages, with a golden or gate in the
same PR.

- **Shell commands** follow POSIX and GNU coreutils. Pin GNU with docker
  (`debian:stable-slim`) before changing semantics and document a divergence
  where it lives. Exit codes and stderr wording are part of the contract.
- **`CommandSpec`, `Argument`** are shared by every command. Add a
  field only when POSIX and argparse both already have the concept, named
  after theirs. The same grammar describes built-ins and CLI trees.
- **CLIs (`CLI`)** are the agent's tools, dispatched by name. An account
  CLI declares a `config_model` and a `client` (its service client, built
  once per install) and consults no mount; `git` declares neither, gets a
  `ConfigClient` and reads its repository through `ctx.vfs`. `register_cli`
  is host-side only; there is no install builtin. A CLI that mimics a real
  program is gated against that program (`integ/ntn_conformance.ts`).
- **Mount configs** are one snake_case block with one config loader per
  language, `build_vfs` and `buildVfs` (`parseConfigWithSchema`). Field sets
  are gated by live VFS manifests and `integ/config/`.
- **YAML keys**, the `mirage` CLI output, the server API and the agent
  adapters are public.
- **Server API** follows `docs/openapi.yaml`: a list answers
  `{"items": [...]}`, never a bare array, and a time is an RFC 3339 string
  in UTC to the millisecond (`format: date-time`).
  `scripts/check_api_docs.py` gates both.
- **Handlers** take `(client, paths, texts, ctx)`; a CLI leaf takes the
  same, with its install's client, and a runtime
  `(engine, paths, texts, ctx)`: one `Context`, shared by commands, CLI
  leaves and runtimes, with files only at `ctx.vfs`. Read flags
  through a spec-bound `FlagView`, never raw. Generics own flag
  interpretation and parse once into a frozen struct; backend wrappers are
  wiring only.

### Production

Mirage runs inside someone else's process (AWS Lambda, a Worker, a stdio
MCP server, a browser tab), where the log level drives alerting and stdout
may carry a protocol. A diagnostic never pages anyone, never lands on
stdout and never carries a secret.

- Pick the level by who has to act. An outcome the shell already reports
  to the agent, or a fallback the command recovers from (a missing file, a
  failed probe, a listing check that could not run), is debug. Warning is
  for harm nobody else will see (a stale cache left behind, a lock
  reclaimed). Error is for a failure of the host process itself (a policy
  that raised, a server route that broke).
- One message, one level, in both languages. Python logs through
  `logging.getLogger(__name__)`; TypeScript through
  `const logger = getLogger('mirage.<module>')` from `utils/log`, named
  after the Python twin's module, and calls
  `logger.debug?.(message, error)`, so a level that is off builds no
  message. Both drop debug and info and print warnings and errors until
  the host calls `configure_logging` or `configureLogging` (level,
  per-name levels, and a handler or sink);
  `docs/home/infrastructure/logging.mdx` shows the surface.
- Library code never calls `console` itself: Node prints `console.debug`,
  `console.info` and `console.log` to stdout every time, and a direct call
  skips the host's level and sink. Only a message written for a person
  (the CLI's own output) or a process entry point's fatal error does.
- A secret never reaches a log line, an error or an API answer. Mask what
  a config fetched with `maskValues` (`mask_values`), and replace a key a
  backend may echo before quoting its words (Monty's `<redacted>`).
- On Cloudflare Workers a promise another request resolves wakes its
  waiter inside that request, where the waiter's I/O fails. A waiter that
  a later request must wake polls on its own timer (`BytePipe` with
  `polled`); test such a flow on workerd
  (`packages/cloudflare/tests/api.test.ts`), since Node passes either way.
- The Worker bundle stays under the 64 MiB upload limit
  (`packages/cloudflare/tests/bundle.test.ts`), sometimes with only a few
  KB to spare; Rust wasm and core JS growth spend it. Import `zod` as a
  namespace (`import * as z`); eslint refuses the named form.
- A test that pins a diagnostic asserts its level on both hosts: `caplog`
  with `levelno` in Python, and `captureLogs()` or
  `onLog(name, level, fn)` from core's `test-utils` in TypeScript, plus
  the secret's absence where the line quotes a failure that could carry
  one.

### Docs

- Never hand-edit text between `{/* generated: ... start */}` and its
  `end` marker; regenerate it (`scripts/gen_doc_tables.py`,
  `typescript/scripts/gen-doc-tables.ts`, `scripts/gen_cli_docs.py`,
  `scripts/gen_command_docs.py`). `docs/api/reference.mdx` comes from
  `docs/openapi.yaml` (`scripts/gen_api_reference.py`).
- Frontmatter must parse as YAML the way the docs build reads it
  (`scripts/check_docs_frontmatter.py`); quote a value that contains
  `": "`. A moved or renamed page gets a `redirects` entry in
  `docs/docs.json`.
- An agent integration page (`docs/home/agents/`, `docs/python/agents/`,
  `docs/typescript/agents/`) with a product logo:
  - opens, right after the frontmatter, with a Mirage × product banner as
    a light/dark pair:
    `<img noZoom src="/images/<slug>-banner-light.svg" alt="Mirage and <Product>" className="block dark:hidden w-full rounded-xl" />`
    and the same with `-banner-dark.svg` and `hidden dark:block`;
  - sets `"og:image"` and `"twitter:image"` in its frontmatter to
    `https://docs.mirage.strukto.ai/images/<slug>-og.png`, a 1200×630
    light PNG of the same art (link previews do not render SVG), and
    `"og:image:alt"` and `"twitter:image:alt"` to the banner's alt text;
  - uses art in the existing banners' design (Avenir Next text outlined
    to paths, the product's `docs/images/<vendor>-logo.svg` on a rounded
    tile); a product documented in both languages shares one set, and a
    slug that would clash takes a suffix (`antigravity-sdk`).
- An overview page, or a page with no product logo (ACP, Editors over
  SSH), keeps the site-wide image from `docs/docs.json`.

## Design

### Workspace

`Workspace` (`workspace/workspace/`) holds mounts (`{prefix: VFS | Mount}`,
or a `(VFS, MountMode[, limits])` tuple), sessions, runtimes, policy and
the op dispatcher. It executes a line, registers CLIs and snapshots state.
`Mount` adds `MountMode` and `MountBackend`
(`workspace | fuse | fskit | nfs`; `workspace` means inside mirage only).

### Authentication

Each mount or tool can supply its own `auth`. Normalize credentials at the
SDK boundary in `auth/input`. The `auth` package owns grants, validation and
secret references. Keep it independent of clients, commands, VFS and
workspace code. Service clients live in `core/<service>/client`. Two
clients may share a pool only when their account and auth settings match.

### VFS

One backend per prefix (`vfs/`, `VFS`): object stores, SaaS,
databases, disk, RAM. Each backend is three layers with one name:
`core/x/client.py` (service client), `core/x/` (backend functions), `vfs/x/` (the
`VFS` subclass, whose methods are its ops, and its config model).
File operations live in `core/x/fs/`. Group `read_tree` and `walk_tree` with
`readdir`. They list metadata for descendants. `stat` describes one path and
`read` returns file bytes. When one fetch proves a tree of directory listings,
`core/hierarchy/fs/readdir.tree_listing` can reuse the rows below the requested
folder. Shared service helpers, search and events stay in `core/x/`.
Use `core/api/paginate` for standard cursor walks and `core/x/paginate` for
dedicated service pagination. Keep a single endpoint's request options with
that request. CLI argument parsing, path selection and output formatting
belong in `commands/cli/builtin/<command>/`.
`vfs/registry.py` (`known_vfs_names`, `build_vfs`) and the entry-point group
`mirage.vfs` are the registry. A VFS never creates a symlink (`ln -s`
lands in the namespace; disk reports a host link that stays in its root as
a link row, never following it), reports leaf files only, and classifies
an entry through `stat`, never by name.

### POSIX layer

What the agent sees over every VFS. Ops are the syscall-shaped methods a
mount's `VFS` declares with `vfs_call` (`vfs/call.py`): `read`, `write`,
`append`, `stat`, `readdir`, `mkdir`, `rmdir`, `unlink`, `rename`,
`truncate` and more (`vfs/base.py` lists them all); the dispatcher
(`workspace/dispatcher/`) resolves a virtual path to a mount and calls them
by name.

`workspace/planner/walk` shares traversal across commands and runtimes.
It chooses between streaming a subtree, reading it whole and listing
one level at a time through the dispatcher. Commands supply their walk
limits and keep their own flags, full-walk guards and error handling.

Commands (`commands/builtin/`) are the coreutils: a generic implements a
family once (`generic/`), `generic_bind/` binds it to a backend,
`generic/crossmount/` and `executor/fanout.py` handle a line that spans
mounts. The namespace (`workspace/mount/namespace/`) sits above every
backend with the mount table, symlinks and the attribute overlay, and hands
out the one way to read them, a `NamespaceReader`
(`workspace/dispatcher/reader`) filtered by the rule the dispatcher refuses
a call by. A handler reads links and mount boundaries through `links_of`
and `mounts_of` (`commands/builtin/utils/links`), which ask its files'
reader (`reader_of`), so no handler filters a hide of its own, and
`ctx.vfs` itself hands out neither table. A `filetype` registration on a
mount is the only renderer extension point.

Pinned behavior: `find -size` rounds up and the start row is the generic's;
`du` derives directory rows, sorts siblings, counts disk blocks (bytes
under `--apparent-size`) and exits 1 on a usage error; `tar` and `zip` plan
on one traversal (`scan_operand`) and never cross a descendant mount;
`MountRootPolicy` answers EBUSY for a mount root under `rm`/`mv`/`mkdir`/...
and refuses it as a source of `tar -c`, `zip`, `cp`.

### Shell

`shell/parse/` reads a line with mirage-rs's bash parser
(`rust/mirage-rs/src/shell/parse/`) into the node tree `workspace/node/`
runs; `workspace/expand/` expands and classifies words; `workspace/lookup/` holds
the one precedence list (`_layers` in `lookup.py`): function, builtin
(a capturable builtin a native or refusing runtime claims goes to that
runtime instead), namespace command, CLI, a named process capture, mount,
and last the `EXTERNAL_COMMANDS` capture for a name nothing else holds.
A function named after a shell-only word (`cd`, `export`) comes after
the namespace command instead, and when the line invokes a program,
after mount. `workspace/executor/` runs pipes, redirects, jobs
and control flow. Follow tables live in `workspace/lookup/constants.py`.
Every session write lands through the Rust store's writer, which refuses a
hidden or readonly name; only shell bookkeeping and `seed_var` are exempt.

### CommandSpec

`commands/spec/`: one `Argument` for options and positionals and one
`CommandSpec` for flat commands and subcommand trees. `parse_command`,
`compile_spec`, `FlagView`, help, usage and GNU option prefixes.
`UsageStyle` (`ARGPARSE`, `GIT`, `CLAP`, `COBRA`, `POPPLER`, `COMMANDER`)
on the root spec sets help layout, refusal wording and exit code; `COBRA`
leaves missing positionals to handlers. `operand_base` (tar `-C`) is
resolved by the parser, before classification.

### Tools

`tools/base` defines the SDK's `Tool`. `tools/sources` declares `CLITool`,
`MCPTool`, `OpenAPITool` and `GraphQLTool`. Keep input shapes in `tools/types`.
`workspace/tools/input` binds host implementations through a CLI handler so
they share shell policy and lifecycle. `workspace/tools/config` validates
the document shape. Host callbacks and SDK credentials stay out of that
wire format. Tool registration never adds a mount.

### CLI

`commands/cli/`: a `CLI` binds a `CommandSpec` tree to `CLIHandler` entries
keyed by canonical leaf path, plus account config or script/runtime settings.
A `CLIInstall` supplies the installed name, validated account and the
client built by `CLI.client` and closed on removal. A leaf
has the handler signature (under Handlers); `ctx.vfs` (the session's
`Files`) is its only way to a mount, `ctx.session` the live session. `man`,
`--help`, `type -t` and `which` derive from the spec. `ntn` is the worked
example (CLAP voice, a serde_json-faithful scanner, exit 1 for a bad body
and 5 for a bad line).

### Sessions, policy, history

`workspace/session/`: env, cwd, functions, jobs, persisted in a
`NamespaceStore` (`workspace/mount/namespace/store`), the one store the
node table uses too: RAM, disk, redis, or s3 or sql through a record
client. `policy/`: `pre_execute` (the whole line), `pre_command`,
`pre_vfs` and `pre_network`, each with a `post_` twin, `pre_workspace` on
the server, profiles and scripts; builtins `mount_mode`, `mount_root`, `permissions`, `route`, with
command limits in `output_cap`. `observe/`: a hidden `Observer` records
every top-level command; `/.bash_history` and the `history` builtin are two
views of that one recording.

### Runtimes

`runtime/`: `Runtime`, `RuntimeConfig`, reach
`workspace | process | remote`. A runtime is generic over its engine
(`open_engine`, once per install) and runs
`execute(paths, texts, ctx, kind=)`: code in its language
(`LanguageRuntime.run` resolves the program, `interpret` runs it), a whole
line (`run_line`, `sh -c` with `ctx.flags["c"]`) or a process (`run_process`,
argv in `texts`). `WorkspaceRuntime` (default) runs inside mirage;
`MontyRuntime` and wasm run in-process; `RemoteRuntime` runs a machine's own
programs. `RuntimeFiles` bridges a guest's file ops back to the dispatcher
through `ctx.vfs`.

### Machines

`machine/`: where programs run, split from how they run. A `MachineHandle`
per provider (docker, ssh, e2b, ...) comes from a `machines:` entry, its id
`provider:name`; `ProgramMachine` is the base for providers driven by a local
program such as `docker exec`. `execution/machine/`: a workspace's
`MachineTable`, which scans each machine's `/proc` for what a run started and
sends signals as sent. A line picks its machine with
`Workspace.shell(..., machine=)` or `Route(machine=)`.

### FUSE and FSKit

`mount/` (python) and `core/src/mount/` (its SFTP server too; node's other
adapters in `node/src/mount/`): `MountCore` owns the semantics every kernel
or protocol adapter and every runtime's open files share (FUSE, SFTP, NFS,
codex-exec), async on both hosts with per-file ordering; `classify_error` is
the one errno table.
`fuse/` and `node/src/fuse/`: `MirageFS` is the libfuse adapter and owns the
sync bridge. `direct_io` plus `attr_timeout=0` keep unknown sizes correct.
Python fskit writes need `fuse/darwin.py`. One FUSE mount per process on
macOS. Never touch your own TypeScript mountpoint synchronously.

### Records, cache, events, spec, integ

`workspace/record/`: keyed-record clients (disk lockfile plus rename, s3
CAS, sql) that sessions, the node table and metadata import, never the
reverse. `cache/`: the read-through file cache and the index a readdir
fills. A write past the dispatcher (native code, a runtime line whose file
calls skip it, an account CLI) drops caches through
`MountRegistry.drop_caches`, narrowed by the writer's `BackendClient.reaches`;
answers a client keeps of its own (search results, names) live in a
`ResponseCache` its mount governs. `events/`: external changes as mount
events. `scripts/parity/`: maintained parity baselines; generated manifests
stay local. `integ/`: runners, fake services (`server/`), goldens
(`truth/`), `targets.json`; spawn asynchronously, a fake on the same loop
deadlocks a sync spawn.

## Architecture

A line passes through:

1. an application, agent adapter, `mirage` CLI or server →
   `Workspace.shell(command, session_id)`;
1. the shell parser (`shell/parse`, mirage-rs) → expansion and
   classification (`workspace/expand`) → lookup (`workspace/lookup`);
1. policy on the parsed line: `pre_command` admits each command
   (`workspace/node/admission.py`) and `pre_execute` may deny or route
   the whole line (`workspace/workspace/routing.py`); see those modules
   for their order;
1. the executor (`workspace/executor`) runs pipes, redirects and jobs,
   routing a command to a runtime (workspace, process, remote) or calling
   its handler `(client, paths, texts, ctx)`, built from `Argument`,
   `CommandSpec`, `CLI` and `FlagView`;
1. the op dispatcher (`workspace/dispatcher`), which runtimes (through
   `RuntimeFiles`) and FUSE and FSKit also call, and which applies
   `pre_vfs` policy before any backend or cache I/O;
1. the namespace (mount table, symlinks, attribute overlay) → VFS
   (`VFS` ops → `core` → `client`) → the backend API.

Events feed the namespace; sessions, history, stores and record clients
feed the executor.

One backend, bottom to top: `core/x/client.py` (service client) → `core/x/fs/` (file
operations) → `vfs/x/` (`VFS` ops and config) → mounted at a prefix;
`commands/builtin/generic_bind/` binds generic commands to it.

Repository:

```
python/mirage/   auth core vfs commands workspace shell runtime machine
                 execution policy observe cache events mount fuse cli server
                 agents
typescript/packages/
  core/          runtime-agnostic twin; no Node-only or browser-only API
  node/ browser/ cloudflare/   runtime-specific VFS, commands, wiring, FUSE (node)
  cli/ server/ dsh/ opencode/  and one package per agent adapter
integ/ docs/ examples/ scripts/
```
