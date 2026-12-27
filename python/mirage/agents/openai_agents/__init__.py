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

from typing import TYPE_CHECKING

from mirage.utils.loader import lazy_exports

if TYPE_CHECKING:
    from mirage.agents.openai_agents.capability import MirageCapability
    from mirage.agents.openai_agents.editor import MirageEditor
    from mirage.agents.openai_agents.runner import MirageRunner
    from mirage.agents.openai_agents.sandbox import (
        MirageSandboxClient,
        MirageSandboxSession,
    )
    from mirage.agents.openai_agents.shell import MirageShellExecutor
    from mirage.agents.openai_agents.tools import (
        code_mode,
        code_wait,
        deferred_tools,
    )
    from mirage.agents.prompt import MIRAGE_SYSTEM_PROMPT, build_system_prompt

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirage.agents.openai_agents.capability": ("MirageCapability",),
    "mirage.agents.openai_agents.editor": ("MirageEditor",),
    "mirage.agents.openai_agents.runner": ("MirageRunner",),
    "mirage.agents.openai_agents.sandbox": (
        "MirageSandboxClient",
        "MirageSandboxSession",
    ),
    "mirage.agents.openai_agents.shell": ("MirageShellExecutor",),
    "mirage.agents.openai_agents.tools": (
        "code_mode",
        "code_wait",
        "deferred_tools",
    ),
    "mirage.agents.prompt": ("MIRAGE_SYSTEM_PROMPT", "build_system_prompt"),
}

__all__ = [
    "MirageCapability",
    "MirageEditor",
    "MirageRunner",
    "MirageSandboxClient",
    "MirageSandboxSession",
    "MirageShellExecutor",
    "code_mode",
    "code_wait",
    "deferred_tools",
    "MIRAGE_SYSTEM_PROMPT",
    "build_system_prompt",
]

__getattr__ = lazy_exports(__name__, _EXPORTS)
