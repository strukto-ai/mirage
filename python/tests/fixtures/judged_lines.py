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

import dataclasses

from mirage import Workspace
from mirage.context.session_context import (
    reset_caller,
    set_decision_sink,
    set_explaining,
)
from mirage.policy import CommandExplanation, ShellNode
from mirage.policy.match import Outcome
from mirage.policy.types import DryRun, Scope
from mirage.runtime.base import Runtime
from mirage.runtime.mixin import LineExecutorMixin
from mirage.runtime.table import whole_line_runtime
from mirage.runtime.types import RunResult
from mirage.shell.parse import parse
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace.node.explain import explain_line
from mirage.workspace.node.judgment import Judgment, JudgmentMode

PROFILE = {
    "commands": {
        "*": "deny",
        "ls": "allow",
        "cat": [
            "allow",
            {
                "decision": "ask",
                "reason": "secrets need sign-off",
                "paths": [
                    "/data/secret.txt",
                    "/data/secret file",
                    "/data/secr\u00e9t",
                ],
            },
        ],
        "git": {
            "*": "allow",
            "operands": {
                "push": {"decision": "ask", "reason": "pushes need sign-off"}
            },
        },
        "rm": [
            "allow",
            {
                "decision": "deny",
                "reason": "production data is protected",
                "paths": ["/data/prod/*"],
            },
        ],
        "mkdir": "allow",
        "cd": "allow",
        "echo": "allow",
        "sleep": "allow",
        "wait": "allow",
        "eval": "allow",
        "command": "allow",
        "xargs": "allow",
        "touch": "allow",
        "printf": "allow",
        "mapfile": "allow",
        "alias": "allow",
        "shopt": "allow",
    },
}


def answering(asked: list[str], outcome: Outcome, scope: Scope = Scope.ONCE):
    """A host answering every question the same way, counting what it
    was asked.

    Args:
        asked (list[str]): where each question's id is appended.
        outcome (Outcome): the answer given.
        scope (Scope): how far it reaches.
    """

    async def host(record):
        asked.append(record.id)
        return dataclasses.replace(record, outcome=outcome, scope=scope)

    return host


async def judged(
    ws: Workspace, line: str, session_id: str = ""
) -> list[Judgment]:
    """A line's per-command judgments, read as ``Workspace.explain``
    reads them.

    Args:
        ws (Workspace): the workspace to judge the line in.
        line (str): the line to judge.
        session_id (str): whose profile to judge it under; the default
            session when empty.
    """
    await ws.ensure_sessions_loaded()
    session = ws.get_session(session_id or ws.default_session_id)
    sink_token = set_decision_sink(lambda decision: None)
    token = set_explaining(DryRun.DECIDING)
    try:
        judged = await explain_line(
            parse(line),
            session,
            ws._registry,
            ws._namespace,
            JudgmentMode.EXPLAIN_WHOLE_LINE
            if whole_line_runtime(ws._registry.runtime_bindings) is not None
            else JudgmentMode.EXPLAIN,
        )
    finally:
        reset_caller(token)
        reset_caller(sink_token)
    return [one.judgment for one in judged]


SEALED_PROD = {
    "decision": "deny",
    "reason": "sealed until review",
    "paths": ["/data/prod/*"],
}


SEALED = {
    "commands": {
        "*": "deny",
        **{
            name: ["allow", SEALED_PROD]
            for name in ("ls", "cat", "rm", "mkdir", "echo")
        },
    },
}


class LineBox(Runtime, LineExecutorMixin):
    name = "sandbox"
    reach = "workspace"
    captures = ("@line",)

    def __init__(self) -> None:
        self.lines: list[str] = []

    async def run_line(
        self, engine, paths, texts, ctx, output, errors
    ) -> RunResult:
        line = ctx.flags["c"]
        self.lines.append(line)
        await output(b"box:" + line.encode())
        return RunResult(exit_code=0)


def commands(node: ShellNode) -> list[CommandExplanation]:
    """Every command an explained tree holds, nested scopes included.

    Args:
        node (ShellNode): the tree's root.
    """
    out: list[CommandExplanation] = []
    for child in node.children:
        if isinstance(child, CommandExplanation):
            out.append(child)
            for scope in child.children:
                out.extend(commands(scope))
        else:
            out.extend(commands(child))
    return out


async def inline_workspace(on_ask, profile=PROFILE) -> Workspace:
    """The same world as the ``ws`` fixture, with a host that answers an
    ask inline.

    Args:
        on_ask (AskHandler): the host.
        profile (dict): the document session ``s`` runs under.
    """
    workspace = Workspace(
        {"/data/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"r": profile},
        on_ask=on_ask,
    )
    await workspace.shell("mkdir -p /data/prod")
    await workspace.vfs.write("/data/prod/x.txt", b"x\n")
    await workspace.vfs.write("/data/a.txt", b"a\n")
    await workspace.vfs.write("/data/secret.txt", b"s\n")
    workspace.create_session("s", profile="r")
    return workspace
