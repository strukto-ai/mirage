# simworld

A sim is a local server that stands in for one service: GitHub, Slack,
Google Workspace, Notion, Linear and others, 29 in all. Each one answers the
vendor's own HTTP API (and IMAP, SMTP or MCP where the vendor speaks it) from
a SQLite file, so a test or an agent environment runs against something that
behaves like the real service, with no account and no network.

Mirage's unit tests and its `integ/` battery run on these. Nothing in here
imports Mirage, so any client of the same APIs can use them.

| Folder        | Package               | What it holds                                               |
| ------------- | --------------------- | ----------------------------------------------------------- |
| `typescript/` | `@struktoai/simworld` | The servers, the engine they are built on, the command line |
| `python/`     | `simworld`            | Starts a sim from Python and drives its control routes      |

## Set up

```bash
cd typescript && pnpm install
cd ../world/typescript
```

The first command installs the workspace, which this package is a member of;
the second moves into this package, where the commands below run. Node 24.15
or later: the sims keep their rows in the SQLite Node ships.

## Build the packages

```bash
pnpm run build
```

This writes what a user installs, with nothing else to set up on their side:

| Package               | What the build makes                                   | An install runs it on |
| --------------------- | ------------------------------------------------------ | --------------------- |
| `@struktoai/simworld` | `dist/`: the `simworld` command, the client, its types | The user's Node 24    |
| `simworld` (Python)   | `../python/simworld/server/`, the same server          | Node from PyPI        |

The server is one bundle that holds its dependencies, so the npm package has
none and the wheel needs only `aiohttp` and `nodejs-wheel-binaries`.
`SIMWORLD_NODE` names another Node for the wheel. A checkout keeps running
the source: the commands below, and Python when this package sits beside
`typescript/` or `SIMWORLD_HOME` names it.
`scripts/check_simworld_install.py` packs both, installs each into an empty
folder and starts every sim from there. It builds the wheel from the sdist and
type-checks a program that imports the installed client.

## Run one

```bash
pnpm run world list
pnpm run world serve trello --fixture-root ../../integ/fixtures
```

`serve` prints `TRELLO_URL=http://127.0.0.1:5095` once it listens. That
origin is the vendor's API root.

| Flag                   | Meaning                                                              |
| ---------------------- | -------------------------------------------------------------------- |
| `--fixture-root <dir>` | The folder holding `<service>/<fixture>/`. None: an empty world      |
| `--fixture <name>`     | The fixture the sim starts with. Default `v1`                        |
| `--port <n>`           | Default is the service's own port. `0` picks a free one              |
| `--<name>-port <n>`    | A second listener's port: `--imap-port`, `--smtp-port`, `--mcp-port` |

## Run several

```bash
pnpm run world launch --config ../../integ/ci/fakes.json --fixture-root ../../integ/fixtures
```

One process, one port per sim, one `NAME_URL=...` line per listener. The
config maps an instance name to its settings:

```json
{
  "github": { "port": 5098, "fixture": "cli" },
  "github-empty": { "sim": "github", "fixture": "empty", "token": "GITHUB_EMPTY_URL" },
  "mail": { "port": 5085, "imapPort": 3143, "smtpPort": 3025 }
}
```

`sim` names the service when the key does not, `token` renames the
announce line, and `fixtureRoot` on an entry overrides the launch's own.

## Seed a world

A world groups the simulated services used in one evaluation. A service's
starting data can live in a folder with one JSONL file per table, one row
per line, and any files the rows refer to.

```
incident/slack/channels.jsonl
incident/slack/messages.jsonl
incident/slack/blobs/deck.pdf
```

```json
{"id":"C1","name":"general","kind":"channel","created":1762128000}
```

Each service's `README.md` (`src/sims/slack/README.md`) lists its tables
and their columns, and is written from its `schema.sql` by
`pnpm run world readme`.

| Rule                                                                       | Example                                    |
| -------------------------------------------------------------------------- | ------------------------------------------ |
| A file is named for its table, as the service's README names it            | `messages.jsonl`                           |
| A row states columns; one it leaves out takes its default                  | `{"id":"C1","name":"general"}`             |
| No row states `tenant`: it is the account the world is loaded into         |                                            |
| `seq` is a row's place in its table: its line number unless stated         | `{"id":"L2","boardId":"B1","seq":0}`       |
| A child row names its parent by the parent's key column                    | `{"channelId":"C1","ts":"1.0","text":"…"}` |
| Or sits in a list under its parent's row                                   | `{"id":"B1","lists":[{"id":"L1"}]}`        |
| A column given an object or a list keeps it as JSON text; binary is base64 | `{"reactionsJson":[{"name":"rocket"}]}`    |
| A `schema.sha256` file may pin the digest the service's README states      | A world pinning another digest is refused  |
| Any other file in the folder goes with it, named by its path inside it     | `{"contentPath":"blobs/deck.pdf"}`         |

