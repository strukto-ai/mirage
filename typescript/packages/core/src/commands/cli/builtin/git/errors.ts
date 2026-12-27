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

import { compareCodePoints } from '../../../../utils/sort.ts'
import { HELP_EXIT, USAGE_EXIT } from '../../constants.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import type { FsCondition } from '../../../../errors/types.ts'

// git exits 128 for every fatal, which is neither the argparse usage exit (2)
// nor the generic command failure (1) the CLI dispatcher applies to a thrown
// handler error. Leaves therefore return this code themselves rather than
// throwing into the dispatcher's catch-all.
export const FATAL_EXIT = 128
// git closes each of these with a line naming the config knob that turns it
// off. Kept verbatim so the advice reads the same whether an agent hit real git
// or this one.
const ADVICE_IGNORED =
  'hint: Disable this message with "git config set advice.addIgnoredFile false"'
const ADVICE_EMPTY_PATHSPEC =
  'hint: Disable this message with "git config set advice.addEmptyPathspec false"'
const ADVICE_SPARSE =
  'hint: If you intend to update such entries, try one of the following:\n' +
  'hint: * Use the --sparse option.\n' +
  'hint: * Disable or modify the sparsity rules.\n' +
  'hint: Disable this message with "git config set advice.updateSparsePath false"'
const ADVICE_REF_FORMAT = 'hint: See `man git check-ref-format`'
const ADVICE_REF_SYNTAX = 'hint: Disable this message with "git config set advice.refSyntax false"'

/**
 * Base for a git fatal: rendered as `fatal: <message>`, exit 128.
 *
 * Subclasses override `prefix`, `exitCode` and `stream` when git words their case
 * differently, so every verb can keep one `instanceof GitError` arm and the
 * rendering stays in one place. A null prefix prints the message alone, which is
 * what git does when the refusal is a report rather than an error ("nothing to
 * commit"), and such a report goes to stdout because that is where the report it
 * replaces would have gone.
 *
 * `report` is the other half of a refusal git splits across both streams: the
 * sentence saying it refused goes to stderr, and the per-path diagnosis naming
 * what is in the way goes to stdout, which is where the same lines would have
 * gone had the command run.
 */
export class GitError extends Error {
  readonly prefix: string | null = 'fatal'
  readonly exitCode: number = FATAL_EXIT
  readonly stream: 'stdout' | 'stderr' = 'stderr'
  report = ''
  /** What the verb had said on stderr before it refused, such as the advice about skip-worktree entries. */
  warned = ''
}

/**
 * No `.git` at the start point or above it, up to the mount root.
 *
 * `gitfile` says that the path is a `.git` file, which leads to no repository
 * (git 2.56).
 */
export class NotARepositoryError extends GitError {
  constructor(
    readonly gitdir: string | null = null,
    gitfile = false,
  ) {
    // One call: a bundle that lowers the field cannot follow several.
    super(
      gitdir === null
        ? 'not a git repository (or any of the parent directories): .git'
        : gitfile
          ? `gitfile does not point to a valid repository: ${gitdir}`
          : `not a git repository: '${gitdir}'`,
    )
  }
}

/** A `.git` file that is not a `gitdir:` pointer. */
export class InvalidGitFileError extends GitError {
  constructor(path: string) {
    super(`invalid gitfile format: ${path}`)
  }
}

/**
 * Base for a revision that names nothing.
 *
 * git says why, except with `--` on the line, where every one of them is a bad
 * revision (git 2.50.1).
 */
export class UnresolvedRevisionError extends GitError {}

/**
 * A revision that resolves to nothing.
 *
 * git answers every unresolvable revision with one wording, whether the ref is
 * unknown, the short sha matches nothing, or an ancestry step walked off the end
 * of history (pinned against git 2.47.3 for `show`, `log` and `rev-parse`
 * alike).
 */
export class AmbiguousArgumentError extends UnresolvedRevisionError {
  constructor(revision: string) {
    super(
      `ambiguous argument '${revision}': unknown revision or path not in the ` +
        `working tree.\nUse '--' to separate paths from revisions, like this:\n` +
        `'git <command> [<revision>...] -- [<file>...]'`,
    )
  }
}

/**
 * A walk with nothing to start from: the line names no revision, and the branch
 * has no commit (git 2.50.1).
 *
 * @param branch the branch HEAD is on
 */
export class UnbornBranchError extends GitError {
  constructor(branch: string) {
    super(`your current branch '${branch}' does not have any commits yet`)
  }
}

/**
 * A negated revision (`^<rev>`) that resolves to nothing.
 *
 * git words this one differently from a plain unknown revision, and refuses a
 * negated range (`^A..B`) the same way (pinned against git 2.50).
 */
export class BadRevisionError extends GitError {
  constructor(revision: string) {
    super(`bad revision '${revision}'`)
  }
}

/**
 * A walk's operand, with no `--` on the line, that names both a revision and a
 * file in the working tree, which git refuses to guess between (pinned against
 * git 2.47.3).
 */
export class RevisionAndFilenameError extends GitError {
  constructor(operand: string) {
    super(
      `ambiguous argument '${operand}': both revision and filename\n` +
        `Use '--' to separate paths from revisions, like this:\n` +
        `'git <command> [<revision>...] -- [<file>...]'`,
    )
  }
}

/** An option after a line's first path, where git takes only paths (git 2.50.1). */
export class LateOptionError extends GitError {
  constructor(option: string) {
    super(`option '${option}' must come before non-option arguments`)
  }
}

/**
 * An operand after a walk's first path, with no `--` on the line, that names
 * nothing in the working tree (pinned against git 2.47.3).
 */
export class NoSuchPathError extends GitError {
  constructor(operand: string) {
    super(
      `${operand}: no such path in the working tree.\n` +
        `Use 'git <command> -- <path>...' to specify paths that do not exist locally.`,
    )
  }
}

/** `diff A...B` between two histories that share no commit. */
export class NoMergeBaseError extends GitError {
  constructor(revision: string) {
    super(`${revision}: no merge base`)
  }
}

/** A boolean config variable whose value git cannot read as one. */
export class BadConfigValueError extends GitError {
  constructor(value: string, key: string) {
    super(`bad boolean config value '${value}' for '${key}'`)
  }
}

/** A config value an integer type cannot read. */
export class BadNumericConfigError extends GitError {
  constructor(value: string, key: string, reason: string) {
    super(`bad numeric config value '${value}' for '${key}': ${reason}`)
  }
}

/** A config file git cannot read, by the number of the line it gave up on. */
export class BadConfigLineError extends GitError {
  constructor(line: number, shown: string) {
    super(`bad config line ${String(line)} in ${shown}`)
  }
}

/**
 * A config file with a section name git cannot read, as `git config` says when it
 * writes; elsewhere it is a bad line (git 2.50.1). `name` is the name as far as
 * git read it.
 */
export class BadConfigHeaderError extends GitError {
  override readonly prefix: string | null = 'error'
  override readonly exitCode: number = 3
  constructor(
    name: string,
    readonly line: number,
    shown: string,
  ) {
    super(`invalid section name '${name}'\nerror: invalid config ${shown}`)
  }
}

/** A `--color` value that is not one git knows. */
export class ColorValueError extends GitError {
  override readonly prefix: string | null = 'error'
  override readonly exitCode: number = USAGE_EXIT
  constructor() {
    super('option `color\' expects "always", "auto", or "never"')
  }
}

