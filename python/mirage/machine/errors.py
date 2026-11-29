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


class MachineUnreachableError(ConnectionError):
    """Connecting to a machine failed, so nothing was sent to it: a run,
    or the lookup ahead of one, never reached it, and no program ran.

    Args:
        machine (str): the machine, as ``provider:name``.
        cause (Exception): why connecting failed.
    """

    def __init__(self, machine: str, cause: Exception) -> None:
        super().__init__(
            f"could not reach {machine}, so it did not run: {cause}"
        )
        self.machine = machine
        self.cause = cause


class ConnectionLostError(ConnectionError):
    """The connection to a machine went while a run was on it, and how
    its program ended went with it; what the run wrote before reached its
    sinks already."""
