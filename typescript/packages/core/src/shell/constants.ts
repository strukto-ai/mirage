// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { compareCodePoints } from '../utils/sort.ts'
import { BuiltinGroup, BuiltinTier, NodeType, ShellBuiltin } from './types.ts'

// A word that reads as itself in an argument list: no quoting, expansion,
// glob, brace or tilde character, ASCII only. Its fields are its text, so the
// shell is framed as for any word but not asked to expand it.
export const PLAIN_WORD = /^[A-Za-z0-9_./:%+,=@-]+$/
export const PLAIN_WORD_TYPES: ReadonlySet<string> = new Set([
  NodeType.WORD,
  NodeType.COMMAND_NAME,
  NodeType.NUMBER,
])

// How deep the shell may re-enter itself: function calls, sourced files,
// `eval` lines and nested shells (`bash -c`, a script) together. bash limits
// none of them unless FUNCNEST names a limit on functions; mirage serves every
// session from one process, where `f(){ echo $(f); }; f` or a file sourcing
// itself would take the memory they all share, so a re-entry this deep is
// refused, and FUNCNEST may only lower the limit on functions. Python's stack
// holds a body nesting three compound commands (about 30 frames a level) this
// deep.
export const NESTING_MAX = 32

// The descriptors the shell models: stdin, stdout and stderr, and no
// table above them. A redirect naming any other number is refused before
// it does anything (`shell/descriptors.ts`), because the old fall-through
// aliased fd 3 onto stdout and `exec 3>&-` closed the session's stdout.
// FD_BOTH is `Redirect.fd` for `&>`; FD_CLOSE is `Redirect.target` for
// `>&-`.
export const FD_STDIN = 0
export const FD_STDOUT = 1
export const FD_STDERR = 2
export const FD_BOTH = -1
export const FD_CLOSE = -1

// The paths that name a standard descriptor, as Linux gives them, and the
// folder whose entries name each descriptor by its number: bash opens a
// redirect onto one as the descriptor it stands for.
export const DESCRIPTOR_PATHS: Readonly<Record<string, number>> = {
  '/dev/stdin': 0,
  '/dev/stdout': 1,
  '/dev/stderr': 2,
}
export const DESCRIPTOR_FOLDER = '/dev/fd/'
// The paths an operand names standard input by.
export const STDIN_PATHS: ReadonlySet<string> = new Set(['/dev/stdin', '/dev/fd/0'])
// The link that names standard input, and what it links to on Linux: the
// descriptor's own entry, which names whatever standard input has open.
export const STDIN_LINK = '/dev/stdin'
export const STDIN_LINK_TARGET = '/proc/self/fd/0'
// The descriptor's own entry as an operand names it: a link to what the
// descriptor has open, and no entry at all when none is.
export const STDIN_ENTRY = '/dev/fd/0'
// What standard input is when no input was given: the null device.
export const NULL_DEVICE = '/dev/null'
// What the descriptor's entry names a pipe by, as Linux names one by its
// inode; mirage's pipes have none, so every one is the same.
export const PIPE_LINK = 'pipe:[0]'
// The size Linux reports for a descriptor's entry, whatever it names.
export const DESCRIPTOR_LINK_SIZE = 64
// The links a walk through standard input's names meets on Linux: /dev/fd
// points at the running process's descriptor folder, and /proc/self at that
// process's own folder under /proc.
export const DESCRIPTOR_FOLDER_LINK = '/dev/fd'
export const DESCRIPTOR_FOLDER_TARGET = '/proc/self/fd'
export const PROC_ROOT = '/proc'
export const PROC_SELF = '/proc/self'

// Builtins that read and write no file of their own, so a write redirect on
// one can wait for their output: nothing they do can see a target emptied
// early. `printf -v` assigns a variable instead, and is opened first like any
// other command (`redirect.ts`).
export const OUTPUT_ONLY_BUILTINS: ReadonlySet<string> = new Set([
  'echo',
  'printf',
  'true',
  'false',
  ':',
])

