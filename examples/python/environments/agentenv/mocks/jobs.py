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
import uuid
from abc import abstractmethod
from typing import Any

from mocks.errors import ToolRefusal

Row = dict[str, Any]


class Jobs:
    """The answers a service's submit tools keep until they are asked
    for, each for its caller alone."""

    jobs: dict[str, tuple[str, Row]]

    @abstractmethod
    def user(self) -> str:
        """Who a call is made as."""

    def job(self, answer: Row) -> Row:
        """Keep an answer for whoever asks for it by its job.

        Args:
            answer (Row): the answer.
        """
        named = uuid.uuid4().hex
        self.jobs[named] = (self.user(), answer)
        return {"job_id": named, "status": "pending"}

    def answer_of(self, job_id: str) -> Row:
        """The answer a job of the caller's holds.

        Args:
            job_id (str): the job.
        """
        owner, answer = self.jobs.get(job_id, ("", {}))
        if not owner or owner != self.user():
            said = {"error": "job_not_found", "message": f"No job '{job_id}'"}
            raise ToolRefusal(json.dumps(said))
        return answer
