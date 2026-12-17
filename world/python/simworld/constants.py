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

import re

HOME_ENV = "SIMWORLD_HOME"
NODE_ENV = "SIMWORLD_NODE"
RUN_TOKEN_ENV = "SIMWORLD_RUN_TOKEN_PATTERN"
STOP_WITH_STDIN_ENV = "SIMWORLD_STOP_WITH_STDIN"
RUN_TOKENS = "^run:(?<run>[^:]+):(?<tenant>[^:]+)$"
ANNOUNCE_RE = re.compile(r"^([A-Z0-9_]+_URL)=(\S+)$")
START_SECONDS = 20
STOP_SECONDS = 5
SETUP_HEADER = "X-Simworld-Setup"
TENANT_HEADER = "X-Simworld-Tenant"
TENANT_QUERY = "_tenant"
TENANT_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")