/** A `--diff-filter` letter git has no change class for. */
export class DiffFilterError extends GitError {
  override readonly prefix: string | null = 'error'
  override readonly exitCode: number = USAGE_EXIT
  constructor(letter: string, spelled: string) {
    super(`unknown change class '${letter}' in --diff-filter=${spelled}`)
  }
}

/** A config name git cannot read as `section.name`. */
export class ConfigKeyError extends GitError {
  override readonly prefix: string | null = 'error'
  override readonly exitCode: number = 1
}

/** `git config` asked for something its usage rules out. */
export class ConfigUsageError extends GitError {
  override readonly prefix: string | null = 'error'
  override readonly exitCode: number = USAGE_EXIT
}

/** A `-c` git cannot read: it says why, then that it gave up. */
export class CommandLineConfigError extends GitError {
  override readonly prefix: string | null = 'error'
  constructor(reason: string) {
    super(`${reason}\nfatal: unable to parse command-line config`)
  }
}

/**
 * A date flag whose value could not be read.
 *
 * git accepts relative wording (`2 weeks ago`) that mirage does not, so an
 * unreadable value is refused rather than ignored: silently dropping the flag
 * would widen the window instead of narrowing it.
 */
export class BadDateError extends GitError {
  constructor(flag: string, value: string) {
    super(`invalid date format for ${flag}: ${value} (expected ISO-8601 or an epoch second)`)
  }
}

/**
 * A verb that reads or writes files, run with no work tree to enter.
 *
 * git refuses a bare repository and a work tree that is not a directory in the
 * same words (pinned against git 2.54), so a mistyped
 * `--work-tree` is never taken for an empty tree.
 */
export class NotAWorkTreeError extends GitError {
  constructor() {
    super('this operation must be run in a work tree')
  }
}

/**
 * A work tree, or a folder `diff --no-index` compares, holding more files than
 * its mount's `walkLimit`. The scan stops there, and a status or an add over part
 * of the tree would read as one over all of it, so the verb fails instead.
 */
export class WorkTreeLimitError extends GitError {
  constructor(
    readonly limit: number,
    place = 'the work tree',
  ) {
    super(`more than ${String(limit)} files in ${place} (walk_limit)`)
  }
}

/**
 * A verb that writes the index refused by a read-only mount: git takes the
 * index lock before anything else and dies naming it (pinned against git
 * 2.47.3).
 */
export class IndexLockError extends GitError {
  constructor(gitdir: string) {
    super(`Unable to create '${gitdir}/index.lock': Read-only file system`)
  }
}

/**
 * A ref a read-only mount will not let a verb write: git names the ref and the
 * lock it could not take (pinned against git 2.47.3).
 */
export class RefReadOnlyError extends GitError {
  constructor(ref: string, path: string) {
    super(`cannot lock ref '${ref}': Unable to create '${path}.lock': Read-only file system`)
  }
}

/** `symbolic-ref`'s ref transaction refused by a read-only mount, an `error` exiting 1. */
export class SymbolicRefReadOnlyError extends RefReadOnlyError {
  override readonly prefix = 'error'
  override readonly exitCode = 1
}

/** A ref a read-only mount will not let `branch -d` or `tag -d` delete. */
export class RefDeleteReadOnlyError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(ref: string, path: string) {
    super(
      `could not delete reference ${ref}: cannot lock ref '${ref}': ` +
        `Unable to create '${path}.lock': Read-only file system`,
    )
  }
}

/** An annotated tag a read-only mount will not let `tag -a` write. */
export class TagWriteReadOnlyError extends GitError {
  override readonly prefix = null

  constructor() {
    super(
      'error: unable to create temporary file: Read-only file system\n' +
        'error: unable to write tag file\n' +
        'The tag message has been left in .git/TAG_EDITMSG',
    )
  }
}

/**
 * An object `hash-object -w` a read-only mount will not let it write (pinned
 * against git 2.47.3); git prints `(null)` for content read from stdin.
 */
export class ObjectWriteReadOnlyError extends GitError {
  override readonly prefix = null

  constructor(name: string) {
    super(
      'error: unable to create temporary file: Read-only file system\n' +
        `fatal: Unable to add ${name} to database`,
    )
  }
}

/** `clone` into a directory a read-only mount will not let it make. */
export class CloneReadOnlyError extends GitError {
  constructor(directory: string) {
    super(`could not create work tree dir '${directory}': Read-only file system`)
  }
}

/** `fetch` refused by a read-only mount, at FETCH_HEAD; git exits 255. */
export class FetchHeadReadOnlyError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 255

  constructor(path: string) {
    super(`cannot open '${path}': Read-only file system`)
  }
}

/**
 * `init` refused a directory it makes by a read-only mount: git's `perror` of
 * the directory and exit 1, with no prefix.
 */
export class InitReadOnlyError extends GitError {
  override readonly prefix = null
  override readonly exitCode = 1

  constructor(path: string) {
    super(`${path}: Read-only file system`)
  }
}

/** `init` could not create the directory its operand names. */
export class CannotMkdirError extends GitError {
  constructor(path: string, reason = 'Read-only file system') {
    super(`cannot mkdir ${path}: ${reason}`)
  }
}

/**
 * A re-`init` that cannot take the config's lock, on a read-only mount or held
 * by another writer: git's lock error, then the setting it could not make
 * (pinned against git 2.47.3).
 */
export class ConfigLockError extends GitError {
  override readonly prefix = null

  constructor(path: string, reason: FsCondition) {
    super(
      `error: could not lock config file ${path}: ${posixPhrase(reason)}\n` +
        "fatal: could not set 'core.repositoryformatversion' to '0'",
    )
  }
}

/** A lock another writer holds, in git's words for every lock file. */
export class LockExistsError extends GitError {
  constructor(lock: string) {
    super(
      `Unable to create '${lock}': File exists.\n\n` +
        'Another git process seems to be running in this repository, e.g.\n' +
        "an editor opened by 'git commit'. Please make sure all processes\n" +
        'are terminated then try again. If it still fails, a git process\n' +
        'may have crashed in this repository earlier:\n' +
        'remove the file manually to continue.',
    )
  }
}

/** `checkout -b` given paths as well as a start point (pinned against git 2.50.1). */
export class PathsWithBranchError extends GitError {
  constructor(branch: string) {
    super(`Cannot update paths and switch to branch '${branch}' at the same time.`)
  }
}

/**
 * `checkout --detach` given more than a commit: whatever is not one is read as
 * a path, which a detach does not take (pinned against git 2.50.1).
 */
export class DetachPathError extends GitError {
  constructor(path: string) {
    super(`git checkout: --detach does not take a path argument '${path}'`)
  }
}

/** `<rev>:<path>` whose revision names nothing (pinned against git 2.50.1). */
export class InvalidRevisionNameError extends UnresolvedRevisionError {
  constructor(rev: string) {
    super(`invalid object name '${rev}'.`)
  }
}

/**
 * `<rev>:./<path>` where the line has no folder to read it from (git 2.50.1).
 *
 * @param path the path as typed
 * @param root the top of the work tree the path climbs out of, null when the
 *   line runs outside the work tree
 */
export class RelativePathError extends GitError {
  constructor(path: string, root: string | null) {
    super(
      root === null
        ? "relative path syntax can't be used outside working tree"
        : `'${path}' is outside repository at '${root}'`,
    )
  }
}