// FUNCNAME reads the frames on the call stack (`SessionState.functionNames`),
// which the variable store does not hold.
export const FUNCNAME = 'FUNCNAME'
export const PPID = 'PPID'

// What a bash shell sets of itself as it starts, as the pinned bash 5.2.37
// does: its version as text and as a readonly array of its parts, and how
// deeply it is nested, exported (`SHLVL`).
export const BASH_VERSION = 'BASH_VERSION'
export const BASH_VERSINFO = 'BASH_VERSINFO'
export const SHLVL = 'SHLVL'
export const VERSION_TEXT = '5.2.37(1)-release'
export const VERSION_PARTS = ['5', '2', '37', '1', 'release', 'x86_64-pc-linux-gnu'] as const

// The uid the shell runs as, which bash sets readonly at startup.
export const UID = 'UID'
export const EUID = 'EUID'
// What the shell calls itself when no script is running, bash's "bash".
// A nested `bash`/`sh` overrides it through SessionState.scriptName, and
// `SessionState.argv0` is the one place the two are folded together.
export const SHELL_ARGV0 = 'mirage'

// Where Mirage's own programs are: every program a session can run has a
// file here (the /usr/bin view mount), which PATH reaches as it reaches any
// directory, and which which, type and command -v report.
export const BIN_PREFIX = '/usr/bin'

// Debian's /bin, a link to usr/bin, so `/bin/ls` and a PATH that reaches /bin
// find what /usr/bin holds. Every namespace starts with it unless something
// already stands at /bin (`Namespace.ensureLoaded`); mirage-rs's node table
// seeds it with its target.
export const BIN_LINK = '/bin'

// The PATH a session starts with: the one Debian's login, Docker images and
// E2B hand root, so `echo "$PATH"` reads as it does on a machine.
export const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

// The PATH that finds the standard utilities whatever PATH holds, which
// `command -p` searches: glibc's on debian:stable-slim, as `getconf PATH`
// prints it.
export const STANDARD_PATH = '/bin:/usr/bin'

// The IFS a shell starts with, what an unset IFS splits on, and the
// characters of any IFS that count as its whitespace.
export const IFS_DEFAULT = ' \t\n'

// What bash says when fork(2) fails with EAGAIN, as at `ulimit -u`: the
// forking shell abandons the rest of its line with status 254 (bash 5.2,
// pinned in debian:stable-slim), and a subshell dying of it reports 254 to
// its parent. A session's `processes.max` is the cap here. bash first
// retries with backoff, printing `fork: retry:`; the refusal here is
// immediate.
export const FORK_FAILED = 'bash: fork: Resource temporarily unavailable\n'
export const FORK_FAILED_STATUS = 254

// The statuses a command ends with when it did not run its course, as bash
// and coreutils report them: GNU timeout's 124 (also a line past its timeout
// budget), 126 for a command found but refused (not executable, a policy
// deny, a runtime that would not take it, an argument list too long), 127 for
// one not found, and 128 + the signal for an interrupt (SIGINT) or a write to
// a closed pipe (SIGPIPE).
export const TIMEOUT_STATUS = 124
export const CANNOT_EXECUTE_STATUS = 126
export const NOT_FOUND_STATUS = 127
export const INTERRUPTED_STATUS = 130
export const SIGPIPE_STATUS = 141

// Node types whose failure never triggers `set -e` by shape alone.
// Lists are NOT exempt: bash exits when the command after the final
// `&&`/`||` fails; short-circuit failures set SessionState.errexitImmune
// instead, so the executor loops skip only those.
export const ERREXIT_EXEMPT_TYPES: ReadonlySet<string> = new Set<string>([NodeType.NEGATED_COMMAND])

