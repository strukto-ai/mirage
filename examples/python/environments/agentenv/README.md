# agent-env

An [agent-env](https://github.com/scaleapi/agentenv-framework) env, `vfs`, that serves the env gateway's MCP tools to an agent as commands in a Mirage workspace. The agent's tool is `shell`, and `gateway <tool> --<argument> <value> ...` calls a gateway tool; `gateway <tool> --help` shows its description and options. The gateway still sees the tool calls an agent holding those tools would make, so its tool access, triggers and judges keep working.

## What it transforms

| agent-env                                           | Mirage                                                                                                                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| the gateway's MCP tools                             | `tools.gateway` with `source.mcp` set to the endpoint and `interfaces.cli` enabled, one subcommand per tool                                                                                           |
| the caller's role (`AgentEnv-Role`)                 | the CLI's auth header, one workspace per user the CLI calls as                                                                                                                                        |
| `urn:agentenv:set-acting-user/v1`                   | the user the CLI calls as, and whose workspace the data plane works on                                                                                                                                |
| `urn:agentenv:clock/v1` (`sync_time`)               | `system_time` and `env.TZ`, read from the gateway on each call; a workspace the gateway's clock moved away from is cloned with `override.system_time`, except in Code Mode, which keeps its workspace |
| `urn:agentenv:skill/v1` (`@agent_skill`)            | the workspace's `/SKILL.md`, with its `/VFS.md` beside it                                                                                                                                             |
| `data/add`, `data/get` with `data-objects/v1` paths | the workspace's files                                                                                                                                                                                 |
| `data/add`, `data/get` with no paths                | a Mirage snapshot of the workspace, loaded with `override.system_time`, `override.tools` and `override.mounts`                                                                                        |
| `data/reset`                                        | the workspaces deleted                                                                                                                                                                                |
| the gateway's host, and the mocks' in use           | `network.allowed_domains`                                                                                                                                                                             |

## Files

| File                                       |                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------- |
| `vfs_environment.py`                       | `VFSEnvironment`, the agent-env env: `shell`, the extensions and the data hooks |
| `mirage_workspace.py`                      | `MirageWorkspace`, one workspace per user, on the gateway's clock               |
| `clock.py`                                 | `GatewayClock`, the gateway's clock                                             |
| `daemon.py`                                | `Daemon`, the Mirage daemon's HTTP API, and `Daemon.spawn`, which runs one      |
| `settings.py`                              | `Settings`, from `VFS_` environment variables or a `.env` file                  |
| `main.py`                                  | spawns the daemon and serves the env                                            |
| `relay.py`                                 | the gateway's address on this machine, the one plain HTTP Mirage signs in over  |
| `tests/test_vfs_environment.py`            | the env against a stand-in gateway, through agent-env's clients                 |
| `pyproject.toml`, `Dockerfile`, `env.toml` | the env's dependencies and image                                                |

The workspaces live on a Mirage daemon that `main.py` runs beside the env, with its own home and token. agent-env serves envs on `mcp<2`, and Mirage builds MCP CLIs on `mcp>=2.3`, so the two can't share a process. The image builds that Mirage from GitHub at `MIRAGE_REF` (`main` unless the `Dockerfile` says otherwise), a branch or a commit.

## Services on Mirage's mocks

`mocks/` serves Linear, Airtable, HubSpot, Slack, QuickBooks and Google's Drive, Docs, Sheets, Gmail, Calendar and Contacts from Mirage's own mocks, in place of the benchmark's servers of the same names. The mocks answer as the real services do. The agent reaches Linear, Airtable, HubSpot, Drive, Docs and Sheets through Mirage's `linear`, `airtable`, `hubspot` and `gws` CLIs and the `/airtable` and `/gdrive` mounts alone: the workspace refuses the commands of those services' gateway tools (`GATEWAY_TOOLS` in `services.py`). Slack, Gmail, Calendar, Contacts and QuickBooks are below. The scripted events, the colleagues and the judges still call the tools they know, so a service's data is the same for everyone. Since they write to the mocks past the workspace, each mount keeps what it read for a second at most (`READ_TTL`), rather than Mirage's default ten minutes, so the agent sees their changes on its next command.

Those tools answer as the benchmark's servers do, so a colleague or a judge reads what it would read there: the same rows and envelopes (a Linear issue with its status, labels and history, an Airtable select as its choice, a Drive file with its people's names), the same search and paging, the same IDs (HubSpot's minted from each record's key, Linear's and Drive's permissions derived as they are there), and times in the env's zone. The Google mocks also put their accounts on the roster the benchmark's Google servers share, which Contacts and Gmail check a caller against.

