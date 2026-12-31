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
import math
from typing import Any


def _refused(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


def _finite_number(number: str) -> float:
    value = float(number)
    if not math.isfinite(value):
        raise ValueError(f"{number} is not a finite number")
    return value


def strict_json(text: str, finite: bool = False) -> Any:
    """Decode JSON as ``JSON.parse`` does: NaN and Infinity, which are
    Python's words and not JSON's, are refused.

    Args:
        text (str): the JSON text.
        finite (bool): refuse a number too large for a double as well, which
            would read as infinity and could not be written back out.

    Raises:
        ValueError: the text is not JSON.
    """
    return json.loads(
        text,
        parse_constant=_refused,
        parse_float=_finite_number if finite else None,
    )
