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

import asyncio
import base64
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from simworld import S3, Data, Dataset, HuggingFace
from simworld.world import document_of


@pytest.mark.asyncio
async def test_hub_deadline_includes_the_response_body() -> None:
    with pytest.raises(ValueError, match="timeout_ms"):
        HuggingFace(timeout_ms=0)
    started = asyncio.Event()
    closed = asyncio.Event()

    async def stall(
        reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        await reader.readuntil(b"\r\n\r\n")
        writer.write(
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            b"Content-Length: 50\r\n\r\n{"
        )
        await writer.drain()
        started.set()
        await reader.read()
        writer.close()
        await writer.wait_closed()
        closed.set()

    async with await asyncio.start_server(stall, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        hub = HuggingFace(endpoint=f"http://127.0.0.1:{port}", timeout_ms=1000)
        async with asyncio.timeout(5):
            with pytest.raises(TimeoutError):
                await hub.keys("team/bench")
            await closed.wait()
        assert started.is_set()


@pytest.mark.asyncio
async def test_a_folders_top_jsonl_files_are_its_tables(
    tmp_path: Path,
) -> None:
    (tmp_path / "issues.jsonl").write_text('{"id": "I1"}\n\n{"id": "I2"}\n')
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "rows.jsonl").write_text('{"x": 1}\n')
    (tmp_path / "notes.txt").write_bytes(b"\x00one")
    world = await Dataset(tmp_path).load()
    assert world.tables == {"issues": [{"id": "I1"}, {"id": "I2"}]}
    assert world.document()["files"] == {
        "data/rows.jsonl": base64.b64encode(b'{"x": 1}\n').decode(),
        "notes.txt": base64.b64encode(b"\x00one").decode(),
    }


@pytest.mark.asyncio
async def test_a_linked_folder_is_read_as_if_it_sat_there(
    tmp_path: Path,
) -> None:
    (tmp_path / "corpus").mkdir()
    (tmp_path / "corpus" / "a.txt").write_text("a")
    world = tmp_path / "world"
    world.mkdir()
    (world / "tree").symlink_to("../corpus")
    assert (await Dataset(world).load()).files == {"tree/a.txt": b"a"}


@pytest.mark.asyncio
async def test_a_link_back_into_the_world_is_refused(tmp_path: Path) -> None:
    (tmp_path / "loop").symlink_to(".")
    with pytest.raises(ValueError, match="links back into"):
        await Dataset(tmp_path).load()


@pytest.mark.asyncio
async def test_a_line_that_is_not_json_names_its_file_and_line(
    tmp_path: Path,
) -> None:
    (tmp_path / "issues.jsonl").write_text('{"id": "I1"}\n{oops\n')
    with pytest.raises(ValueError, match="issues.jsonl line 2 is not JSON"):
        await Dataset(tmp_path).load()


@pytest.mark.asyncio
async def test_rows_are_a_world_with_no_files() -> None:
    rows = {"issues": [{"id": "I1"}]}
    assert await document_of(rows) == {"tables": rows, "files": {}}


@pytest.mark.asyncio
async def test_dataset_selection_and_inline_bytes(tmp_path: Path) -> None:
    root = Dataset(tmp_path)
    for path in ("", "../elsewhere", "/top", "a/./b", "a\\b"):
        with pytest.raises(ValueError, match="relative dataset path"):
            _ = root[path]
    with pytest.raises(ValueError, match="explicit connector"):
        await Dataset("s3://bucket/case").load()
    folder = tmp_path / "case" / "chat"
    folder.mkdir(parents=True)
    (folder / "raw.bin").write_bytes(b"\xff\x00")
    selection = root["case/chat"]
    assert selection.connector is root.connector
    assert await selection.load() == Data(files={"raw.bin": b"\xff\x00"})
    assert (await document_of(selection))["files"] == {"raw.bin": "/wA="}


@pytest.mark.asyncio
async def test_dataset_positions_index_directories_in_stable_order(
    tmp_path: Path,
) -> None:
    split = Dataset(tmp_path)["test"]
    first = split[0]["slack"]
    for case in ("beta", "alpha", "gamma"):
        folder = tmp_path / "test" / case / "slack"
        folder.mkdir(parents=True)
        (folder / "raw").write_text(case)
    (tmp_path / "test" / "README.md").write_text("ignored")
    assert await first.load() == await split["alpha/slack"].load()
    assert (await split[1]["slack"].load()).files == {"raw": b"beta"}
    assert (await split[2]["slack"].load()).files == {"raw": b"gamma"}
    assert await split[-1]["slack"].load() == await split[2]["slack"].load()
    (tmp_path / "test" / "aardvark").mkdir()
    assert (await split[0]["slack"].load()).files == {"raw": b"alpha"}
    for index in (3, -4):
        with pytest.raises(IndexError, match="out of range for 3 entries"):
            await split[index].load()
    with pytest.raises(TypeError, match="strings or integers"):
        _ = split[True]


class NamedFiles:
    async def read(self, root: str) -> dict[str, bytes]:
        return {"raw": root.encode()}


@pytest.mark.asyncio
async def test_named_access_needs_no_listing() -> None:
    dataset = Dataset("memory://root/", connector=NamedFiles())
    assert (await dataset["eng"].load()).files == {"raw": b"memory://root/eng"}
    with pytest.raises(TypeError, match="keys"):
        await dataset[0].load()


class S3Files:
    def __init__(self) -> None:
        self.reads: list[str] = []
        self.content = {
            "test/a/slack/channels.jsonl": b'{"id":"C1"}',
            "test/a/slack/docs/blob": b"\x00\xff",
        }

    async def list_objects_v2(self, **parameters: str) -> dict[str, Any]:
        assert parameters["Bucket"] == "benchmarks"
        prefix = parameters["Prefix"]
        if prefix == "bad/":
            return {"Contents": [{"Key": "another/data"}]}
        if prefix == "loop/":
            return {"IsTruncated": True, "NextContinuationToken": "same"}
        second = parameters.get("ContinuationToken") == "next"
        page: dict[str, Any] = (
            {}
            if second
            else {"IsTruncated": True, "NextContinuationToken": "next"}
        )
        if parameters.get("Delimiter") == "/":
            assert prefix == "test/"
            page["CommonPrefixes"] = [
                {"Prefix": "test/a/" if second else "test/b/"}
            ]
        elif prefix == "test/a/slack/":
            page["Contents"] = [
                {"Key": prefix},
                {"Key": list(self.content)[int(second)]},
            ]
        return page

    async def get_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        assert Bucket == "benchmarks"
        self.reads.append(Key)
        return {"Body": self.body()}

    @asynccontextmanager
    async def body(self) -> AsyncIterator["S3Files"]:
        yield self

    async def read(self) -> bytes:
        return self.content[self.reads[-1]]


@pytest.mark.asyncio
async def test_s3_dataset_lists_all_pages_and_reads_only_the_selected_prefix() -> (
    None
):
    client = S3Files()
    source = Dataset("s3://benchmarks", connector=S3(client))
    case = source["test"][0]
    assert client.reads == []
    assert await case["slack"].load() == Data(
        tables={"channels": [{"id": "C1"}]}, files={"docs/blob": b"\x00\xff"}
    )
    assert client.reads == list(client.content)
    with pytest.raises(ValueError, match="outside"):
        await source["bad"].load()
    with pytest.raises(ValueError, match="continuation"):
        await source["loop"].load()
    with pytest.raises(FileNotFoundError):
        await source["missing"].load()
