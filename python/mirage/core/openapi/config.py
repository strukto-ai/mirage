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

from typing import Literal

from mirage.core.api.config import HTTPConfig


class OpenAPIConfig(HTTPConfig):
    """Where an API's spec is, where its requests go and how they
    authenticate.

    Args:
        spec (str): the spec's http(s) URL, or in YAML a path to it.
        base_url (str): every request goes here plus the operation's
            path; the spec's ``servers`` are never used.
        tags (list[str] | None): select the operations with any of these
            tags.
        operations (list[str] | None): select these operations, by
            operationId or command name.
        headers (dict[str, SecretStr] | None): headers every call and the
            spec fetch carry, such as a User-Agent; auth wins over one of
            the same name.
        auth (HTTPAuth | None): how requests authenticate; none for a
            public API.
        oauth (OAuthConfig | None): OAuth 2 credentials traded for the
            bearer token every request carries; exclusive with ``auth``.
        unsupported (Literal["skip", "refuse"]): what a selected
            operation that cannot become a command does: ``skip`` leaves
            it out, ``refuse`` refuses the whole spec.
    """

    spec: str
    tags: list[str] | None = None
    operations: list[str] | None = None
    unsupported: Literal["skip", "refuse"] = "skip"
