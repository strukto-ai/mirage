# agent-env

An [agent-env](https://github.com/scaleapi/agentenv-framework) env, `vfs`, that serves the env gateway's MCP tools to an agent as a CLI in a Mirage workspace. The agent's one tool is `shell`, and `<cli> <tool> '<JSON arguments>'` calls a gateway tool. The gateway still sees the tool calls an agent holding those tools would make, so its tool access, triggers and judges keep working.

## What it transforms

| agent-env                                           | Mirage                                                                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| the gateway's MCP tools                             | an MCP CLI (`cli: mcp`) in the workspace's `clis`                                                                                                     |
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

The workspaces live on a Mirage daemon that `main.py` runs beside the env, with its own home and token. agent-env serves envs on `mcp<2`, and Mirage builds MCP CLIs on `mcp>=2.3`, so the two can't share a process.

## Settings

| Variable            | Default                              |                                                  |
| ------------------- | ------------------------------------ | ------------------------------------------------ |
| `VFS_MIRAGE_PYTHON` | the image's `/opt/mirage/bin/python` | a Python with `mirage-ai`, which runs the daemon |
| `VFS_CLI`           | `gateway`                            | the name the agent calls the gateway's tools by  |
| `VFS_GATEWAY_URL`   | `http://gateway:18765/mcp`           | the gateway's MCP endpoint                       |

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

## Test

```bash
uv run pytest
```

The test runs the daemon with the repo's `python/.venv`; `VFS_MIRAGE_PYTHON` points it at another. The clock and snapshot hooks rely on `override.system_time` and `override.clis` on clone and load, which need a `mirage-ai` release newer than 0.1.0.