| File                                                       |                                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `mocks/linear.py`, `mocks/airtable.py`, `mocks/hubspot.py` | a service's tools, under the names the tasks use, and its loader of the company's data                  |
| `mocks/*_wire.py`                                          | a service's rows as the benchmark's server shapes them, and a Linear issue's lifecycle                  |
| `mocks/hubspot_pipelines.py`                               | the deal and ticket pipelines the benchmark's HubSpot server seeds, and its minted IDs                  |
| `mocks/gdrive.py`, `mocks/gdocs.py`, `mocks/gsheets.py`    | the same for Google's, on one mock that `gdrive` runs                                                   |
| `mocks/google.py`                                          | `Google`, what those three share, and `SignedIn`, a caller's sign-in at any Google mock                 |
| `mocks/roster.py`                                          | the Google account roster, in the database the env gives each service                                   |
| `mocks/proxy.py`                                           | an env's address for a mock on its loopback, which hands each Drive share to `mocks/notice.py`          |
| `mocks/notice.py`                                          | Drive's share email, landed in Gmail                                                                    |
| `mocks/slack.py`                                           | the published Slack as rows of Mirage's mock, and the gate its reads pass                               |
| `mocks/personal.py`                                        | the gate the reads of a person's mailbox and calendars pass                                             |
| `mocks/*_writes.py`, `mocks/gateway.py`                    | a CLI's write to Slack, Gmail or Calendar as the benchmark's tool's call at the gateway                 |
| `mocks/*_tools.py`                                         | the benchmark's tools of Slack, Gmail, Calendar, Contacts and QuickBooks, on Mirage's mocks             |
| `mocks/quickbooks.py`                                      | QuickBooks' loader, its reads and its writes                                                            |
| `mocks/quickbooks_books.py`                                | the mock's rows as the books the benchmark's server keeps, balances and postings included               |
| `mocks/quickbooks_query.py`, `mocks/quickbooks_reports.py` | QuickBooks' searches and reports                                                                        |
| `mocks/company.py`                                         | the database the benchmark's Google servers share: accounts, mail and contacts                          |
| `mocks/jobs.py`                                            | the answers a tool that submits a job keeps for its caller                                              |
| `mocks/landing.py`                                         | the Gmail tables the benchmark's other servers write their emails into                                  |
| `mocks/service.py`                                         | `Service`, what they all share: the caller each call is made as, the gateway's clock and the data hooks |
| `mocks/tools.py`, `mocks/errors.py`                        | how a tool is served: text stays text, and a refusal is in the service's own words                      |
| `mocks/mock.py`                                            | `Mock`, the running mock                                                                                |
| `mocks/main.py`, `mocks/Dockerfile`                        | serves the service agent-env names the container after                                                  |
| `services.py`                                              | the account a workspace's CLI and mount use at a mock, and the gateway tools they stand in for          |
| `wire.py`                                                  | a call to the gateway as a person                                                                       |

To use them, copy this folder into the bundle once more for each service, as `envs/mirage-linear`, `envs/mirage-airtable` and so on, each with an `env.toml` of its own:

```toml
environment_name = "linear"
image = { dockerfile = "mocks/Dockerfile" }
```

Then name them in the multi env below in place of the benchmark's own, and add `ENV VFS_SERVICES='["linear", "airtable", "hubspot", "gdrive", "slack", "gmail", "gcal"]'` to the `vfs` env's `Dockerfile`. `gdrive`, `gdocs` and `gsheets` go together, and `gdrive` is the one `VFS_SERVICES` names. The tasks need no change: a server gets its data by its `environment_name`. `coopbench/bundle.py` does all of this (below).

A gateway tool that does something no CLI or mount does stays too (`GATEWAY_KEPT` in `services.py`), such as uploading a Drive file's content or searching HubSpot for a word. The agent's `gws` refuses `people`, and `gmail` or `calendar` when `VFS_SERVICES` leaves it out. Scores on this setup don't compare with the public leaderboard's. `--mocks-ref` builds the mocks from another commit than the workspace's Mirage.

With services on mocks, the `vfs` env looks every second for lines an agent has run over SSH, and makes one `get_time` call at the gateway as them when there are new ones, because the judges take a message that came after a person's last logged call as one they never saw, and a line that only reads a mount or runs a service's CLI logs none.

