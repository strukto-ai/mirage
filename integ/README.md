# integ

Cross-host integration tests: one declarative case corpus runs on the python
host and the typescript host against the same targets, so the two
implementations cannot drift apart.

`linear_conformance.ts` checks the virtual CLI against
schpet/linear-cli v3.1.0 at `02571d34be662e5487204841fb80bf23ed79b4f0`.
Set `LINEAR_BIN` to its built binary and `LINEAR_REFERENCE` to its clean source
checkout, then run `pnpm run linear:conformance` from `integ/`. The runner checks
both the pinned revision and binary version. It verifies the registered
command paths, positional operands and flags against the reference. Both
CLIs run against the same local fake to compare Markdown and JSON issue
views, JSON comment lists, issue and comment write confirmations and
rejected commands. Relation cases cover mutation inputs, directions,
pagination, confirmation and restoration of duplicate issue states. The
suite also checks policy refusals. Both CLIs read the issue with
`linear issue view PLAT-1 --json` before and after changing a duplicate relation.
Relation JSON, raw ID operands and explicit list operands are intentional
differences documented in the CLI reference.
`integ/cli/linear.json` checks the same state changes through `issue list`
and `issue view` on both hosts. The Python, TypeScript and `integ/**` filters
select the `integ-facets` job for these files. It builds the pinned reference
and runs conformance before the regular CLI and project batteries.

The `cli-linear`, `cli-trello`, `cli-trello-scoped` and `cli-hf` targets
install account CLIs with a RAM mount at `/scratch`. The scoped Trello target
passes `trello_scope.workspace_id` and `trello_scope.board_ids` directly to
the CLI. The Hub CLI downloads models, datasets and Spaces, while the
`hf-hub` VFS target mounts datasets at `/repo` and `/data`. The `hf` target
tests bucket mounts.

The virtual `tvly` is checked by `tvly_conformance.ts` against the real Tavily
CLI (npm `@tavily/cli` 1.0.2). It starts the Tavily fake
(`world/typescript/src/sims/tavily/`) in process and points the binary at it
with `TAVILY_API_BASE_URL` and a fresh `HOME`. It compares the cases from
`integ/cli/tvly.json`, including the usage lines for each command and
research verb. Cases that use workspace paths or report the install's
credential source are skipped. Set `TVLY_BIN` to the installed `tvly`, then
run `pnpm run tvly:conformance` from `integ/`. It refuses any other version.
Both battery hosts start the same fake themselves, so the `cli-tvly` target
needs no CI setup. `integ-facets` runs it with the CLI facet and runs
conformance after.

## Pieces

- `runners/`: the battery. Every case is a shell line executed in a mirage
  workspace against a target's mounts; exit code, stdout and stderr are
  compared exactly across hosts and against pinned goldens. A stream that
  is not UTF-8 fails the case, so a case that prints raw bytes pins them
  through `od -An -tx1`.
- `targets.json`: the targets, their mounts, and the env vars each service
  needs.
- `../world/`: the fake services (github, slack, box, dropbox, onedrive, gws,
  mail, gcs, ...), a package of its own that imports nothing from here
  (`world/README.md`). Each stores per run in SQLite through the engine they share
  (`world/typescript/src/engine/`); its launcher hosts all of them in one
  process, one pinned port each from `ci/fakes.json`, and announces one
  `NAME_URL=...` line per arm. They read their worlds from `fixtures/` here,
  which every start names (`--fixture-root`). Some fakes carry a selftest
  (`pnpm run selftest <name> --fixture-root ../../integ/fixtures` in
  `world/typescript`). Linear issues, comments and relations also run
  `linear:conformance` against the pinned real CLI; the shared battery
  exercises the remaining Linear and Trello commands.
- `server/`: the servers that are not vendor fakes. `server/mcp/main.ts` is a stateless
  streamable-HTTP MCP server with tools, resources, prompts and the skills extension's
  `skills/list` for the `cli-mcp` target (built in code), `cli-mcp-yaml` (built through
  the YAML loader), `cli-mcp-oauth` (the YAML loader with OAuth client credentials, its
  token endpoint discovered through the fallbacks: resource metadata at the origin, the
  issuer's OpenID Connect document), the `mcp-mount` target, which shares a credential
  between an explicit resource mount and one tool while another tool calls the public
  endpoint (`tools/mcp/mount.json`), and `mcp-mount-skills`, the same mount with
  `view: skills` (`tools/mcp/skills.json`); shared by both hosts. `server/openapi/main.ts`
  serves a spec and answers each call with what it received, plus paged lists, a
  multipart echo and a token endpoint, for `cli-openapi`, `cli-openapi-yaml` and
  `cli-openapi-oauth` the same way; `cli-openapi-oauth` also installs `denied`, a CLI
  whose client secret the token endpoint refuses (`oauth_refused`).
- `access/`: every way into a workspace (in-app, HTTP, the CLI, MCP over
  HTTP and `mirage mcp`, RPC over HTTP and `mirage rpc`, SSH) under every
  deployment (`dev`, the CLI's own daemon; `token` and `jwt`, the server as a
  service runs it, with a mock Clerk-shaped issuer), on both hosts.
  `cases.json` holds the suites (the tool sources suite sits with the other
  tool cases, in `tools/sources/access.json`) and the ops table (which access has which
  operation, the matrix on `docs/home/access/overview.mdx`); every case pins
  the in-app answer, and every other access must give it. `run.py` also
  checks auth per deployment, the CLI's daemon lifecycle and config, and
  gates that every HTTP route and CLI command was exercised. `serve.py` and
  `serve.ts` time the server's event loop for the whole run (`loop_lag.py`,
  `loop_lag.ts`) and write the summary to a file as they stop; `run.py`
  prints it per host and deployment. No route serves it. They also append
  every span the server sends to a file (`spans.py`, `spans.ts`): each
  access then sends one line under a caller's span, the way its protocol
  carries one (`traceparent` header, MCP `_meta`, `TRACEPARENT`), and the
  line's `shell` span must sit under it. `inapp.ts` is
  the in-app access on TypeScript. CI uses `--host-jobs 2` to overlap both
  hosts on one runner and `--suite-jobs 3` to run three suites of each
  at once; each host keeps its own home, ports and snapshot prefix, each
  suite its own workspace under its access's prefix, and the route and
  command gates still cover both hosts. Shell and
  stdin cases with `output_stream` also run over HTTP `?stream=true` and the
  CLI's raw output. A case with `output_gate` holds its line on a VFS file
  the access creates only once the first output byte reaches it, so HTTP,
  the CLI and SSH must deliver output before the line ends; MCP progress
  cases gate the same way on the first preview. A case with `beside` first
  sends a line with its own cwd that marks `up` and then waits for `go`,
  which only the case's own line writes, so the case passes only on an
  access that runs its line beside the held one rather than behind it.
- `tools/`: every case for the tools a workspace installs, a folder per source
  or surface: `graphql/`, `mcp/` and `openapi/` for the battery (a command, Code Mode and
  the MCP mount), `script/`, `functions/` and `code_mode/` for the runtime
  suite, and `sources/` for the access suite. `tools/README.md` charts what
  each file pins.
- `interrupt/`: cancellation through real FastAPI and Fastify servers. One
  `cases.json` covers both hosts; `python/.venv/bin/python integ/interrupt/run.py`
  launches isolated servers and an external watchdog. It checks CPU work,
  bounded stdin consumers, owned HTTP requests, upload disconnects, late body
  errors and output backpressure. `--host` and `--case` select a focused run.
- `policy/`: the policy corpus. Each case binds sessions to profiles and
  registers coded policies, then drives lines, VFS calls, tools, asks and
  explain, pinning what each refuses, asks or lets through: the allow list,
  command and path rules, anchor depth, asks and their answers, the VFS
  entry point, hide and show, mount modes and sections, coded policies at
  each of the six hooks, script policies at each of their three, and
  placement. `lifecycle/run.py` and `lifecycle/run.ts` run
  it, given its path.
- `fixtures/`: the seed data cases assume. A fake's world is a folder of JSONL
  tables, `fixtures/<service>/<world>/<table>.jsonl`, in the columns the
  service's `README.md` under `world/typescript/src/sims/` lists. A file a row
  names (a repository's tree, a Slack file's bytes, a mail manifest) sits in
  the world's folder by the path the row states; a tree several worlds or
  targets share (`github/repo-v1`, `files/v1`, `columnar/v1`, `email/`) is
  linked in, so the corpus keeps one copy.

