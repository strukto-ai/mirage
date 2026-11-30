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


def test_iconv_c(env):
    data = b"hello \xff world\n"
    result = env.run("iconv -f utf-8 -t ascii -c", stdin=data)
    assert "hello" in result


def test_iconv_o(env):
    env.create_file("f.txt", b"hello\n")
    env.run("iconv -f utf-8 -t ascii -o /data/out.txt /data/f.txt")
    result = env.run("cat /data/out.txt")
    assert "hello" in result
