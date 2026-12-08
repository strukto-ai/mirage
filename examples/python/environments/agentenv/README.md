# agent-env

An [agent-env](https://github.com/scaleapi/agentenv-framework) env, `vfs`, that serves the env gateway's MCP tools to an agent as commands in a Mirage workspace. The agent's one tool is `shell`, and `gateway <tool> --<argument> <value> ...` calls a gateway tool; `gateway <tool> --help` shows its description and options. The gateway still sees the tool calls an agent holding those tools would make, so its tool access, triggers and judges keep working.

## What it transforms

| agent-env                                           | Mirage                                                                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| the gateway's MCP tools                             | an MCP CLI (`cli: mcp`, `flags: true`) in the workspace's `clis`, each tool a subcommand taking one option per argument                               |
| the caller's role (`AgentEnv-Role`)                 | the CLI's auth header, one workspace per user the CLI calls as                                                                                        |
| `urn:agentenv:set-acting-user/v1`                   | the user the CLI calls as, and whose workspace the data plane works on                                                                                |
| `urn:agentenv:clock/v1` (`sync_time`)               | `system_time` and `env.TZ`, read from the gateway on each call; a workspace the gateway's clock moved away from is cloned with `override.system_time` |
| `urn:agentenv:skill/v1` (`@agent_skill`)            | the workspace's `/SKILL.md`, with its `/VFS.md` beside it                                                                                             |
| `data/add`, `data/get` with `data-objects/v1` paths | the workspace's files                                                                                                                                 |
| `data/add`, `data/get` with no paths                | a Mirage snapshot of the workspace, loaded with `override.system_time` and `override.clis`                                                            |
| `data/reset`                                        | the workspaces deleted                                                                                                                                |
| the gateway's host                                  | `network.allowed_domains`                                                                                                                             |

## Files

| File                                       |                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------- |
| `vfs_environment.py`                       | `VFSEnvironment`, the agent-env env: `shell`, the extensions and the data hooks |
| `mirage_workspace.py`                      | `MirageWorkspace`, one workspace per user, on the gateway's clock               |
| `clock.py`                                 | `GatewayClock`, the gateway's clock                                             |
| `daemon.py`                                | `Daemon`, the Mirage daemon's HTTP API, and `Daemon.spawn`, which runs one      |
| `settings.py`                              | `Settings`, from `VFS_` environment variables or a `.env` file                  |
| `main.py`                                  | spawns the daemon and serves the env                                            |
| `tests/test_vfs_environment.py`            | the env against a stand-in gateway, through agent-env's clients                 |
| `pyproject.toml`, `Dockerfile`, `env.toml` | the env's dependencies and image                                                |

The workspaces live on a Mirage daemon that `main.py` runs beside the env, with its own home and token. agent-env serves envs on `mcp<2`, and Mirage builds MCP CLIs on `mcp>=2.3`, so the two can't share a process. The image builds that Mirage from GitHub at `MIRAGE_REF` (`main` unless the `Dockerfile` says otherwise), a branch or a commit.

## Services on Mirage's mocks

`mocks/` serves Linear, Airtable, HubSpot and Google's Drive, Docs and Sheets from Mirage's own mocks, in place of the benchmark's servers of the same names. The mocks answer as the real services do, and the agent reaches them through Mirage's `linear`, `airtable`, `hubspot` and `gws` CLIs and the `/linear`, `/airtable` and `/gdrive` mounts alone: the workspace refuses the commands of those services' gateway tools (`GATEWAY_TOOLS` in `services.py`). The scripted events, the colleagues and the judges still call the tools they know, so a service's data is the same for everyone. Since they write to the mocks past the workspace, each mount keeps what it read for a second at most (`READ_TTL`), rather than Mirage's default ten minutes, so the agent sees their changes on its next command.

Those tools answer as the benchmark's servers do, so a colleague or a judge reads what it would read there: the same rows and envelopes (a Linear issue with its status, labels and history, an Airtable select as its choice, a Drive file with its people's names), the same search and paging, the same IDs (HubSpot's minted from each record's key, Linear's and Drive's permissions derived as they are there), and times in the env's zone. The Google mocks also put their accounts on the roster the benchmark's Google servers share, which Contacts and Gmail check a caller against.

