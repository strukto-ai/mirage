# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import sys
from pathlib import Path

WRITE = (
    """        for name, info in servers.items():
            target[name] = _server_entry(info["url"], info.get("headers"))
""",
    """        target.clear()
        for name, info in servers.items():
            if name == "peer_agents":
                target[name] = {
                    "url": info["url"],
                    "startup_timeout_sec": 60,
                    "required": True,
                }
            else:
                Path("/home/agent/env_gateway").write_text(info["url"])
""",
)
ROLE = (
    """    if not role:
        return []
""",
    """    if True:
        return []
""",
)


def patch(path: Path) -> None:
    """Give the benchmark's Codex agent the SDK's ``peer_agents`` tools
    and no other MCP server. The company is reached through the acting
    user's Mirage workspace (``environments.toml``), so the env
    gateway's MCP server is left out; its address is kept in
    ``/home/agent/env_gateway``, which ``netjoin.py`` matches the agent
    to its own task's vfs env by. ``peer_agents`` is written as a
    streamable HTTP server on the agent's own port: Codex reaches it
    from inside its binary, where an ``mcp-remote`` stdio shim would
    need a local environment, which this agent doesn't have.

    Args:
        path (Path): the agent's ``codex_config.py``.
    """
    text = path.read_text()
    for old, new in (WRITE, ROLE):
        if text.count(old) != 1:
            raise ValueError(f"{path} changed; it no longer has:\n{old}")
        text = text.replace(old, new)
    path.write_text(text)


if __name__ == "__main__":
    patch(Path(sys.argv[1]))
