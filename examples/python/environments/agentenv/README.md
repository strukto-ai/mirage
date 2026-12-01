# agent-env

An [agent-env](https://github.com/scaleapi/agentenv-framework) env, `vfs`, that serves agent-env MCP envs to an agent as one Mirage workspace. The agent's one tool is `shell`. Each converted env is an MCP CLI named after it, and `<env> <tool> '<JSON arguments>'` calls that env's tool through its gateway. The env still sees the same tool calls an agent holding its MCP tools would make, so its tool access, triggers and judges keep working.

## What it transforms

| agent-env                                           | Mirage                                                                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| an env's MCP tools behind its gateway               | an MCP CLI (`cli: mcp`) per env, in the workspace's `clis`                                                                                            |
| the caller's role (`AgentEnv-Role`)                 | the CLI's auth header, one workspace per user the CLIs act as                                                                                         |
| `urn:agentenv:set-acting-user/v1`                   | the user every CLI calls as                                                                                                                           |
| `urn:agentenv:clock/v1` (`sync_time`)               | `system_time` and `env.TZ`, read from the gateway on each call; a workspace the gateway's clock moved away from is cloned with `override.system_time` |
| `urn:agentenv:skill/v1` (`@agent_skill`)            | the workspace's `/SKILL.md`, with its `/VFS.md` beside it                                                                                             |
| `data/add`, `data/get` with `data-objects/v1` paths | the workspace's files                                                                                                                                 |
| `data/add`, `data/get` with no paths                | a Mirage snapshot of the workspace, loaded with `override.system_time` and `override.clis`                                                            |
| `data/reset`                                        | the workspaces deleted                                                                                                                                |
| the env's hosts                                     | `network.allowed_domains`                                                                                                                             |

## Files

| File                                 |                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `vfs_environment.py`                 | `VFSEnvironment`, the agent-env env: `shell`, the extensions and the data hooks                   |
| `workspaces.py`                      | `Workspaces`, one workspace per user, on the gateway's clock                                      |
| `clock.py`                           | `GatewayClock`, the gateway's clock                                                               |
| `daemon.py`                          | `Daemon`, the Mirage daemon's HTTP API                                                            |
| `main.py`                            | `main.py NAME=URL ... [--daemon URL]` serves the env                                              |
| `env.toml`, `Dockerfile`, `start.sh` | the env's image: the daemon and `main.py`, one CLI `gateway` at the gateway it is deployed behind |

The workspaces live on a Mirage daemon, in a process of their own, because agent-env serves envs on `mcp<2` and Mirage builds MCP CLIs on `mcp>=2.3`.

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

## Run outside agent-env

From the repo root, start the daemon with Mirage's Python, then run `main.py` with agent-env's Python:

```bash
./python/.venv/bin/python -m uvicorn mirage.server.daemon:app --port 8765
MIRAGE_AUTH_TOKEN=$(cat ~/.mirage/auth_token) MCP_PORT=18899 \
  <agent-env venv>/bin/python examples/python/environments/agentenv/main.py \
  gateway=http://127.0.0.1:<gateway port>/mcp
```

The clock and snapshot hooks rely on `override.system_time` and `override.clis` on clone and load, which need a `mirage-ai` release newer than 0.1.0.
