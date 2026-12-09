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

import math
from dataclasses import dataclass

from mirage.machine.config import MachineConfig, require_id


@dataclass(frozen=True, slots=True, kw_only=True)
class FlooConfig(MachineConfig):
    """How to reach a Floo sandbox: yours, by its id, or one Mirage
    starts on an app.

    Args:
        sandbox_id (str | None): id of a sandbox you created (the
            floo-sandbox SDK or the Floo console), with workspace files
            visible at matching paths when commands need them. None:
            Mirage starts one on ``app`` at the first run that needs it.
        app (str | None): the Floo app Mirage starts a sandbox on when
            no ``sandbox_id`` is given, created if missing; None is
            ``mirage``.
        timeout (float | None): seconds a sandbox Mirage starts may
            run before Floo ends it; None takes the SDK's own default.
            A sandbox you brought keeps its own timeout.
        api_key (str | None): Floo credential; None reads FLOO_KEY.
            The floo-sandbox SDK reads FLOO_API_KEY itself, so the
            handle bridges this key to that name for its calls.
    """

    sandbox_id: str | None = None
    app: str | None = None
    timeout: float | None = None
    api_key: str | None = None

    def __post_init__(self) -> None:
        if self.sandbox_id is not None:
            require_id("floo", "sandbox_id", self.sandbox_id)
        if self.app is not None:
            require_id("floo", "app", self.app)
        timeout = self.timeout
        if timeout is not None and (
            isinstance(timeout, bool)
            or not isinstance(timeout, int | float)
            or not math.isfinite(timeout)
            or timeout <= 0
        ):
            raise ValueError(
                "floo: timeout must be a number of seconds above 0, "
                f"got {timeout!r}"
            )
