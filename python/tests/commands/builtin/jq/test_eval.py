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
import json
from typing import Any

import pytest

from mirage.types import FileStat, FileType, MountMode, PathSpec
from tests.fixtures.answers import Answers, run_generic

from .conftest import (
    collect,
    eval_one,
    jq,
    jq_all,
    mem_ws,
    run_raw,
    write_to_backend,
)


async def _collect_jq(data: bytes, path: PathSpec, expr: str) -> bytes:
    async def read(_path: PathSpec, **_kw: Any) -> bytes:
        return data

    async def stat(_path: PathSpec) -> FileStat:
        return FileStat(name="data.json", type=FileType.FILE, size=len(data))

    out, _ = await run_generic(
        "jq", Answers("/s3/", read=read, stat=stat), [path], [expr]
    )
    return out


def test_jq_dot_returns_full_object(backend):
    data = {"a": 1, "b": 2}
    write_to_backend(backend, "/tmp/f.json", json.dumps(data).encode())
    result = jq(backend, "/tmp/f.json", ".")
    assert result == data


def test_jq_key_access(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"name": "alice"}')
    assert jq(backend, "/tmp/f.json", ".name") == "alice"


def test_jq_nested_key(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"a": {"b": 42}}')
    assert jq(backend, "/tmp/f.json", ".a.b") == 42


def test_jq_array_iteration(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"items": [1, 2, 3]}')
    result = jq_all(backend, "/tmp/f.json", ".items[]")
    assert result == [1, 2, 3]


def test_jq_invalid_expression_raises(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"a": 1}')
    with pytest.raises(ValueError):
        jq(backend, "/tmp/f.json", "a.b")


def test_jq_pipe(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"items": [1, 2, 3]}')
    result = jq(backend, "/tmp/f.json", ".items | length")
    assert result == 3


def test_jq_select(backend):
    write_to_backend(backend, "/tmp/f.json", b'[{"a": 1}, {"a": 2}, {"a": 3}]')
    result = jq_all(backend, "/tmp/f.json", ".[] | select(.a > 1)")
    assert result == [{"a": 2}, {"a": 3}]


def test_jq_map(backend):
    write_to_backend(backend, "/tmp/f.json", b"[1, 2, 3]")
    result = jq(backend, "/tmp/f.json", "map(. > 1)")
    assert result == [False, True, True]


def test_jq_keys(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"b": 1, "a": 2}')
    result = jq(backend, "/tmp/f.json", "keys")
    assert result == ["a", "b"]


def test_jq_values_passes_through_non_null(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"a": 1, "b": 2}')
    result = jq(backend, "/tmp/f.json", "values")
    assert result == {"a": 1, "b": 2}


def test_jq_values_drops_null(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"a": 1}')
    assert jq_all(backend, "/tmp/f.json", ".missing | values") == []


def test_jq_object_values_via_spread(backend):
    write_to_backend(backend, "/tmp/f.json", b'{"a": 1, "b": 2}')
    result = jq(backend, "/tmp/f.json", "[.[]]")
    assert result == [1, 2]


def test_jq_array_slice(backend):
    write_to_backend(backend, "/tmp/f.json", b"[10, 20, 30, 40, 50]")
    result = jq(backend, "/tmp/f.json", ".[1:3]")
    assert result == [20, 30]


def test_jq_length(backend):
    write_to_backend(backend, "/tmp/f.json", b"[1, 2, 3]")
    result = jq(backend, "/tmp/f.json", "length")
    assert result == 3


class TestJqPipes:
    def test_three_stage_pipe(self, backend):
        write_to_backend(
            backend, "/tmp/f.json", b'{"data": {"items": [1, 2, 3]}}'
        )
        result = jq(backend, "/tmp/f.json", ".data | .items | length")
        assert result == 3

    def test_pipe_with_iteration_and_select(self, backend):
        write_to_backend(
            backend, "/tmp/f.json", b'[{"x": 1}, {"x": 5}, {"x": 10}]'
        )
        result = jq_all(backend, "/tmp/f.json", ".[] | select(.x > 3)")
        assert result == [{"x": 5}, {"x": 10}]


class TestJqArrayAccess:
    def test_nested_array_iteration(self, backend):
        write_to_backend(
            backend,
            "/tmp/f.json",
            b'{"users": [{"name": "alice"}, {"name": "bob"}]}',
        )
        result = jq_all(backend, "/tmp/f.json", ".users[].name")
        assert result == ["alice", "bob"]


class TestJqEdgeCases:
    def test_unicode_content(self, backend):
        data = {"name": "café", "emoji": "hello"}
        write_to_backend(backend, "/tmp/f.json", json.dumps(data).encode())
        result = jq(backend, "/tmp/f.json", ".name")
        assert result == "café"