/**
 * `<rev>:<path>` whose tree has no such path, said differently when the working
 * tree has one, or when the tree has it below the folder the line runs in (git
 * 2.50.1).
 *
 * @param path the path as typed
 * @param rev the revision as typed
 * @param onDisk whether the working tree holds the path
 * @param below where the tree has it below that folder, null when it does not
 */
export class PathNotInRevisionError extends UnresolvedRevisionError {
  /** The sentence without the hint at `below`, which `cat-file` leaves out. */
  readonly plain: string
  constructor(path: string, rev: string, onDisk: boolean, below: string | null = null) {
    const plain = onDisk
      ? `path '${path}' exists on disk, but not in '${rev}'`
      : `path '${path}' does not exist in '${rev}'`
    super(
      below === null
        ? plain
        : `path '${below}' exists, but not '${path}'\n` +
            `hint: Did you mean '${rev}:${below}' aka '${rev}:./${path}'?`,
    )
    this.plain = plain
  }
}

/**
 * `:<path>` the index does not hold, said differently when the working tree
 * does, or when the index has it below the folder the line runs in.
 *
 * @param path the path, repository-relative
 * @param onDisk whether the working tree holds the path
 * @param below where the index has it below that folder, and at which stage
 */
export class PathNotInIndexError extends UnresolvedRevisionError {
  /** The sentence without the hint at `below`, which `cat-file` leaves out. */
  readonly plain: string
  constructor(path: string, onDisk: boolean, below: readonly [string, number] | null = null) {
    const plain = onDisk
      ? `path '${path}' exists on disk, but not in the index`
      : `path '${path}' does not exist (neither on disk nor in the index)`
    const [whole, stage] = below ?? ['', 0]
    super(
      below === null
        ? plain
        : `path '${whole}' is in the index, but not '${path}'\n` +
            `hint: Did you mean ':${String(stage)}:${whole}' aka ':${String(stage)}:./${path}'?`,
    )
    this.plain = plain
  }
}

/** `:<n>:<path>` the index holds at another stage, with git's hint at that one. */
export class PathNotAtStageError extends UnresolvedRevisionError {
  constructor(path: string, stage: number, held: number) {
    super(
      `path '${path}' is in the index, but not at stage ${String(stage)}\n` +
        `hint: Did you mean ':${String(held)}:${path}'?`,
    )
  }
}

/** A branch start point that names nothing (pinned against git 2.50.1). */
export class InvalidObjectNameError extends GitError {
  constructor(name: string) {
    super(`not a valid object name: '${name}'`)
  }
}

/**
 * A branch start point that names something other than a commit: git names the
 * object and its type, then refuses the start point (pinned against git 2.50.1).
 */
export class BranchPointError extends GitError {
  override readonly prefix = 'error'

  constructor(oid: string, type: string, name: string) {
    super(`object ${oid} is a ${type}, not a commit\nfatal: not a valid branch point: '${name}'`)
  }
}

/**
 * A branch started from a name two refs answer to, which git refuses rather
 * than picking one while `core.warnAmbiguousRefs` is on (pinned against git
 * 2.47.3).
 */
export class AmbiguousObjectNameError extends GitError {
  constructor(name: string) {
    super(`ambiguous object name: '${name}'`)
  }
}

/** `rev-parse --abbrev-ref=<mode>` with a mode other than `strict` or `loose`. */
export class AbbrevModeError extends GitError {
  constructor(mode: string) {
    super(`unknown mode for --abbrev-ref: ${mode}`)
  }
}

/**
 * A `@{...}` selector git refuses in its own words, where a name that resolves
 * to nothing would be answered as an unknown revision.
 */
export class SelectorError extends GitError {}

/**
 * `rev-parse --verify` (or `--short`, which implies it) not given exactly one
 * revision that names an object.
 */
export class SingleRevisionError extends GitError {
  constructor() {
    super('Needed a single revision')
  }
}

/** `git reset` in a bare repository, refused in its own words. */
export class BareResetError extends GitError {
  constructor() {
    super('mixed reset is not allowed in a bare repository')
  }
}

/**
 * A relative `core.worktree` that git cannot enter.
 *
 * git resolves one by entering it before any verb runs, so every verb fails,
 * the read-only ones included (pinned against git 2.54).
 */
export class WorkTreeChdirError extends GitError {
  constructor(path: string, reason: FsCondition = 'ENOENT') {
    super(`cannot chdir to '${path}': ${posixPhrase(reason)}`)
  }
}

/**
 * `-C` named a path git could not enter.
 *
 * Two reasons, both in git's own wording: nothing is there, or something is and
 * it is not a directory. The second matters as much as the first, because
 * discovery walks upwards from the start point: a file operand that is merely
 * tolerated finds the repository above it and quietly runs there instead.
 */
export class NoWorkingDirectoryError extends GitError {
  constructor(path: string, reason: FsCondition = 'ENOENT') {
    super(`cannot change to '${path}': ${posixPhrase(reason)}`)
  }
}

/**
 * `checkout -b` given a start point that is not a commit.
 *
 * git blames the start point rather than the branch name, and says so in one
 * sentence naming both, which is more use than the generic "ambiguous argument"
 * the same lookup failure produces elsewhere.
 */
export class BadStartPointError extends GitError {
  constructor(start: string, name: string) {
    super(`'${start}' is not a commit and a branch '${name}' cannot be created from it`)
  }
}

/**
 * `reset` given another commit and no path, which moves HEAD.
 *
 * mirage does not, and doing nothing quietly is the one answer a caller cannot
 * act on: a script reads the zero exit as "HEAD was reset" when it was not.
 * Saying which feature is missing beats reusing "unknown revision" for a
 * revision that is perfectly well known.
 */
export class RevisionResetError extends GitError {
  constructor(revision: string) {
    super(`cannot reset to '${revision}': this build does not move HEAD`)
  }
}

/**
 * A dashed operand, which is a git feature this build does not have.
 *
 * mirage implements a subset of every verb, so an undeclared flag is rarely a
 * typo: it is a real git option (`-p`, `--graph`, `--follow`) arriving at a
 * build that lacks it. Left alone it lands on the revision operand and comes
 * back as "ambiguous argument", which blames the repository for missing a
 * commit rather than mirage for missing a feature, and an agent reading that
 * draws the wrong conclusion. git words the same mistake this way for `log`
 * and `show`.
 */
export class UnrecognizedArgumentError extends GitError {
  constructor(argument: string) {
    super(`unrecognized argument: ${argument}`)
  }
}

/**
 * `commit -a` given paths as well.
 *
 * git refuses the pair before reading anything, naming the first path (pinned
 * against git 2.50).
 */
export class AllWithPathsError extends GitError {
  constructor(path: string) {
    super(`paths '${path} ...' with -a does not make sense`)
  }
}

/**
 * `commit` given paths, which this build does not take.
 *
 * Real git commits only those paths, from the working tree, and leaves the
 * rest of the index staged. mirage commits the whole index, and doing that while
 * the caller named a subset would record changes they never asked to commit, so
 * the operand is refused instead.
 */
export class PartialCommitError extends GitError {
  constructor(path: string) {
    super(
      `cannot commit '${path}' alone: this build commits the whole index; ` +
        `stage it and commit without paths`,
    )
  }
}

/**
 * A pattern that does not compile, named as git names it: where it came from
 * and what the engine said.
 */
export class PatternCompileError extends GitError {
  constructor(origin: string, pattern: string, reason: string) {
    super(`${origin}, '${pattern}': ${reason}`)
  }
}

/**
 * A --pretty/--format value naming no format at all.
 *
 * git's own wording and exit code for a name it has never heard of.
 */