GitHub and Hugging Face name a repository's tree this way (`sourceDir`),
Slack a file's bytes (`contentPath`) and mail its manifest
(`email/<name>.json`); each reads the file as the world loads and keeps what
it needs in its rows, so a run reads no file afterwards. A folder the world
links to is read as if it sat there, so several worlds can share one tree.

Five ways to give a sim a world:

| Way              | How                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------- |
| The SDK          | `world.start()` loads each account from a folder, inline data or a dataset                         |
| A snapshot       | `world.load(taken)` restores the services, clocks, counters and pending responses                  |
| Rows over HTTP   | `PUT /_world/rows` with `{"<table>": [rows]}`: no files, and other tables keep their rows          |
| Its own disk     | `--fixture-root <root>` names `<root>/<service>/<name>/`, then `--fixture <name>` or `POST /reset` |
| The vendor's API | Start empty and create things as a client would, with the real SDK pointed at the sim              |

```bash
pnpm run world serve mem0 --port 5102
curl -X PUT localhost:5102/_world/rows -H 'content-type: application/json' -d '{
  "memories": [{"id": "m1", "userId": "ada", "memory": "Planning is on Tuesday.",
    "metadataJson": {}, "createdAt": "2026-01-01T10:00:00Z",
    "updatedAt": "2026-01-01T10:00:00Z", "score": 0.9}]}'
curl localhost:5102/v1/memories/m1
```

A sim starts empty. The caller supplies its initial data.
Mirage's own worlds are in `integ/fixtures/`, one folder per service, and are
the nearest examples of each shape. To keep a world built through the API,
`run.snapshot()` (`GET /_world/runs/<run>/snapshot`) returns it as one
document that `run.load()` (`POST /_world/runs/<run>/load`) puts back.

## Runs, accounts and control routes

One process serves many isolated worlds. A request under `/_run/<id>/` reads
and writes run `<id>` alone, and the bearer token (or the vendor's own
account field) picks the account inside it. The HTTP control protocol and
stored snapshots call this account a `tenant`.

| Route                             | What it does                                         |
| --------------------------------- | ---------------------------------------------------- |
| `POST /reset`                     | Seed a run's tenants from a world, carried or named  |
| `GET /_world/health`              | Liveness and the count of runs                       |
| `PUT /_world/rows`                | Replace a tenant's rows of the named tables          |
| `POST /_world/rows`               | Add rows to the named tables                         |
| `GET /_world/rows/<table>`        | A table's rows; `PATCH` changes them, `DELETE` too   |
| `POST /_world/faults`             | Answer the next requests to a route with a status    |
| `DELETE /_world/faults/<id>`      | Remove the remaining uses of a single response rule  |
| `POST /_world/holds`              | Hold a request so another write lands before it      |
| `POST /_world/requests`           | Record the requests a tenant makes                   |
| `POST /_world/clock`              | Set a tenant's clock                                 |
| `GET /_world/runs/<run>/snapshot` | A run's whole world as one document; `load`, `clone` |
| `DELETE /_world/runs/<run>`       | Drop a run                                           |

`integ/README.md` (Runs and tenants) states each one in full.

## World SDK

A `World` owns one isolated run per service. Use `world.service("slack")`
for a single account. If the service has multiple accounts, select one
by name. An unknown account or an ambiguous selection raises an error.

### Python

```python
from simworld import Data, Dataset, Slack, Trello, World


async def evaluate(agent):
    incident = Dataset("incident")
    board = Data(tables={"workspaces": [{"id": "w1", "name": "Team"}]})
    async with World(
        slack=[
            Slack(incident["eng"], account="TENG"),
            Slack(incident["sales"], account="TSALES"),
        ],
        trello=Trello(board),
    ) as world:
        eng = world.service("slack", account="TENG")
        sales = world.service("slack", account="TSALES")
        rule = await eng.response(
            "POST", "/api/chat.postMessage", status=429, headers={"Retry-After": "1"}
        )
        await agent.run(slack_url=eng.url, slack_token="xoxb-TENG")
        await rule.remove()
        return await sales.state.get("messages")
```

### TypeScript

