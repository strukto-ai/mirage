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

import re

from graphql.language import (
    FieldNode,
    OperationDefinitionNode,
    parse,
    print_ast,
)


def selection_text(text: str) -> str:
    """The fields a caller asks for as one GraphQL selection.

    Args:
        text (str): the fields, the selection's outer braces given or not.

    Raises:
        GraphQLError: the text is not GraphQL.
        ValueError: it closes the selection to ask for more than its fields.
    """
    braced = re.fullmatch(r"\s*\{(.*)\}\s*", text, re.DOTALL)
    fields = braced[1] if braced else text
    first, *others = parse(
        f"{{ of {{\n{fields}\n}} }}", no_location=True
    ).definitions
    asked = (
        first.selection_set.selections
        if isinstance(first, OperationDefinitionNode) and not others
        else ()
    )
    if (
        len(asked) != 1
        or not isinstance(asked[0], FieldNode)
        or asked[0].selection_set is None
    ):
        raise ValueError("not one list of fields")
    return print_ast(asked[0].selection_set)