class TestJqParensAndArrayConstruction:
    def test_full_slides_summary_expression(self):
        data = {
            "title": "Deck",
            "slides": [
                {
                    "objectId": "s1",
                    "pageElements": [
                        {
                            "shape": {
                                "shapeType": "TITLE",
                                "text": {
                                    "textElements": [
                                        {"textRun": {"content": "Hello "}},
                                        {"textRun": {"content": "world"}},
                                    ]
                                },
                            }
                        },
                        {"image": {"url": "..."}},
                    ],
                },
                {
                    "objectId": "s2",
                    "pageElements": [
                        {
                            "shape": {
                                "shapeType": "TEXT_BOX",
                                "text": {
                                    "textElements": [
                                        {"textRun": {"content": "Bye"}}
                                    ]
                                },
                            }
                        }
                    ],
                },
            ],
        }
        expr = (
            "{title: .title, slideCount: (.slides | length), "
            "slides: [.slides[] | {objectId, "
            "elements: [.pageElements[] | select(.shape != null) | "
            "{type: .shape.shapeType, "
            "text: [.shape.text.textElements[].textRun.content] "
            '| join("")}]}]}'
        )
        assert eval_one(data, expr) == {
            "title": "Deck",
            "slideCount": 2,
            "slides": [
                {
                    "objectId": "s1",
                    "elements": [{"type": "TITLE", "text": "Hello world"}],
                },
                {
                    "objectId": "s2",
                    "elements": [{"type": "TEXT_BOX", "text": "Bye"}],
                },
            ],
        }


class TestJqRealWorldExpressions:
    """Real-world queries an agent might run, which broke an earlier
    parser; if any of these fail again it means the engine regressed."""

    def _slides_doc(self) -> dict:
        return {
            "title": "Deck",
            "slides": [
                {
                    "objectId": "s1",
                    "pageElements": [
                        {
                            "shape": {
                                "shapeType": "TITLE",
                                "text": {
                                    "textElements": [
                                        {"textRun": {"content": "Hello "}},
                                        {"paragraphMarker": {}},
                                        {"textRun": {"content": "world"}},
                                    ]
                                },
                            }
                        },
                    ],
                },
                {
                    "objectId": "s2",
                    "pageElements": [
                        {
                            "shape": {
                                "shapeType": "TEXT_BOX",
                                "text": {
                                    "textElements": [
                                        {"textRun": {"content": "Bye"}}
                                    ]
                                },
                            }
                        }
                    ],
                },
            ],
        }

    def test_user_query_with_select_textRun_then_join(self):
        expr = (
            "[.slides[].pageElements[].shape.text.textElements[] | "
            'select(.textRun != null) | .textRun.content] | join("")'
        )
        assert eval_one(self._slides_doc(), expr) == "Hello worldBye"

    def test_user_query_array_per_slide_then_join(self):
        expr = (
            "[.slides[] | "
            "[.pageElements[].shape.text.textElements[].textRun.content] "
            '| join("")]'
        )
        # paragraphMarker has no textRun -> jq returns null; join treats null
        # as empty -> "Hello world" for s1, "Bye" for s2.
        assert eval_one(self._slides_doc(), expr) == ["Hello world", "Bye"]

    def test_user_query_full_summary_object(self):
        expr = (
            "{title: .title, "
            "slideCount: (.slides | length), "
            "slides: [.slides[] | {objectId, "
            "elements: [.pageElements[] | select(.shape != null) | "
            "{type: .shape.shapeType, "
            "text: [.shape.text.textElements[].textRun.content] "
            '| join("")}]}]}'
        )
        assert eval_one(self._slides_doc(), expr) == {
            "title": "Deck",
            "slideCount": 2,
            "slides": [
                {
                    "objectId": "s1",
                    "elements": [{"type": "TITLE", "text": "Hello world"}],
                },
                {
                    "objectId": "s2",
                    "elements": [{"type": "TEXT_BOX", "text": "Bye"}],
                },
            ],
        }


