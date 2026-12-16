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

import hashlib
import pathlib
import sys
import urllib.request

from gen_unicode_width import VERSION, categories, entries, ranges, rows

ROOT = pathlib.Path(__file__).resolve().parent.parent
RS_OUT = ROOT / "rust/mirage-rs/src/utils/generated/unicode_classes.rs"

# The data files the POSIX classes of a UTF-8 locale are drawn from, at
# the Unicode version gen_unicode_width.py reads; integ's grep and sed
# class cases check the rules below against the pinned image.
FILES = {
    "UnicodeData.txt": (
        "ff58e5823bd095166564a006e47d111130813dcf8bf234ef79fa51a870edb48f"
    ),
    "PropList.txt": (
        "53d614508e2a0b2305a8aa21cd60d993de9326cdf65993660dfcce4503548583"
    ),
    "DerivedCoreProperties.txt": (
        "39d35161f2954497f69e08bdb9e701493f476a3d30222de20028feda36c1dabd"
    ),
    "SpecialCasing.txt": (
        "8d5de354eef79f2395a54c9c7dcebbaf3d30fc962d0f85611ea97aa973a0c451"
    ),
}

# The no-break spaces, which are graphic and no blank or space.
NO_BREAK = {0xA0, 0x2007, 0x202F}


def fetch(name: str) -> str:
    url = f"https://www.unicode.org/Public/{VERSION}/ucd/{name}"
    request = urllib.request.Request(url, headers={"User-Agent": "mirage"})
    with urllib.request.urlopen(request) as response:
        data: bytes = response.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != FILES[name]:
        raise SystemExit(f"{name}: sha256 {digest}, want {FILES[name]}")
    return data.decode("utf-8")


def single(table: dict[int, list[int]]) -> dict[int, int]:
    """The mappings to one other code point."""
    return {
        cp: to[0] for cp, to in table.items() if len(to) == 1 and to[0] != cp
    }


def case_maps(unicode_data: str) -> tuple[dict[int, int], dict[int, int]]:
    """Each code point's full uppercase and lowercase mapping when it is
    one other code point: SpecialCasing.txt's unconditional mappings, and
    UnicodeData.txt's simple ones where it has none."""
    upper: dict[int, list[int]] = {}
    lower: dict[int, list[int]] = {}
    for line in unicode_data.splitlines():
        fields = line.split(";")
        cp = int(fields[0], 16)
        if fields[12]:
            upper[cp] = [int(fields[12], 16)]
        if fields[13]:
            lower[cp] = [int(fields[13], 16)]
    for line in fetch("SpecialCasing.txt").splitlines():
        fields = [f.strip() for f in line.split("#")[0].split(";")]
        if len(fields) < 5 or fields[4]:
            continue
        cp = int(fields[0], 16)
        lower[cp] = [int(x, 16) for x in fields[1].split()]
        upper[cp] = [int(x, 16) for x in fields[3].split()]

    return single(upper), single(lower)


def classes() -> dict[str, list[int]]:
    """Character classes for the shell and its standalone Wasm modules."""
    unicode_data = fetch("UnicodeData.txt")
    category, _ = categories(unicode_data)
    props = entries(fetch("DerivedCoreProperties.txt"))
    named = {
        name: {cp for span, value in props if value == name for cp in span}
        for name in ("Lowercase", "Uppercase")
    }
    upper_of, lower_of = case_maps(unicode_data)
    return {
        "blank": sorted(
            {9}
            | {
                cp
                for cp, gc in category.items()
                if gc == "Zs" and cp not in NO_BREAK
            }
        ),
        "lower_extra": sorted(upper_of.keys() - named["Lowercase"]),
        "upper_extra": sorted(lower_of.keys() - named["Uppercase"]),
        "mark": sorted(
            cp for cp, gc in category.items() if gc.startswith("M")
        ),
        "print": sorted(
            cp
            for cp, gc in category.items()
            if gc not in ("Cc", "Cn", "Cs", "Zl", "Zp")
        ),
        "space": [
            cp
            for span, prop in entries(fetch("PropList.txt"))
            if prop == "White_Space"
            for cp in span
            if cp != 0x85 and cp not in NO_BREAK
        ],
    }


def table(name: str, codes: list[int]) -> str:
    spans = ranges(codes)
    head = f"pub(crate) const {name.upper()}: &[(u32, u32)] = &"
    if name == "mark":
        head = '#[cfg(feature = "gh")]\n' + head
    inline = ", ".join(f"(0x{lo:04X}, 0x{hi:04X})" for lo, hi in spans)
    # rustfmt keeps an array on one line while it fits in 60 columns.
    if len(inline) + 2 <= 60:
        return f"{head}[{inline}];"
    return f"{head}[\n{rows(spans)}\n];"


def render(members: dict[str, list[int]]) -> str:
    tables = "\n\n".join(table(name, codes) for name, codes in members.items())
    return f"""// GENERATED by scripts/gen_unicode_classes.py from the Unicode {VERSION}
// Character Database (UnicodeData.txt, PropList.txt,
// DerivedCoreProperties.txt, SpecialCasing.txt). Do not edit by hand;
// rerun the script.

// Character class ranges and additions to Unicode case properties.

{tables}
"""


def main() -> int:
    RS_OUT.write_text(render(classes()))
    print(f"Unicode {VERSION}: wrote {RS_OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
