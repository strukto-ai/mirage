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

import netjoin
from netjoin import (
    AGENT_LABEL,
    GATEWAY_FILE,
    LISTING,
    NETWORKS,
    join,
    publisher,
)

# Two tasks at once: each gateway published on a port of its own.
LISTED = (
    "agent-env-local-aaa\t127.0.0.1:20110->18765/tcp\n"
    "agent-env-local-aaa\t\n"
    "agent-env-local-bbb\t127.0.0.1:20114->18765/tcp\n"
    "\t127.0.0.1:20120->8000/tcp\n"
)


class Docker:
    """A stand-in docker that answers the commands ``join`` runs from a
    table, keeps the network changes it was asked for, and fails a
    command the table doesn't hold, as `docker exec` does before the
    agent's first turn."""

    def __init__(self, gateways: dict[str, str]) -> None:
        self.gateways = gateways
        self.changes: list[tuple[str, ...]] = []

    def __call__(self, *args: str) -> str | None:
        if args[0] == "network":
            self.changes.append(args[1:])
            return ""
        return self.table().get(args)

    def table(self) -> dict[tuple[str, ...], str]:
        agents = ("ps", "-q", "--filter", f"label={AGENT_LABEL}")
        answers = {
            agents: " ".join(self.gateways),
            ("ps", "--format", LISTING): LISTED,
        }
        vfs = "label=com.docker.compose.service=vfs"
        for task in ("aaa", "bbb"):
            project = (
                f"label=com.docker.compose.project=agent-env-local-{task}"
            )
            found = ("ps", "-q", "--filter", project, "--filter", vfs)
            answers[found] = f"vfs-{task}"
            network = f"agent-env-local-{task}_env-network "
            answers[("inspect", "-f", NETWORKS, f"vfs-{task}")] = network
        for agent, url in self.gateways.items():
            if url:
                answers[("exec", agent, "cat", GATEWAY_FILE)] = url
        return answers


def test_a_published_port_names_its_compose_project():
    assert publisher(20114, LISTED) == "agent-env-local-bbb"
    assert publisher(20120, LISTED) is None
    assert publisher(18765, LISTED) is None


def test_each_agent_joins_the_vfs_env_its_own_task_deployed(monkeypatch):
    docker = Docker(
        {
            "agent-1": "http://host.docker.internal:20114/mcp",
            "agent-2": "http://host.docker.internal:20110/mcp",
            "agent-3": "",
        }
    )
    monkeypatch.setattr(netjoin, "docker", docker)
    joined: dict[str, str] = {}

    moved = join(joined)
    again = join(joined)

    assert moved == ["agent-1", "agent-2"]
    assert again == []
    assert joined == {
        "agent-1": "agent-env-local-bbb_env-network",
        "agent-2": "agent-env-local-aaa_env-network",
    }
    assert docker.changes == [
        ("connect", "agent-env-local-bbb_env-network", "agent-1"),
        ("connect", "agent-env-local-aaa_env-network", "agent-2"),
    ]


def test_an_agent_given_another_gateway_leaves_the_old_vfs_env(monkeypatch):
    docker = Docker({"agent-1": "http://host.docker.internal:20114/mcp"})
    monkeypatch.setattr(netjoin, "docker", docker)
    joined = {"agent-1": "agent-env-local-aaa_env-network", "agent-9": "x"}

    join(joined)

    assert joined == {"agent-1": "agent-env-local-bbb_env-network"}
    assert docker.changes == [
        ("disconnect", "agent-env-local-aaa_env-network", "agent-1"),
        ("connect", "agent-env-local-bbb_env-network", "agent-1"),
    ]
