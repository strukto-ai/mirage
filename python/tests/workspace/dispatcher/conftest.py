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

from mirage.context import reset_caller, set_current_session
from mirage.types import HiddenPaths, Visibility
from mirage.workspace.session import SessionState


@pytest.fixture
def secret_hidden():
    """Bind a session that hides one directory under the searched one."""
    session = SessionState(
        session_id="agent",
        visibility=Visibility(paths=HiddenPaths(paths=("/ram/d/secret",))),
    )
    token = set_current_session(session)
    yield session
    reset_caller(token)


@pytest.fixture
def scoped_session():
    """Bind a session whose profile hides the parent mount's own content,
    leaving the mount nested below it reachable."""
    session = SessionState(
        session_id="agent",
        visibility=Visibility(
            paths=HiddenPaths(
                paths=("/data/locked/other", "/data/locked/f.txt")
            )
        ),
    )
    token = set_current_session(session)
    yield session
    reset_caller(token)