export class BadPrettyError extends GitError {
  constructor(value: string) {
    super(`invalid --pretty format: ${value}`)
  }
}

/**
 * A --pretty/--format preset git has but this build does not.
 *
 * `email`, `mboxrd` and `reference` are real git formats; answering
 * "invalid" for them would gaslight an agent that spelled a valid one, so the
 * refusal says unsupported and names what exists instead.
 */
export class UnsupportedPrettyError extends GitError {
  constructor(value: string) {
    super(
      `unsupported --pretty format: ${value} (this build implements ` +
        `oneline, short, medium, full, fuller, raw and format:/tformat: strings)`,
    )
  }
}

/** A path operand that resolves outside the working tree; `path` is the path in it. */
export class OutsideRepositoryError extends GitError {
  constructor(operand: string, root: string, path = operand) {
    super(`${operand}: '${path}' is outside repository at '${root}'`)
  }
}

/** A path operand that matches nothing in the working tree. */
export class PathspecError extends GitError {
  constructor(pathspec: string) {
    super(`pathspec '${pathspec}' did not match any files`)
  }
}

/**
 * An embedded repository with no commit to record, which `add` refuses,
 * staging nothing at all (git 2.47.3).
 */
export class UnbornEmbeddedError extends GitError {
  override readonly prefix = null

  constructor(path: string) {
    super(`error: '${path}/' does not have a commit checked out\nfatal: adding files failed`)
  }
}

/** A path operand that goes through a symlink, which git tracks as itself (git 2.50.1). */
export class BeyondLinkError extends GitError {
  constructor(pathspec: string) {
    super(`pathspec '${pathspec}' is beyond a symbolic link`)
  }
}

/** A pathspec inside a repository the index records as a gitlink (git 2.47.3). */
export class SubmodulePathspecError extends GitError {
  constructor(pathspec: string, submodule: string) {
    super(`Pathspec '${pathspec}' is in submodule '${submodule}'`)
  }
}

/**
 * An empty pathspec operand, which git refuses rather than reading as
 * everything (pinned against git 2.54).
 */
export class EmptyPathspecError extends GitError {
  constructor() {
    super(
      'empty string is not a valid pathspec. please use . instead if ' +
        'you meant to match all paths',
    )
  }
}

/**
 * Pathspec magic git has but this build does not read: attributes.
 *
 * Matching the operand without them would look like an answer, so the refusal
 * says unsupported and names what is read instead.
 */
export class UnsupportedPathspecError extends GitError {
  constructor(pathspec: string) {
    super(
      `unsupported pathspec magic: ${pathspec} (this build reads ` +
        'top, exclude, glob, literal and icase)',
    )
  }
}

/** Pathspec magic git reads, on a verb that takes no such magic (git 2.50.1). */
export class RefusedMagicError extends GitError {
  constructor(pathspec: string, names: readonly string[]) {
    const listed = names.map((name) =>
      name === 'exclude' ? `'${name}' (mnemonic: '!')` : `'${name}'`,
    )
    super(`${pathspec}: pathspec magic not supported by this command: ${listed.join(', ')}`)
  }
}

/** A Perl pattern's search gave up at PCRE2's match limit. */
export class PatternLimitError extends GitError {
  constructor() {
    super('pcre2_jit_match failed with error code -47: match limit exceeded')
  }
}

/** The file `--output` names cannot be written, for the system's own reason. */
export class UnwritableOutputError extends GitError {
  constructor(path: string, reason: string) {
    super(`could not open '${path}' for writing: ${reason}`)
  }
}

/** A path `diff --no-index` was given that nothing stands at. */
export class InaccessiblePathError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(path: string) {
    super(`Could not access '${path}'`)
  }
}

/**
 * Explicitly named paths that an ignore rule covers.
 *
 * git refuses rather than staging them, because naming an ignored path is far
 * more often a mistake than an intention, and exits 1 rather than its usual 128,
 * the rest of the line staged. Expanding a directory is not the same act: there
 * the ignored files are silently skipped, which is why only operands that name a
 * file reach this.
 */
export class IgnoredPathsError extends GitError {
  override readonly prefix = null
  override readonly exitCode = 1

  constructor(paths: readonly string[]) {
    const listed = [...new Set(paths)].sort(compareCodePoints).join('\n')
    super(
      `The following paths are ignored by one of your .gitignore files:\n` +
        `${listed}\nhint: Use -f if you really want to add them.\n${ADVICE_IGNORED}`,
    )
  }
}

/**
 * Pathspecs that match nothing but skip-worktree entries, which `add`, `rm` and
 * `mv` leave as they are without `--sparse`. Exit 1, the rest of the line done
 * (git 2.50.1).
 */
export class SparsePathsError extends GitError {
  override readonly prefix = null
  override readonly exitCode = 1

  /** @param names the pathspecs as typed, or the paths `mv` found */
  constructor(names: readonly string[]) {
    super(
      'The following paths and/or pathspecs matched paths that exist\n' +
        'outside of your sparse-checkout definition, so will not be\n' +
        `updated in the index:\n${names.join('\n')}\n${ADVICE_SPARSE}`,
    )
  }
}

/**
 * A path `add` or `commit -a` could not read to stage. git names the open
 * that failed and the file it could not index, then gives up on the whole
 * update, and words the end by whether the index already held the path.
 * Pinned against git 2.47.3. Mirrors Python's UnindexableFileError.
 */
export class UnindexableFileError extends GitError {
  override readonly prefix = 'error'

  constructor(name: string, reason: string, tracked: boolean) {
    super(
      `open("${name}"): ${reason}\n` +
        `error: unable to index file '${name}'\n` +
        `fatal: ${tracked ? 'updating' : 'adding'} files failed`,
    )
  }
}

/**
 * A working-tree file `diff` could not read to compare. Pinned against git
 * 2.47.3. Mirrors Python's UnhashableFileError.
 */
export class UnhashableFileError extends GitError {
  override readonly prefix = 'error'

  constructor(name: string, reason: string) {
    super(`open("${name}"): ${reason}\nfatal: cannot hash ${name}`)
  }
}

/**
 * `add` with no pathspec at all. Not an error by exit code: git says what it did
 * not do and exits 0, because nothing went wrong and nothing happened.
 */
export class NothingSpecifiedError extends GitError {
  override readonly prefix = null
  override readonly exitCode = 0

  constructor() {
    super(
      `Nothing specified, nothing added.\nhint: Maybe you wanted to say ` +
        `'git add .'?\n${ADVICE_EMPTY_PATHSPEC}`,
    )
  }
}

/**
 * `commit` with no `-m`.
 *
 * git would open an editor here. A mount has no editor to open and no terminal
 * to open it on, and inventing a message would put an unreviewed sentence into
 * history, so the flag is required rather than defaulted.
 */
export class MissingMessageError extends GitError {
  constructor() {
    super('no commit message supplied (mirage has no editor to open; pass -m)')
  }
}

/** `commit` while paths are still in conflict. */
export class UnmergedIndexError extends GitError {
  constructor() {
    super('Exiting because of an unresolved conflict.')
  }
}

/** `branch <name>` naming a branch that is already there. */
export class BranchExistsError extends GitError {
  constructor(name: string) {
    super(`a branch named '${name}' already exists`)
  }
}

/**
 * A branch name git's ref rules refuse.
 *
 * Refused before the name reaches a ref file, because a ref is written as a path
 * below `.git`: `../../config` would land on the repository's own configuration
 * rather than on a branch. git closes the refusal with the two hint lines kept
 * here, and words it without the full stop its tag twin carries. Pinned against
 * git 2.50.1.
 */