The Rust `cat`, `rg_input` and `shuf` streams, the grep, zgrep and rg option
grammars (`grep.rs`, `rg_options.rs`) and find's expression grammar (`find.rs`,
pinned by `unix/find/error.json` and `printf.json` against GNU findutils 4.10.0
in `debian:stable-slim`) behind `scan`, shared integer/UTF-8/record
helpers and their mirrored host adapters use the existing whole-host core
and TypeScript filters. `unix/cat/{A,E.upper}.json`
pins high bytes and CRLF display; `unix/zgrep/error.json` pins corrupt trailers
after count, listing, matching and early selection, against GNU coreutils 9.7
and gzip 1.13 in `debian:stable-slim`.

The `ast-grep-sql` target compares both registries against ast-grep 0.51.3 goldens on SQLite with a 100 MiB workspace. The shared battery runs this target once on each host. The browser suite exercises parser exhaustion and recovery, and the Cloudflare SQL tests run search, scan, outline and rewrites on Durable Object storage.

The Rust `hexdump` stream (`rust/mirage-rs/src/commands/builtin/generic/hexdump/`) and its host
builders use the same whole-host filters; `unix/hexdump/` and
`crossmount/hexdump/` pin it against util-linux 2.41.5 in `debian:stable-slim`.

The shared Rust `file` signature and MIME catalog and its host adapters use
the same whole-host filters. The existing file corpus and host prefix-read
tests cover their output and source lifetime.

The shared Rust `select` stream and `rs/select` adapters use these filters
for head and tail. The hosts retain range reads, unread stdin, pushdowns
and follow polling; the stream owns record boundaries and retained windows.
Find's `-printf` formatter reuses the shared `strftime` calendar fields;
its host adapters supply only path, stat, link-target and identity facts.
The existing Rust, builtin and executor filters cover this path.
The same filters select `expr` grammar, arithmetic and character operations;
the hosts only pass argument bytes and locale and schedule bounded steps.
The Rust date parser and calendar use the existing whole-host filters too;
time-zone lookups stay in the hosts and the date command yields between
parser steps. Synchronous date convenience helpers retain their interfaces
and each host's timestamp precision.
The record kernels bound retained-record scans, copies and output for
`rev`, `uniq` and `comm`; `column` also yields while discovering rows,
measuring cells and emitting padding. Their Rust regression tests include
giants, long equal prefixes, suppressed rows and UTF-8 split at file ends.

Streaming writes are covered by the shared lifecycle corpus and mirrored
writer, dispatcher, disk and S3 tests. They pin named outputs, duplicate
tee destinations, split's unterminated final record, sed's buffered
read/write ordering, backpressure, failed uploads and cache invalidation.
The `io/writer`, `io/spool`, record spool, archive/codec and upload
modules run through the existing whole-host core and TypeScript filters,
including their Node/browser providers. `unix/arch/streaming_remaining.json`
adds named compression, archive updates, descriptor reuse and deferred
script output round trips. Spool spill/cleanup and upload protocol failures
are covered by mirrored unit tests.

