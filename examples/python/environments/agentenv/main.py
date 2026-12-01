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
import os

import httpx
from constants import DAEMON
from vfs_environment import VFSEnvironment


def parse_env(value: str) -> tuple[str, str]:
    """``NAME=URL`` as ``(name, url)``.

    Args:
        value (str): an env's name and its gateway's MCP endpoint.
    """
    name, sep, url = value.partition("=")
    if not sep or not name or not url:
        raise argparse.ArgumentTypeError(f"{value!r} is not NAME=URL")
    return name, url


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Serve agent-env MCP envs as a Mirage workspace."
    )
    parser.add_argument("envs", nargs="+", type=parse_env, metavar="NAME=URL")
    parser.add_argument("--daemon", default=DAEMON)
    args = parser.parse_args()
    token = os.environ.get("MIRAGE_AUTH_TOKEN")
    env = VFSEnvironment(dict(args.envs), args.daemon, token)
    try:
        env.serve()
    finally:
        for workspace_id in env.workspaces.held.values():
            httpx.delete(
                f"{args.daemon}/v1/workspaces/{workspace_id}",
                headers=env.daemon.headers,
            )


if __name__ == "__main__":
    main()