// Statements whose failure the ERR trap does not answer again: a group,
// `if`, a loop and `case` ran it for their own failing command already, and
// an `&&`/`||` list for its right command. A subshell and a function call
// are answered, since the trap is hidden inside them unless `set -E`
// (pinned against bash 5.2.37).
export const ERR_TRAP_EXEMPT_TYPES: ReadonlySet<string> = new Set<string>([
  ...ERREXIT_EXEMPT_TYPES,
  NodeType.LIST,
  NodeType.COMPOUND_STATEMENT,
  NodeType.IF_STATEMENT,
  NodeType.WHILE_STATEMENT,
  NodeType.FOR_STATEMENT,
  NodeType.C_STYLE_FOR_STATEMENT,
  NodeType.CASE_STATEMENT,
])

// Every letter bash's `set` accepts, mapped to the `-o` name it is a
// synonym for. The full table is here rather than only the letters
// mirage acts on, because a letter left out is silently dropped: `set -C`
// read as "no such option, ignore" is exactly the silent-accept the
// fail-loud rule exists to stop, and it made noclobber unreachable by its
// own letter while `set -o noclobber` worked.
export const SET_FLAG_TO_OPTION: Readonly<Record<string, string>> = Object.freeze({
  a: 'allexport',
  b: 'notify',
  e: 'errexit',
  f: 'noglob',
  h: 'hashall',
  k: 'keyword',
  m: 'monitor',
  n: 'noexec',
  p: 'privileged',
  t: 'onecmd',
  u: 'nounset',
  v: 'verbose',
  x: 'xtrace',
  B: 'braceexpand',
  C: 'noclobber',
  E: 'errtrace',
  H: 'histexpand',
  P: 'physical',
  T: 'functrace',
})

// Every name GNU's `set -o` accepts, pinned from `set -o` on
// debian:stable-slim. mirage acts on a few and stores the rest, mirroring
// how a cluster letter naming no option is kept rather than refused. A
// name absent from here is the one thing bash rejects outright, and it
// rejects it with exit 2 — which is what keeps a silently-ignored
// `set -o physical` from looking supported.
export const SET_OPTION_NAMES: ReadonlySet<string> = new Set([
  'allexport',
  'braceexpand',
  'emacs',
  'errexit',
  'errtrace',
  'functrace',
  'hashall',
  'histexpand',
  'history',
  'ignoreeof',
  'interactive-comments',
  'keyword',
  'monitor',
  'noclobber',
  'noexec',
  'noglob',
  'nolog',
  'notify',
  'nounset',
  'onecmd',
  'physical',
  'pipefail',
  'posix',
  'privileged',
  'verbose',
  'vi',
  'xtrace',
])

// What each option reads as before anything sets it, pinned from
// `bash -c 'set -o'` on debian:stable-slim (5.2.37). Only three are on,
// and all three are on for a non-interactive shell too, so this is the
// table `set -o` prints rather than an interactive shell's.
export const SET_OPTION_DEFAULTS: ReadonlyMap<string, boolean> = new Map(
  [...SET_OPTION_NAMES]
    .sort(compareCodePoints)
    .map((name) => [name, ['braceexpand', 'hashall', 'interactive-comments'].includes(name)]),
)