### Slack, Gmail, Calendar and Contacts

The envs `mirage-slack`, `mirage-gmail`, `mirage-gcalendar` and `mirage-contacts` serve the benchmark's tools of the same services, with the same names, arguments and answers, so the tasks' triggers fire on the messages an agent sends and the judges read them. With `slack`, `gmail` and `gcal` in `VFS_SERVICES`, an agent reads Slack and Gmail under `/slack` and `/gmail`, and reads and writes all three with the `slack`, `gws gmail` and `gws calendar` CLIs. The gateway's tools, the CLIs and the mounts read the same mock, so a message shows in the next command's files. An agent reaches Contacts at the gateway alone. `gws` has one address for all of Google, the `gdrive` env's, whose proxy passes Gmail and Calendar requests on to the envs that have them, so `gmail` and `gcal` need `gdrive` in `VFS_SERVICES` too.

- A person reads what they would at the benchmark's: every public channel, the private channels and DMs they are in, and their own mailbox and calendars.
- What a CLI writes is a gateway call. The mock's address takes the CLI's request (`chat.postMessage`, `messages/send`, `events`), calls the benchmark's tool that does it (`slack_send_message`, `gcal_create_event`, and for an email the one below) at the gateway as the same person, and answers as the service's API does, so a trigger fires and a role's locks hold whichever way a message is sent. A request with something the tool has no argument for is refused. The mounts are read-only.
- An email from `gws` goes to the tool for what it is, as the tasks have a separate trigger for each: a reply to `gmail_reply_to_message`, a forward to `gmail_forward_message`, a draft to `gmail_send_draft`, and any other to `gmail_send_message`. A reply is one whose `In-Reply-To` and `threadId` name a message in the sender's mailbox, and a forward is one that quotes such a message whole, as `+forward` does. The forward tool quotes the message itself, under a heading that also says who it was to and gives the time in UTC, and the reply tool writes to addresses without their names. An email either tool would send to others, or without something in it, goes to `gmail_send_message` as it is: a reply with another recipient or subject, a `+reply-all` to a message that was to several people (the CLI copies the others, the tool writes to them), a `+reply` to one's own message (the CLI writes to oneself), and a forward with a file added.
- No one can edit, delete, pin or unschedule a Slack message: the benchmark has no tool for it, so the CLI's commands for these are refused.
- The workspace refuses each gateway command a CLI or a file replaces, and says which. What no CLI does stays (`GATEWAY_KEPT`): opening a channel, sharing a file in Slack, Slack's drafts, answering an invitation, and changing a calendar or who shares it. A label under `/gmail` lists its 50 newest messages, so a `grep -r` there covers those alone, while `gws gmail +triage --query` searches the whole mailbox, 20 results unless `--max` asks for more, and no file holds a thread.
- Day folders under `/slack` and `/gmail` are in UTC.
- Drive's shares and Calendar's invitations write their emails into the Gmail tables of the database every service shares, with the benchmark's own delivery (`mocks/notice.py`, `mocks/company.py`). The Gmail env makes those tables in the benchmark's own shape (`mocks/landing.py`) and brings what lands there into the mock before each call. A mail, a share or an invitation makes an unknown recipient an Other contact.
- Gmail bounces a mail to an address its company doesn't have. The benchmark's never does, so here that address gets an empty mailbox.
- As on Gmail, mail to `ana+news@…` reaches `ana@…`, and the dots in a `gmail.com` name don't count. The benchmark's Gmail delivers neither.
- An HTML body is kept as its text, and only where the plain-text one is empty. `X-Priority` and other headers the mock has no place for are dropped.
- As in Slack, the same people have one group DM, under its first name. The benchmark makes a new one each time.
- A scheduled Slack reply can't also show in the channel, as the mock has no such option, so the tool refuses it.
- Two of Slack's tools are missing, `slack_send_message_draft` and `slack_read_canvas`, as the mock keeps no drafts and no canvases.
- Calendars are in the time zone the data gives them, America/Chicago. The benchmark's server puts every calendar in UTC, so there an agenda's days begin at UTC's midnight.
- A guest has a copy of the event on their own calendar, and can answer there. The benchmark keeps an event on its organizer's calendar alone.
- Everyone has contacts of their own, which start as the company's. An edit or a deletion is that person's alone, while the benchmark's published contacts are one list that everyone changes.
- A refusal from Calendar says why in the API's own words where the mock has them, so some differ from the benchmark's.
- An event whose time changes asks its guests again, as Google does: their answers go back to `needsAction`. The benchmark keeps the answers.
- `gcal_search_events` and `gcal_list_calendars` cover the caller's calendar list. As on Google, a calendar shared with the whole domain is not on it, though it can be read by its ID.

