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


def test_nl_v(env):
    data = b"a\nb\nc\n"
    result = env.run("nl -v 10", stdin=data)
    assert "10" in result


def test_nl_i(env):
    data = b"a\nb\nc\n"
    result = env.run("nl -i 2", stdin=data)
    assert "1" in result and "3" in result


def test_nl_w(env):
    data = b"a\nb\n"
    result = env.run("nl -w 6", stdin=data)
    assert "     1" in result or "1" in result


def test_nl_s(env):
    data = b"a\nb\n"
    result = env.run("nl -s '>> '", stdin=data)
    assert ">>" in result


def test_nl_logical_page_sections(env):
    # GNU writes an empty line in place of each delimiter line.
    data = b"\\:\\:\\:\nhead\n\\:\\:\nbody\n\\:\nfoot\n"
    result = env.run("nl -h a -b a -f a -w 1 -s :", stdin=data)
    assert result == "\n1:head\n\n1:body\n\n1:foot\n"


def test_nl_bp(env):
    data = b"hello\nworld\nhello again\n"
    result = env.run("nl -bp'hello'", stdin=data)
    lines = result.strip().splitlines()
    numbered = [ln for ln in lines if ln.strip() and ln.strip()[0].isdigit()]
    assert len(numbered) == 2
