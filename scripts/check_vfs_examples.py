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
import subprocess
import sys
import textwrap
from pathlib import Path
from tempfile import TemporaryDirectory

from mirage.vfs.registry import REGISTRY

ROOT = Path(__file__).resolve().parent.parent
GUIDES = ROOT / "docs/home/integration"
NODE = ROOT / "typescript/packages/node"


def fence(example: str, label: str, page: Path) -> str:
    pattern = rf"^ *```{re.escape(label)}\n(.*?)^ *``` *$"
    blocks = re.findall(pattern, example, re.MULTILINE | re.DOTALL)
    if len(blocks) != 1:
        raise ValueError(f"{page.name}: expected one {label} block")
    return textwrap.dedent(blocks[0])


def examples(page: Path) -> list[str]:
    accordions = re.findall(
        r"^ *<Accordion[^>]*>\n(.*?)^ *</Accordion>",
        page.read_text(),
        re.MULTILINE | re.DOTALL,
    )
    found = [body for body in accordions if "```text Output" in body]
    if not found:
        raise ValueError(f"{page.name}: expected a text Output block")
    return found


def script_name(example: str, language: str, suffix: str, page: Path) -> str:
    names: list[str] = re.findall(
        rf"^ *```{language} (\S+\.{suffix}) *$", example, re.MULTILINE
    )
    if len(names) != 1:
        raise ValueError(f"{page.name}: expected one {language} script")
    return names[0]


def check_overview() -> None:
    overview = (GUIDES / "overview.mdx").read_text()
    services = set(REGISTRY) | {"opfs"}
    ids = re.findall(r'<Accordion [^>]*id="([^"]+)"', overview)
    if set(ids) != services or len(ids) != len(services):
        raise ValueError(
            f"VFS overview service mismatch: {sorted(services ^ set(ids))}"
        )
    if f"{len(services)} services" not in overview:
        raise ValueError("Update the service count in the VFS overview")
    for slug in services:
        for sdk in ("python", "typescript"):
            if slug == "opfs" and sdk == "python":
                continue
            path = f"/{sdk}/vfs/{slug}"
            if not re.search(rf'href="{path}(?:#[^"]+)?"', overview):
                raise ValueError(f"Missing VFS overview link to {path}")
            if not (ROOT / f"docs{path}.mdx").is_file():
                raise ValueError(f"Missing VFS guide at {path}")


def main() -> None:
    check_overview()
    with TemporaryDirectory(dir=NODE) as folder:
        for guide in ("search", "lines", "walks", "checksums"):
            page = GUIDES / f"{guide}.mdx"
            for example in examples(page):
                expected = fence(example, "text Output", page)
                for language, suffix, runner in (
                    ("python", "py", sys.executable),
                    ("typescript", "ts", "node"),
                ):
                    name = script_name(example, language, suffix, page)
                    script = Path(folder) / name
                    script.write_text(
                        fence(example, f"{language} {name}", page)
                    )
                    result = subprocess.run(
                        [runner, str(script)],
                        stdout=subprocess.PIPE,
                        text=True,
                        check=True,
                        timeout=30,
                    )
                    if result.stdout != expected:
                        raise SystemExit(
                            f"{script.name}: expected {expected!r}, "
                            f"got {result.stdout!r}"
                        )
                    print(f"{script.name} matched the guide")


if __name__ == "__main__":
    main()
