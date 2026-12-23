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

import logging

from mirage.core.api.errors import error_body


def test_error_body_reads_a_json_object_and_nothing_else(caplog):
    assert error_body('{"error": "gone"}') == {"error": "gone"}
    assert error_body("[1]") == {}
    with caplog.at_level(logging.DEBUG, logger="mirage.core.api.errors"):
        assert error_body("<html>s3cret</html>") == {}
        assert error_body("[" * 100_000) == {}
    assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
        (logging.DEBUG, "an error body is not JSON")
    ] * 2
