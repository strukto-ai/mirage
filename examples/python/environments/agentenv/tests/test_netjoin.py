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
TASK_A = "http://host.docker.internal:20110/mcp"
TASK_B = "http://host.docker.internal:20114/mcp"
NETWORK_A = "agent-env-local-aaa_env-network"
NETWORK_B = "agent-env-local-bbb_env-network"


class Docker:
    """A stand-in docker that answers the commands ``join`` runs from a
    table and keeps each agent's networks as docker would. A command the
    table doesn't hold fails, as `docker exec` does before the agent's
    first turn, and so does any command it was told to fail.

    Args:
        gateways (dict[str, str]): each agent's gateway address.
        on (dict[str, set[str]] | None): the networks each agent is on,
            ``bridge`` alone when not given.
        listed (bool): whether listing the agents works.
        failing (tuple): the commands that fail, by their arguments.
    """

    def __init__(
        self,
        gateways: dict[str, str],
        on: dict[str, set[str]] | None = None,
        listed: bool = True,
        failing: tuple = (),
    ) -> None:
        self.gateways = gateways
        self.on = {agent: {"bridge"} for agent in gateways} | (on or {})
        self.listed = listed
        self.failing = set(failing)
        self.changes: list[tuple[str, ...]] = []

    def __call__(self, *args: str) -> str | None:
        if args in self.failing:
            return None
        if args[0] != "network":
            return self.table().get(args)
        change, network, agent = args[1:]
        self.changes.append(args[1:])
        if change == "connect":
            self.on[agent].add(network)
        else:
            self.on[agent].discard(network)
        return ""

    def table(self) -> dict[tuple[str, ...], str]:
        answers = {("ps", "--format", LISTING): LISTED}
        if self.listed:
            agents = ("ps", "-q", "--filter", f"label={AGENT_LABEL}")
            answers[agents] = " ".join(self.gateways)
        for agent, networks in self.on.items():
            inspected = "".join(f"{n} " for n in sorted(networks))
            answers[("inspect", "-f", NETWORKS, agent)] = inspected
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
    docker = Docker({"agent-1": TASK_B, "agent-2": TASK_A, "agent-3": ""})
    monkeypatch.setattr(netjoin, "docker", docker)
    joined: dict[str, str] = {}

    moved = join(joined)
    again = join(joined)

    assert moved == ["agent-1", "agent-2"]
    assert again == []
    assert joined == {"agent-1": NETWORK_B, "agent-2": NETWORK_A}
    assert docker.changes == [
        ("connect", NETWORK_B, "agent-1"),
        ("connect", NETWORK_A, "agent-2"),
    ]


def test_an_agent_given_another_gateway_leaves_the_old_vfs_env(monkeypatch):
    docker = Docker({"agent-1": TASK_B}, on={"agent-1": {"bridge", NETWORK_A}})
    monkeypatch.setattr(netjoin, "docker", docker)
    joined = {"agent-1": NETWORK_A, "agent-9": "x"}

    join(joined)

    assert joined == {"agent-1": NETWORK_B}
    assert docker.changes == [
        ("disconnect", NETWORK_A, "agent-1"),
        ("connect", NETWORK_B, "agent-1"),
    ]
    assert docker.on["agent-1"] == {"bridge", NETWORK_B}


def test_a_restarted_watcher_still_takes_an_agent_off_the_old_vfs_env(
    monkeypatch,
):
    docker = Docker({"agent-1": TASK_B}, on={"agent-1": {"bridge", NETWORK_A}})
    monkeypatch.setattr(netjoin, "docker", docker)
    joined: dict[str, str] = {}

    join(joined)

    assert joined == {"agent-1": NETWORK_B}
    assert docker.on["agent-1"] == {"bridge", NETWORK_B}


def test_a_restarted_watcher_settles_an_agent_already_on_its_vfs_env(
    monkeypatch,
):
    docker = Docker({"agent-1": TASK_B}, on={"agent-1": {"bridge", NETWORK_B}})
    monkeypatch.setattr(netjoin, "docker", docker)
    joined: dict[str, str] = {}

    assert join(joined) == []
    assert joined == {"agent-1": NETWORK_B}
    assert docker.changes == []


def test_a_listing_docker_fails_keeps_every_agents_record(monkeypatch):
    docker = Docker({"agent-1": TASK_B}, listed=False)
    monkeypatch.setattr(netjoin, "docker", docker)
    joined = {"agent-1": NETWORK_A}

    assert join(joined) == []
    assert joined == {"agent-1": NETWORK_A}
    assert docker.changes == []


def test_an_agent_docker_cannot_take_off_its_old_vfs_env_waits(monkeypatch):
    docker = Docker(
        {"agent-1": TASK_B},
        on={"agent-1": {"bridge", NETWORK_A}},
        failing=(("network", "disconnect", NETWORK_A, "agent-1"),),
    )
    monkeypatch.setattr(netjoin, "docker", docker)
    joined = {"agent-1": NETWORK_A}

    assert join(joined) == []
    assert joined == {"agent-1": NETWORK_A}
    assert docker.on["agent-1"] == {"bridge", NETWORK_A}


def test_an_agent_waits_while_docker_cannot_name_the_other_vfs_envs(
    monkeypatch,
):
    lookup = (
        "ps",
        "-q",
        "--filter",
        "label=com.docker.compose.project=agent-env-local-aaa",
        "--filter",
        "label=com.docker.compose.service=vfs",
    )
    docker = Docker(
        {"agent-1": TASK_B},
        on={"agent-1": {"bridge", NETWORK_A}},
        failing=(lookup,),
    )
    monkeypatch.setattr(netjoin, "docker", docker)
    joined: dict[str, str] = {}

    assert join(joined) == []
    assert joined == {}
    assert docker.changes == []

    docker.failing.clear()
    assert join(joined) == ["agent-1"]
    assert docker.on["agent-1"] == {"bridge", NETWORK_B}
