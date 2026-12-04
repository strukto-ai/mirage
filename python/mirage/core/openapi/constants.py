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
# Operations one spec may select.
MAX_OPERATIONS = 1024
# Schema nodes one operation's params and body may expand to.
MAX_SCHEMA_NODES = 100_000
# Schema nodes all selected operations together may expand to.
MAX_SPEC_NODES = 1_000_000
# Characters of a string that count as one more schema node.
NODE_CHARS = 64
# How deep an operation's schemas may nest, counting each $ref hop.
MAX_SCHEMA_DEPTH = 256
# Schema keys whose values are instance data, never references.
LITERAL_KEYS = frozenset({"example", "examples", "default", "const", "enum"})
# Schema keys whose values map names to schemas, any name allowed.
MAP_KEYS = frozenset(
    {
        "properties",
        "patternProperties",
        "dependentSchemas",
        "$defs",
        "definitions",
    }
)
# Bytes one reply may carry.
MAX_REPLY = 16 * 1024 * 1024
# The methods an OpenAPI path item may hold, in the order it lists them.
METHODS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
# Header params OpenAPI says are ignored; the client sets them itself.
RESERVED_HEADERS = frozenset({"accept", "content-type", "authorization"})
# The parameter styles the CLI writes, by where the parameter goes.
STYLES = {
    "path": frozenset({"simple"}),
    "query": frozenset(
        {"form", "spaceDelimited", "pipeDelimited", "deepObject"}
    ),
    "header": frozenset({"simple"}),
}
# The body media types the CLI sends, and how.
JSON_MEDIA = "application/json"
FORM_MEDIA = "application/x-www-form-urlencoded"
