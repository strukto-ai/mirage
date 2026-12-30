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

import json


class Refused(ValueError):
    """A mock refused a request; the message is its answer.

    Args:
        status (int): the HTTP status it answered with.
        text (str): its answer.
    """

    def __init__(self, status: int, text: str) -> None:
        super().__init__(text)
        self.status = status


class ToolRefusal(ValueError):
    """What a tool refuses a call with; the message is the refusal as the
    benchmark's server answers it."""


class UnknownIdentity(ToolRefusal):
    """A call made as someone with no account at a Google service, in the
    words of the benchmark's servers.

    Args:
        address (str): who the call is made as.
        service (str): the service.
    """

    def __init__(self, address: str, service: str) -> None:
        said = f"{address!r} is not a user of {service}"
        error = {"code": 403, "message": said}
        super().__init__(
            json.dumps({"reason": "unknown_identity", "error": error})
        )


class QuickBooksError(ValueError):
    """What a QuickBooks tool answers in place of a result, after its own
    words: by default QuickBooks' refusal, of which Intuit's server passes
    on the status alone."""

    def __init__(
        self, said: str = "Error: Request failed with status code 400"
    ) -> None:
        super().__init__(said)
