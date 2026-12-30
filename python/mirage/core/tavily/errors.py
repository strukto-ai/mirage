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

from mirage.core.api.errors import ApiError
from mirage.types import JsonValue


class TavilyAPIError(ApiError):
    """A call the Tavily API refused.

    Args:
        message (str): the message the API's body carries.
        status (int): the HTTP status.
    """


class TavilyKeylessLimit(TavilyAPIError):
    """The keyless fair-use cap, with the envelope the API sends for it.

    Args:
        message (str): the envelope's message, or its code.
        status (int): the HTTP status.
        error (dict[str, JsonValue]): the envelope's ``error`` object.
    """

    def __init__(
        self, message: str, status: int, error: dict[str, JsonValue]
    ) -> None:
        super().__init__(message, status)
        self.error = error


class TavilyUnanswered(Exception):
    """A call Tavily never answered: it timed out or did not connect.

    Args:
        message (str): the SDK's wording for what happened.
    """
