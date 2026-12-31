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

from mirage.cache.staged.stage import Stage
from mirage.context import Caller, current_caller
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


def staged_workspace() -> tuple[Workspace, RAMVFS]:
    ram = RAMVFS()
    return (
        Workspace({"/data": ram}, mode=MountMode.WRITE, write="staged"),
        ram,
    )


def unit_of(ws: Workspace) -> tuple[Stage, Caller]:
    stage = ws._registry.open_stage()
    assert stage is not None
    return stage, current_caller().changed({"stage": stage})
