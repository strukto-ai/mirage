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

from abc import ABC, abstractmethod
from collections.abc import Mapping

from mirage.machine.types import MachinePipe


class PipeTransportMixin(ABC):
    """A machine that holds a command's stdin and stdout open, byte for
    byte: what a ``mount_type`` serves the workspace through, and what
    an MCP server's command speaks over."""

    @abstractmethod
    async def open_pipe(
        self,
        command: str,
        env: Mapping[str, str] | None = None,
        cwd: str | None = None,
    ) -> MachinePipe:
        """Start a command in the machine with its stdin and stdout held
        open, its environment and working directory set as the machine's
        exec sets a run's.

        Args:
            command (str): the shell command.
            env (Mapping[str, str] | None): the merged environment; None
                for none.
            cwd (str | None): the working directory, passed through
                verbatim; None starts it where the machine starts a
                command, as a ``mount_type``'s helper is.
        """
