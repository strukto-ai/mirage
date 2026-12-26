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

from mirage.commands.cli.builtin.hf.client import (
    output_format,
    require_token,
    result_text,
    text_out,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.hf_hub.account import whoami
from mirage.core.hf_hub.client import HfAccountClient
from mirage.core.hf_hub.constants import API_BASE
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def whoami_cmd(
    client: HfAccountClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Print the account the configured token belongs to."""
    mode = output_format(FlagView(ctx.flags, ctx.spec))
    require_token(client, "auth whoami")
    account = await whoami(client)
    name = account.get("name")
    orgs = account.get("orgs")
    fields = {"user": name if isinstance(name, str) else ""}
    members = [
        str(org["name"])
        for org in (orgs if isinstance(orgs, list) else [])
        if isinstance(org, dict) and isinstance(org.get("name"), str)
    ]
    if members:
        fields["orgs"] = ",".join(members)
    endpoint = client.endpoint.rstrip("/")
    if endpoint != API_BASE:
        fields["endpoint"] = endpoint
    return text_out(result_text(mode, "Logged in", fields))


async def list_cmd(
    client: HfAccountClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """List the stored access tokens.

    A workspace has no token store: an install carries exactly one
    credential, given to it by the embedding program. So this reports
    that one under upstream's own two-column shape rather than pretending
    to a set it cannot hold, and reports nothing when there is none.
    """
    rows = ["{:<20} {}".format("NAME", "TOKEN")]
    if client.token is not None:
        account = await whoami(client)
        name = account.get("name")
        rows.append(
            "{:<20} {}".format(
                str(name) if isinstance(name, str) else "install", "*" * 8
            )
        )
    return text_out("\n".join(rows) + "\n")
