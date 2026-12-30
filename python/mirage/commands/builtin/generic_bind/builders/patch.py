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


from mirage.commands.builtin.generic.patch import patch_generic
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
)
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.types import PathSpec


async def patch(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    files = command_files(ctx, paths)
    stat = dir_aware_stat(files, ctx)

    async def read_file(path: PathSpec) -> bytes:
        # Stat first, as GNU patch does: a directory is refused before it
        # is read, because a store whose read of a collection answers a
        # page (nextcloud) never raises for one.
        await stat(path)
        return await materialize(files.read(path))

    async def chmod(path: PathSpec, mode: int) -> None:
        await files.set_attrs(path, {"mode": mode})

    return await patch_generic(
        paths,
        ctx,
        read_file,
        files.write,
        stat,
        {"mkdir": files.mkdir, "unlink": files.unlink, "rmdir": files.rmdir},
        chmod,
    )


BUILDER: GenericCommand = GenericCommand("patch", patch, write=True)
