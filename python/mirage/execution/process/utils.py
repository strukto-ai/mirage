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


def names_machine(shown: str, name: str | None = None) -> bool:
    """Whether ``-m`` picks a machine: ``name`` as ``ps`` shows it, or
    without the provider.

    Args:
        shown (str): the machine as ``ps`` shows it.
        name (str | None): the option's value, None for no ``-m``.
    """
    return name is None or name in (shown, shown.rpartition(":")[2])
