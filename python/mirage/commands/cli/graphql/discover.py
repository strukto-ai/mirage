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

import logging
from collections.abc import Mapping
from typing import Any

from graphql.type import GraphQLSchema
from graphql.utilities import get_introspection_query

from mirage.core.api.constants import HTTP_URL
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError, GraphQLSpecError
from mirage.core.graphql.schema import (
    schema_from_introspection,
    schema_from_sdl,
)
from mirage.core.graphql.spec import build_source, generate_source
from mirage.core.graphql.types import GraphQLSource

logger = logging.getLogger(__name__)


async def _introspected(config: GraphQLConfig) -> GraphQLSchema:
    """The schema an endpoint describes itself with.

    Args:
        config (GraphQLConfig): the endpoint and credentials.

    Raises:
        GraphQLRequestError: it does not.
    """
    async with GraphQLClient(config) as client:
        answer = await client.query(
            get_introspection_query(), "IntrospectionQuery", {}
        )
    if answer.errors is not None:
        raise GraphQLRequestError(answer.errors)
    return schema_from_introspection(answer.data)


async def discover_source(
    config: GraphQLConfig | Mapping[str, Any], source: str
) -> GraphQLSource:
    """The operations of a GraphQL tool: those of its document, or, when
    ``source`` is the endpoint's URL, one for each query and mutation the API
    has.

    The schema that types them is ``config.schema_sdl``, else what the
    endpoint answers to introspection. A document an endpoint does not
    describe keeps its operations, untyped.

    Args:
        config (GraphQLConfig | Mapping[str, Any]): the endpoint, its
            credentials, and the operations to keep.
        source (str): the document, or the endpoint's URL.

    Raises:
        ValidationError: the config is not a GraphQLConfig.
        GraphQLSpecError: the document cannot be read or does not match
            ``schema_sdl``, or the endpoint's schema cannot be read.
    """
    validated = GraphQLConfig.model_validate(config)
    url = source.strip() if HTTP_URL.fullmatch(source.strip()) else None
    selected = validated.operations
    if validated.schema_sdl is not None:
        schema = schema_from_sdl(validated.schema_sdl)
        if url is not None:
            return generate_source(url, schema, selected)
        return build_source(source, schema, selected)
    try:
        schema = await _introspected(validated)
    except (GraphQLRequestError, GraphQLSpecError) as error:
        if url is not None:
            raise GraphQLSpecError(
                f"cannot read the schema: {error}"
            ) from None
        logger.debug("the endpoint does not describe its schema: %s", error)
        return build_source(source, None, selected)
    if url is not None:
        return generate_source(url, schema, selected)
    try:
        return build_source(source, schema, selected)
    except GraphQLSpecError as error:
        logger.debug(
            "reading the document without the endpoint's schema: %s", error
        )
        return build_source(source, None, selected)
