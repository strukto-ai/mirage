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

from mirage.core.hierarchy.fs.stat import make_stat
from mirage.core.mongodb.fs.readdir import EXTRAS, database_guard, entity_guard
from mirage.core.mongodb.scope import detect_scope

stat = make_stat(
    detect_scope,
    guards={
        "database": database_guard,
        "kind_dir": database_guard,
        "database_json": database_guard,
        "schema_json": entity_guard,
        "entity": entity_guard,
        "documents": entity_guard,
    },
    extras=EXTRAS,
)