export class InvalidBranchNameError extends GitError {
  constructor(name: string) {
    super(`'${name}' is not a valid branch name\n${ADVICE_REF_FORMAT}\n${ADVICE_REF_SYNTAX}`)
  }
}

/** `branch -d` with nothing to delete: git dies, 128 (pinned against git 2.50.1). */
export class BranchNameRequiredError extends GitError {
  constructor() {
    super('branch name required')
  }
}

/** `branch -d` naming the branch HEAD is on. */
export class CheckedOutBranchError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(name: string, worktree: string) {
    super(`cannot delete branch '${name}' used by worktree at '${worktree}'`)
  }
}

/**
 * `-d` naming a branch whose commits HEAD does not already hold.
 *
 * The branch name is the only thing pointing at those commits, so deleting it
 * leaves them unreachable and there is no reflog here to find them again. git
 * refuses for that reason and reserves `-D` for a caller who means it, which is
 * why `-d` alone would be the wrong shape to ship: it would be a delete with no
 * way to say no.
 *
 * Only the first of git's two hint lines is kept. The second names the config
 * knob that silences the advice, and there is no git config here to set.
 */
export class UnmergedBranchError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(name: string) {
    super(
      `the branch '${name}' is not fully merged\nhint: If you are sure you ` +
        `want to delete it, run 'git branch -D ${name}'`,
    )
  }
}

/** A branch name that resolves to nothing. */
export class NoBranchError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(name: string) {
    super(`branch '${name}' not found`)
  }
}

/**
 * An operand that is neither a ref nor a path git has heard of.
 *
 * One sentence, two exit codes, which is git's own split rather than ours:
 * `checkout` refuses with 1, and `add -u` treats the same sentence as a fatal
 * and exits 128. Measured one verb at a time on git 2.50.1. It takes several
 * operands, a line for each.
 */
export class UnknownPathspecError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode: number

  constructor(targets: readonly string[], fatal = false) {
    // Later lines carry their prefix inline; the renderer writes the first.
    super(
      targets
        .map((target) => `pathspec '${target}' did not match any file(s) known to git`)
        .join('\nerror: '),
    )
    this.exitCode = fatal ? FATAL_EXIT : 1
  }
}

/**
 * One named-files paragraph of a checkout refusal.
 *
 * The advice line is optional because one of git's three paragraphs has none:
 * the directory one ends at its list, which renders as the blank line before
 * the next paragraph.
 */
function conflictBlock(header: string, paths: readonly string[], advice = ''): string {
  const listed = [...paths]
    .sort(compareCodePoints)
    .map((path) => `\t${path}`)
    .join('\n')
  return `${header}\n${listed}\n${advice}`
}

/**
 * A checkout that would throw away work that is not committed.
 *
 * git refuses and names every file rather than overwriting, which is the one
 * safety check that makes checkout usable at all: without it a branch switch
 * silently destroys whatever was edited and not staged.
 *
 * Two kinds of work are at risk and git words them differently: a tracked file
 * carrying uncommitted changes, an untracked *directory* the target replaces
 * with a file of the same name, and an untracked file the target branch would
 * write over. All three are carried here rather than thrown separately because
 * when several apply git prints every paragraph and aborts once, in this
 * order, pinned against git 2.50.1.
 */
export class CheckoutConflictError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(
    local: readonly string[],
    untracked: readonly string[],
    directories: readonly string[] = [],
  ) {
    const blocks: string[] = []
    if (local.length > 0) {
      blocks.push(
        conflictBlock(
          'Your local changes to the following files would be overwritten by checkout:',
          local,
          'Please commit your changes or stash them before you switch branches.',
        ),
      )
    }
    if (directories.length > 0) {
      blocks.push(
        conflictBlock(
          'Updating the following directories would lose untracked files in them:',
          directories,
        ),
      )
    }
    if (untracked.length > 0) {
      blocks.push(
        conflictBlock(
          'The following untracked working tree files would be overwritten by checkout:',
          untracked,
          'Please move or remove them before you switch branches.',
        ),
      )
    }
    // git emits each paragraph as its own error, so the second one carries the
    // prefix inline: the renderer only writes the first.
    super(`${blocks.map((block) => `${block}\n`).join('error: ')}Aborting`)
  }
}

/**
 * A branch move while the index still records conflict stages.
 *
 * Every collision check a checkout makes reads stage 0, so a path held only as
 * stages 1-3 is invisible to all of them: the move would clear the stages and
 * delete the working-tree copy, throwing away a conflict resolution in progress
 * with no reflog to recover it from. git refuses first, before it reads either
 * tree.
 *
 * Both streams carry part of it, pinned against git 2.50.1: the per-path
 * diagnosis is stdout's, written by the index refresh that found the stages, and
 * the sentence saying the command stopped is stderr's. Exit 1, not the 128 a
 * fatal takes.
 */
export class ResolveIndexError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1
  override report: string

  constructor(paths: readonly string[]) {
    super('you need to resolve your current index first')
    this.report = [...paths]
      .sort(compareCodePoints)
      .map((path) => `${path}: needs merge\n`)
      .join('')
  }
}

/**
 * `restore` naming a path the source cannot put back.
 *
 * A path with conflict stages has no stage-0 content, so restoring the working
 * tree from the index has nothing to write and restoring the index from a tree
 * that does not hold the path has nothing to stage. git names each such path and
 * does none of the work; a path the source *does* hold restores normally and the
 * stages go with it.
 *
 * One line per path, so several are refused in one answer rather than one per
 * run. Pinned against git 2.50.1.
 */
export class UnmergedPathError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(paths: readonly string[]) {
    // git emits each path as its own error, so every line after the first
    // carries the prefix inline: the renderer writes one.
    super(
      [...paths]
        .sort(compareCodePoints)
        .map((path) => `path '${path}' is unmerged`)
        .join('\nerror: '),
    )
  }
}

/**
 * Tree paths a checkout, restore or reset meets that git refuses to write, by
 * the rule `validPath` holds.
 *
 * One line per path and nothing written, exit 1, pinned against git 2.47.3.
 * Where git goes on to refuse the line in other words (an unmatched pathspec,
 * reset's `make_cache_entry`), those follow, and the last one sets the exit
 * code. Its text also words restore's note for the paths it skips.
 */
export class InvalidPathError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode: number
  readonly paths: readonly string[]

  constructor(paths: readonly string[], then: readonly GitError[] = []) {
    const sorted = [...paths].sort(compareCodePoints)
    // Each line after the first carries its prefix; the renderer writes one.
    super(
      sorted.map((path) => `invalid path '${path}'`).join('\nerror: ') +
        then
          .map((after) =>
            after.prefix === null ? `\n${after.message}` : `\n${after.prefix}: ${after.message}`,
          )
          .join(''),
    )
    this.paths = sorted
    this.exitCode = then.at(-1)?.exitCode ?? 1
  }
}

/**
 * A tree entry whose name is empty, met while reading the tree's entries;
 * reading the object whole, as `cat-file -t` does, is no refusal. Pinned
 * against git 2.51.2.
 */
export class EmptyTreeNameError extends GitError {
  constructor() {
    super('empty filename in tree entry')
  }
}

/** An index file git cannot read: what is wrong with it, then that it is corrupt. */
export class CorruptIndexError extends GitError {
  override readonly prefix = null