```ts
import { Data, Dataset, Slack, Trello, World } from '@struktoai/simworld/client'

const incident = new Dataset('incident')
const board = new Data({ tables: { workspaces: [{ id: 'w1', name: 'Team' }] } })
await using world = await new World({
  slack: [
    new Slack(incident.get('eng'), { account: 'TENG' }),
    new Slack(incident.get('sales'), { account: 'TSALES' }),
  ],
  trello: new Trello(board),
}).start()

const eng = world.service('slack', { account: 'TENG' })
const sales = world.service('slack', { account: 'TSALES' })
const rule = await eng.response('POST', '/api/chat.postMessage', {
  status: 429, headers: { 'Retry-After': '1' },
})
await agent.run({ slackUrl: eng.url, slackToken: 'xoxb-TENG' })
await rule.remove()
const messages = await sales.state.get('messages')
```

Here `agent.run` stands for your own agent entry point. Both workspaces share
the same URL. The agent sends its usual Slack authorization header with a
synthetic token. For example, `Bearer xoxb-TENG` selects the engineering
workspace as its bot. `Bearer xoxp-TENG.U2` selects user `U2` in that same
workspace: what it posts, edits and uploads is that user's, and it sees only
the private channels and DMs they are in, as the bot sees only its own. A user
posts only in a channel whose `membersJson` lists them, and
`conversations.join` adds them to a public one. A DM between two people lists
both there, names one as `dmUserId` and sets `isMember`, which is the bot's own
membership, to false. Seed users of a single workspace in its `users` table.
Give separate workspaces separate account entries. For named workspaces,
Slack's `auth.test` uses the account key as the team ID and display name.

For one workspace, use `World(slack=Slack("incident/eng"))`. A list requires
a distinct account name on every entry. To give several accounts identical
starting data, use `World(slack=Slack("incident/eng"), accounts={"slack": ["TENG", "TSALES"]})`.
Choose one way to specify the accounts of each service. Account keys must
work with the service's credentials.
Slack reserves a dot to separate a workspace name from a user ID.
A token naming an unseeded workspace, or a user the workspace does not have,
returns `invalid_auth`. A deactivated user's (`deleted`) returns `token_revoked`.

### Data and datasets

`Slack()` starts with empty `Data()`. It loads no example dataset. Use
`Data(tables=..., files=...)` for rows and raw file bytes you already have.
Use a `Dataset` to load them from storage. Passing a folder directly to a
service is shorthand for a local dataset.

Use a string key for a relative directory and a zero-based integer for a
position. For example, if each folder under `benchmarks/test` contains
`slack` and `trello` directories, both services can use the same case.

```python
dataset = Dataset("benchmarks")
case = dataset["test"][0]
world = World(slack=Slack(case["slack"]), trello=Trello(case["trello"]))
```

```ts
const dataset = new Dataset('benchmarks')
const example = dataset.get('test').get(0)
const world = new World({
  slack: new Slack(example.get('slack')),
  trello: new Trello(example.get('trello')),
})
```

`LocalFiles` orders immediate subdirectories lexicographically, skipping
files. Negative indices count from the end. Use zero-padded names like
`case-002` and `case-010` for numeric order. String keys such as
`dataset["test"]["case-010"]` work without listing the parent directory.

Indexing is lazy. `await case["slack"].load()` returns `Data` with tables
from top-level JSONL files and all other files as attachments. Starting a
world loads each configured selection. An out-of-range index fails at load
time. Each dataset shares its first successful listing per directory across
selections. Create a new dataset to pick up added or removed cases.
Resets and snapshot loads reuse the captured data even if storage is offline.

### Remote dataset connectors

Choose a connector when you create the dataset. The directory layout,
case indexing and service constructors stay the same. The services receive
the selected tables and files. Storage credentials stay in the SDK.

```python
from simworld import Dataset, HuggingFace, S3, Slack, World

hub = Dataset("hf://datasets/team/bench", connector=HuggingFace(revision="v1"))
world = World(slack=Slack(hub["test"][0]["slack"]))

# Given an open aioboto3 S3 client
cases = Dataset("s3://my-bucket/bench/v1", connector=S3(client))
world = World(slack=Slack(cases["test"][0]["slack"]))
```

```ts
import { Dataset, HuggingFace, S3, Slack, World } from '@struktoai/simworld/client'

const hub = new Dataset('hf://datasets/team/bench', {
  connector: new HuggingFace({ revision: 'v1' }),
})
const fromHub = new World({ slack: new Slack(hub.get('test').get(0).get('slack')) })

// Given an S3 instance from @aws-sdk/client-s3
const cases = new Dataset('s3://my-bucket/bench/v1', { connector: new S3(client) })
const fromS3 = new World({ slack: new Slack(cases.get('test').get(0).get('slack')) })
```

