# simworld

A sim is a local server that stands in for one service: GitHub, Slack,
Google Workspace, Notion, Linear and others, 24 in all. Each one answers the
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

A world is tables of rows. On disk it is a folder of JSONL files, one file
per table and one row per line, the layout a Hugging Face dataset uses:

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
| A task           | `task.start()`: the caller reads each world, a folder or rows, and carries it in its run's reset   |
| A snapshot       | `task.load(taken)`: each run as `task.snapshot()` took it, its tenants' clocks and counters too    |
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

The package ships no world: a sim starts empty, and a task brings one.
Mirage's own worlds are in `integ/fixtures/`, one folder per service, and are
the nearest examples of each shape. To keep a world built through the API,
`run.snapshot()` (`GET /_world/runs/<run>/snapshot`) returns it as one
document that `run.load()` (`POST /_world/runs/<run>/load`) puts back.

## Runs, tenants and control routes

One process serves many isolated worlds. A request under `/_run/<id>/` reads
and writes run `<id>` alone, and the bearer token (or the vendor's own
account field) picks the tenant inside it.

| Route                             | What it does                                         |
| --------------------------------- | ---------------------------------------------------- |
| `POST /reset`                     | Seed a run's tenants from a world, carried or named  |
| `GET /_world/health`              | Liveness and the count of runs                       |
| `PUT /_world/rows`                | Replace a tenant's rows of the named tables          |
| `POST /_world/rows`               | Add rows to the named tables                         |
| `GET /_world/rows/<table>`        | A table's rows; `PATCH` changes them, `DELETE` too   |
| `POST /_world/faults`             | Answer the next requests to a route with a status    |
| `POST /_world/holds`              | Hold a request so another write lands before it      |
| `POST /_world/requests`           | Record the requests a tenant makes                   |
| `POST /_world/clock`              | Set a tenant's clock                                 |
| `GET /_world/runs/<run>/snapshot` | A run's whole world as one document; `load`, `clone` |
| `DELETE /_world/runs/<run>`       | Drop a run                                           |

`integ/README.md` (Runs and tenants) states each one in full.

## From Python

```python
import simworld


async def main() -> None:
    task = simworld.Task(
        {
            "slack": "incident/slack",
            "linear": {
                "teams": [{"id": "T1", "key": "ENG"}],
                "issues": [{"id": "I1", "teamId": "T1", "title": "Login fails"}],
            },
        }
    )
    await task.start()
    slack = task.run("slack")
    print(slack.url)
    await slack.answer_next("POST", "/api/chat.postMessage", 503)
    await task.stop()
```

A `Task` is one unit of work: each service it uses, with the world it
starts from, a folder or the rows themselves. Its `epoch`, `tenants` (by
service) and `extras` (by service) go with each world, and `Task.read`
reads one from a JSON file of the same keys, finding its folders from the
file's own. `start` loads each world into a run of the task's own on that
service's sim, named after the task: one request each,
`POST /_run/<task>/reset` carrying the world, so a sim needs nothing on its
own disk. A service this process runs no sim for gets one then, which later
tasks share and which ends when the process exits. `run(service)` is the
task's run on that sim, and its `url` is where the service's client points.
`reset` puts every world back, and `stop` drops the task's runs and leaves
the sims serving other tasks.

`snapshot` takes the task's runs as one document, each service's run under
its name: its rows, each tenant's clock, id counters and armed answers, and
the world it was loaded with. `load` puts one back, into this task or another
with the same services, and a task not started yet starts from it, starting
any sim it needs. A snapshot of other services is refused before anything
changes. Since each run's snapshot carries its world, `reset` on a loaded
task puts back the world the snapshot was taken from, for the tenants the
snapshot seeded. A task's calls take turns, so one called while another
runs waits for it.

A sim is one server, and knows nothing of tasks. `start` starts one, empty,
and answers it once it listens: `url` is its origin, `service` its service,
`run` makes a run of it and `stop` ends it. A task runs on a sim started
this way, so start one to choose its port or flags. `serve` is the same sim
as a `with` block, for a caller with no running loop, such as a pytest
fixture. A sim a client starts never outlives the process that started it,
however that process ends: the client holds the sim's standard input, and
`SIMWORLD_STOP_WITH_STDIN=1` makes `serve` stop once that input closes.

A `Run` is one run of a sim, a world of its own: `reset` (with `world=`, a
folder or rows; with nothing, the run's world again), `replace_rows` and
`run_clock` seed it, `rows`, `add_rows`, `change_rows` and `remove_rows` read
and edit its rows in place, `snapshot` takes it as one document that `load`
puts back, `call` reaches the vendor's routes, and `record_requests`,
`answer_next` and `before_next` are for tests.
`SIMWORLD_HOME` names the `typescript/` folder for a caller outside a
Mirage checkout.

## From TypeScript

```ts
import { Task } from '@struktoai/simworld/client'

const task = new Task({ slack: 'incident/slack' }, { name: 'incident' })
await task.start()
await task.run('slack').answerNext('POST', '/api/chat.postMessage', 503)
await task.stop()
```

The same calls and the same objects: a `Task` with `start`, `run`, `reset`,
`snapshot`, `load`, `stop` and `Task.read`, its name and settings in an
options object; `start` and its sim with `url`, `service`, `run` and `stop`;
and a `Run` with `reset({ world })`, `replaceRows`, `addRows`, `rows`,
`changeRows`, `removeRows`, `runClock`, `snapshot` and `load`. A run's
snapshot is a `RunSnapshot`, and a task's is one per service.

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
pnpm run selftest launcher --fixture-root ../../integ/fixtures
pnpm run selftest github --fixture-root ../../integ/fixtures
```

`engine` checks the engine's own promises (run and tenant isolation, the seeder,
the write queue). A service's selftest pins its sim to shapes measured on
the real service.