  constructor(reason: string) {
    super(`error: ${reason}\nfatal: index file corrupt`)
  }
}

/**
 * `restore` or `checkout --` met files the mount cannot hold: git names each,
 * writes the others and exits 255, pinned against git 2.50.1. `lines` is what
 * it prints, the warnings before them included.
 */
export class UncreatableFilesError extends GitError {
  override readonly prefix = null
  override readonly exitCode = 255

  constructor(lines: readonly string[]) {
    super(lines.join('').replace(/\n$/, ''))
  }
}

/** A checkout met a folder the mount cannot hold, which ends it there. */
export class UncreatableDirectoryError extends GitError {
  constructor(path: string, reason: string) {
    super(`cannot create directory at '${path}': ${reason}`)
  }
}

/**
 * `clone` whose checkout was refused: the repository stays, the working tree
 * holds what was written before the refusal, exit 128.
 *
 * git names the first refused path only, or the empty entry name it met, and
 * says the clone itself succeeded, pinned against git 2.47.3 and 2.51.2; of
 * files it could not create it names each (git 2.50.1).
 */
export class CloneCheckoutError extends GitError {
  override readonly prefix = null

  constructor(
    notes: string,
    cause:
      | InvalidPathError
      | EmptyTreeNameError
      | UncreatableFilesError
      | UncreatableDirectoryError,
  ) {
    const named =
      cause instanceof InvalidPathError
        ? `error: ${new InvalidPathError(cause.paths.slice(0, 1)).message}`
        : cause instanceof UncreatableFilesError
          ? cause.message
          : null
    const refusal =
      named === null
        ? `fatal: ${cause.message}\n`
        : `${named}\nfatal: unable to checkout working tree\n`
    super(
      `${notes}${refusal}` +
        'warning: Clone succeeded, but checkout failed.\n' +
        "You can inspect what was checked out with 'git status'\n" +
        "and retry with 'git restore --source=HEAD :/'\n",
    )
  }
}

/**
 * A refusal parse-options words in full, exit 129.
 *
 * Already worded, the verb's usage block included where git prints one: after
 * an unknown option on stderr, or alone, on stdout when `-h` asked for it and
 * on stderr where it stands for the refusal itself (`rev-list --nosuch`,
 * `symbolic-ref` with no operand). The usage block `-h` asked for is help, not
 * a refusal, and exits 0 (git 2.56).
 */
export class UsageError extends GitError {
  override readonly prefix = null
  override readonly exitCode: number
  override readonly stream: 'stdout' | 'stderr'

  /**
   * @param shown what goes to stdout, empty unless `-h` asked
   * @param refused what goes to stderr
   */
  constructor(shown: string, refused: string) {
    super((refused !== '' ? refused : shown).replace(/\n$/, ''))
    this.stream = refused !== '' ? 'stderr' : 'stdout'
    this.exitCode = refused !== '' ? USAGE_EXIT : HELP_EXIT
  }
}

/**
 * `remote` given a word where its subcommand would go.
 *
 * An unsupported subcommand is refused the way git refuses one it does not
 * know, with the usage block after it. Pinned against git 2.50.1.
 */
export class UnknownSubcommandError extends UsageError {
  constructor(word: string, usage: string) {
    super('', `error: unknown subcommand: \`${word}'\n${usage}`)
  }
}

/**
 * `diff`'s wording for an option it does not know, on a line naming neither a
 * revision nor `--cached`.
 *
 * Same mistake as UnrecognizedArgumentError and a different sentence, because
 * git itself words it differently here, follows it with the usage block and
 * exits 129 rather than 128. A line that names one gets the usage block alone.
 * Pinned against git 2.50.1.
 */
export class InvalidOptionError extends UsageError {
  constructor(argument: string, usage: string) {
    super('', `error: invalid option: ${argument}\n${usage}`)
  }
}

/**
 * `shortlog`'s wording for an option it does not know.
 *
 * parse-options' sentence with the word quoted whole, dashes and all, because
 * shortlog hands what it does not know to the revision parser and words what
 * that parser leaves; the usage block follows. Pinned against git 2.50.1.
 */
export class ShortlogOptionError extends UsageError {
  constructor(argument: string, usage: string) {
    super('', `error: unknown option \`${argument}'\n${usage}`)
  }
}

/** `rm` with no pathspec at all. */
export class NoPathspecRemoveError extends GitError {
  constructor() {
    super('No pathspec was given. Which files should I remove?')
  }
}

/** `rm` naming a directory without `-r`. */
export class NotRecursiveError extends GitError {
  constructor(operand: string) {
    super(`not removing '${operand}' recursively without -r`)
  }
}

// The three refusals `rm` groups its paths under, in the order git prints
// them: a path whose staged content matches neither the file nor HEAD, a path
// with a staged change, a path with an unstaged edit. Each header comes in a
// singular and a plural form.
const STAGED_BOTH: [string, string, string] = [
  'the following file has staged content different from both the\nfile and the HEAD:',
  'the following files have staged content different from both the\nfile and the HEAD:',
  '(use -f to force removal)',
]
const STAGED_INDEX: [string, string, string] = [
  'the following file has changes staged in the index:',
  'the following files have changes staged in the index:',
  '(use --cached to keep the file, or -f to force removal)',
]
const LOCAL_CHANGES: [string, string, string] = [
  'the following file has local modifications:',
  'the following files have local modifications:',
  '(use --cached to keep the file, or -f to force removal)',
]

/** One paragraph of an `rm` refusal. */
function removalBlock(wording: [string, string, string], paths: readonly string[]): string {
  const header = paths.length === 1 ? wording[0] : wording[1]
  const listed = [...paths]
    .sort(compareCodePoints)
    .map((path) => `    ${path}`)
    .join('\n')
  return `${header}\n${listed}\n${wording[2]}`
}

/**
 * `rm` naming a path whose removal would lose uncommitted work.
 *
 * git refuses rather than deleting, and names every path under the reason it
 * refused it. Three reasons, printed as three paragraphs in a fixed order when
 * more than one applies, pinned against git 2.50.1.
 */
export class RemovalRefusedError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(both: readonly string[], staged: readonly string[], local: readonly string[]) {
    const blocks: string[] = []
    if (both.length > 0) blocks.push(removalBlock(STAGED_BOTH, both))
    if (staged.length > 0) blocks.push(removalBlock(STAGED_INDEX, staged))
    if (local.length > 0) blocks.push(removalBlock(LOCAL_CHANGES, local))
    // git emits each paragraph as its own error, so the second one carries the
    // prefix inline: the renderer only writes the first.
    super(blocks.join('\nerror: '))
  }
}

/**
 * `rm` whose working-tree deletion the mount refused.
 *
 * git names the path and the strerror. The one reason a mount gives is a
 * directory standing where a tracked file was: `unlink` refuses that, and git
 * reports it rather than removing the tree.
 */
export class RemovePathError extends GitError {
  constructor(path: string, reason: FsCondition = 'EISDIR') {
    super(`git rm: '${path}': ${posixPhrase(reason)}`)
  }
}

/**
 * `rm` of a submodule a symlink stands for, or stands above, which git does not
 * follow (git 2.50.1). `link` is the submodule itself or a folder above it.
 */
export class SubmoduleLinkError extends GitError {
  override readonly prefix: string | null = 'error'
  constructor(path: string, link: string) {
    super(
      link === path
        ? `expected submodule path '${path}' not to be a symbolic link`
        : `expected '${link}' in submodule path '${path}' not to be a symbolic link`,
    )
  }
}

