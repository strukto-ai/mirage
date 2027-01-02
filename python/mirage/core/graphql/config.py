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

from mirage.core.api.config import HTTPConfig


class GraphQLConfig(HTTPConfig):
    """A GraphQL API whose base_url is the full endpoint for every operation.

    Args:
        schema_sdl (str | None): the API's schema, read from its endpoint
            when absent.
        operations (tuple[str, ...] | None): the operations to keep, by
            command or by their own names; every one when absent.
    """

    schema_sdl: str | None = None
    operations: tuple[str, ...] | None = None
