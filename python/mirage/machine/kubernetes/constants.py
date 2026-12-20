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

import json
import re

KUBECTL_HINT = "the kubernetes machine needs `kubectl` on PATH"

# The flag kubectl reads its kubeconfig's path from.
KUBECONFIG_FLAG = "--kubeconfig="

# `kubectl get pod` reports status.phase: Pending, Running, Succeeded,
# Failed or Unknown. Only "Running" takes a line.
RUNNING_PHASE = "Running"

# What kubectl prints on its own stderr, then the status and a newline,
# when the program in the pod exits nonzero.
EXIT_PREFIX = b"command terminated with exit code "

# What can follow EXIT_PREFIX while the report arrives: kubectl reads the
# status as one byte, so at most three digits, then the newline.
EXIT_STATUS = re.compile(rb"[0-9]{0,3}|[0-9]{1,3}\n")


def own_stdin(command: str) -> str:
    """``command`` with a stdin of its own, for a helper that sees the
    exec's stdin end at once when it reads it directly, as sshfs does.
    ``cat`` feeds it through a pipe, found on the default PATH, so a
    PATH the command's variables set does not lose it. The shell ends
    with the command, so the exec does too; ``cat`` would otherwise hold
    it open until the client closes its input.

    Args:
        command (str): the shell command.
    """
    return f'command -p cat 2>/dev/null | {{ ({command}); kill "$$"; }}'


def empty_stdin(command: str) -> str:
    """``command`` reading an empty pipe made in the pod, for an exec that
    takes no stdin because it has no input to send: the program reads a
    pipe, as it would anywhere else, whose end comes from the pod rather
    than from a close kubectl forwards as the exec starts.

    Args:
        command (str): the shell command.
    """
    return f": | {{\n{command}\n}}"


def kubeconfig(server: str, token: str, authority: str | None) -> bytes:
    """A kubeconfig signing in to ``server`` with ``token`` alone.

    Args:
        server (str): the API server's URL.
        token (str): the bearer token.
        authority (str | None): the base64 certificate authority; None
            trusts the system's roots.
    """
    cluster = {"server": server}
    if authority is not None:
        cluster["certificate-authority-data"] = authority
    return json.dumps(
        {
            "apiVersion": "v1",
            "kind": "Config",
            "clusters": [{"name": "mirage", "cluster": cluster}],
            "users": [{"name": "mirage", "user": {"token": token}}],
            "contexts": [
                {
                    "name": "mirage",
                    "context": {"cluster": "mirage", "user": "mirage"},
                }
            ],
            "current-context": "mirage",
        }
    ).encode()