/**
 * A working-tree removal that would take a nested mount with it.
 *
 * A mount nested inside the repository is served by another VFS entirely,
 * so removing the directory it stands in empties that backend rather than the
 * repository: the store behind it is gone, and no branch ever recorded a line
 * of it. mirage refuses instead, which is the rule `MountRootPolicy` already
 * enforces for `rm` and `mv` at the command tier; a git verb reaches the
 * dispatcher directly, so it has to ask for itself.
 *
 * The mount is named only when the session may be told about it. A hidden one
 * blocks the removal just the same, because avoiding a boundary and naming it
 * are two different questions, and naming a hidden mount is the one thing the
 * hide exists to prevent.
 */
export class MountInWayError extends GitError {
  constructor(path: string, mount: string | null = null) {
    const held =
      mount === null
        ? 'it holds a mount root'
        : mount === path
          ? 'it is a mount root'
          : `'${mount}' is a mount root`
    super(`cannot remove '${path}': ${held}`)
  }
}

/** `mv` refusing one source, in git's `reason, source, destination` shape. */
export class MoveRefusedError extends GitError {
  constructor(reason: string, source: string, destination: string) {
    super(`${reason}, source=${source}, destination=${destination}`)
  }
}

/**
 * `mv` given both a directory and something inside it.
 *
 * git refuses the whole line rather than one source, and `-k` does not skip it:
 * the two moves would race for the same bytes, and the one that lost would be
 * reported as a rename that failed after the other had already changed the
 * working tree. The child is named first however the operands were ordered.
 * Pinned against git 2.50.1.
 */
export class MoveOverlapError extends GitError {
  constructor(child: string, parent: string) {
    super(`cannot move both '${child}' and its parent directory '${parent}'`)
  }
}

/** `mv` with several sources and a destination that is not a directory. */
export class NotADirectoryDestinationError extends GitError {
  constructor(destination: string) {
    super(`destination '${destination}' is not a directory`)
  }
}

/**
 * `mv` whose rename the mount refused.
 *
 * git names both ends and the strerror. For a folder, a destination whose
 * directory does not exist is one reason: git does not create it, and neither
 * does this.
 */
export class RenameFailedError extends GitError {
  constructor(source: string, destination: string, reason: FsCondition) {
    super(`renaming '${source}' to '${destination}' failed: ${posixPhrase(reason)}`)
  }
}

/** `restore` with no pathspec at all. */
export class NoRestorePathsError extends GitError {
  constructor() {
    super('you must specify path(s) to restore')
  }
}

/**
 * `restore --source` naming an object that is no tree.
 *
 * A revision that resolves is reported by the id it resolved to rather than by
 * the spelling, which is git's own wording: the complaint is about the object
 * found, not about the name.
 */
export class UnreadableTreeError extends GitError {
  constructor(oid: string) {
    super(`unable to read tree (${oid})`)
  }
}

/** `restore --source` naming a tree this repository cannot resolve. */
export class UnresolvableSourceError extends GitError {
  constructor(source: string) {
    super(`could not resolve ${source}`)
  }
}

/**
 * `switch` naming something that is neither a branch nor a commit.
 *
 * `switch` words the miss differently from `checkout`, which calls the same
 * operand a pathspec: switch never takes a path, so nothing it was given could
 * have been one.
 */
export class InvalidReferenceError extends GitError {
  constructor(name: string) {
    super(`invalid reference: ${name}`)
  }
}

/**
 * `switch` given a commit, tag or remote branch without `--detach`.
 *
 * git refuses rather than detaching, because a detached HEAD is the state an
 * agent loses commits in, and `switch` exists to be the verb that never gets
 * there by accident.
 */
export class BranchExpectedError extends GitError {
  constructor(kind: string, name: string) {
    super(
      `a branch is expected, got ${kind} '${name}'\n` +
        `hint: If you want to detach HEAD at the commit, try again with the --detach option.`,
    )
  }
}

/** `switch` with nothing to switch to. */
export class MissingBranchArgumentError extends GitError {
  constructor() {
    super('missing branch or commit argument')
  }
}

/** `switch` given more than one operand. */
export class OneReferenceError extends GitError {
  constructor() {
    super('only one reference expected')
  }
}

/** `switch -c` together with `--detach`. */
export class DetachWithCreateError extends GitError {
  constructor() {
    super(`'--detach' cannot be used with '-b/-B/--orphan'`)
  }
}

/** `tag <name>` naming a tag that is already there. */
export class TagExistsError extends GitError {
  constructor(name: string) {
    super(`tag '${name}' already exists`)
  }
}

/**
 * `tag -d` naming a tag that is not there.
 *
 * Reported and moved past: git deletes the other names on the line and exits 1
 * at the end, so this is rendered per name rather than thrown.
 */
export class TagNotFoundError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(name: string) {
    super(`tag '${name}' not found.`)
  }
}

/**
 * A listing option on a `tag` line that deletes rather than lists.
 *
 * `-n` asks for message lines beside each name and `--contains` and its kin
 * narrow which names are listed, all of which only a listing does, and git
 * makes each *imply* a listing rather than refuse it: `git tag -n1 nosuch` is a
 * listing whose pattern matches nothing and exits 0. The implication is what
 * cannot happen once `-d` has already said what mode the line is in, so git
 * dies there instead, with the tags untouched, naming the first of `-n`,
 * `--contains`, `--no-contains`, `--points-at`, `--merged`, `--no-merged` the
 * line holds. Refusing it matters more here than the wording does: read as a
 * listing flag and dropped, the line went on to delete the refs its operands
 * named. Pinned against git 2.50.1.
 */
export class ListModeOnlyError extends GitError {
  constructor(option = '-n') {
    super(`the '${option}' option is only allowed in list mode`)
  }
}

/**
 * `tag -d` naming one tag twice.
 *
 * git stages every deletion on the line as one ref transaction, and a
 * transaction holding two updates for the same ref is refused before any of
 * them applies, so the whole line is a no-op: the repeated tag survives, and so
 * does every other tag the line named. The ref it blames is the first in ref
 * order rather than the first typed, since the transaction sorts before it
 * looks for the repeat. Reported the way git reports it, as an `error` exiting
 * 1 rather than a fatal.
 */
export class RefUpdateConflictError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(ref: string) {
    super(`could not delete references: multiple updates for ref '${ref}' not allowed`)
  }
}

/**
 * A ref that cannot be written because another one holds its path.
 *
 * git reports this as a failure to take the lock rather than as a name that is
 * already taken, and names the ref standing in the way. `-f` does not help: the
 * obstacle is the path, not the value. Pinned against git 2.50.1.
 */
export class RefLockError extends GitError {
  constructor(ref: string, held: string) {
    super(`cannot lock ref '${ref}': '${held}' exists; cannot create '${ref}'`)
  }
}

/**
 * A HEAD naming a ref whose path leaves the ref tree, which the files backend
 * will not lock: `ref: refs/heads/../../config` would otherwise point the new
 * commit at the repository's own config. Pinned against git 2.47.3.
 */
export class BrokenHeadError extends GitError {
  constructor(target: string) {
    super(`cannot lock ref 'HEAD': unable to resolve reference '${target}': reference broken`)
  }
}

/**
 * `symbolic-ref` writing a ref whose path another ref holds: the same lock
 * failure as RefLockError, which `git symbolic-ref` reports as an `error`
 * exiting 1 rather than a fatal (pinned against git 2.47.3).
 */
