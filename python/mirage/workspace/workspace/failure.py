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

import asyncio
import logging

from mirage.commands.errors import UsageError
from mirage.context.session_context import current_caller, missing_program
from mirage.errors.render import format_fs_error
from mirage.errors.types import CommandTimeoutError
from mirage.io import IOResult
from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.machine.errors import MachineUnreachableError
from mirage.policy import (
    Deny,
    Pending,
    decision_of,
    render_deny,
)
from mirage.policy.builtin.output_cap import LINE_NAME
from mirage.shell.bytes import encode_text
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    INTERRUPTED_STATUS,
    SIGPIPE_STATUS,
    TIMEOUT_STATUS,
)
from mirage.utils.abort import MirageAbortError
from mirage.workspace.workspace.utils import command_name

logger = logging.getLogger(__name__)


def line_refused(action: Deny | Pending, command: str) -> IOResult:
    """The line's result when ``pre_execute`` held it back, or
    ``post_execute`` what it wrote: a policy refused it, or it waits on
    the host.

    A deny is a policy outcome, not a mistake: it folds into the line's
    result through the outcome table admission renders with, never a
    raise. The denied party is the command, so the message carries its
    name like every per-command error, as the line spells it: which
    command ran last can tell what one of them read.

    Args:
        action (Deny | Pending): the stage's refusal, or the decisions'
            open question.
        command (str): the raw command line, for the diagnostic name.
    """
    name = command_name(command) or command
    err, code = render_deny(name, action)
    return IOResult(exit_code=code, stderr=err, decision=decision_of(action))


def failure_result(exc: BaseException, command: str) -> IOResult:
    """The line's result when execution raised.

    A failed line reports like a failed command in bash: a diagnostic
    on stderr naming the command, and an exit code. Nothing here
    escapes as an exception; the caller re-raises the few kinds that
    are the caller's problem (abort, drift, policy misconfiguration),
    whose result is the line's record. A line whose shell a signal
    stopped (``kill $$``) has the status the shell answers with.

    Args:
        exc (BaseException): the exception the line raised.
        command (str): the raw command line, for the diagnostic name.
    """
    if isinstance(exc, PipeClosed):
        return IOResult(exit_code=SIGPIPE_STATUS)
    if isinstance(exc, (MirageAbortError, asyncio.CancelledError)):
        shell = current_caller().process
        signal = shell.log_signal() if shell else None
        if shell and signal is not None and not shell.revoked:
            return IOResult(exit_code=128 + signal)
        return IOResult(
            exit_code=INTERRUPTED_STATUS, stderr=b"execute aborted\n"
        )
    if isinstance(exc, CommandTimeoutError):
        return IOResult(
            exit_code=TIMEOUT_STATUS, stderr=encode_text(str(exc) + "\n")
        )
    if isinstance(exc, UsageError):
        return IOResult(
            exit_code=exc.exit_code, stderr=encode_text(f"{exc}\n")
        )
    if isinstance(exc, MemoryExhausted):
        return IOResult(
            exit_code=1, stderr=encode_text(f"{LINE_NAME}: {exc}\n")
        )
    if isinstance(exc, MachineUnreachableError):
        # Nothing was sent: the lookup ahead of the run could not reach
        # its machine, so the program never ran, as a run that could not
        # connect says too.
        lead, _, _ = missing_program(command_name(command) or command)
        return IOResult(
            exit_code=CANNOT_EXECUTE_STATUS,
            stderr=encode_text(f"{lead}: {exc}\n"),
        )
    if isinstance(exc, OSError):
        name = command_name(command) or command
        return IOResult(exit_code=1, stderr=format_fs_error(name, exc))
    logger.debug(
        "workspace execution failed",
        exc_info=(type(exc), exc, exc.__traceback__),
    )
    return IOResult(exit_code=1, stderr=encode_text(f"{exc}\n"))
