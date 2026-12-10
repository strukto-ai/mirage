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

"""Rebuild the shared ast-grep engine with Rust and a Wasm-capable clang/llvm-ar."""

import argparse
import gzip
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]
CRATE = ROOT / "rust/ast-grep"
ASSET = ROOT / "python/mirage/commands/cli/builtin/ast_grep/engine.wasm.gz"
VENDOR = CRATE / "target/vendor"
MARKDOWN = "tree-sitter-markdown/src/parser.c"
LEXER = re.compile(
    r"^static bool ts_lex\(TSLexer \*lexer, TSStateId state\) \{\n"
    r"  START_LEXER\(\);\n"
    r"  eof = lexer->eof\(lexer\);\n"
    r"  switch \(state\) \{\n"
    r"(.*?)"
    r"    default:\n"
    r"      return false;\n"
    r"  \}\n"
    r"\}\n",
    re.S | re.M,
)
CASE = re.compile(r"^    case (\d+):\n", re.M)
SHIFT = 7


def split_lexer(source: str) -> str:
    """Cut tree-sitter's generated ``ts_lex`` into one function per 128 states.

    V8's TurboFan needs 415 MB to compile the Markdown block lexer as one
    function; each piece needs under 10 MB. A piece takes one transition and
    returns to the loop in ``ts_lex``, which advances the lexer and calls the
    piece that holds the next state.

    Args:
        source (str): a generated ``parser.c``.

    Returns:
        str: the same file with ``ts_lex`` split.
    """
    match = LEXER.search(source)
    if match is None:
        raise SystemExit(
            f"{MARKDOWN}: ts_lex is not in the shape split_lexer cuts"
        )
    pieces = CASE.split(match.group(1))
    states = [int(state) for state in pieces[1::2]]
    if pieces[0] or states != list(range(len(states))):
        raise SystemExit(f"{MARKDOWN}: ts_lex states are not 0..n in order")
    bodies = pieces[2::2]
    parts = []
    for first in range(0, len(bodies), 1 << SHIFT):
        cases = "".join(
            f"    case {state}:\n{bodies[state]}"
            for state in range(first, min(first + (1 << SHIFT), len(bodies)))
        )
        parts.append(
            f"__attribute__((noinline)) static bool ts_lex_{first >> SHIFT}("
            "TSLexer *lexer, TSStateId *state_p, bool *result_p, bool *skip_p, "
            "UNUSED bool eof, UNUSED int32_t lookahead) {\n"
            "  TSStateId state = *state_p;\n"
            "  bool result = *result_p;\n"
            "  bool skip = false;\n"
            "  switch (state) {\n"
            f"{cases}"
            "    default:\n"
            "      *result_p = false;\n"
            "      return false;\n"
            "  }\n"
            "next_state:\n"
            "  *state_p = state;\n"
            "  *result_p = result;\n"
            "  *skip_p = skip;\n"
            "  return true;\n"
            "}\n\n"
        )
    calls = "".join(
        f"      case {i}: more = ts_lex_{i}"
        "(lexer, &state, &result, &skip, eof, lookahead); break;\n"
        for i in range(len(parts))
    )
    lexer = (
        "#undef END_STATE\n"
        "#define END_STATE() { *result_p = result; return false; }\n\n"
        + "".join(parts)
        + "#undef END_STATE\n"
        "#define END_STATE() return result;\n\n"
        "static bool ts_lex(TSLexer *lexer, TSStateId state) {\n"
        "  bool result = false;\n"
        "  bool skip = false;\n"
        "  for (;;) {\n"
        "    int32_t lookahead = lexer->lookahead;\n"
        "    bool eof = lexer->eof(lexer);\n"
        "    bool more;\n"
        f"    switch (state >> {SHIFT}) {{\n"
        f"{calls}"
        "      default: return false;\n"
        "    }\n"
        "    if (!more) return result;\n"
        "    lexer->advance(lexer, skip);\n"
        "  }\n"
        "}\n"
    )
    return source[: match.start()] + lexer + source[match.end() :]


def split_markdown(crate: pathlib.Path) -> None:
    """Split the vendored Markdown grammar's lexer and update its checksum.

    Args:
        crate (pathlib.Path): the vendored ``tree-sitter-md`` directory.
    """
    split = split_lexer((crate / MARKDOWN).read_text()).encode()
    (crate / MARKDOWN).write_bytes(split)
    checksum = crate / ".cargo-checksum.json"
    sums = json.loads(checksum.read_text())
    sums["files"][MARKDOWN] = hashlib.sha256(split).hexdigest()
    checksum.write_text(json.dumps(sums))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=pathlib.Path, default=ASSET)
    output = parser.parse_args().output
    target = "wasm32-unknown-unknown"
    if VENDOR.exists():
        shutil.rmtree(VENDOR)
    subprocess.run(
        ["cargo", "vendor", "--locked", "--versioned-dirs", str(VENDOR)],
        cwd=CRATE,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    sources = [
        "--config",
        'source.crates-io.replace-with="vendored"',
        "--config",
        f"source.vendored.directory={json.dumps(str(VENDOR))}",
    ]
    metadata = json.loads(
        subprocess.check_output(
            [
                "cargo",
                "metadata",
                "--locked",
                *sources,
                "--format-version",
                "1",
                "--filter-platform",
                target,
            ],
            cwd=CRATE,
        )
    )
    crates = {
        p["name"]: pathlib.Path(p["manifest_path"]).parent
        for p in metadata["packages"]
    }
    split_markdown(crates["tree-sitter-md"])
    crate = crates["tree-sitter-language"]
    env = dict(os.environ)
    env["CC_SHELL_ESCAPED_FLAGS"] = "1"
    key = "CFLAGS_wasm32_unknown_unknown"
    env[key] = f'{env.get(key, "")} -I"{crate / "wasm/include"}"'.strip()
    result = subprocess.check_output(
        [
            "cargo",
            "rustc",
            "--locked",
            *sources,
            "--release",
            "--target",
            target,
            "--message-format=json-render-diagnostics",
            "--config",
            f"target.{target}.rustflags="
            + json.dumps(
                [
                    f"--remap-path-prefix={ROOT}=mirage",
                    f"--remap-path-prefix={crate.parent}=crates",
                ]
            ),
            "--",
            "-C",
            "link-arg=--import-memory",
            "-C",
            "link-arg=--initial-memory=6553600",
            "-C",
            "link-arg=--compress-relocations",
        ],
        cwd=CRATE,
        env=env,
        text=True,
    )
    artifact = next(
        pathlib.Path(path)
        for line in result.splitlines()
        for path in json.loads(line).get("filenames", [])
        if path.endswith(".wasm")
    )
    output.write_bytes(
        gzip.compress(artifact.read_bytes(), compresslevel=9, mtime=0)
    )


if __name__ == "__main__":
    main()
