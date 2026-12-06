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

"""Build Mirage's offline schema reference from the pinned OfficeCLI release."""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import tempfile
import zlib
from pathlib import Path

VERSION = "1.0.161"
OUT = (
    Path(__file__).resolve().parents[1]
    / "rust/mirage-rs/src/commands/cli/builtin/office/help"
)
FORMATS = ("docx", "xlsx", "pptx")
VERBS = ("add", "set", "get", "query", "remove")


def page_parts(pages: dict[str, bytes]) -> dict[str, list[bytes]]:
    """Share each format's native export records with the combined export."""
    parts = {key: [data] for key, data in pages.items()}
    for mode, start, end in (
        ("text", b"\n\n", b""),
        ("--jsonl", b"\n", b""),
        ("--json", b'"data": [\n', b"\n  ]\n"),
    ):
        key = f"all/{mode}"
        remaining = pages[key]
        combined: list[bytes] = []
        for fmt in FORMATS:
            subset = f"{fmt}/all/{mode}"
            data = pages[subset]
            first = data.index(start) + len(start)
            last = data.rindex(end) if end else len(data)
            records = data[first:last]
            parts[subset] = [data[:first], records, data[last:]]
            # Keep the upstream header, separators and trailer byte-for-byte.
            pos = remaining.index(records)
            combined.extend((remaining[:pos], records))
            remaining = remaining[pos + len(records) :]
        parts[key] = [*combined, remaining]
    return parts


def generate(binary: Path) -> None:
    env = dict(
        os.environ,
        OFFICECLI_NO_AUTO_INSTALL="1",
        OFFICECLI_SKIP_UPDATE="1",
        OFFICECLI_NO_AUTO_RESIDENT="1",
        DOTNET_CLI_UI_LANGUAGE="en-US",
        LC_ALL="C",
    )

    def run(*args: str) -> str:
        return subprocess.check_output(
            [binary.resolve(), *args], env=env, encoding="utf-8"
        )

    if run("--version").strip() != VERSION:
        raise ValueError(f"expected OfficeCLI {VERSION}")

    def help_text(*topics: str) -> str:
        return run("help", *topics)

    pages: dict[str, bytes] = {}
    elements: dict[str, dict[str, str]] = {}
    topics: list[tuple[str, str]] = []

    for fmt in FORMATS:
        listing = help_text(fmt)
        pages[fmt] = listing.encode()
        names = sorted(
            line.strip()
            for line in listing.splitlines()
            if line.startswith("  ")
        )
        elements[fmt] = {name.lower(): name for name in names}
        topics.extend((fmt, name) for name in names)
        for verb in VERBS:
            pages[f"{fmt}/{verb}"] = help_text(fmt, verb).encode()

    def detail(topic: tuple[str, str]) -> tuple[list[str], bytes]:
        fmt, name = topic
        raw = help_text(fmt, "get", name, "--json")
        schema = json.loads(raw)
        views = {"json": raw, "": help_text(fmt, name)}
        # "raw" is both a schema element and a command. With no verb the
        # upstream dispatcher shows command usage, including under --json.
        if " — showing command help." in views[""]:
            views["default-json"] = help_text(fmt, name, "--json")
        for verb in VERBS:
            views[verb] = help_text(fmt, verb, name)
        return schema.get("elementAliases", []), json.dumps(
            views, ensure_ascii=False
        ).encode()

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        for (fmt, name), (aliases, data) in zip(
            topics, pool.map(detail, topics), strict=True
        ):
            pages[f"{fmt}/element/{name}"] = data
            for alias in aliases:
                elements[fmt].setdefault(alias.lower(), name)

    for fmt in ("", *FORMATS):
        args = (fmt, "all") if fmt else ("all",)
        for flag in ("", "--json", "--jsonl"):
            key = "/".join((*args, flag or "text"))
            pages[key] = help_text(*args, *((flag,) if flag else ())).encode()

    # Element lookups only inflate their own topic. Full and filtered exports
    # stream the same compressed records with their respective wrappers.
    offsets: dict[str, list[tuple[int, int]]] = {}
    members: dict[bytes, tuple[int, int]] = {}
    payload = bytearray()
    for key, parts in sorted(page_parts(pages).items()):
        offsets[key] = []
        for part in filter(None, parts):
            if part not in members:
                member = zlib.compress(part, level=9)
                members[part] = (len(payload), len(member))
                payload.extend(member)
            offsets[key].append(members[part])
    # Publish the index and the bytes it addresses in one atomic rename.
    header = json.dumps(
        {"pages": offsets, "elements": elements}, separators=(",", ":")
    ).encode()
    OUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUT) as temp:
        staged = Path(temp) / "catalog"
        with staged.open("wb") as out:
            out.write(len(header).to_bytes(4, "little"))
            out.write(header)
            out.write(payload)
        staged.replace(OUT / "catalog.bin")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    source = parser.parse_args().binary
    # System.CommandLine includes the binary basename in command usage.
    with tempfile.TemporaryDirectory() as temp:
        binary = Path(temp) / (
            "officecli.exe" if os.name == "nt" else "officecli"
        )
        shutil.copy2(source, binary)
        generate(binary)