`HuggingFace` reads Simworld's JSONL and attachment layout from a dataset
repository. Pass `token` for a private repository or `endpoint` for a local
Hub simulator. The connector resolves a branch or tag to one commit on
first use and reuses that commit for the repository. The default is
`main`. Specify a commit SHA to reproduce a run with a fresh connector.
Each directory listing or read has a five-minute deadline covering revision
lookup, pagination, and response bodies. Set `timeout_ms` in Python or
`timeoutMs` in TypeScript to change it in milliseconds.

`S3` uses the caller's async Python client or the AWS SDK v3 JavaScript
`S3` instance with `listObjectsV2` and `getObject`. Keep the client open
through loading. Use an immutable prefix for reproducible fresh starts.

For a custom connector, implement asynchronous
`read(root)` to return relative file paths mapped to `bytes` in Python or
`Uint8Array` in TypeScript. For positional access, also implement asynchronous
`keys(root)` to return relative names in benchmark order.

### Run a case across five services

The `v1` fixtures below describe a duplicate charge reported in Jira issue
`OPS-7`. A benchmark agent can read the procedure in Confluence, match
Salesforce case `00000042` to the customer, refund the extra charge in
Stripe, and reply in the billing channel in Teams. Run from the repo root.

```python
from simworld import Confluence, Dataset, Jira, Salesforce, Stripe, Teams, World


async def evaluate(agent):
    data = Dataset("integ/fixtures")
    async with World(
        jira=Jira(data["jira/v1"]),
        confluence=Confluence(data["confluence/v1"]),
        salesforce=Salesforce(data["salesforce/v1"]),
        teams=Teams(data["teams/v1"]),
        stripe=Stripe(data["stripe/v1"]),
    ) as world:
        urls = {name: world.service(name).url for name in world.services}
        await agent.run(urls)
        return await world.service("stripe").state.get("refunds")
```

Point each client at its service URL, preserving the run prefix. In TypeScript,
import the same five class names from `@struktoai/simworld/client` and pass
instances to `new World({ jira: new Jira(data.get('jira/v1')), ... })`.
For named accounts use `Authorization: Bearer simworld-<account>`. Stripe
also accepts `Stripe-Account: <account>`. Use synthetic credentials and test
payment tokens such as `pm_card_visa`.

| Service and seed tables                                | API paths relative to the service URL                                | Supported workflows                                                                                                                                 |
| ------------------------------------------------------ | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Jira](typescript/src/sims/jira/README.md)             | `/rest/api/3`, `/rest/api/2`                                         | Projects, issue search and CRUD, assignment, comments, and transitions between To Do, In Progress and Done                                          |
| [Confluence](typescript/src/sims/confluence/README.md) | `/wiki/api/v2`, `/wiki/rest/api`                                     | Spaces, pages, child pages, version checks, content search, and footer comments                                                                     |
| [Salesforce](typescript/src/sims/salesforce/README.md) | `/services/data/v61.0/sobjects`, `/services/data/v61.0/query`        | Describe, create, read, edit, delete and query Account, Contact, Lead, Opportunity, Case and Task records                                           |
| [Microsoft Teams](typescript/src/sims/teams/README.md) | `/v1.0/me/joinedTeams`, `/v1.0/teams`, `/v1.0/chats`                 | Teams, channels, chat messages, threaded channel replies, edits and soft deletion                                                                   |
| [Stripe](typescript/src/sims/stripe/README.md)         | `/v1/customers`, `/v1/payment_intents`, `/v1/charges`, `/v1/refunds` | Customer CRUD, automatic capture, confirmation, cancellation, declines, partial and full refunds, and replay of successful POSTs by idempotency key |

These API subsets simulate local state. JQL, CQL and SOQL support simple
conditions joined with `AND`, `IN` lists and a single `ORDER BY` field.
Use `~` for Jira and Confluence text matching or `LIKE` with a leading or
trailing `%` for Salesforce. Full query grammars, OAuth flows, vendor
permission models, webhooks and real payment processing are outside this
coverage. The [Python workflow test](python/tests/test_services.py) checks
the refund, the untouched original charge, a retry after a simulated 429,
and snapshot restoration.

### Inspect and edit state

```python
state = world.service("trello").state
await state.insert("workspaces", {"id": "w2", "name": "Ops"})
await state.update("workspaces", where={"id": "w2"}, values={"name": "Support"})
rows = await state.get("workspaces", where={"id": "w2"})
await state.delete("workspaces", where={"id": "w2"})
```

