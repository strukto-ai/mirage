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

import pytest
from pydantic import ValidationError

from mirage.vfs.langfuse.config import LangfuseConfig


def test_keys_are_kept():
    config = LangfuseConfig(public_key="pk", secret_key="sk")
    assert config.public_key == "pk"
    assert config.default_trace_limit == 100
    assert config.secret_key.get_secret_value() == "sk"


def test_fractional_trace_limit_is_refused():
    with pytest.raises(ValidationError, match="default_trace_limit"):
        LangfuseConfig(
            public_key="pk", secret_key="sk", default_trace_limit=1.5
        )


@pytest.mark.parametrize("field", ["public_key", "secret_key"])
@pytest.mark.parametrize("key", ["", "  "])
def test_empty_key_is_refused(field, key):
    keys = {"public_key": "pk", "secret_key": "sk", field: key}
    with pytest.raises(ValidationError, match=f"{field} cannot be empty"):
        LangfuseConfig(**keys)
