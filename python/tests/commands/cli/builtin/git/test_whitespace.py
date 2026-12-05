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

import pytest

from mirage.commands.cli.builtin.git.errors import GitError
from mirage.commands.cli.builtin.git.patch import byte_lines
from mirage.commands.cli.builtin.git.whitespace import (
    parse_rules,
    whitespace_errors,
)


@pytest.mark.parametrize(
    ("old", "new", "config", "printed"),
    [
        # Each as git 2.50.1 prints it.
        (
            b"a\nb\nc\n",
            b"a \nb\n \tc\n        d\n\te \n",
            None,
            b"f:1: trailing whitespace.\n"
            b"+a \n"
            b"f:3: space before tab in indent.\n"
            b"+ \tc\n"
            b"f:5: trailing whitespace.\n"
            b"+\te \n",
        ),
        (
            b"a\n",
            b"a\n   \t x \t\n \t\n\t y\n",
            None,
            b"f:2: trailing whitespace, space before tab in indent.\n"
            b"+   \t x \t\n"
            b"f:3: trailing whitespace.\n"
            b"+ \t\n",
        ),
        (
            b"a\n",
            b"a\n"
            b"======= foo\n"
            b">>>>>>> \n"
            b"<<<<<<<\tz\n"
            b"<<<<<<<< y\n"
            b"<<<<<<<x\n"
            b"|||||||\n",
            None,
            b"f:2: leftover conflict marker\n"
            b"f:3: leftover conflict marker\n"
            b"f:3: trailing whitespace.\n"
            b"+>>>>>>> \n"
            b"f:4: leftover conflict marker\n"
            b"f:7: leftover conflict marker\n",
        ),
        (
            b"a\n",
            b"a\n\n\t\n",
            None,
            b"f:3: trailing whitespace.\n+\t\nf:2: new blank line at EOF.\n",
        ),
        (b"a\n\nb\n", b"a\n\n", None, b"f:2: new blank line at EOF.\n"),
        (b"a\n\n", b"a\n\nc\n\n", None, b""),
        (b"a\n", b"\n\n", None, b""),
        (b"a\n", b"a\nz ", None, b"f:2: trailing whitespace.\n+z \n"),
        (
            b"a\n",
            b"a\r\n\r\n",
            None,
            b"f:1: trailing whitespace.\n"
            b"+a\r\n"
            b"f:2: trailing whitespace.\n"
            b"+\r\n"
            b"f:2: new blank line at EOF.\n",
        ),
        (
            b"a\n",
            b"x\r\ny \r\n",
            b"cr-at-eol",
            b"f:2: trailing whitespace.\n+y \r\n",
        ),
        (
            b"a\n",
            b"a \n \tb\n\n",
            b"-trailing-space",
            b"f:2: space before tab in indent.\n+ \tb\n",
        ),
        (
            b"a\n",
            b"a \nb\n\n",
            b"-blank-at-eol",
            b"f:3: new blank line at EOF.\n",
        ),
        (
            b"a\n",
            b"a\n    b\n   c\n\t    d\n        e\n",
            b"indent-with-non-tab,tabwidth=4",
            b"f:2: indent with spaces.\n"
            b"+    b\n"
            b"f:4: indent with spaces.\n"
            b"+\t    d\n"
            b"f:5: indent with spaces.\n"
            b"+        e\n",
        ),
        (
            b"a\n",
            b"a\n\te \n",
            b"tab-in-indent",
            b"f:2: trailing whitespace, tab in indent.\n+\te \n",
        ),
        (
            b"a\n",
            b"a\n \tb\n\t \tc\n",
            b"tab-in-indent",
            b"f:2: space before tab in indent.\n"
            b"+ \tb\n"
            b"f:3: space before tab in indent, tab in indent.\n"
            b"+\t \tc\n",
        ),
        (
            b"a\n",
            b"a\n\t\nb \n",
            b"-blank-at-eol,tab-in-indent",
            b"f:2: tab in indent.\n+\t\n",
        ),
        (b"a\n", b"b \n", b"bogus", b"f:1: trailing whitespace.\n+b \n"),
    ],
)
def test_check_prints_what_git_prints(old, new, config, printed):
    lines = byte_lines(old), byte_lines(new)
    assert whitespace_errors(b"f", *lines, parse_rules(config)) == printed


def test_rules_refuse_both_kinds_of_indent():
    with pytest.raises(GitError, match="cannot enforce both tab-in-indent"):
        parse_rules(b"tab-in-indent indent-with-non-tab")
