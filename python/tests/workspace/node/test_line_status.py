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

import pytest

from mirage import Workspace
from mirage.policy.match import Outcome
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS

SUMMARY_SECRET = "/data/secret.txt"


SUMMARY_CLOSED = {"*": "deny", "ls": "allow"}


SUMMARY_SEALED = {
    "*": [
        "allow",
        {"decision": "deny", "reason": "sealed", "paths": [SUMMARY_SECRET]},
    ]
}


SUMMARY_NOD = {
    "*": [
        "allow",
        {"decision": "ask", "reason": "nod", "paths": [SUMMARY_SECRET]},
    ]
}


SUMMARIES = [
    (SUMMARY_CLOSED, "ls /data", Outcome.ALLOW, ""),
    (SUMMARY_CLOSED, "f() { ls /data; }; f", Outcome.ALLOW, ""),
    (
        SUMMARY_CLOSED,
        "sort /data/x; sort() { ls /data; }",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "(sort() { ls /data; }); sort /data/x",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "! ls /data && sort() { ls /data; }; sort /data/x",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "outer() { inner; }; inner() { ls /data; }; outer",
        Outcome.ALLOW,
        "",
    ),
    (
        SUMMARY_CLOSED,
        "x=$(sort() { ls /data; }); sort /data/x",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "sort() { ls /data; }; x=$(sort /data/x)",
        Outcome.ALLOW,
        "",
    ),
    (
        SUMMARY_CLOSED,
        "sort /data/x; ls /data &",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "case x in a|x) sort /data/x;; *) ls /data;; esac",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "case y in x) sort /data/x;; esac",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (SUMMARY_CLOSED, "sort /data/x", Outcome.DENY, "sort is not allowed"),
    (
        SUMMARY_CLOSED,
        "ls /data; sort /data/x",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "sort /data/x; ls /data",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (SUMMARY_CLOSED, "ls /data | sort", Outcome.DENY, "sort is not allowed"),
    (
        SUMMARY_CLOSED,
        "sort /data/x && ls /data",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "sort /data/x || ls /data",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (
        SUMMARY_CLOSED,
        "if ls /data; then sort /data/x; fi",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (SUMMARY_SEALED, "{ cat; } < /data/secret.txt", Outcome.DENY, "sealed"),
    (SUMMARY_SEALED, "> /data/secret.txt", Outcome.DENY, "sealed"),
    (SUMMARY_SEALED, "(cat) < /data/secret.txt", Outcome.DENY, "sealed"),
    (
        SUMMARY_SEALED,
        "while read l; do :; done < /data/secret.txt",
        Outcome.DENY,
        "sealed",
    ),
    (
        SUMMARY_SEALED,
        "if true; then cat; fi < /data/secret.txt",
        Outcome.DENY,
        "sealed",
    ),
    (SUMMARY_SEALED, "> /data/secret.txt; ls /data", Outcome.DENY, "sealed"),
    (SUMMARY_SEALED, "ls /data && > /data/secret.txt", Outcome.DENY, "sealed"),
    (SUMMARY_SEALED, "ls /data\n> /data/secret.txt", Outcome.DENY, "sealed"),
    (
        SUMMARY_SEALED,
        "{ cat; } < /data/secret.txt; > /data/secret.txt",
        Outcome.DENY,
        "sealed",
    ),
    (
        SUMMARY_CLOSED,
        "! sort /data/x | ls /data",
        Outcome.DENY,
        "sort is not allowed",
    ),
    (SUMMARY_SEALED, "cd /data && > secret.txt", Outcome.DENY, "sealed"),
    (
        SUMMARY_SEALED,
        "cd /data && { cat; } < secret.txt",
        Outcome.DENY,
        "sealed",
    ),
    (
        SUMMARY_SEALED,
        "cd /data/d; (cat) < ../secret.txt",
        Outcome.DENY,
        "sealed",
    ),
    (SUMMARY_SEALED, "exec 3< /data/secret.txt", Outcome.DENY, "sealed"),
    (SUMMARY_NOD, "{ cat; } < /data/secret.txt", Outcome.ASK, "nod"),
    (SUMMARY_NOD, "{ cat; } < /data/secret.txt; ls /data", Outcome.ASK, "nod"),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("commands", "line", "outcome", "reason"), SUMMARIES)
async def test_the_summary_is_the_strictest_part_at_the_runs_exit(
    commands, line, outcome, reason
):
    # A command refused where it stands and a redirect no command owns
    # both fail while the rest of the line runs: the summary names the
    # strictest of them and exits as the run does, a `;` list with its
    # last command's status.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "mkdir -p /data/d && printf 'b\\na\\n' > /data/x"
            " && printf 's\\n' > /data/secret.txt"
        )
        ws.create_session("s", profile={"commands": commands})
        said = await ws.explain(line, "s")
        assert not ws.decisions.pending()
        ran = await ws.shell(line, session_id="s")
        assert (said.outcome, said.reason) == (outcome, reason)
        assert (said.exit_code, said.stderr) == (
            ran.exit_code,
            await ran.stderr_str(),
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "outer() { sort /data/x; }; outer; sort() { ls /data; }",
        "(sort() { ls /data; }); outer() { sort /data/x; }; outer",
        "outer() { inner /data/x; }; outer; inner() { ls /data; }",
        "outer() { sort /data/x; }; outer; sort() { ls /data; }; outer",
        "outer() { inner /data/x; }; outer; inner() { ls /data; }; outer",
        "(sort() { ls /data; }); ls $(sort /data/x)",
    ],
)
async def test_a_function_body_sees_the_functions_defined_when_it_runs(line):
    # The function a body or a substitution names is not in scope where
    # it runs (defined later, in a subshell, or only after an earlier
    # call), so that name is the tool the closed root refuses, as the run
    # says.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("printf 'b\\na\\n' > /data/x")
        ws.create_session("s", profile={"commands": SUMMARY_CLOSED})
        said = await ws.explain(line, "s")
        ran = await ws.shell(line, session_id="s")
        assert ran.decision is not None
        assert (said.outcome, said.reason) == (
            Outcome.DENY,
            ran.decision.reason,
        )
    finally:
        await ws.close()