// Every name GNU's `shopt` accepts and what it reads as before anything
// sets it, pinned from `bash -c shopt` on debian:stable-slim (5.2.37),
// in bash's own listing order. Kept apart from SET_OPTION_NAMES because
// bash keeps two vocabularies, `set -o` and `shopt`, with `shopt -o` as
// the one bridge.
export const SHOPT_DEFAULTS: ReadonlyMap<string, boolean> = new Map([
  ['autocd', false],
  ['assoc_expand_once', false],
  ['cdable_vars', false],
  ['cdspell', false],
  ['checkhash', false],
  ['checkjobs', false],
  ['checkwinsize', true],
  ['cmdhist', true],
  ['compat31', false],
  ['compat32', false],
  ['compat40', false],
  ['compat41', false],
  ['compat42', false],
  ['compat43', false],
  ['compat44', false],
  ['complete_fullquote', true],
  ['direxpand', false],
  ['dirspell', false],
  ['dotglob', false],
  ['execfail', false],
  ['expand_aliases', false],
  ['extdebug', false],
  ['extglob', false],
  ['extquote', true],
  ['failglob', false],
  ['force_fignore', true],
  ['globasciiranges', true],
  ['globskipdots', true],
  ['globstar', false],
  ['gnu_errfmt', false],
  ['histappend', false],
  ['histreedit', false],
  ['histverify', false],
  ['hostcomplete', true],
  ['huponexit', false],
  ['inherit_errexit', false],
  ['interactive_comments', true],
  ['lastpipe', false],
  ['lithist', false],
  ['localvar_inherit', false],
  ['localvar_unset', false],
  ['login_shell', false],
  ['mailwarn', false],
  ['no_empty_cmd_completion', false],
  ['nocaseglob', false],
  ['nocasematch', false],
  ['noexpand_translation', false],
  ['nullglob', false],
  ['patsub_replacement', true],
  ['progcomp', true],
  ['progcomp_alias', false],
  ['promptvars', true],
  ['restricted_shell', false],
  ['shift_verbose', false],
  ['sourcepath', true],
  ['varredir_close', false],
  ['xpg_echo', false],
])

export const GROUP_TIER: ReadonlyMap<BuiltinGroup, BuiltinTier> = new Map<
  BuiltinGroup,
  BuiltinTier
>([
  [BuiltinGroup.WORKING_DIRECTORY, BuiltinTier.GRAMMAR],
  [BuiltinGroup.VARIABLES, BuiltinTier.GRAMMAR],
  [BuiltinGroup.SHELL_STATE, BuiltinTier.GRAMMAR],
  [BuiltinGroup.CONDITIONS, BuiltinTier.GRAMMAR],
  [BuiltinGroup.OUTPUT, BuiltinTier.GRAMMAR],
  [BuiltinGroup.RUNNING_LINES, BuiltinTier.GRAMMAR],
  [BuiltinGroup.NAME_LOOKUP, BuiltinTier.GRAMMAR],
  [BuiltinGroup.CONTROL_FLOW, BuiltinTier.GRAMMAR],
  [BuiltinGroup.ENVIRONMENT, BuiltinTier.TOOL],
  [BuiltinGroup.MANUALS_AND_HISTORY, BuiltinTier.TOOL],
  [BuiltinGroup.JOB_CONTROL, BuiltinTier.TOOL],
  [BuiltinGroup.CLOCK, BuiltinTier.TOOL],
  [BuiltinGroup.NESTED_SHELLS, BuiltinTier.TOOL],
  [BuiltinGroup.INTERPRETERS, BuiltinTier.TOOL],
  [BuiltinGroup.COMMAND_RUNNERS, BuiltinTier.TOOL],
])

// One row per ShellBuiltin. shell/types.test.ts pins that the rows cover
// the enum, that every group is used, and that the tier sets below are
// the rows' partition, so a new member has to be filed here on purpose.
export const BUILTIN_GROUP: ReadonlyMap<ShellBuiltin, BuiltinGroup> = new Map<
  ShellBuiltin,
  BuiltinGroup