export class SymbolicRefLockError extends RefLockError {
  override readonly prefix = 'error'
  override readonly exitCode = 1
}

/** `symbolic-ref` naming a ref that holds an object id, or nothing at all. */
export class NotASymbolicRefError extends GitError {
  constructor(name: string) {
    super(`ref ${name} is not a symbolic ref`)
  }
}

/**
 * `symbolic-ref` naming a ref git cannot resolve at all: a name its ref rules
 * refuse, or a chain of symbolic refs more than five deep.
 */
export class NoSuchRefError extends GitError {
  constructor(name: string) {
    super(`No such ref: ${name}`)
  }
}

/** `symbolic-ref -d` naming a ref that is not symbolic; `-q` does not quiet it. */
export class NotSymbolicDeleteError extends GitError {
  constructor(name: string) {
    super(`Cannot delete ${name}, not a symbolic ref`)
  }
}

/** `symbolic-ref -d HEAD`, which git refuses outright. */
export class DeleteHeadError extends GitError {
  constructor() {
    super("deleting 'HEAD' is not allowed")
  }
}

/** `symbolic-ref HEAD <ref>` with a target outside `refs/`. */
export class HeadOutsideRefsError extends GitError {
  constructor() {
    super('Refusing to point HEAD outside of refs/')
  }
}

/** `symbolic-ref <name> <ref>` with a target git's ref rules refuse. */
export class InvalidSymbolicTargetError extends GitError {
  constructor(name: string, target: string) {
    super(`Refusing to set '${name}' to invalid ref '${target}'`)
  }
}

/** `symbolic-ref -m ''`, refused before anything else is read. */
export class EmptyUpdateMessageError extends GitError {
  constructor() {
    super('Refusing to perform update with empty message')
  }
}

/**
 * `symbolic-ref <name> <ref>` with a name git's ref rules refuse, which the
 * ref transaction reports as an `error` exiting 1.
 */
export class BadRefNameUpdateError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = 1

  constructor(name: string) {
    super(`refusing to update ref with bad name '${name}'`)
  }
}

/** A tag name git's ref rules refuse. */
export class InvalidTagNameError extends GitError {
  constructor(name: string) {
    super(`'${name}' is not a valid tag name.`)
  }
}

/** `tag` given an object it cannot resolve. */
export class UnresolvedRefError extends GitError {
  constructor(revision: string) {
    super(`Failed to resolve '${revision}' as a valid ref.`)
  }
}

/** `tag` given more operands than a name and an object. */
export class TooManyArgumentsError extends GitError {
  constructor() {
    super('too many arguments')
  }
}

/**
 * `tag -a` with no `-m`.
 *
 * git would open an editor here, exactly as `commit` would, and the same answer
 * applies: a mount has no editor, and inventing a message would put an
 * unreviewed one into the repository.
 */
export class MissingTagMessageError extends GitError {
  constructor() {
    super('no tag message supplied (mirage has no editor to open; pass -m)')
  }
}

/** Two options git refuses to take together. */
export class IncompatibleOptionsError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = USAGE_EXIT

  constructor(first: string, second: string) {
    super(`options '${first}' and '${second}' cannot be used together`)
  }
}

/** `--no-walk=<order>` with an order there is none of (git 2.50.1). */
export class NoWalkOrderError extends GitError {
  override readonly prefix = null
  constructor(order: string) {
    super(
      'error: invalid argument to --no-walk\n' + `fatal: unrecognized argument: --no-walk=${order}`,
    )
  }
}

/**
 * Two revision-walk options git refuses to take together.
 *
 * The same sentence as IncompatibleOptionsError, from the revision parser
 * rather than parse-options, so git dies with 128 instead of refusing with
 * 129: `log --graph --reverse` (pinned against git 2.50.1).
 */
export class IncompatibleLogOptionsError extends GitError {
  /** @param third a third option, where git names three (`-G`, `-S` and `--find-object`) */
  constructor(first: string, second: string, third: string | null = null) {
    const names =
      third === null ? `'${first}' and '${second}'` : `'${first}', '${second}', and '${third}'`
    super(`options ${names} cannot be used together`)
  }
}

/** A `--decorate` value that names no decoration style (pinned against git 2.47.3). */
export class InvalidDecorateError extends GitError {
  constructor(value: string) {
    super(`invalid --decorate option: ${value}`)
  }
}

/**
 * `--contains` or `--points-at` given a name that resolves to no object.
 *
 * Both refuse while the options are parsed, so the line exits 129 and nothing
 * is listed; `--points-at` quotes the name and `--contains` does not, which is
 * git's own inconsistency (pinned against git 2.50.1).
 */
export class MalformedObjectError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = USAGE_EXIT

  constructor(name: string, quoted = false) {
    super(`malformed object name ${quoted ? `'${name}'` : name}`)
  }
}

/**
 * `--merged` or `--no-merged` given a name that resolves to no object.
 *
 * The same mistake `MalformedObjectError` reports, and git dies on this one
 * instead of refusing the option: exit 128 (pinned against git 2.50.1).
 */
export class MalformedMergeFilterError extends GitError {
  constructor(name: string) {
    super(`malformed object name ${name}`)
  }
}

/**
 * A commit filter given an object that is no commit, such as a blob.
 *
 * git names the object and its type, then says which option could not use it:
 * `--contains` as `no such commit <name>` and `--merged` as the option itself
 * (pinned against git 2.50.1).
 */
export class NotACommitError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = USAGE_EXIT

  constructor(oid: string, type: string, reason: string) {
    super(`object ${oid} is a ${type}, not a commit\nerror: ${reason}`)
  }
}

/** A local path that holds no repository, in clone's words. */
export class MissingRepositoryError extends GitError {
  constructor(url: string) {
    super(`repository '${url}' does not exist`)
  }
}

/**
 * A `--date` value, or a date atom's argument, git has no style for.
 *
 * Named as git names it: the whole value, a `-local` suffix and all (pinned
 * against git 2.50.1).
 */
export class UnknownDateFormatError extends GitError {
  constructor(value: string) {
    super(`unknown date format ${value}`)
  }
}

/** `format` with no `:` before its strftime template. */
export class DateFormatColonError extends GitError {
  constructor(value: string) {
    super(`date format missing colon separator: ${value}`)
  }
}

/**
 * A ref field git has but this build does not render.
 *
 * `%(describe)`, `%(trailers)`, `%(signature)` and their kin are real git
 * fields; calling one unknown would gaslight an agent that spelled it right, so
 * the refusal says unsupported instead.
 */
export class UnsupportedFieldError extends GitError {
  constructor(name: string) {
    super(`unsupported field name: ${name} (this build does not render it)`)
  }
}

/**
 * A ref format or option set a verb refuses with its usage.
 *
 * git prints the line, then the verb's usage, and exits 129; the usage is
 * omitted here as it is for every other verb.
 */
export class FormatUsageError extends GitError {
  override readonly prefix = 'error'
  override readonly exitCode = USAGE_EXIT
}

/**
 * `branch` and `tag` given a format with a `%(` left open.
 *
 * `for-each-ref` answers the same format with its usage; these two say it
 * twice instead, once as git's `error:` and once as the fatal that follows it
 * (pinned against git 2.50.1).
 */
export class UnparsableFormatError extends GitError {
  override readonly prefix = 'error'

  constructor(rest: string) {
    super(`malformed format string ${rest}\nfatal: unable to parse format string`)
  }
}
