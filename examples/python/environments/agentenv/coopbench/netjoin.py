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

import argparse
import logging
import re
import subprocess
import time
from urllib.parse import urlsplit

logger = logging.getLogger(__name__)

# The label the codex-mirage image carries (codex/Dockerfile).
AGENT_LABEL = "mirage.codex-agent=1"
# Where the agent keeps the env gateway's address (patch_codex_config.py).
GATEWAY_FILE = "/home/agent/env_gateway"
VFS_SERVICE = "vfs"
POLL_SECONDS = 1.0
# A host port in `docker ps`'s Ports column: 127.0.0.1:20110->18765/tcp.
PUBLISHED = re.compile(r":(\d+)->")
LISTING = '{{.Label "com.docker.compose.project"}}\t{{.Ports}}'
NETWORKS = "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}"


def docker(*args: str) -> str | None:
    """What a docker command prints, None when it fails.

    Args:
        *args (str): the command's arguments.
    """
    found = subprocess.run(["docker", *args], capture_output=True, text=True)
    return found.stdout if found.returncode == 0 else None


def gateway_port(agent: str) -> int | None:
    """The host port of the env gateway agent-env gave the agent, None
    before its first turn.

    Args:
        agent (str): the agent's container.
    """
    url = docker("exec", agent, "cat", GATEWAY_FILE)
    return urlsplit(url.strip()).port if url else None


def publisher(port: int, listing: str) -> str | None:
    """The compose project whose container publishes ``port``.

    Args:
        port (int): the host port.
        listing (str): ``docker ps`` lines of project and ports.
    """
    for line in listing.splitlines():
        project, _, ports = line.partition("\t")
        if project and str(port) in PUBLISHED.findall(ports):
            return project
    return None


class DockerFailed(RuntimeError):
    """A docker command failed, so what it would have said is unknown."""


def checked(*args: str) -> str:
    """What a docker command prints.

    Args:
        *args (str): the command's arguments.

    Raises:
        DockerFailed: when it fails.
    """
    found = docker(*args)
    if found is None:
        raise DockerFailed(" ".join(args))
    return found


def vfs_network(project: str) -> str | None:
    """The network of ``project``'s vfs env, None when it has none.

    Args:
        project (str): the compose project.

    Raises:
        DockerFailed: when docker can't say.
    """
    containers = checked(
        "ps",
        "-q",
        "--filter",
        f"label=com.docker.compose.project={project}",
        "--filter",
        f"label=com.docker.compose.service={VFS_SERVICE}",
    ).split()
    if not containers:
        return None
    networks = networks_of(containers[0])
    return networks[0] if networks else None


def networks_of(container: str) -> list[str]:
    """The networks ``container`` is on.

    Args:
        container (str): the container.

    Raises:
        DockerFailed: when docker can't say.
    """
    return checked("inspect", "-f", NETWORKS, container).split()


def task_networks(listing: str) -> set[str]:
    """The network of every running task's vfs env.

    Args:
        listing (str): ``docker ps`` lines of project and ports.

    Raises:
        DockerFailed: when docker can't say for one of them.
    """
    projects = {line.partition("\t")[0] for line in listing.splitlines()}
    found = (vfs_network(project) for project in projects - {""})
    return {network for network in found if network}


def join(joined: dict[str, str]) -> list[str]:
    """Put each running agent on the network of the vfs env its own task
    deployed, the one whose gateway it was given, and off every other
    task's, as docker says it is on them, so a restart that lost the
    records still moves it; the agents moved are returned. A docker that
    fails leaves an agent unsettled, to try again.

    Args:
        joined (dict[str, str]): the network each agent is settled on,
            updated.
    """
    try:
        agents = checked(
            "ps", "-q", "--filter", f"label={AGENT_LABEL}"
        ).split()
        listing = checked("ps", "--format", LISTING)
    except DockerFailed as exc:
        logger.debug("no agents listed (%s)", exc)
        return []
    for gone in set(joined) - set(agents):
        del joined[gone]
    managed: set[str] | None = None
    moved = []
    for agent in agents:
        port = gateway_port(agent)
        project = publisher(port, listing) if port else None
        try:
            network = vfs_network(project) if project else None
            if network is None or joined.get(agent) == network:
                continue
            on = networks_of(agent)
            if managed is None:
                managed = task_networks(listing)
        except DockerFailed as exc:
            logger.debug("agent %s left unsettled (%s)", agent, exc)
            continue
        stale = [n for n in on if n != network and n in managed]
        if any(
            docker("network", "disconnect", n, agent) is None for n in stale
        ):
            continue
        if network in on:
            joined[agent] = network
        elif docker("network", "connect", network, agent) is not None:
            joined[agent] = network
            moved.append(agent)
    return moved


def main() -> None:
    """Keep every codex-mirage agent on its own task's vfs env network
    while the runs last: agent-env gives an agent no route to an env's
    containers."""
    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("--interval", type=float, default=POLL_SECONDS)
    args = parser.parse_args()
    joined: dict[str, str] = {}
    while True:
        for agent in join(joined):
            print(f"agent {agent} joined {joined[agent]}", flush=True)
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