>([
  [ShellBuiltin.PWD, BuiltinGroup.WORKING_DIRECTORY],
  [ShellBuiltin.CD, BuiltinGroup.WORKING_DIRECTORY],
  [ShellBuiltin.EXPORT, BuiltinGroup.VARIABLES],
  [ShellBuiltin.UNSET, BuiltinGroup.VARIABLES],
  [ShellBuiltin.LOCAL, BuiltinGroup.VARIABLES],
  [ShellBuiltin.DECLARE, BuiltinGroup.VARIABLES],
  [ShellBuiltin.TYPESET, BuiltinGroup.VARIABLES],
  [ShellBuiltin.READONLY, BuiltinGroup.VARIABLES],
  [ShellBuiltin.SET, BuiltinGroup.VARIABLES],
  [ShellBuiltin.READ, BuiltinGroup.VARIABLES],
  [ShellBuiltin.MAPFILE, BuiltinGroup.VARIABLES],
  [ShellBuiltin.READARRAY, BuiltinGroup.VARIABLES],
  [ShellBuiltin.SHIFT, BuiltinGroup.VARIABLES],
  [ShellBuiltin.GETOPTS, BuiltinGroup.VARIABLES],
  [ShellBuiltin.LET, BuiltinGroup.VARIABLES],
  [ShellBuiltin.TRAP, BuiltinGroup.SHELL_STATE],
  [ShellBuiltin.SHOPT, BuiltinGroup.SHELL_STATE],
  [ShellBuiltin.UMASK, BuiltinGroup.SHELL_STATE],
  [ShellBuiltin.ALIAS, BuiltinGroup.SHELL_STATE],
  [ShellBuiltin.UNALIAS, BuiltinGroup.SHELL_STATE],
  [ShellBuiltin.EXEC, BuiltinGroup.SHELL_STATE],
  [ShellBuiltin.TEST, BuiltinGroup.CONDITIONS],
  [ShellBuiltin.BRACKET, BuiltinGroup.CONDITIONS],
  [ShellBuiltin.DOUBLE_BRACKET, BuiltinGroup.CONDITIONS],
  [ShellBuiltin.ECHO, BuiltinGroup.OUTPUT],
  [ShellBuiltin.PRINTF, BuiltinGroup.OUTPUT],
  [ShellBuiltin.SOURCE, BuiltinGroup.RUNNING_LINES],
  [ShellBuiltin.DOT, BuiltinGroup.RUNNING_LINES],
  [ShellBuiltin.EVAL, BuiltinGroup.RUNNING_LINES],
  [ShellBuiltin.COMMAND, BuiltinGroup.RUNNING_LINES],
  [ShellBuiltin.BUILTIN, BuiltinGroup.RUNNING_LINES],
  [ShellBuiltin.TYPE, BuiltinGroup.NAME_LOOKUP],
  [ShellBuiltin.WHICH, BuiltinGroup.NAME_LOOKUP],
  [ShellBuiltin.HELP, BuiltinGroup.NAME_LOOKUP],
  [ShellBuiltin.HASH, BuiltinGroup.NAME_LOOKUP],
  [ShellBuiltin.TRUE, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.FALSE, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.COLON, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.BREAK, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.CONTINUE, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.RETURN, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.EXIT, BuiltinGroup.CONTROL_FLOW],
  [ShellBuiltin.PRINTENV, BuiltinGroup.ENVIRONMENT],
  [ShellBuiltin.ENV, BuiltinGroup.ENVIRONMENT],
  [ShellBuiltin.WHOAMI, BuiltinGroup.ENVIRONMENT],
  [ShellBuiltin.MAN, BuiltinGroup.MANUALS_AND_HISTORY],
  [ShellBuiltin.HISTORY, BuiltinGroup.MANUALS_AND_HISTORY],
  [ShellBuiltin.WAIT, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.KILL, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.JOBS, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.DISOWN, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.PS, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.PGREP, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.PKILL, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.PIDOF, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.KILLALL, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.FREE, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.UPTIME, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.TOP, BuiltinGroup.JOB_CONTROL],
  [ShellBuiltin.SLEEP, BuiltinGroup.CLOCK],
  [ShellBuiltin.BASH, BuiltinGroup.NESTED_SHELLS],
  [ShellBuiltin.SH, BuiltinGroup.NESTED_SHELLS],
  [ShellBuiltin.PYTHON, BuiltinGroup.INTERPRETERS],
  [ShellBuiltin.PYTHON3, BuiltinGroup.INTERPRETERS],
  [ShellBuiltin.NODE, BuiltinGroup.INTERPRETERS],
  [ShellBuiltin.JS, BuiltinGroup.INTERPRETERS],
  [ShellBuiltin.XARGS, BuiltinGroup.COMMAND_RUNNERS],
  [ShellBuiltin.TIMEOUT, BuiltinGroup.COMMAND_RUNNERS],
])

