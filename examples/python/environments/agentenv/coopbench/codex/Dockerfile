FROM ghcr.io/scaleapi/agentenv-codex:src-b6524988dca2a4f2e16eab7da3704815b0a9ecec024090981c3b47cca03029d7
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client && rm -rf /var/lib/apt/lists/*
# Codex's tools run in the acting user's Mirage workspace, over the vfs env's SSH codex-exec subsystem
# (environments.toml, mirage-ssh); `/` is the workspace's root there.
COPY --chmod=0755 mirage-ssh /usr/local/bin/mirage-ssh
COPY --chown=agent:agent environments.toml /home/agent/.codex/environments.toml
COPY --chown=agent:agent --chmod=0600 agent_key /home/agent/mirage_key
COPY --chown=agent:agent known_hosts /home/agent/mirage_known_hosts
ENV CODEX_WORKSPACE_DIR=/
# The SDK's peer_agents tools as the stock agent has them, and no other MCP server: the company is reached through the
# workspace's commands instead of the env gateway's MCP tools.
COPY patch_codex_config.py /tmp/patch_codex_config.py
RUN python3 /tmp/patch_codex_config.py /opt/agent/codex_config.py && rm /tmp/patch_codex_config.py
LABEL mirage.codex-agent=1
