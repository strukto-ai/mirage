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

from mirage.workspace.snapshot.keys import ToolKey

# What a saved tool is rebuilt from, each with the shape a snapshot saves
# it in; an entry with none names a CLI.
TOOL_SOURCES: dict[ToolKey, type] = {
    ToolKey.MCP: dict,
    ToolKey.GRAPHQL: dict,
    ToolKey.OPENAPI: dict,
    ToolKey.FUNCTIONS: str,
    ToolKey.PROGRAM: str,
    ToolKey.SCRIPT: dict,
}

FORMAT_VERSION = 12

# How long a capture (a snapshot, a copy, a clone) waits for the lines
# already running to end before it answers EBUSY.
QUIESCE_SECONDS = 30.0

BLOB_REF_KEY = "__file"