// The commands that start a shell of their own, a process whose own programs
// a signal it ignores still reaches. Mirrors Python's NESTED_SHELLS.
export const NESTED_SHELLS: ReadonlySet<string> = new Set<string>(
  [...BUILTIN_GROUP].filter(([, g]) => g === BuiltinGroup.NESTED_SHELLS).map(([b]) => b),
)

// What every bash ignores, interactive or not: a QUIT stops the program a
// shell runs right now, never the shell. Mirrors Python's
// SHELL_IGNORED_SIGNALS.
export const SHELL_IGNORED_SIGNALS: ReadonlySet<number> = new Set([3])

// Linux's signal numbers by the names bash 5.2 gives them in `kill -l` and
// `trap -l` (debian:stable-slim). 32 and 33 have no name; 34 to 64 are the
// realtime range, named from its two ends. Mirrors Python's SIGNALS.
export const SIGNALS: ReadonlyMap<number, string> = new Map([
  [1, 'HUP'],
  [2, 'INT'],
  [3, 'QUIT'],
  [4, 'ILL'],
  [5, 'TRAP'],
  [6, 'ABRT'],
  [7, 'BUS'],
  [8, 'FPE'],
  [9, 'KILL'],
  [10, 'USR1'],
  [11, 'SEGV'],
  [12, 'USR2'],
  [13, 'PIPE'],
  [14, 'ALRM'],
  [15, 'TERM'],
  [16, 'STKFLT'],
  [17, 'CHLD'],
  [18, 'CONT'],
  [19, 'STOP'],
  [20, 'TSTP'],
  [21, 'TTIN'],
  [22, 'TTOU'],
  [23, 'URG'],
  [24, 'XCPU'],
  [25, 'XFSZ'],
  [26, 'VTALRM'],
  [27, 'PROF'],
  [28, 'WINCH'],
  [29, 'IO'],
  [30, 'PWR'],
  [31, 'SYS'],
])

export const SIGRTMIN = 34
export const SIGRTMAX = 64

// How bash names a signal that ended a command in its report line
// (debian:stable-slim, bash 5.2), for each signal whose default ends a
// process; the realtime range is "Real-time signal" and its offset from
// RTMIN. Mirrors Python's SIGNAL_DESCRIPTIONS.
export const SIGNAL_DESCRIPTIONS: ReadonlyMap<number, string> = new Map([
  [1, 'Hangup'],
  [2, 'Interrupt'],
  [3, 'Quit'],
  [4, 'Illegal instruction'],
  [5, 'Trace/breakpoint trap'],
  [6, 'Aborted'],
  [7, 'Bus error'],
  [8, 'Floating point exception'],
  [9, 'Killed'],
  [10, 'User defined signal 1'],
  [11, 'Segmentation fault'],
  [12, 'User defined signal 2'],
  [13, 'Broken pipe'],
  [14, 'Alarm clock'],
  [15, 'Terminated'],
  [16, 'Stack fault'],
  [24, 'CPU time limit exceeded'],
  [25, 'File size limit exceeded'],
  [26, 'Virtual timer expired'],
  [27, 'Profiling timer expired'],
  [29, 'I/O possible'],
  [30, 'Power failure'],
  [31, 'Bad system call'],
])

// The signals no report names when they end a job's last process: INT and
// PIPE end it silently, TERM as "Terminated" alone in the foreground.
export const UNREPORTED_SIGNALS: ReadonlySet<number> = new Set([2, 13])
export const SIGHUP = 1
export const SIGINT = 2
export const SIGTERM = 15
export const SIGKILL = 9
export const SIGPIPE = 13
export const SIGCHLD = 17
export const SIGSTOP = 19
export const SIGCONT = 18

// Signals whose default action leaves a process running.
export const CONTINUE_SIGNALS: ReadonlySet<number> = new Set([0, SIGCHLD, 18, 23, 28])

// The job-control stops.
export const STOP_SIGNALS: ReadonlySet<number> = new Set([SIGSTOP, 20, 21, 22])