class TestJqMemoryBackend:
    def test_single_path(self):
        ws = mem_ws({"/data.json": b'{"key": "value"}'})
        stdout, _ = run_raw(ws, "jq .key /data/data.json")
        result = json.loads(collect(stdout))
        assert result == "value"

    def test_multiple_paths(self):
        ws = mem_ws({"/a.json": b'{"x": 1}', "/b.json": b'{"x": 2}'})
        stdout, _ = run_raw(ws, "jq .x /data/a.json /data/b.json")
        raw = collect(stdout).decode()
        assert "1" in raw
        assert "2" in raw

    def test_stdin_bytes(self):
        ws = mem_ws()
        stdout, _ = run_raw(ws, "jq .name", stdin=b'{"name": "stdin-test"}')
        result = json.loads(collect(stdout))
        assert result == "stdin-test"

    def test_dot_returns_full(self):
        ws = mem_ws({"/f.json": b"[1, 2, 3]"})
        stdout, _ = run_raw(ws, "jq . /data/f.json")
        result = json.loads(collect(stdout))
        assert result == [1, 2, 3]

    def test_missing_expression_defaults_dot(self):
        ws = mem_ws({"/f.json": b'{"a": 1}'})
        stdout, io = run_raw(ws, "jq")
        assert io.exit_code == 0
        assert collect(stdout) == b""

    def test_pipe_in_command(self):
        ws = mem_ws({"/f.json": b'{"items": [1, 2, 3]}'})
        stdout, _ = run_raw(ws, "jq '.items | length' /data/f.json")
        result = json.loads(collect(stdout))
        assert result == 3

    def test_select_via_command(self):
        ws = mem_ws({"/f.json": b'[{"a": 1}, {"a": 5}]'})
        stdout, _ = run_raw(ws, "jq '.[] | select(.a > 2)' /data/f.json")
        result = json.loads(collect(stdout))
        assert result == {"a": 5}

    def test_keys_via_command(self):
        ws = mem_ws({"/f.json": b'{"b": 1, "a": 2}'})
        stdout, _ = run_raw(ws, "jq keys /data/f.json")
        result = json.loads(collect(stdout))
        assert result == ["a", "b"]

    def test_spread_array_iteration(self):
        ws = mem_ws({"/f.json": b"[10, 20, 30]"})
        stdout, _ = run_raw(ws, "jq '.[]' /data/f.json")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [10, 20, 30]

    def test_no_spread_dot_on_array(self):
        ws = mem_ws({"/f.json": b"[10, 20, 30]"})
        stdout, _ = run_raw(ws, "jq '.' /data/f.json")
        result = json.loads(collect(stdout))
        assert result == [10, 20, 30]

    def test_spread_nested_iteration(self):
        ws = mem_ws({"/f.json": b'[{"x": 1}, {"x": 2}]'})
        stdout, _ = run_raw(ws, "jq '.[].x' /data/f.json")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [1, 2]

    def test_spread_via_stdin(self):
        ws = mem_ws()
        stdout, _ = run_raw(ws, "jq '.[]'", stdin=b"[1, 2, 3]")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [1, 2, 3]

    def test_no_spread_dot_via_stdin(self):
        ws = mem_ws()
        stdout, _ = run_raw(ws, "jq '.'", stdin=b"[1, 2, 3]")
        result = json.loads(collect(stdout))
        assert result == [1, 2, 3]

    def test_spread_with_raw_flag(self):
        ws = mem_ws({"/f.json": b'["hello", "world"]'})
        stdout, _ = run_raw(ws, "jq -r '.[]' /data/f.json")
        output = collect(stdout).decode()
        assert output == "hello\nworld\n"

    def test_spread_select_multiple(self):
        ws = mem_ws({"/f.json": b'[{"a": 1}, {"a": 5}, {"a": 10}]'})
        stdout, _ = run_raw(ws, "jq -c '.[] | select(.a > 4)' /data/f.json")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [{"a": 5}, {"a": 10}]


class TestJqDiskBackend:
    def _disk_ws(self, tmp_path, files):
        from mirage.vfs.disk.disk import DiskVFS

        for name, data in files.items():
            fp = tmp_path / name.lstrip("/")
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_bytes(data)
        disk = DiskVFS(str(tmp_path))
        from mirage.workspace import Workspace

        return Workspace(
            {"/disk": (disk, MountMode.WRITE)},
            mode=MountMode.WRITE,
        )

    def test_single_path(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b'{"val": 42}'})
        stdout, _ = run_raw(ws, "jq .val /disk/f.json")
        result = json.loads(collect(stdout))
        assert result == 42

    def test_stdin_bytes(self, tmp_path):
        ws = self._disk_ws(tmp_path, {})
        stdout, _ = run_raw(ws, "jq .x", stdin=b'{"x": "disk-stdin"}')
        result = json.loads(collect(stdout))
        assert result == "disk-stdin"

    def test_nested_key(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b'{"a": {"b": 99}}'})
        stdout, _ = run_raw(ws, "jq .a.b /disk/f.json")
        result = json.loads(collect(stdout))
        assert result == 99

    def test_array_iteration(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b'{"items": [10, 20, 30]}'})
        stdout, _ = run_raw(ws, "jq '.items[]' /disk/f.json")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [10, 20, 30]

    def test_pipe_length(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b"[1, 2, 3, 4]"})
        stdout, _ = run_raw(ws, "jq '. | length' /disk/f.json")
        result = json.loads(collect(stdout))
        assert result == 4

    def test_file_not_found(self, tmp_path):
        ws = self._disk_ws(tmp_path, {})
        _, io = run_raw(ws, "jq . /disk/missing.json")
        assert io.exit_code != 0

    def test_spread_iteration(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b"[1, 2, 3]"})
        stdout, _ = run_raw(ws, "jq '.[]' /disk/f.json")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [1, 2, 3]

    def test_no_spread_dot_array(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b"[1, 2, 3]"})
        stdout, _ = run_raw(ws, "jq '.' /disk/f.json")
        result = json.loads(collect(stdout))
        assert result == [1, 2, 3]

    def test_spread_raw(self, tmp_path):
        ws = self._disk_ws(tmp_path, {"/f.json": b'["aa", "bb"]'})
        stdout, _ = run_raw(ws, "jq -r '.[]' /disk/f.json")
        output = collect(stdout).decode()
        assert output == "aa\nbb\n"