File-cache fill guards and their invalidation tests live under `cache/file`
on both hosts. The existing whole-host core and TypeScript filters cover
them, including the Node Redis store. Live session version history lives in
`cache/versions` on both hosts, covered by those same filters, as are batch
writes (`cache/write_batch` and each store's `batch_write`), which the write
and edit tools' lists use; mirrored unit tests cover those. Staged writes
(`cache/staged`) use the same filters, with shell cases in
`unix/write/staged.json`, as does the shared cold read (`cache/flight`),
which mirrored unit tests cover. The optional
`session` on a scenario command selects a session in the reader workspace;
`unix/write/conditional.json` uses it to test peers sharing one byte cache. The shared `fixtures/write/move_recovery.json` also checks S3 rollback on both hosts through deterministic driver and workspace hooks.

The streamed read probes in `vfs/ranges/stream.json` accept
`max_chunk_size` to bound every returned chunk and `take_bytes` to close
after a prefix. The lifecycle corpus also uses a tracked source that fails
if `head` or `grep -q` fetches its tail, checks source cleanup and partial
cache rejection, and feeds UTF-8 through one-byte chunks. These cases run
through the existing core and TypeScript filters above; the Slack/Discord
attachment probes run in the chat facet. `unix/gzip/basic.json` pins the
streamed stdin round trip and early consumer against GNU gzip in
`debian:stable-slim`.

The `unix/{grep,zgrep,sed,awk,tr}/bytes.json` cases pin C-locale byte
semantics against `debian:stable-slim` at digest
`sha256:5bc3287b25407c965a30f38e32603dc253a3869e1b12a21ac09bfc27fd8b13ce`
(GNU grep 3.11, sed 4.9, mawk 1.3.4). Literal UTF-8, shell byte escapes,
command-specific escapes, and `-f` program files must address the same
bytes. Matching, string positions, and `tr` sets count bytes; a partial
character or invalid UTF-8 byte survives output unchanged. These commands
use this deterministic C-locale contract; `rg` retains its Unicode regex
semantics. `unix/{grep,zgrep,sed,expr}/locale.json` pin the other side on the
same image: when `LC_ALL`, `LC_CTYPE` or `LANG` names a UTF-8 codeset, those
commands match and count whole characters, and neither `.` nor a negated
bracket matches an invalid byte.

`unix/names/` pins file names that are not UTF-8, through `od -An -tx1`:
`missing.json` what a command says of a missing one on every store,
`refused.json` the stores whose names are text, against a FAT disk under
Linux, and `held.json` one that a RAM mount holds.

Git log's fixed-string and Perl filters use `rs/regex` on both hosts;
`cli/git_search.json` covers PCRE constructs and C/UTF-8 case folding,
pinned against Git 2.47.3 in `debian:stable-slim` at digest
`sha256:13e0a2e78aa0554ad5ff66e4e260c6dbcdff807eb1f39d43b9fb0288aae88b04`.
Terminal widths come from mirage-rs's pinned Unicode table on both hosts;
`unix/ls/sort.json` covers width sorting against coreutils 9.7 in the same
image.

## Cross-mount commands

`crossmount/<command>/<behavior>.json` owns one command's scenarios; a
checksum folder takes the executable's name (`sha256sum/`). `alias/`,
`nested/`, `readonly/`, `service/` and `program/` own the topology, policy,
command-service and program scenarios that span commands, and `seed/` the
fixtures later cases read. Keep a case's ID, `seq` and targets when moving
it: both runners sort the whole corpus by `seq`.

Routing lives in the mirrored `crossmount/types` and `crossmount/constants`
modules. Every routed command belongs to exactly one strategy, and a command
outside them fails explicitly rather than falling into one:

| Strategy  | Commands                                                                                              | Contract                                                                      |
| --------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Stream    | cat, nl, cut                                                                                          | One command stream over the operands in order.                                |
| Fanout    | rev, head, tail, file, md5, the `sha*sum`s, stat, strings, tac, find, rm, rmdir, unlink, touch, mkdir | Each operand runs on its own mount; diagnostics and status combine.           |
| Relay     | cp, mv, tee, tar, unzip, zip, ls, sed, bc, and every other generic builder (`DISPATCH_BUILDERS`)      | One generic sees every operand and reaches each mount through the dispatcher. |
| Namespace | chmod, chown, chgrp, getfattr, setfattr, ln, readlink                                                 | Answered above the backends, with no cross-mount implementation of its own.   |

`runners/tools/check_crossmount_coverage.py --selftest` requires, for every
command the routing table names (`CROSS_MOUNT_COMMANDS`, every generic
builder included) plus the namespace commands, a success case in that
command's folder whose run of it names paths on both `/data` and `/data2`
(directly, or through a symlink the line makes), asserts all three result
channels, and targets RAM and disk; it also rejects duplicate IDs. It is a registration floor, not proof of every option or
backend.

## CLI coverage

`cli/` owns observable command results on both hosts. Keep parser/help smoke
checks here and use unit tests for spec structure, write classification,
request construction, config validation and VFS/policy boundaries.

The consolidated smoke coverage is `sl_send_message`, `sl_missing_required`,
`dc_send`, `ln_cli_missing_team`, `gw_gmail_missing_to`,
`gw_unknown_nested_verb`, `at_cli_help`, `at_cli_usage_missing_base`,
`tr_cli_help` and `tr_cli_unknown_verb`.
These replace the equivalent Python workspace smoke tests; the refusal cases
assert exit code, stdout and stderr directly. Stateful account and mount
tests remain separate because their setup and assertions are different.

`integ/truth/custom_cli.json` runs the paired pager examples against one golden,
including account isolation, mixed positional/options, choices and mutation.
The spec parity gate compares every bundled CLI's grammar, canonical handler
paths, write classification and limits across hosts.

The CLI reference tables are generated from the registered `CLI` programs and their `CommandSpec` trees:
run `python/.venv/bin/python scripts/gen_cli_docs.py` after changing a tree.
CI runs the same command with `--check` to detect stale or missing references,
then `typescript/scripts/check-cli-docs.ts` checks the inventory and command
paths against the built TypeScript specs.

## Runs and tenants

A run is an isolated world; a tenant is an account inside it. The runner mints
a fresh run id per target, so parallel batteries against one launcher never
collide.

- HTTP fakes carry the run as a `/_run/<id>/` path prefix, stripped before
  routing; the tenant comes from the credential.
- The mail fake speaks IMAP and SMTP, where no path exists: the username's
  local part is the tenant and the password is the run, so two runs log in at
  one address and see different mail.
- Engine storage is one SQLite file per run under a per-process temp root;
  `POST /reset` seeds or recreates one run.

For unmodified vendor clients that only accept a base URL and credential, opt
into credential routing on the fake process, from `world/typescript`:

```sh
SIMWORLD_RUN_TOKEN_PATTERN='^draw:(?<run>[^:]+):(?<tenant>[^:]+)$' \
  pnpm run world serve notion --fixture-root ../../integ/fixtures
```

Seed with `POST /reset {"run":"a","tenants":["ws"],"fixture":"v1"}`,
then use `Authorization: Bearer draw:a:ws` with the ordinary vendor base URL.
The pattern's named `run` capture is required; `tenant` is optional and keeps
an account/namespace independent of its run. `Authorization: token ...` is
also accepted for run selection. Embedders can set `SimConfig.runTokenPattern`
instead of the environment variable. Without a matching pattern, existing
routing is unchanged. Precedence is path, run header, run query, credential;
explicit tenant headers/queries take precedence over the credential tenant.
Captured names use the same validation as explicit selectors.

GWS accepts the credential in the OAuth `refresh_token` form field and returns
it as the access token, so the subsequent bearer selects the same run. That
credential and the fixture's `gws-integ-token` are the only refresh tokens its
`/token` exchanges; any other gets Google's `400 invalid_grant`. The fixture
token also works as a bearer as it is. An API request with no credential is
refused with 403, and one whose bearer was never exchanged with 401. HF Hub
REST and MCP share run routing and request scheduling.

`DELETE /_world/runs/<run>` waits for that run's requests, disconnects its client,
deletes its SQLite files and forgets its clocks, counters and remembered
fixture. It is idempotent; a later reset can reuse the name. Other runs are
unaffected. A reset names a fixture on the fake's disk or carries the world
itself, `{"world": {"tables": {...}, "files": {"<path>": "<base64>"}}}`, never
both; a carried world's rows the fake refuses answer 400. A bare reset
reseeds the last successful one **for that run**; a new or deleted run starts
from the process's `--fixture` choice.
`GET /_world/health` reports `runs` as a count, never run identifiers.

`GET /_world/runs/<run>/snapshot` answers the run's world as one JSON document:
its SQLite file whole (`db`, base64, taken with `VACUUM INTO` so the latest
commits are in), each tenant's clock, id counters, armed fault plans and
whether a reset seeded it, the fixture a bare reset of the run reseeds from
(or, for a run a carried world seeded, that world as `world`), and the
`service` and `schema` (the digest of the fake's `schema.sql`) that
can load it. `POST /_world/runs/<run>/load` with that document makes the run
that world, replacing it or making it: the next id and timestamp it hands out
are the ones the snapshotted run would have. A document of another fake or
schema, one that names a fixture the fake has not, one whose clock stamps past
the `Date` range, one whose database fails SQLite's `integrity_check`, or one
that does not parse, is refused with 400 and the run left as it was. A load's
body is bounded by the longest string Node holds, the largest document a
snapshot can answer, not by `maxBodyBytes`, since a run's database may hold
many requests' bodies. `POST /_world/runs/<run>/clone {"run": "<new>"}` loads the
run's snapshot into a new run (201), which then diverges on a file of its own;
an existing `<new>` is refused with 409, and an unknown `<run>` with 404. Each
waits for that run's requests, as a reset does, and a load fires the fake's
`afterReset`.

`/_world/faults` arms fault plans on the tenant a request resolves to, under the
same run prefix and tenant selectors as an API call. `POST {"plans": [...]}`
appends plans; each names a `method` and a declared `route` (`/drive/v3/files`,
`/v1/documents/:id`) and answers the next `times` (default 1) matching requests
with `status`, optional `headers` and `body`, after `delay_ms`. A `text` in
place of `body` is sent as written, as `application/json` unless the plan's
`headers` name another type, for a body JSON cannot carry (a number past
2^53). A `path` (no run prefix) narrows the plan to requests to that one path,
so it answers for one item rather than every item the route serves, and a
`query` (no `?`, `""` for none) to requests asked with exactly that query
string, so one path asked two ways is faulted one of them. A plan
with no `status` never answers: the socket closes after `delay_ms`, which is a
hang past the client's timeout or a reset connection. `GET` lists the plans with how many
requests each served; `DELETE` disarms them and returns that list. Each waits
for the run's pending requests, so a plan armed after a reset or a load is armed
on the run it leaves. A reset of the tenant disarms them too. A case's
`faults` field arms its plans for the length of its command and fails the case
when one is left unspent. Airtable, Google Workspace, HubSpot and Linear use
the target's own fake or run. Box, Dropbox, OneDrive and SharePoint scope
plans to the first mount's account. See `vfs/google/retry.json` and
`cli/linear.json` for examples.

`POST /_world/clock {"now": "<ISO time>"}` sets a tenant's clock running from that
time at real speed, for a fake that stands in a simulated world with a time of
its own. Until then, and after a reset, it moves a second a write.

`PUT /_world/rows {"<table>": [<row>, ...]}` replaces a tenant's rows of the tables
it names, spelled as a fixture spells them, and leaves the others, so callers
that each hold a part of one world load it in any order. Children nested in a
row replace their own table's rows as well. The body is checked whole before
anything changes, a row naming another tenant is refused, and the tenant is
served as seeded afterwards. `POST` with the same body adds the rows to what
those tables hold: a row that states no `seq` goes after its table's last, and
a row whose key is taken is refused with none added.

`/_world/rows/<table>` reaches one table's rows in place, for a stored state no
vendor request makes. `GET` answers `{"rows": [...]}` in the table's order,
each row as a fixture states it; `PATCH {"<column>": <value>}` sets those
columns and answers `{"changed": n}`; `DELETE` answers `{"removed": n}`. A
query of `<column>=<value>` keeps each to the rows that match, a column asked
for twice matching either value. The tenant is the request's: `tenant` is
never a column a call names.

`/_world/requests` lists the requests a tenant made, under the same run prefix
and tenant selectors. `POST` starts the list, emptying what an earlier start
kept, and a body of `{"headers": [name, ...]}` names the request headers to
keep; `GET` lists the requests the tenant made since, in the order they
arrived, each as its `method`, the declared `route` a fault plan would name,
the `path` the client sent (no run prefix), its `query` string, the named
`headers` it carried, by lower-case name, and its `body` when that is JSON
(null otherwise); `DELETE` stops the list and returns it. Nothing is kept before a start, a faulted request is
listed, a request to `/_world/` is not, and a reset of the tenant stops the
list. A snapshot does not carry it.

A case can set `expect.requests` to the exact list of HTTP requests made while
its command runs and drains output. Use `clear_cache: true` for cold reads.
Each entry names a `method` and `path`. A case can also pin the complete
`query` map (string values), or the named GraphQL `operation` and its
`variables`. Requests to different paths can race, so only calls to the same
method and path must keep their order. An empty list forbids any call.
The runners use the simulator's recorder for targets with fault support.
Cloudflare records requests against the same simulator run and tenant as
the CLI or mount for Airtable, GitHub, Google Workspace, Linear, Notion, Slack and
Trello. Cold request checks use a fresh workspace. `gm_cold_cat_headers` runs
first on every host so its budget includes the initial token exchange.
For Langfuse they observe the HTTP client talking to the seeded
server. See `cli/linear.json` and `vfs/observability/langfuse/datasets.json`.

`/_world/holds` makes another client's write land between the lookup a client
made and the request it acts on, under the same run prefix and tenant
selectors. `POST {"routes": [[method, route], ...]}` arms a hold and answers
`{"hold": n}`; the next request to one of those routes waits, ahead of the
fault plans, the run's queue and the handler. A `query` in the body, as a
fault plan's, catches only a request asked with exactly that query string.
`GET /_world/holds/<n>` waits until
the hold catches a request and answers its `method`, `route` and `path`, or 404
once the hold is gone. `DELETE /_world/holds/<n>` releases it: with no body the
request is served, so it meets whatever the test changed meanwhile, and with
`{"status", "body"}` it is answered with them instead; it answers
`{"caught": bool}`. A reset, a drop or a load of the run leaves held requests
unanswered.

A request that carries `X-Simworld-Setup` is a test's own: it is never listed, held
or faulted, so a test arranges and reads the world through the same routes as
the client under test without touching what that client is measured by.

`gridfs_trash.py` and `gridfs_trash.ts` probe what the battery cannot: a
GridFS `rm` moves the file's revisions to the trash instead of deleting
them, so a workspace restored from a snapshot taken before the `rm` still
reads the revision it pinned, past the restored cache. `integ-shared-py` and
`integ-shared-ts` run them on shard 0, against the MongoDB they already
start, and `check_json.py` holds each to `truth_gridfs_trash.json`. The
observable shell side, the name reading as gone to `cat`, `stat`, `test` and
`ls`, a rewrite starting fresh and `mv` not resurrecting trashed revisions,
is `vfs/gridfs/trash.json` in the battery.

The runners namespace and tear down each run's S3 buckets
(`mirage-integ-<run>-...`), Mongo databases (`mirage_integ_<run>`), Redis key
prefixes, and SFTP temporary directories.

## S3 integration and wire conformance

The shared CI battery uses `simworld/s3` on both hosts for `s3`,
`s3-prefix`, `s3-walled`, `s3-denied`, `s3-exec`, and
`object-storage-prefix`. The simulator loads `fixtures/s3/v1`, which
seeds the `mirage-integ-denied` bucket and its restricted reader. That
target reads the seeded bucket with `mirage-denied-reader` and leaves it
in place.

Start the simulator in a terminal.

```bash
cd world/typescript
pnpm run world serve s3 --port 5121 --fixture-root ../../integ/fixtures
```

For the battery, set `S3_ENDPOINT` and `S3_DENIED_ENDPOINT` to
`http://127.0.0.1:5121`, `S3_REGION` to `us-east-1`, and
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` to `testing`. Set
`S3_DENIED_BUCKET=mirage-integ-denied` and
`S3_DENIED_ACCESS_KEY_ID=mirage-denied-reader`.

`s3_conformance.ts` runs the same S3 wire and `S3VFS` assertions against
a disposable simulator and live MinIO. Point `S3_ENDPOINT` at MinIO and
export its region and AWS credentials, then run
`pnpm -C integ run s3:conformance` from the repository root. CI reuses the
MinIO container from the event cache tests.

## Nextcloud contract and full runs

The regular integration workflow runs `--target nextcloud --suite nextcloud`
on both hosts against the Nextcloud simulator. `ci/nextcloud.json` selects
source directories, source files, or case IDs from the shared corpus, keeping
its order and goldens. Every selector must match; unknown suites, empty
selections and mismatched targets fail. The full command matrix still runs on
RAM and disk.

The contract keeps all cross-mount and VFS cases and the file-operation
families: reads, ranges, metadata, directory traversal, links, copy/move,
removal, archives, redirection and working-directory behavior. It omits the
exhaustive shell syntax and text-formatting matrix; cross-mount cases still
exercise those commands through real storage. The runner gates require every
Nextcloud case without equivalent RAM/disk coverage to remain selected.

Both hosts create a run folder and remove it through the backend at teardown,
so accumulated fixtures do not hit the shell's per-command walk limit. The
backend removal fence remains active. Cleanup-only tails
are omitted where later cases do not depend on them; functional removals and
known shared-path dependencies remain. Cases still share ordered state, so
selection changes must be checked against the live target on both hosts.

The `integ-tidb-filesystem` job compares the simulator's WebDAV responses
with the tuned Nextcloud container. `Nextcloud full` runs the entire unsliced
Nextcloud corpus in parallel on Python and TypeScript, each with its own
simulator instance. Both batteries share one 30-minute job limit. A separate
job with its own 30-minute limit runs the simulator selftest and checks wire
conformance against a live tuned Nextcloud container. Both jobs are required
by `nextcloud-full-gate`. The workflow runs nightly, on manual dispatch, and
when its workflow or service tuning changes. The removal fence stays active.
Locally, omit `--suite nextcloud` to run the full target.

## TiDB Filesystem integration

One `integ-tidb-filesystem` job starts the Drive9 simulator and runs the
full `--target tidb-filesystem --strict` battery on each host. Both runners
use independent run folders and execute in the background while the job
builds or restores the pinned Drive9 server binary and provisions a file
system on TiDB. The `tidb-filesystem:conformance` check compares responses
from the simulator and the provisioned server. The job also runs Nextcloud
wire conformance, the Notion battery, and the event tests. It collects both
TiDB Filesystem battery results even when another check fails.

## Shared backend contract and full runs

The regular shared Python and TypeScript shards pass `--suite shared`.
`ci/shared.json` selects the focused corpus only for `sharepoint`,
`sharepoint-prefix`, `onedrive`, `box`, `gdrive` and `gdrive-folder`.
Every other target, including RAM, disk and specialized Google Drive targets,
keeps its full eligible corpus. Prefix and folder targets retain their own
mount configurations and eligibility. Each slice keeps corpus order and
the original goldens.

The shared contract keeps the Nextcloud selection plus each target's required
cases: cases without both RAM and disk coverage, VFS and cross-mount behavior,
removal, cache clears and explicit checks. It also keeps the backend I/O
addbacks, including complete awk redirect/getline/byte, sed read/write/in-place/byte
and compression families, plus native-search and fallback representatives. The selector gates protect target-specific coverage
and reject invalid suites, selectors and empty selections. This moves generic
syntax and formatting permutations to full runs; it does not establish that
backend I/O is equivalent to RAM or disk.

`Shared backends full` runs all six targets on both hosts nightly, manually,
and on relevant pull requests, where Integ calls it and `integ-gate` requires
it. Implementation changes under `python/mirage`,
TypeScript package `src` directories and `rust` select all six conservatively,
as do dependency/build setup, runner, manifest, fake-service, fixture and
workflow changes. Storage, state, mutation and retained I/O case families
also select the full workflow; other generic syntax/formatting-only case
changes use the regular batteries. Integ's `shared_full` filter is the exact
trigger inventory and must be updated when moving these modules or cases.
The same three jobs run the focused contract when the battery runs
without the full filter. Their parity job checks the selected inventory and
diffs both hosts in either mode.

The six run in three target pairs, a long one beside a short one, with an
isolated fake fleet from the existing battery setup: the Python and
TypeScript batteries of both targets run at once against it, one process
each, as four processes do in a shared shard. Focused runs use one slice
per pair (three jobs); full runs split each pair into two scenario-group
slices (six jobs) so every leg finishes under ten minutes. Called from Integ,
the jobs take the bootstrap's built packages; on the schedule each builds its
own. Both regular and full runs check strict goldens,
retain emitted output and compare all six targets across hosts, including
missing or extra rows. The full workflow's final gate fails if either the
batteries or parity fail. Omit `--suite shared` to run a full target locally,
for example `--target sharepoint --strict`. No cases are deleted from the
corpus, and the existing regular job timeouts are unchanged.

## What a pull request runs

A push to main runs every job in `.github/workflows/test_integ.yml` except
those a pull request already ran on the same tree. A pull request run tests
the pull request merged into main, and its `changes` job keeps a record of
that tree and of the filters that matched. When main has not moved before
the merge, the push holds the same tree: its `changes` job finds the record
of a green run and leaves those jobs out (`scripts/ci_tested_tree.py`). Only
a run of the pull request the push merged counts, at the commit it merged
at. A job the pull request's filters skipped still runs, and so do
`typescript-build`, `integ-fuse-windows` and `integ-fskit-macos`, which save
the Rust builds pull requests restore from main's cache. A push that changes
a lockfile, that script or anything under `.github/` runs every job, and so
does a run started by hand.

A pull request runs only the jobs whose path filter matches a changed file;
the filters live in that workflow's `changes` job, and `typescript-build`
runs whenever a job that downloads the built packages does. The shared
TypeScript shards use that build. `integ-ts` builds its own packages so it
can start its Nextcloud battery early.

The bootstrap artifact carries both `dist` and `core/src/generated`, so
consumers install dependencies without restoring the WebAssembly caches or
rerunning core's prepare hook. Node consumers run `buildgyp` directly because
`pnpm rebuild` misses the implicit `binding.gyp` build of `@zkochan/fuse-native`.
Python-only shards need just the fake servers and skip that native build.
Jobs that build TypeScript still run prepare.
After a change under `rust/` the bootstrap also builds `mirage._rs` once,
behind the wasm modules it compiles on the same change, so the jobs that wait
on it restore that build instead of compiling it in each.

The shared shards run five jobs per host with four processes each. They
leave the six targets above to the backend jobs. `shard.py --slice-targets`
places each half of a slow target on a different runner. Each process opens a
fresh target with the usual fixtures and sessions. The scheduler estimates
half the measured target time per slice until slice timings are available.

Both runners accept `--slice K/N` (default `1/1`). Add `--inventory` to see
ordered case IDs by target without connecting to services. After suite
selection, the runners assign whole groups from `ci/scenario_groups.json`
by descending case count, then name, to the least populated slice (lowest
index on ties). An entry names a file or a directory ending in `/`. Unlisted
files stay together. Keep a producer and every consumer in one group,
including directory listings, shell state and cache checks. For example,
`crossmount/find/roots.json` needs both the cross-mount seed and earlier
copies, moves and links under `/data/sub`.

The runner gate compares both hosts' ordered inventories with the original
corpus and checks group integrity, disjointness and completeness. Saved
parity rejects duplicate keys across artifacts and missing or extra case IDs
even if both hosts omit the same case. Per-case golden checks still run in
each process.

The scheduler uses `ci/shard_seconds.json` to balance the fake server load
and the worker pool's predicted finish time. After placing targets, it groups
up to four adjacent independent targets measured at 20 seconds or less into
one process. They share imports and corpus validation. Each keeps its own
workspace and ordered cases. A batch reports one combined time, and parity
reads the target name from each result row.

`integ-ts` runs the full TypeScript Nextcloud contract, with OfficeCLI and PDF
conformance in a separate background process. The foreground runs the browser,
lifecycle, and other TypeScript checks. `integ-data` runs both Python Nextcloud
slices in parallel on one runner, using separate simulators on ports `5119` and
`5120`. `Nextcloud full` runs the unsliced corpus on both hosts in parallel
against separate simulator instances. Both batteries share one 30-minute job
limit. The simulator selftest and live wire conformance against a tuned
Nextcloud container run in a separate job with its own 30-minute limit. Both
jobs are required by `nextcloud-full-gate`. The removal fence stays active.
Both TiDB jobs run matching Python and TypeScript slices against a dedicated
TiDB service per job. The first also runs events on their own services.
One Simworld process serves the six endpoints in
`ci/events-fakes.json`. The event runner checks independent backends in
parallel and keeps each backend's mutations and delivery checks in order.

Two Cloudflare jobs each run two isolated workers. Google Drive runs alongside
RAM and Google Drive folder alongside the remaining targets. Both jobs reuse
the optimized Monty bundle from the bootstrap artifact. The workers in each
job share its fake services. Each target runs its cases in order. The partition
gate checks that the groups are disjoint and cover the original target/case
inventory. These jobs keep the full Cloudflare corpus; the local default
still runs every supported target.

`runtime/parallel.sh` overlaps the Python and TypeScript JSON drivers inside
each existing runtime job. It waits for both even after a failure, then runs
TypeScript's `backend/mongodb`, whose database Python also drops and seeds,
and `sandbox/mounts`, which mounts fixed paths in their shared Docker container.
The runtime filter covers the driver and `integ/scripts/**`. The gate selftest
checks its overlap, exact suite coverage, database and mount serialization,
duplicate launch detection and failure propagation.
`integ-runtime` splits the suites across ten legs (`a` through `j`) by measured
suite time. Leg `j` takes the unclaimed suites and starts MongoDB. MinIO and
the Docker and SSH sandbox services start during Python and Node setup on
the legs that need them. The CLI driver starts `sandbox/mounts` first when
selected. Leg `h` runs one Python CLI lane and three TypeScript CLI lanes.
The CLI runner seeds each workspace with one `workspace tools write --files`
call before running the case's shell commands.
Both SDK hosts and both CLI daemons run the supported runtime and backend
combinations, including fresh-interpreter cases and the oldest supported
Pyodide check. The suite partition check rejects missing, duplicate, and
unknown assignments.

`integ-sandboxes` runs E2B, Kubernetes and microsandbox in parallel on one
runner. Each provider runs its supported SDK and CLI hosts in sequence,
with one CLI lane per host and separate port ranges per provider. The kind
cluster starts during dependency setup. The runtime and sandbox jobs share
a cache for the `mirage-fuse` binary built with Cargo's `ci` profile.

`integ-gate` checks the selected job results and queries the current workflow
attempt for exactly one successful result per expected job. This covers
`integ-ts`, `integ-data`, the shared shards, both TiDB filesystem slices, all
ten runtime legs, and `integ-sandboxes` when their filters select them.

The Nextcloud CI container also lowers its Argon2id memory cost from 8 MiB to
256 KiB for its public fixture credentials. A local before/after run of the
same first 1,000 Nextcloud cases passed all 1,000 in both configurations and
took 56.6 and 50.1 seconds respectively (11.5% less time). Fresh requests with
wrong passwords still returned 401. This changes only the disposable service
configuration; the full scheduled suite retains every Nextcloud case. The local result
does not measure the full corpus or the end-to-end GitHub Actions savings.

A README under one of the filtered trees is prose that nothing loads, so a
pull request that changes only README files selects no job; the READMEs
under `integ/fixtures/` are fixture content and still count. The same goes
for `typescript/scripts/`: the docs and parity generators there are a pnpm
member with no dependencies or build, and no integ job imports or runs them.

Each filter counts only the trees its jobs load. Rust counts by host:
`rust/python` builds only Python's `mirage._rs`, `rust/wasm` only the
TypeScript core's module, and the rest of `rust/` builds into both. Unit tests
and the agent adapter packages select no job. The batteries load neither
`mirage.server` nor `mirage.cli`, which no library module imports, nor the
`server`, `cli` and `cloudflare` packages, which `core`, `node` and `browser`
do not depend on; a change there runs only the jobs that start a server, the
CLI or a worker. A directory of `integ/` that one job owns (`runtime` with
`tools/{code_mode,functions,mcp_stdio,script}`, `cloudflare`, `hosting`, `interrupt`,
`fuse`, `browser`, and `access` with `tools/sources` and `cross.sh`, which the
CLI workflow runs) selects only that job. The shared
shards run both hosts whenever either is selected, since their parity diff
needs both outputs.

```mermaid
flowchart LR
    PY["python/**<br/>minus server, cli, agents, environments"] --> battery & hosting
    SRV["python/mirage/server"] --> hosting
    TSX["typescript/**<br/>core · node · browser"] --> ts & battery & hosting & cloudflare & database
    QJS["Shared Git option and usage tables and QuickJS guest script in the Python package"] --> ts & battery & hosting & cloudflare & database & runtime
    SRVTS["server package"] --> ts & hosting & cloudflare
    CFP["cloudflare package"] --> cloudflare
    IN["integ/** and world/**<br/>minus each job's own directory"] --> ts & battery & hosting & cloudflare
    RS["rust/** minus rust/python<br/>mirage-rs and the wasm module"] --> ts & battery & hosting & cloudflare & database & runtime
    RSP["rust/python<br/>Python's mirage._rs"] --> battery & hosting & database & runtime
    DB["mongodb · postgres · qdrant<br/>Python layers including row rendering, the search CLI,<br/>integ/vfs/&lt;name&gt;, integ/runners, targets.json"] --> database
    OB["langfuse layers<br/>integ/vfs/observability, the seed,<br/>integ/runners, targets.json"] --> observability
    FS["fuse and mount core modules,<br/>workspace fuse and nfs wiring<br/>integ/fuse, check_json.py"] --> fuse
    FP["shared Rust policy and glob,<br/>native and Wasm bindings,<br/>rs/policy, rs/approvals, hidden, path and session context adapters"] --> fuse
    CA["store capacity,<br/>the RAM mutators<br/>and store"] --> fuse
    RT["python/** and typescript/**<br/>minus the runtime drop list<br/>integ/runtime, integ/fixtures/runtime, integ/scripts,<br/>integ/tools/{code_mode,functions,mcp_stdio,script},<br/>integ/server/monty_remote"] --> runtime
    ts --> J2["integ-ts (1)<br/>full Nextcloud contract and CLI conformance"]
    battery --> J3["integ-shared-py (5) · integ-shared-ts (4)<br/>integ-shared-parity · integ-shell-coverage"]
    battery & runtime --> SELF["integ-selftests and integ-facets with wandb<br/>one job: the self-tests, including Nextcloud, Drive9 and S3,<br/>then the facets and the turbofan facets"]
    hosting & database --> HOST["integ-hosting<br/>interrupts: CPU · streams · disconnect · cancellation<br/>hosting: FastAPI · Fastify · Monty<br/>RAM · S3 · Redis · Slack<br/>python scenarios: metadata · lifecycle · policy<br/>database: mongodb · postgres · qdrant on both hosts"]
    cloudflare --> CLOUDFLARE["integ-cloudflare<br/>two jobs, two workerd workers each:<br/>Drive with RAM · Drive folder with other targets"]
    NC["Nextcloud tuning and full workflow"] --> ts & battery
    SF["shared execution · backend source · storage cases<br/>runners · manifests · fakes · setup"] --> shared_full --> FULL["shared-full (Shared backends full)<br/>six targets × two hosts in three jobs · goldens · parity<br/>the shared shards skip these six"]
    battery -->|focused unless full| FULL
    battery --> J4["integ-data (1)<br/>two parallel Nextcloud slices"]
    battery --> TIDB["integ-tidb-filesystem (1)<br/>Drive9 simulator on both hosts,<br/>Drive9 and Nextcloud wire conformance, Notion and events"]
    observability --> J6["integ-observability"]
    fuse --> J7["integ-fuse · integ-fuse-windows<br/>integ-fskit-macos"]
    runtime --> J8["integ-runtime (a–j)"] & SB["integ-sandboxes (1)<br/>E2B · Kubernetes · microsandbox in parallel"]
    FUSE_CACHE["mirage-fuse cache · Cargo ci profile"] --> J8 & SB
    J2 & J3 & J4 & TIDB & J8 & SB --> GATE["integ-gate<br/>checks jobs in the current attempt"]
```

The same wiring from the side of a change. Every library file under
`python/` sets `battery` and `hosting`, every core, node or browser file under
`typescript/` sets `ts`, `battery`, `hosting`, `cloudflare` and `database`, and
every shared file under `integ/` sets `ts`, `battery`, `hosting` and
`cloudflare`. This includes the Git `grep` and `ls_files` modules: either host
change selects the shared Git disk/RAM corpus through these broad filters.
The mirrored `core/msgraph/paths` and `core/dropbox/paths` spelling guards,
disk resolvers and `session/visibility.json` case-alias regressions use these
same whole-host filters. The shared policy composition stream, mirrored
`policy/composition` adapters and `integ/policy/composition.json` use these
filters too. The composition corpus also runs in the real browser suite.
No per-verb allowlist is needed. The mirrored `commands/builtin/general/bc/`
wrappers use these same whole-host filters, and `rust/` selects both hosts
for their shared evaluator. The shared Rust diff engine, mirrored `rs/diff_*`
adapters, workspace-owned pools and worker lifecycle use these same whole-host
filters. The remaining TypeScript `commands/builtin/diff_format.ts` helpers
serve Git's opcode matching and grouping (Python uses `difflib`); they stay
under the TypeScript filter after removing the obsolete host diff formatters.
`integ/unix/diff/shared_engine.json` pins byte preservation, explicit
comparison status, ignore flags, missing final newlines and ed dot output.
Diff uses Similar Myers matching, so repeated-line alignment and unified hunk
grouping can differ from GNU while retaining valid edit scripts. Ignore-case
comparisons retain the hosts' Unicode lowercase behavior and preserve original
output bytes.
`integ/unix/bc/` runs the GNU bc 1.07.1 arithmetic
and math precision cases. The following paths select
additional jobs:

Shared TypeScript fixtures under `packages/*/tests/` remain covered by the
whole-host TypeScript filters, since integration runners import some of them.
The `src/clis/` entries that install ast-grep, gh, office and the PDF tools
(in `core`, `node`, `browser` and `cloudflare`) use the same filters: the ts job
reaches them through the runners and Node's entry points, the browser job
through `integ/browser/suite.ts`, and the cloudflare job through the test
Worker's imports.
The agent adapter packages, `openai-agents` among them, and the environment
adapters under `python/mirage/environments` select no job.
Rust filename sanitization (`rust/mirage-rs/src/utils/sanitize.rs`), its mirrored
`utils/sanitize` adapters, `core/generic/types`, and the condition `errors`
modules stay under the same whole-host Python and TypeScript filters.
The shared Rust document validator (`rust/mirage-rs/src/policy/document.rs`),
and mirrored `rs/document` and `utils/records` adapters use the same
filters. `integ/policy/documents.json` and
`integ/fixtures/normalized_records.json` pin document validation and backend
record normalization on both hosts.
The mirrored `auth/` modules, `secrets/schema`, shared `core/api/` helpers
and service clients under `core/<service>/` use the same whole-host filters.
The CLI workflow
exercises `cli/connections` and `server/workers/connections` through
`access/cases.json` on both hosts. Its `shared_connection` case binds one
GitHub credential to a mount and the `gh` tool, checks that a stopped
workspace protects the credential from deletion, then restarts it and checks
token redaction.
Formatting and stream unit tests consolidated under `commands/builtin/utils/`
remain covered by the same whole-host filters on both hosts.
The TypeScript battery's `integ/**` filter includes `integ/gws_conformance.ts`.
It checks helper names and flags against Google Workspace CLI 0.22.5 help.
It also compares parser errors, helper previews, Drive listings and downloads
from `integ/cli/gws.json` against that binary using the local Google service.
For a local run, set `GWS_BIN` to the absolute path of the pinned binary.
From `typescript/`, run `pnpm --filter @struktoai/mirage-integ exec tsx gws_conformance.ts`.

The `integ/**` battery filter runs `slack_conformance.ts` in `integ-facets`.
It compares `slack api` argument and flag errors with Slack CLI v4.17.0
offline, using a fresh home directory and a dummy token. The shared CLI
battery checks API responses against the local Slack simulator on both hosts.
To run the parser check from `integ/`, set `SLACK_BIN` to the pinned binary
and run `pnpm exec tsx slack_conformance.ts`.

The Cloudflare filter includes the Wasm build scripts in both the core and Cloudflare packages.

| Changed                                                                                                                                                                     | Also sets                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| python or typescript source, except the runtime drop list below                                                                                                             | runtime                                             |
| `integ/runtime/`, `integ/tools/{code_mode,functions,mcp_stdio,script}/`, `integ/fixtures/runtime/`, `integ/server/monty_remote/`, `integ/tsconfig.json`                     | runtime                                             |
| Google Workspace fake and the shared server engine (`world/typescript/src/{engine,launcher,sims/gws}/`, `world/python/`), `integ/fixtures/gws/`                             | runtime                                             |
| `integ/package.json`                                                                                                                                                        | runtime, fuse                                       |
| the python mongodb, postgres and qdrant layers and the `search` CLI; their `integ/vfs/` cases                                                                               | database                                            |
| the langfuse layers in either language; `integ/vfs/observability/`; the Langfuse seed and Compose file                                                                      | observability                                       |
| `integ/runners/`, `integ/targets.json`                                                                                                                                      | database, observability                             |
| the FUSE and mount core modules and the FUSE and NFS wiring in either language; `integ/fuse/`, `integ/check_json.py`                                                        | fuse                                                |
| generated document core, command and VFS modules and `workspace/documentation/` in either language                                                                          | fuse                                                |
| `vfs/capacity`, the `core/ram/fs` writers (`dest`, `write`, `pwrite`, `truncate`, `copy`) and `vfs/ram/ram`, `vfs/ram/store` in either language                             | fuse                                                |
| Discord core and VFS modules, including message types, and dispatcher, policy and runtime handle modules in either language                                                 | fuse                                                |
| `rust/`, the shared command streams including colrm and envsubst, date formatter, JSON validation, Lance SQL and jq both hosts run (`rust/python/` skips ts and cloudflare) | ts, battery, hosting, cloudflare, database, runtime |
| `test_integ.yml`                                                                                                                                                            | every filter                                        |

Besides the README and `typescript/scripts/` exclusions above, the filters
subtract only what the map above names (unit tests, the agent adapter
packages, the server and CLI where a job loads neither, Rust's other host,
and the `integ/` directories one job owns) and the runtime drop list. That
list holds only what nothing integ-runtime loads can import, directly or
not: unit tests, markdown, the python agent adapters, the browser and
cloudflare packages and the agent adapter packages, and the python layers
of the backends and account CLIs no runtime case mounts or runs (the python
VFS registry imports a backend only when one is mounted). The IMAP helper
at `core/email/imap.py` keeps its runtime coverage. The GitHub-only
`auth/github_{app,config}.py` modules stay on the drop list with
`core/github/`. A TypeScript backend stays in, since the core barrel
imports every VFS, and so do FUSE
and every command, which the workspace and the command tables import.

`integ/runtime/policy/cached_reads.json` checks warm reads through commands, Git,
facade calls, host descriptors, MountCore and FUSE callbacks on RAM and disk.
Guest programs also check live hook changes and session-revocation cancellation.
`integ/fuse/discord_cases.json` runs the real Discord backend over local HTTP
through MountCore and FUSE callbacks, without a kernel mount.

Keep the filters and this section in step with the code: a new or moved
backend, CLI or package belongs in the filter that tests it, a module joins
the drop list only when nothing kept imports it, and a runtime case that
starts mounting a dropped backend takes that name off the list.

The public `workspace/shell_execution.py` and `.ts` modules and their shared
`io/output.py` and `.ts` output pipe, plus their `io/config.py` and `.ts`
workspace buffer settings, belong to the core and TypeScript filters
explicitly, and to the broad runtime filters.
Their shared lifecycle cases cover ordered byte events, final status, session
mutations, output before completion, cancellation and early consumer closure.
Changes to the mirrored `workspace/executor/command/resolved` modules select
the whole-host and runtime jobs through their existing source globs.
The shared SQL and Redis writers in `execution/buffered` use the same filters.
The mirrored `server/mcp/progress` modules also belong to those filters; the
access corpus checks progress over HTTP SSE and the CLI's stdio relay.
The `server/e2b/routing` modules use the server filters shown above, with
`hosting` on both hosts and `ts` and `cloudflare` for the TypeScript package.

Qdrant's shared query shapes (`core/qdrant/types.py` and `types.ts`) are
covered by the Python backend glob and the broad TypeScript filter, so
changes to those types also select the database battery, which runs in
`integ-hosting`.

S3's `core/s3/types` and `vfs/s3/storage_id`, Nextcloud's `core/nextcloud/search/xml`
and the `vfs/types` find options also select the whole-host jobs.
Pyodide's `runtime/python/pyodide/config.ts`
stays in the broad TypeScript and runtime filters.

Backend file operations in `core/*/fs/`, pagination in `core/*/paginate`,
CLI helpers in `commands/cli/builtin/` and shared directory traversal in
`workspace/planner/` use the whole-host `battery` and `ts` filters.

SDK declarations in `tools/`, agent actions in `workspace/agent/` and
the config, registration and search modules in `workspace/tools/` use the whole-host
`battery` and `ts` filters and the `runtime` filters. Search cases run
through `integ/tools/code_mode/` and `integ/tools/sources/`.
The shared `integ/access/cases.json` checks file previews and overwrites.
The `agents/deferred` adapter falls under both `runtime` filters. The
TypeScript core exports it, so it also selects the TypeScript whole-host
jobs. The Python battery excludes `mirage/agents/`.

The `cut` and `tr` Rust engines and their shared stream adapters use the
whole-host `battery` and `ts` filters. The paired cut corpus also pins
invalid-list refusal before a missing input is inspected.

The shared `utils/abort` cancellation primitives remain in both whole-host
filters and the runtime filters, alongside the `workspace/abort` line
orchestration that consumes them.

The shared YAML config readers (`python/mirage/utils/yaml.py` and
`typescript/packages/node/src/utils/yaml.ts`) use the broad language filters
above, including `runtime`. The CLI exit-code workflow also covers both
through its `python/**` and `typescript/**` patterns.

The CLI snapshot smoke also runs the shared
`function_sources_survive_snapshot_restore` lifecycle case in fresh Python
and TypeScript processes, in both directions. It checks function calls,
heredocs, redirects, nested definitions, jobs, printing, redefinition and
readonly enforcement after restoration. The CLI workflow therefore includes
`integ/lifecycle/cases.json` in its path filter. Functions persist as source
through the existing session record; parser trees and running work remain
local to execution. The existing Redis/S3 state-store handoff also checks
functions and readonly metadata in both default and named sessions across
languages. This does not resume a running job on another worker.

The same smoke test passes an OpenAI Agents sandbox archive from Python to
TypeScript and back. It keeps the manifest root at `/workspace` and changes
a sibling `/data` mount between restores. Python exercises SDK stop and
resume with a local snapshot store. TypeScript exercises the adapter's
`hydrateWorkspace()` and `persistWorkspace()` methods.

`integ-hosting` runs `hosting/cases.json` against real FastAPI and Fastify
listeners in child processes. It checks parallel foreground HTTP requests,
same-session queueing, independent sessions and workspaces, health responses,
HTTP GET/form POST/wget, busy shell loops, cancellation before trailing writes,
and snapshot round trips. The HTTP backend is held behind an explicit release
gate, so another request must finish while the first is still active; a sleep
duration or throughput estimate is not the assertion. The normal `python/**`,
`typescript/**` and `integ/**` filters cover both the execution packages and this
suite. Run it locally with `cd integ && pnpm exec tsx hosting/run.ts` after
building TypeScript; append `python` or `typescript` to select one host.

`integ-cloudflare` runs the corpus's targets for every built-in CLI but
`search`, whose Qdrant server only the database battery starts, on the
Cloudflare host: git on RAM, gh and github, gws and the Google mounts, hf,
himalaya and email, slack, discord, ntn, linear, trello, airtable, hubspot, mcp
and tvly. `cloudflare/run.ts` starts their fakes through the launcher (the mcp
fake as a process of its own), starts the Cloudflare test worker under
`wrangler dev`, builds each target's mounts and CLIs as a config the way the
node adapters build instances, and sends every line over the server API,
checked against the same goldens. A case's `session_profiles` are
put on its sessions over the API. What needs more than the shell stays on the
node battery: stat checks, faults, decisions, fresh reads and capacity are
skipped and
counted, and so is a target whose sessions layer inline permissions onto a
default profile (`ram-commands`), since the API takes a session's profile by
name. The API has no cache flush. For `clear_cache` cases with request counts
or first-read size checks (`COLD_SIZE` in `cloudflare/run.ts`), the runner
opens a temporary workspace on the same simulator data. These reads must be
independent of earlier session and RAM state. Other cases keep the target
workspace so later commands see their writes. Any mismatch fails the run.
Run it locally with `cd integ && pnpm exec tsx cloudflare/run.ts`, optionally naming
target ids, after building TypeScript.
CI names two groups a job (`--group gdrive --group ram`): each runs on a worker
of its own, side by side, against the one set of fakes.

`hosting/tracking.json` also runs on both HTTP hosts, in foreground and
background modes. It joins job records with policy denials,
approval/retry decisions and the observer's history view. Completed records
must remain unchanged after cancellation attempts or approval retries, and
`record: false` suppresses history while retaining execution tracking. The
existing `integ/**` filter includes these cases in `integ-hosting`.

The substitution release/cancel cases hold `$(cd /; curl ...)` at that same
HTTP gate and query the public session API while it is suspended. The parent
must remain at `/work` both during the await and after completion or
cancellation; a released substitution must also return its captured output.
These cases fail with the old mutate-and-restore implementation, which exposed
the child's `/` while waiting even though its final shell output looked correct.

CI also passes `--mounts` to run `hosting/monty.json` on both hosts. Every
scenario creates two workspaces with explicit Monty runtimes and RAM, S3,
Redis and Slack mounts. One Monty call waits on a gated Slack read or spins
in a CPU loop while another session and workspace read Slack and read/write
all three storage mounts. The assertions cover session queueing, queued and
running cancellation, recovery with a fresh Monty call, isolated workspace
storage, and completed shutdown. Redis is a real service container, S3 is
MinIO, and Slack uses the existing Web API fixture; no real Slack credentials
are needed. Redis here is a VFS mount, not execution tracking.

For this expanded run, install Python's `monty`, `s3` and `redis` extras
and provide disposable services through `S3_ENDPOINT`, `REDIS_URL`,
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Run `pnpm exec tsx hosting/run.ts --mounts`. Missing services or Monty fail the run; the suite
does not silently skip them. Each run uses a unique S3 bucket and Redis key
prefix; the bucket and Slack fixture are cleaned up, while Redis keys are
discarded with the service container.

The `command-service` core target exercises ordinary VFS command registration
with a backend that refuses dispatcher byte reads. Search must reach its
registered `grep`/`rg` handlers, including filters, depth, sorting and links.
The target combines nested service mounts, a regular RAM mount, a child that
serves metadata without search commands, and hidden descendants.
`crossmount/service/native.json` also covers repeated operands, quiet stopping,
a grep run that ends without a newline, errors, an existing custom aggregate
registration, and one CLI invocation through dispatcher calls. A barrier proves
native read preparation is bounded to four invocations; stream cases check
partial failures, timeout cleanup and early pipe closure. Mutation commands
and shared stdin retain serial execution.
The program cases cover program files read across mounts (`grep -f`, `sed -f`,
`awk -f`, `jq --rawfile`). Both core shards discover this target from the
manifest; the shared parity job also compares it and `ram-nested`. The existing `python/**`, `typescript/**`, and `integ/**`
filters cover these modules and cases.

The `ram-chain` core target mounts `/`, `/workspace`, `/workspace/workspace2`
and `/another`: a root mount, a mount on it, a mount on that, and a sibling.
`crossmount/chain/basic.json` pins what changes at each boundary: walks reach
the third level, `tree` draws a link below a nested mount as a link and `-x`
stops at a crossed one, `find -delete` meets a busy mount root, and a hard link
cannot leave its mount. The core shards discover it and the shared parity job
compares it; the `integ/**` filter covers its cases.

The parser ownership and execution-frame modules are covered by the existing
`python/**` and `typescript/**` filters; their shared Bash regressions and Chrome
suite are covered by `integ/**`. No new filter is needed for those modules.
`bash/assign/redirect.json` is pinned to Debian Bash 5.2.37, image
`sha256:5bc3287b25407c965a30f38e32603dc253a3869e1b12a21ac09bfc27fd8b13ce`.
In #1438's assignment example, substitution stderr precedes the assignment's
redirect: stdout is `value\n` and stderr is `err\n`. The issue's originally
proposed empty stderr does not match Bash.
The ownership follow-ups in `bash/jobs/bg.json` (substitutions after `eval`
returns) and `bash/cmdsub/scope.json` (child local and temporary environment
scopes) are pinned to the same image and included in the Chrome battery.

The #1438 behavior coverage uses the existing shared corpus on both hosts;
Chrome imports these same files rather than maintaining another set of goldens:

| Changed behavior or preserved contract                                                                      | Shared coverage                                                            |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Assignment-only redirects, substitution status/stderr and Unicode                                           | `bash/assign/redirect.json`                                                |
| Child variables/functions stay isolated; local `unset` keeps the global hidden                              | `bash/cmdsub/scope.json`                                                   |
| A running function survives self-unset, including `return 7`                                                | `bash/builtin/unset.json`                                                  |
| Active redefinition finishes the old body; stored functions survive `eval` and `source` readers             | `bash/command/function.json`                                               |
| A background job retains its function after foreground unset, and parses substitutions after `eval` returns | `bash/jobs/bg.json`                                                        |
| Child RANDOM reads preserve the parent's sequence and unset state                                           | Existing cases in `bash/param/pipestatus.json`                             |
| Shared diagnostic formatting preserves quote errors and nested syntax errors                                | Existing `bash/syntax/quoting.json` and `bash/quoted/nested_subshell.json` |

The added unset/function cases and extended background case are pinned to the
same Bash image. Suspended-parent isolation is checked through the real HTTP
hosting suite on both languages and a gated registered CLI in real Chrome,
which inspects the parent's variable before releasing the substitution. These
replace the equivalent suspended-state unit checks. Release counts stay in
the mirrored parser and evaluation unit suites, since shell-output goldens
cannot prove memory cleanup. Only TypeScript answers a cancelled caller before
the line's tree settles (Python joins the line first), so only its evaluation
suite checks that a cancelled tree keeps its programs until a blocked leaf
settles. The browser host checks also cover cancellation and workspace
shutdown.

## Integration-only shell coverage

After building core/node with `MIRAGE_UNBUNDLED_NODE=1` (so `core/dist-node`
and `node/dist` contain plain `tsc` output rather than `_chunks/`), run
`python integ/shell_coverage.py` with the Python project environment. It runs the shared RAM battery separately under coverage.py
and c8, never imports unit-test coverage, counts unexecuted source files, and
fails on a failed battery, an empty report, or either missed floor.
`integ/shell_coverage.json` defines the common shell/executor source scope and
independent statement/branch floors. Its documented case exclusion omits the
300,000-iteration stress test from measurement only; the regular battery still
runs it. Both runners reject an unknown excluded ID. `--measure` prints current
coverage without enforcing floors; CI always enforces them. Reports live in
`.cache/integ-shell-coverage/` and are uploaded by `integ-shell-coverage`, which
is required by `integ-gate` and uses the `battery` path filter.

The percentages are regression measures within each implementation, not a
cross-language parity score. Both hosts run the same cases over the module
families listed in the shared config, but coverage.py counts executable Python
lines and control-flow arcs, while c8 converts V8 execution ranges through
source maps. The current V8 converter emits a statement entry for each source
line, including header comments; its branch entries are not Python's arcs.
For example, the mirrored diagnostic helper reports 11 statements / 2 branches
in Python and 36 statement entries / 11 branches in TypeScript. Equal shell
outputs therefore do not imply equal coverage percentages. The shared goldens
establish behavior parity; these independent floors catch coverage regressions.

When the floors were set (October 2026), the Linux CI RAM measurement was
Python 85.04% statements / 75.80% branches and TypeScript 89.24% / 84.26%. The
floors leave roughly one to two percentage points of headroom in each host.
Tighten a host's floors when its measured coverage increases, without copying
the other coverage engine's percentage.

The real Chrome suite additionally suspends two sessions with opposite mount
permissions, hidden paths, umasks and glob options. Its explicit session access
is also exercised by the fallback-context unit tests. Python retains native
ContextVar isolation and carries the same access shape into command options.

`INT`, `TERM` and `DEBUG` traps are not measured here: delivering host
signals and defining per-command debug ordering require their own shell
semantics and conformance cases. The existing `EXIT`, `ERR` and `RETURN` traps
remain in the shared battery.

## TurboFan memory

`turbofan/` cases assert how far a shell line raises the TypeScript host's
peak RSS. `expect.rss` is `{min, max}` in MiB, from the resident set after a
full gc before the command to Linux's peak mark (`VmHWM`) after it. A positive
minimum guards cases that first load a module. Only the TypeScript host runs
the wasm modules, so both runners refuse `rss` on a target the Python host
runs. V8's flags and the peak mark are per process, so each facet is its own
run with one target, on Linux with Node 24, where the budgets were set. A
target lists its flags in `node_flags`; a run without them skips the target,
and `--strict` fails it:

```bash
cd integ
bash turbofan/tier_up/check.sh
pnpm exec tsx --expose-gc --no-liftoff --no-wasm-lazy-compilation --single-threaded \
  runners/typescript/main.ts --facet turbofan-eager
pnpm exec tsx --expose-gc --no-liftoff --no-wasm-lazy-compilation --single-threaded \
  turbofan/eager/shell.ts
```

- `turbofan` repeats the lines from #2677, `echo hi | wc -l` and ast-grep
  over Markdown, with every tier-up compiled inline. Core is already compiled
  at import. The repeated pipeline can reuse resident memory, so the check
  requires a V8 TurboFan compilation during the pipeline and caps its peak
  RSS growth at 128 MiB.
- `turbofan-eager` measures the first command that loads each of
  `mirage_ast_grep`, `mirage_pdf`, and `mirage_gh`. The target
  seeds no fixture, so no fixture command can compile a module first.
- `shell.ts` measures `mirage_shell` and `mirage_rs` in its own process,
  since importing them compiles them before the command runner samples RSS.
  `mirage_office_catalog` contains data only.

## Running locally

The `unix/cp` and `unix/mv` cases use GNU coreutils 9.7 as their transfer
reference (`debian:stable-slim`, `LC_ALL=C LANG=C TZ=UTC`). In particular,
`--update` accepts and advertises `all`, `none`, `none-fail`, and `older`;
the three-candidate diagnostic from 9.4 is no longer the reference.
The remeasurement used image
`debian@sha256:04634311a8d5fc442b6eb06d792293c4f3e2268652ca7634e00ce8ef5cc0a28a`.
One existing environment difference remains: for a missing exchange target,
this image reports `Unknown error -1`; the `mv_exchange_missing_side` golden
retains `No such file or directory`.

```bash
(cd world/typescript && pnpm run world launch --config ../../integ/ci/fakes.json --fixture-root ../../integ/fixtures)
# export the NAME_URL lines it prints, then:
./python/.venv/bin/python integ/runners/python/main.py --facet core --strict \
  --allow-skip nextcloud,notion,postgres,qdrant
```

The core facet also needs redis and mongo on their default ports (CI uses a
`mongo:7.0` service container; `docker run -d -p 27017:27017 mongo:7.0` matches
it) and `MIRAGE_WASI_HOME` pointing at the CPython WASI build for the
scripted target. If a pinned port is taken locally, copy `ci/fakes.json` and
move that one entry. For the S3 targets, start the simulator as described
in [S3 integration and wire conformance](#s3-integration-and-wire-conformance).

Generated-document cases live in `session/documents.json`. The shared runner applies `session_profiles` (create or update) and `documents` (kind, exact path, optional session) before the shell command. The cases run on RAM, disk, S3, S3 with a prefix, Redis, and registered Git and Airtable CLIs. The `session_admin` suite in `access/cases.json` checks the in-app, HTTP and CLI getters and bindings and a live profile change on both hosts. FUSE core and kernel probes hold an open document handle across profile changes, check rendered sizes and read-only behavior, and read session-scoped skills.