### QuickBooks

The env `mirage-quickbooks` serves the benchmark's 51 QuickBooks tools under the same names, with the same arguments and answers. Mirage has no QuickBooks CLI or mount, so an agent calls them at the gateway, as it does Contacts. The books live in Mirage's QuickBooks Online mock, which takes every write through its API. The searches and the reports are worked out from the mock's rows by the benchmark's own rules, so a balance, an aging column or a ledger line reads as it does there.

A few answers differ from the benchmark's:

- A new customer or vendor with an opening balance is refused, as is a tax code other than `NON`, an exchange rate other than 1, and a bill payment that names no bill. An exchange rate of 1 is taken and not shown.
- An account can't be made inactive while it holds money, and keeps the type it was made with.
- A customer or an item that is inactive takes no change but being made active again.
- QuickBooks' rules on text hold: a name has no colon and loses the spaces around it, and a field has a length limit, such as 500 characters for a customer's name and 21 for an invoice's number.
- A field that holds text or an address takes nothing else, so an email address goes in `PrimaryEmailAddr.Address`.
- Changing the total of a payment leaves the `SyncToken` of the invoice or bill it pays, or moves it by one, where the benchmark's moves it by two.
- A `ParentRef` has its parent's name as it is now, where the benchmark's keeps the one it had.
- Amounts are kept to the cent, so 33.335 is 33.34.
- An item of the type `Category` is refused, as are an invoice line that is neither a sale nor a note, such as a discount, and a payment's line that names no transaction. A sale that names no item is of the first item the company sells.
- A line added to a transaction takes a number after those it had, even when it replaces them all. A note has no amount.
- A payment that names one invoice or bill twice shows one line, with both amounts added up. A line sent with no amount shows the amount it pays, and one that pays nothing isn't kept.
- Lines written to a published invoice are numbered and followed by a subtotal, as a new invoice's are.
- The fields of a record that was just written can come in another order, and so can the accounts of a balance sheet after a write.
- An aging report of more than 400 periods is refused.
- A zero that the benchmark's reports print as `-0.00` is `0.00`.
- Data with records of a kind the mock doesn't take, such as credit memos or estimates, is refused when it is loaded. The published company has none.

### Emails from Drive

Sharing a file with a person or group emails them, as Drive does unless the share sets `sendNotificationEmail` to false. Every caller reaches the Google mock through a proxy in the `gdrive` env, which lands each share's email in Gmail with the benchmark's own delivery, copied from its Drive server by `coopbench/bundle.py`. The email is Google's: from `drive-shares-dm-noreply@google.com`, with the sharer in its name (`Ana Ruiz (via Google Sheets)`) and in Reply-To, titled `Spreadsheet shared with you: "Tracker"`, and with the preview Gmail takes from its HTML part (`Ana Ruiz shared a spreadsheet Ana Ruiz (ana@…) has invited you to edit …`). The benchmark's Drive sends it from the sharer's own address instead, so there `from:` with the sharer's address finds it, and here, as on Gmail, it doesn't. An ownership transfer sends none.

A Google Doc or Sheet doesn't export as a PDF, as on the benchmark's Drive.

## Settings

| Variable                  | Default                              |                                                                                                                                                                                                         |
| ------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VFS_MIRAGE_PYTHON`       | the image's `/opt/mirage/bin/python` | a Python with `mirage-ai`, which runs the daemon                                                                                                                                                        |
| `VFS_GATEWAY_URL`         | `http://gateway:18765/mcp`           | the gateway's MCP endpoint                                                                                                                                                                              |
| `VFS_SERVICES`            | `[]`                                 | the services on Mirage's mocks, a JSON list                                                                                                                                                             |
| `MIRAGE_QUICKJS_HOME`     | unset: no Code Mode                  | a QuickJS build, in an image whose Mirage has its `quickjs` extra: the env's second tool, `code_execute`, then runs JavaScript programs that call the gateway's tools, and `data/add` takes no snapshot |
| `VFS_SSH_PORT`            | unset: no SSH                        | where the daemon serves SSH, a workspace's id as the login name, and the env answers `GET /mirage/login` with the acting user's workspace and it                                                        |
| `VFS_SSH_AUTHORIZED_KEYS` | unset                                | the public keys that SSH server takes, a file; needed with `VFS_SSH_PORT`                                                                                                                               |
| `VFS_SSH_HOST_KEY`        | unset                                | the private host key that SSH server answers with, a file, for an agent to pin; unset, the daemon mints one at each start                                                                               |

