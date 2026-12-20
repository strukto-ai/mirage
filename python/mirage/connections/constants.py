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


from mirage.connections.types import ConnectionProvider

CONNECTION_PROVIDERS = {
    "airtable": ConnectionProvider(
        "token", "airtable", mount=("base_ids",), tool=("base_ids",)
    ),
    "discord": ConnectionProvider(
        "token", "discord", mount=("start_time", "end_time")
    ),
    "github": ConnectionProvider(
        "token", "gh", mount=("owner", "repo", "ref"), tool=("repo", "branch")
    ),
    "graphql": ConnectionProvider(
        "token", endpoints=("base_url",), tool=("schema_sdl",)
    ),
    "linear": ConnectionProvider(
        "api_key", "linear", mount=("team_ids",), tool=("team_ids",)
    ),
    "mcp": ConnectionProvider("token", endpoints=("url",), mount=("view",)),
    "notion": ConnectionProvider("api_key", "ntn", mount=()),
    "openapi": ConnectionProvider(
        "token",
        endpoints=("spec", "base_url"),
        tool=("tags", "operations", "unsupported"),
    ),
    "slack": ConnectionProvider(
        "token", "slack", mount=("start_time", "end_time")
    ),
}
CONNECTION_SECRETS = frozenset(
    {"app.private_key", *(p.credential for p in CONNECTION_PROVIDERS.values())}
)
