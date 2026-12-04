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

from mirage.core.gslides.scope import detect_scope
from tests.fixtures.google_editor import ScopeChecks

CHECKS = ScopeChecks(detect_scope, ".gslide.json")


def test_root():
    CHECKS.root()


def test_corpus_dirs():
    CHECKS.corpus_dirs()


def test_file_splits_label_and_id():
    CHECKS.file_splits_label_and_id()


def test_shared_file_matches_too():
    CHECKS.shared_file_matches_too()


def test_invalid_shapes():
    CHECKS.invalid_shapes()