```ts
const state = world.service('trello').state
await state.insert('workspaces', { id: 'w2', name: 'Ops' })
await state.update('workspaces', { where: { id: 'w2' }, values: { name: 'Support' } })
const rows = await state.get('workspaces', { id: 'w2' })
await state.delete('workspaces', { id: 'w2' })
```

`get` always returns a list. A filter matches all named columns, with a list
of alternatives allowed for each column. `insert` accepts one row or a list.
`update` and `delete` return the number of affected rows. Omitting the filter
on `delete` removes every row of that table in the selected account.

### Response controls

A response applies to the next matching agent request before the service
handler can change data. Choose `times` for repeated matches, `path` or
`query` for a narrower match, and `delay_ms` (`delayMs`) to delay it.
Use a status of `None` (`null`) to close the connection. Rules fire in
registration order.

- `await rule.remove()` cancels only that rule's remaining uses. It returns
  false if the rule already fired completely, was removed, or was reset.
- `await eng.clear_responses()` (`clearResponses()`) clears all rules for
  that account while keeping data and other accounts intact.
- `service.raw` exposes lower-level controls such as request recording and
  holds. SDK setup requests bypass response rules and recordings.

### Lifecycle and snapshots

Python's `async with` and TypeScript's `await using` clean up the world's
runs on exit. For explicit control, call `start()` and `stop()` in a
`try`/`finally` block. Sim processes stay available for other worlds.

`World.read("world.json")` reads a JSON object containing `services` and
optional `name`, `accounts`, `epoch` and `extras`. Folder paths resolve
relative to the JSON file. TypeScript callers await `World.read`.

`world.snapshot()` saves all services, their account data, clocks, ID
counters, pending responses and initial fixtures. `world.load(snapshot)`
resumes that state, including on a fresh world with the same services.
`world.reset()` reseeds each account from its original data, including
files carried by a loaded snapshot. The simulator retains those files.

### Low-level clients

`start` starts one simulator and returns its `url`, `service`, `run` and
`stop`. In Python, `serve` starts one in a synchronous context manager.
Use `Run` directly to control a single simulator. In a checkout,
`SIMWORLD_HOME` can point at the `typescript/` folder.

In both languages `command` answers the command line that serves a sim, for
a caller that runs the process itself. A host inside this checkout can also
serve a sim from its own process, as Mirage's `integ/` runner does:

```ts
import { start } from './src/engine/index.ts'
import { trelloSim } from './src/sims/trello/sim.ts'

const started = await start(trelloSim, { fixtureRoot: '../../integ/fixtures' })
console.log(started.endpoint)
await started.close()
```

## Add a service

```bash
pnpm run world new acme --fixture-root ../../integ/fixtures
pnpm run world readme
pnpm run world serve acme --fixture-root ../../integ/fixtures
```

`new` writes a working notes API to replace route by route with the
vendor's own:

| File                       | Role                                                                                                |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/sims/acme/schema.sql` | The tables, as the SQL that makes them. Every table carries `tenant` and, if listed in order, `seq` |
| `src/sims/acme/config.ts`  | The service name, default port and how a tenant is found                                            |
| `src/sims/acme/routes.ts`  | One handler per vendor route; a route that writes says `write: true`                                |
| `src/sims/acme/sim.ts`     | What the engine needs: config, routes, seed hooks                                                   |
| `src/launcher/registry.ts` | One line that makes the service startable                                                           |
| `<fixture root>/acme/v1/`  | Its first world, one `notes.jsonl`                                                                  |
| `src/sims/acme/README.md`  | Its data format, written by `readme` and checked by the launcher test                               |

A handler takes one `ctx`: `params`, `query`, `body`, `json()`, `tenant`,
the run's database (`sql`), a `clock` and a `minter` for ids. It returns
`{ status, body, headers }`. Follow the real service: its paths, status
codes, error bodies, paging and id shapes. `src/sims/trello/` is a
small complete example; `src/engine/base.ts` lists every optional hook.

A service with a second protocol declares it as `arms` on its sim
(`src/sims/mail/sim.ts`), and every way of starting it opens, announces
and closes that listener.

## Selftests

```bash
pnpm run selftest engine
pnpm run selftest client
pnpm run selftest launcher --fixture-root ../../integ/fixtures
pnpm run selftest github --fixture-root ../../integ/fixtures
```

`engine` checks the engine's own promises (run and tenant isolation, the seeder,
the write queue). A service's selftest pins its sim to shapes measured on
the real service.