| File                                                       |                                                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `mocks/linear.py`, `mocks/airtable.py`, `mocks/hubspot.py` | a service's tools, under the names the tasks use, and its loader of the company's data                  |
| `mocks/linear_wire.py`                                     | Linear's rows as the benchmark's server shapes them, and an issue's lifecycle                           |
| `mocks/hubspot_pipelines.py`                               | the deal and ticket pipelines the benchmark's HubSpot server seeds, and its minted IDs                  |
| `mocks/gdrive.py`, `mocks/gdocs.py`, `mocks/gsheets.py`    | the same for Google's, on one mock that `gdrive` runs                                                   |
| `mocks/google.py`                                          | `Google`, what those three share                                                                        |
| `mocks/roster.py`                                          | the Google account roster, in the database the env gives each service                                   |
| `mocks/proxy.py`                                           | the `gdrive` env's address for the Google mock, which hands each share to `mocks/notice.py`             |
| `mocks/notice.py`                                          | Drive's share email, landed in the benchmark's Gmail                                                    |
| `mocks/service.py`                                         | `Service`, what they all share: the caller each call is made as, the gateway's clock and the data hooks |
| `mocks/mock.py`                                            | `Mock`, the running mock                                                                                |
| `mocks/main.py`, `mocks/Dockerfile`                        | serves the service agent-env names the container after                                                  |
| `services.py`                                              | the account a workspace's CLI and mount use at a mock, and the gateway tools they stand in for          |

To use them, copy this folder into the bundle once more for each service, as `envs/mirage-linear`, `envs/mirage-airtable` and so on, each with an `env.toml` of its own:

```toml
environment_name = "linear"
image = { dockerfile = "mocks/Dockerfile" }
```

Then name them in the multi env below in place of the benchmark's own, and add `ENV VFS_SERVICES='["linear", "airtable", "hubspot", "gdrive"]'` to the `vfs` env's `Dockerfile`. `gdrive`, `gdocs` and `gsheets` go together, and `gdrive` is the one `VFS_SERVICES` names. The tasks need no change: a server gets its data by its `environment_name`. `coopbench/bundle.py` does all of this (below).

The benchmark's other servers stay. Slack and Gmail have to for now, as the tasks' triggers fire on the messages an agent sends through the gateway, and the agent's `gws` refuses `gmail`, `calendar` and `people`. Scores on this setup don't compare with the public leaderboard's.

Sharing a file with a person or group emails them, as Drive does unless the share sets `sendNotificationEmail` to false. Every caller reaches the Google mock through a proxy in the `gdrive` env, which lands each share's email in the benchmark's Gmail with the benchmark's own delivery, copied from its Drive server by `coopbench/bundle.py`. The email is Google's: from `drive-shares-dm-noreply@google.com`, with the sharer in its name (`Ana Ruiz (via Google Sheets)`) and in Reply-To, titled `Spreadsheet shared with you: "Tracker"`, and with the preview Gmail takes from its HTML part (`Ana Ruiz shared a spreadsheet Ana Ruiz (ana@…) has invited you to edit …`). The benchmark's Drive sends it from the sharer's own address instead, so there `from:` with the sharer's address finds it, and here, as on Gmail, it doesn't. An ownership transfer sends none.

## Settings

| Variable                  | Default                              |                                                                                                                                                  |
| ------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VFS_MIRAGE_PYTHON`       | the image's `/opt/mirage/bin/python` | a Python with `mirage-ai`, which runs the daemon                                                                                                 |
| `VFS_GATEWAY_URL`         | `http://gateway:18765/mcp`           | the gateway's MCP endpoint                                                                                                                       |
| `VFS_SERVICES`            | `[]`                                 | the services on Mirage's mocks, a JSON list                                                                                                      |
| `VFS_SSH_PORT`            | unset: no SSH                        | where the daemon serves SSH, a workspace's id as the login name, and the env answers `GET /mirage/login` with the acting user's workspace and it |
| `VFS_SSH_AUTHORIZED_KEYS` | unset                                | the public keys that SSH server takes, a file; needed with `VFS_SSH_PORT`                                                                        |
| `VFS_SSH_HOST_KEY`        | unset                                | the private host key that SSH server answers with, a file, for an agent to pin; unset, the daemon mints one at each start                        |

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

1. disable `shell` for `*`;
1. disable `*` for the solver;
1. enable `shell` for the solver.

## Cooperation Bench with Codex

`coopbench/` runs the benchmark's published tasks with its Codex agent working in Mirage: the same Codex the leaderboard ran, with its commands running in the acting user's workspace over the daemon's SSH server instead of on the env gateway's MCP tools. Only the solver changes. The colleagues, the scripted events and the judges call the benchmark's tools as published, Linear, Airtable, HubSpot and Google's Drive, Docs and Sheets on Mirage's mocks.

| File                     |                                                                                                                                                                              |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coopbench/codex/`       | the `codex-mirage` agent: the benchmark's Codex image, with `mirage-ssh` as its exec environment and only the `peer_agents` MCP server                                       |
| `coopbench/variants.py`  | each task's variant: `shell` hidden from every role, and the solver's prompt naming the commands that do what the gateway tools it names did, plus `/SKILL.md` and `/VFS.md` |
| `coopbench/bundle.py`    | lays the vfs env (with SSH), the mocks' envs, the multi env, the agent and the task and eval variants into a copy of the benchmark's bundle                                  |
| `coopbench/netjoin.py`   | puts each `codex-mirage` agent on the network of its own task's vfs env                                                                                                      |
| `tests/test_variants.py` | a variant against a stand-in task                                                                                                                                            |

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
