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

from pydantic import SecretBytes, SecretStr

from mirage.secrets.schema import reveal_secret


def test_reveal_secret_only_unwraps_secret_fields() -> None:
    assert reveal_secret(SecretStr("value")) == "value"
    assert reveal_secret(SecretBytes(b"value")) == b"value"
    assert reveal_secret(None) is None
    assert reveal_secret("public") == "public"