class TestJqS3Backend:
    def _s3_ws(self):
        from mirage.vfs.s3.config import S3Config
        from mirage.vfs.s3.s3 import S3VFS
        from mirage.workspace import Workspace

        config = S3Config(bucket="test-bucket", region="us-east-1")
        s3 = S3VFS(config)
        return Workspace(
            {"/s3": (s3, MountMode.READ)},
            mode=MountMode.READ,
        )

    def test_stdin_bytes(self):
        ws = self._s3_ws()
        stdout, _ = run_raw(ws, "jq .key", stdin=b'{"key": "s3-stdin"}')
        result = json.loads(collect(stdout))
        assert result == "s3-stdin"

    def test_stdin_dot(self):
        ws = self._s3_ws()
        data = {"a": 1, "b": [2, 3]}
        stdout, _ = run_raw(ws, "jq .", stdin=json.dumps(data).encode())
        result = json.loads(collect(stdout))
        assert result == data

    def test_stdin_length(self):
        ws = self._s3_ws()
        stdout, _ = run_raw(ws, "jq length", stdin=b"[1, 2, 3]")
        result = json.loads(collect(stdout))
        assert result == 3

    def _run_jq_path(self, data, expr):
        path = PathSpec(
            vfs_path="s3/data.json",
            virtual="/s3/data.json",
            directory="/s3",
            resolved=True,
        )
        return asyncio.run(_collect_jq(data, path, expr))

    def test_path_with_mock(self):
        out = self._run_jq_path(b'{"name": "from-s3"}', ".name")
        assert json.loads(out) == "from-s3"

    def test_path_array_iteration_mock(self):
        out = self._run_jq_path(b'[{"id": 1}, {"id": 2}]', ".[].id")
        result = [json.loads(line) for line in out.strip().splitlines()]
        assert result == [1, 2]

    def test_path_pipe_length_mock(self):
        out = self._run_jq_path(b'{"items": [1, 2, 3]}', ".items | length")
        assert json.loads(out) == 3

    def test_spread_iteration_mock(self):
        out = self._run_jq_path(b"[10, 20, 30]", ".[]")
        result = [json.loads(line) for line in out.strip().splitlines()]
        assert result == [10, 20, 30]

    def test_no_spread_dot_mock(self):
        out = self._run_jq_path(b"[10, 20, 30]", ".")
        assert json.loads(out) == [10, 20, 30]

    def test_spread_stdin(self):
        ws = self._s3_ws()
        stdout, _ = run_raw(ws, "jq '.[]'", stdin=b"[1, 2, 3]")
        lines = collect(stdout).strip().splitlines()
        result = [json.loads(line) for line in lines]
        assert result == [1, 2, 3]

    def test_no_spread_dot_stdin(self):
        ws = self._s3_ws()
        stdout, _ = run_raw(ws, "jq '.'", stdin=b"[1, 2, 3]")
        result = json.loads(collect(stdout))
        assert result == [1, 2, 3]

    def test_disk_multiple_paths(self, tmp_path):
        from mirage.vfs.disk.disk import DiskVFS
        from mirage.workspace import Workspace

        (tmp_path / "a.json").write_bytes(b'{"x": 1}')
        (tmp_path / "b.json").write_bytes(b'{"x": 2}')
        disk = DiskVFS(str(tmp_path))
        ws = Workspace(
            {"/disk": (disk, MountMode.WRITE)},
            mode=MountMode.WRITE,
        )
        stdout, _ = run_raw(ws, "jq .x /disk/a.json /disk/b.json")
        raw = collect(stdout).decode()
        assert "1" in raw
        assert "2" in raw
