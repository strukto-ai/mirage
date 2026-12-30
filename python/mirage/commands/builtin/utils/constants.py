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

from mirage.types import PathSpec
from mirage.utils.stat_view import TYPE_CHARS as TYPE_CHARS

MONTHS = (
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
)

EPOCH_LS_TIME = "Jan  1 00:00"

# GNU's simple-backup suffix (mv/cp -b), overridable with -S.
DEFAULT_BACKUP_SUFFIX = "~"

# A terminal `cat` of an endless character device must be bounded before
# workspace materialization. Regular files keep the ordinary line-only cap.
CHAR_DEVICE_MAX_BYTES = 8 << 20

# GNU's name for stdin: head and tail's ``==> name <==`` header, and the
# checksum list a ``*sum -c`` diagnostic names.
STDIN_HEADER_NAME = "standard input"

# grep's name for stdin in a match prefix or diagnostic, unless --label
# names another.
GREP_STDIN_LABEL = "(standard input)"

# How long curl and wget wait on a request when the line sets no limit
# of its own.
HTTP_TIMEOUT_SECONDS = 30

# The operand a command reads stdin through when the line names none.
STDIN_OPERAND = PathSpec(virtual="-", directory="-", vfs_path="-")

# GNU ls's window of "recent" times: half a Gregorian year of 365.2425
# days, in seconds. GNU find -ls draws its own line: old past 180 days,
# future past an hour.
LS_RECENT_SECONDS = 31556952 // 2
FIND_OLD_SECONDS = 180 * 24 * 60 * 60
FIND_FUTURE_SECONDS = 60 * 60

# How `find -ls` spells a name: findutils escapes these so the row
# stays one line and re-parseable.
FIND_LS_ESCAPES = {
    "\\": "\\\\",
    " ": "\\ ",
    '"': '\\"',
    "\n": "\\n",
    "\t": "\\t",
    "\r": "\\r",
    "\a": "\\a",
    "\b": "\\b",
    "\f": "\\f",
    "\v": "\\v",
}

# FileStat.extra key marking an `ls` row whose stat failed: the listing
# named the entry, so GNU keeps its row, and every fact only a stat
# supplies prints as UNKNOWN_STAT_FIELD. Its type is a directory's when
# the listing slash-marked it, and unknown otherwise.
STAT_FAILED_KEY = "stat_failed"

# What a column prints for a fact nothing reports, such as another
# session's owner in ps.
UNKNOWN_NAME = "-"

# What stat prints for an id the user database holds no name for.
UNKNOWN_ID_NAME = "UNKNOWN"

TRUNCATION_NOTICE = "output truncated at limit"

# The number glibc's strtod reads in the C locale, and strtold with it:
# blanks (isspace, so CR and TAB count), a sign, then a hex float, a
# decimal float, inf or infinity, or nan with an optional (chars) tag,
# any case. The groups are the sign, the hex float, the decimal float,
# inf and nan. A match is the longest number at the front of a word,
# which is what strtod consumes; a GNU tool that reads its value through
# xstrtod refuses any leftover, trailing blanks included.
STRTOD = re.compile(
    r"[ \t\n\v\f\r]*([+-]?)(?:"
    r"(0[xX](?:[0-9a-fA-F]+(?:\.[0-9a-fA-F]*)?|\.[0-9a-fA-F]+)"
    r"(?:[pP][+-]?[0-9]+)?)"
    r"|((?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)"
    r"|([iI][nN][fF](?:[iI][nN][iI][tT][yY])?)"
    r"|([nN][aA][nN](?:\([0-9A-Za-z_]*\))?))"
)

INT_MAX = 2**31 - 1
