# policy

What governs a line before and after it runs.

| File           | Pins                                                                                                                                                                                                                                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routing.json` | route policy and the `pre_execute` stage: per-line machine arguments, a route program's answers and failures, one that reads the workspace, one that reads a command's own `NAME=value` prefix, a coded placement, a Deny over a Route, placements that disagree, admission before placement, `add_machine`, narrowed captures, nested evals |
| `hooks.json`   | `pre_command`, `pre_vfs`, `post_vfs` and `post_execute` hooks: locks, seals, redaction, caps, error modes, failing closed                                                                                                                                                                                                                    |
| `sync.json`    | the same hooks written as plain functions                                                                                                                                                                                                                                                                                                    |
| `limits.json`  | output caps per command, truncating or failing, across lists and pipelines; an interpreter's timeout, named after the command                                                                                                                                                                                                                |
| `paths.json`   | a hidden path, a path rule and a read-only mount refuse a program's open as they refuse `ws.vfs` and the shell, and a listing leaves the hidden name out, a hidden mount's included; a hidden link in front of a `..` is as missing to the shell and a host program as any hidden name                                                       |

`cached_reads.json` warms file caches and retained descriptors, then changes hides,
path denials and pre/post-VFS hooks before reading again. It checks commands, Git,
facade calls, host handles, MountCore and FUSE callbacks on RAM and disk. Backend
read counters distinguish retained reads from refetches. Guest programs exercise
current hook refusals; changing their session permissions cancels the invocation,
and restoring access permits a new invocation. Control-file hooks and retained
handle steps are SDK-only fixtures, so the CLI/daemon runner skips them. Retained
metadata is checked before and after unlink, hide and stat-hook refusal.

`indexed.json` runs the built-in commands over a custom VFS with grouped search
and batched reads. It checks mixed and nested mounts, backend calls, candidate
limits, access checks, line windows, filtered walks and archive contents.
Set `read_many_complete` on an indexed mount to return rows for directories
as well as files. A completed batch then skips only missing paths.

`search_outcomes.json` pins every way the search of one folder can end. Each
command searches `/db/a /db/b /db/c`, and `/db/b` is the one that goes wrong:
its index fails, declines, raises a policy error, stops at a limit or fails on
a later page. `/db` is read a page at a time and `/any` is read whole. Commands
with `-lv` ask the index only whether it refuses, and then read every file. The
counts say how often the index was asked and that no searched folder was listed
in its place; the one `readdir` of an `rg` line is of the folder above, for its
ignore files.

A case whose id ends in `_today` pins a known fault, so that a fix shows up as
a changed case. Its output is not a contract:

- `files_without_a_match_differ_on_an_index_file_error_today`
- `an_index_that_cancels_itself_ends_the_line_without_a_word_today` (Python)

`search_fault_mixes.json` puts the ways a folder's search can go wrong side by
side: every pair of eight states, and every pair at the ends of five folders,
which ask `files_containing` in two batches. `gen_search_fault_mixes.py` writes
it, with expected results from a model of the rule and not from Mirage. Change
the script and run it; never edit the file.

```bash
python3 integ/runtime/gen_search_fault_mixes.py
```

With `--folders 3 --output PATH` it writes every mix of three folders. In
`five_folders_hook_denied_first_hook_fails_last_today`, a known fault, a denial
in the first batch leaves the last folder's `files_containing` unasked, so the
folder is read instead of reported.

`shortcuts.json` exercises native head, tail, line count, checksum, search and
follow operations with no hooks, then checks cold and warm reads under separately
registered pre- and post-VFS hooks. Recursive search includes inverse matches and
files without matches, so a native index cannot reveal a denied file.

Set `world.track_reads` to `true` to count VFS calls in these fixtures. Each
step checks only the keys in `expect.backend_counts`, summed across mounts.
For example, `{"search_files": 1, "search_hits": 2, "read": 0}` means one
index lookup yielded two candidates before filtering and no individual reads.
`batch_files` counts files yielded by `read_many` and `tree_entries` counts
entries returned by `read_tree`. These counts measure VFS work, independent
of how many HTTP requests a service makes.

Use `backend_reads` for counts by path and `native_calls` for the exact call
sequence within each mount. Set `inline_cap` on an indexed mount to limit
how many bytes the fixture can return with the candidates. `fail_search` names
the folder whose search fails and `fail_with` how, `fail_after` sends that many
rows first, `fail_containing` gives the index a `files_containing` hook that
fails for one folder. `folders` gives each of several folders its own such
flags, where one that would name the folder is `true` instead. `always_named`
lists file names it returns whatever their text.
