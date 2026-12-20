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


class OpenAPISpecError(ValueError):
    """The spec could not be read or made into a CLI."""


class OpenAPIHTTPError(Exception):
    """The service answered a call with an error status or a redirect;
    an empty body reads ``HTTP <status>`` alone.

    Args:
        status (int): the HTTP status.
        body (str): the answer's body.
    """

    def __init__(self, status: int, body: str) -> None:
        super().__init__(
            f"HTTP {status}: {body}" if body else f"HTTP {status}"
        )
        self.status = status
        self.body = body


class OpenAPIRequestError(Exception):
    """A structured operation failed. Its message is safe for the caller."""