## Deploy

Put this folder in a bundle as `envs/vfs`, and deploy it behind the upstream MCP servers it converts with a multi env that names them. For [Cooperation Bench](https://huggingface.co/datasets/ScaleAI/cooperation-bench):

```toml
type = "multi"
mcp_server_envs = [
  "coopbench-star-pm-v1-contacts-server",
  "coopbench-star-pm-v1-slack-server",
  "coopbench-star-pm-v1-linear-server",
  "coopbench-star-pm-v1-gmail-server",
  "coopbench-star-pm-v1-gcalendar-server",
  "coopbench-star-pm-v2-gdrive-server",
  "coopbench-star-pm-v2-gdocs-server",
  "coopbench-star-pm-v2-gsheets-server",
  "coopbench-star-pm-v2-airtable-server",
  "coopbench-star-pm-v2-hubspot-server",
  "coopbench-star-pm-v2-quickbooks-server",
  "vfs",
]
```

A task deploys that env with `gateway_mode = "performance"`. `shell` is a tool call that makes tool calls behind the same gateway, and a consistent gateway, which runs one call at a time, would wait on itself. The task also deploys the solver as a role of its own, and gives it `shell` and nothing else, with three `modify_env_tool_access` steps:

1. disable `shell` and `code_execute` for `*`;
1. disable `*` for the solver;
1. enable `shell` for the solver.

## Cooperation Bench with Codex

`coopbench/` runs the benchmark's published tasks with its Codex agent working in Mirage: the same Codex the leaderboard ran, with its commands running in the acting user's workspace over the daemon's SSH server instead of on the env gateway's MCP tools. Only the solver changes. The colleagues, the scripted events and the judges call the benchmark's tools as published, all on Mirage's mocks.

| File                     |                                                                                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coopbench/codex/`       | the `codex-mirage` agent: the benchmark's Codex image, with `mirage-ssh` as its exec environment and only the `peer_agents` MCP server                                                          |
| `coopbench/variants.py`  | each task's variant: `shell` and `code_execute` hidden from every role, and the solver's prompt naming the commands that do what the gateway tools it names did, plus `/SKILL.md` and `/VFS.md` |
| `coopbench/bundle.py`    | lays the vfs env (with SSH), the mocks' envs, the multi env, the agent and the task and eval variants into a copy of the benchmark's bundle                                                     |
| `coopbench/netjoin.py`   | puts each `codex-mirage` agent on the network of its own task's vfs env                                                                                                                         |
| `tests/test_variants.py` | a variant against a stand-in task                                                                                                                                                               |

```bash
python coopbench/bundle.py path/to/cooperation-bench --ref <branch or commit>
python coopbench/netjoin.py &
cd path/to/cooperation-bench
agent-env run . --task rz-h02-vfs --agent codex-mirage --model gpt-6.2-sol
agent-env run . --eval public-vfs --agent codex-mirage --model gpt-6.2-sol
```

agent-env gives an agent no route to an env's containers, so `netjoin.py` runs beside the runs, on agent-env's local Docker provider, and joins each `codex-mirage` container to the network of the vfs env whose gateway agent-env gave it. Tasks running at once each reach their own. `--eval public-vfs` runs every task's variant, four at a time, as `--eval public` runs the published tasks.

`--ref` is the Mirage the images build, on GitHub; it defaults to this checkout's commit, which has to be pushed. The agent gets a key pair of its own on the first run, kept in `agents/codex-mirage`. Each run of `bundle.py` gives the vfs env an SSH host key and the agent a `known_hosts` that trusts it and no other. A variant refuses a published prompt that no longer names a tool it renames.

Codex starts again for each turn (`codex exec`, then `codex exec resume`), and each start logs in: the login brings the acting user's workspace onto the gateway's clock, and the session's clock runs on from there at real speed. Each task moves the gateway's clock only before its prompt (the rewind and the warmups) and after it (the clock stop), so the two agree while the solver works. Mirage can't move a running workspace's clock, so a gateway that moved its clock during a turn would leave that turn's clock behind.

## Test

```bash
uv run pytest
```

The test runs the daemon with the repo's `python/.venv`; `VFS_MIRAGE_PYTHON` points it at another.
