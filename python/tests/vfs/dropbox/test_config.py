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

from mirage.vfs.dropbox.config import DropboxConfig


def test_an_access_token_needs_no_app_credentials():
    assert DropboxConfig(access_token="tok").refresh_token is None


def test_a_refresh_login_needs_the_app_key_and_secret():
    with pytest.raises(ValidationError, match="access_token"):
        DropboxConfig(client_id="c", refresh_token="r")
