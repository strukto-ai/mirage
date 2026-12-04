import type { PrintfKind } from '../../utils/stat_view.ts'
export type { PrintfKind } from '../../utils/stat_view.ts'
import type { FileStat } from '../../types.ts'

/** find's row actions: -print, -print0, -ls and -delete. */
export type RowActionKind = 'print' | 'print0' | 'ls' | 'delete'

export interface FindEntry {
  key: string
  name: string
  // 'l' is a namespace symlink: GNU find without -L reports the link
  // itself and never walks through it, so it is never 'f' or 'd'.
  kind: PrintfKind
  depth: number
  isEmpty?: boolean | null
  mtime?: number | null
  // The stat the walk took when a test reads one (-perm, -user, -lname,
  // -atime...), the link itself unless the walk follows links.
  stat?: FileStat | null
  // -xtype's kind: what a link leads to when the walk keeps links, 'l'
  // for a link the walk followed, the kind itself for anything else.
  xkind?: string | null
  // The stat of what a live link the walk keeps leads to, which the access
  // tests answer through.
  target?: FileStat | null
}

export type ActionKind = RowActionKind | 'exec' | 'printf'

// `-mtime`, `-newermt` and a resolved `-newer`: an inclusive epoch-second
// window over the entry's modification time. Only a test in the top-level
// `-a` chain also narrows the expression's flat window
// (`FindExpr.mtimeMin`/`mtimeMax`), which is what a backend pushes down and
// the generic post-filters with; the tree decides the rest, so a walk fetches
// mtimes whenever the tree holds one of these. An entry whose mtime is
// unknown passes here. The node also orders prunes: a `-prune` after it fires
// only for a directory the test holds for, and one before it fires
// regardless, as GNU orders them. A prune reached past an undecided test
// still counts, the most a walk without that time can say.
/**
 * `-mtime`, `-newermt` and a resolved `-newer`: an inclusive epoch-second
 * window over the entry's modification time, or over its access or
 * change time for `-atime`, `-ctime` and their minute twins (`field` `a`
 * or `c`, read from the entry's stat).
 */
export interface Mtime {
  op: 'mtime'
  lo: number | null
  hi: number | null
  field?: 'm' | 'a' | 'c'
}

export interface Name {
  op: 'name'
  pattern: string
  icase: boolean
}

/**
 * `-path` matches the row as `find` prints it: the mount prefix plus the
 * entry's key, respelled under the operand as typed (`find . -path
 * ./skip` prints and matches `./skip`), so `bindTree` stamps all three
 * onto the node before evaluation and entry keys stay mount-relative
 * (#396). An empty `root` leaves the row as the display path. `icase` is
 * `-ipath`.
 */
export interface Path {
  op: 'path'
  pattern: string
  prefix?: string
  root?: string
  raw?: string
  icase?: boolean
}

/**
 * `-regex` and `-iregex`: an expression that must match the whole path
 * as `find` prints it, spelled as `Path` spells it from the same three
 * fields `bindTree` stamps. Evaluation is synchronous and a search is
 * not, so the walk asks every entry's answer before it evaluates
 * (`primeRegexes`) and the node keeps them by entry key.
 */
export interface Regex {
  op: 'regex'
  pattern: string
  icase: boolean
  dialect: 'emacs' | 'posix'
  extended: boolean
  utf8: boolean
  prefix?: string
  root?: string
  raw?: string
  hits: Map<string, boolean>
}

/** `-lname` and `-ilname`: a glob over a link's target text. */
export interface Lname {
  op: 'lname'
  pattern: string
  icase: boolean
}

export interface Type {
  op: 'type'
  kind: string
}

/** `-xtype`: the entry's kind on the other side of a link. */
export interface XType {
  op: 'xtype'
  kind: string
}

/**
 * `-perm`: the entry's permission bits against `mode`, exactly, with
 * every bit of it set (`all`) or with any (`any`, which an empty mode
 * always holds for).
 */
export interface Perm {
  op: 'perm'
  mode: number
  bits: 'exact' | 'all' | 'any'
}

/** `-links`, `-uid`, `-gid` and `-inum`: a number compared with `count`. */
export interface Count {
  op: 'count'
  field: 'links' | 'uid' | 'gid' | 'inum'
  cmp: '+' | '-' | '='
  count: number
  /** The user database `-uid` and `-gid` read an entry's owner through, as `-user` does. */
  ids: Ids
}

/** `-used`: whole days from an entry's status change to its last access. */
export interface Used {
  op: 'used'
  cmp: '+' | '-' | '='
  days: number
}

/**
 * The session's user database as find reads it: each user and group name
 * with its id, and the uid and gid an entry that reports no owner has, the
 * session's own.
 */
export interface Ids {
  readonly users: Readonly<Record<string, number>>
  readonly groups: Readonly<Record<string, number>>
  readonly uid: number
  readonly gid: number
}

/**
 * `-user` and `-group`: the id the operand names, which the binding looked
 * up in the user database. An entry matches when its owner is that id, or a
 * name the database gives that id (a machine reports names); one that
 * reports none is the session's.
 */
export interface Owner {
  op: 'owner'
  id: number
  group: boolean
  ids: Ids
}

/**
 * `-nouser` and `-nogroup`: an owner or group whose id the user database
 * holds no name for, as `ls -l` shows it by number. A name a backend reports
 * (a machine names its owners) is someone; an entry that reports none is the
 * session's.
 */
export interface NoOwner {
  op: 'nouser'
  group: boolean
  ids: Ids
}

/**
 * `-readable`, `-writable` and `-executable`: the owner's bits of the
 * entry's mode, the session owning what it sees.
 */
export interface Access {
  op: 'access'
  mode: 'r' | 'w' | 'x'
}

/**
 * `-quit`: true, and nothing after it runs, for this entry or any other.
 * The walk reads `fired` after each entry to stop. One that follows a
 * command run once for the entry is reached only if that command succeeds,
 * so it ends the entry's actions with `QUIT_PLACE` and the walk goes on for
 * the executor to stop.
 */
export interface Quit {
  op: 'quit'
  fired: string[]
}

// -size as the inclusive byte bounds it rounds to; a directory weighs
// DIR_SIZE, a stat of unknown size nothing, and an entry with no stat matches
// no bound.
export interface Size {
  op: 'size'
  min: number | null
  max: number | null
}

export interface Empty {
  op: 'empty'
}

export interface Not {
  op: 'not'
  kid: PredNode
}

export interface And {
  op: 'and'
  kids: PredNode[]
}

export interface Or {
  op: 'or'
  kids: PredNode[]
}

export interface TrueNode {
  op: 'true'
}

/**
 * An action the expression reached (-print, -print0, -ls, -delete,
 * -exec, -printf): true, like GNU's, and the entry is noted as having
 * reached it. A tree that holds one keeps the entries an action reached
 * rather than the ones the whole expression held for, which is how `-o`
 * short-circuits past a `-print` (`-path ./skip -prune -o -type f
 * -print` never reaches the print for `./skip`). The executor runs for
 * each kept row the actions that row reached, in order: `index` is the
 * action's place in the expression's list. GNU's `-exec ... ;` alone is
 * false when its command fails, which the executor learns only after the
 * walk, so the parser lets it stand only where a failure ends the entry's
 * evaluation; `batch` marks `-exec ... {} +`, true whatever the command
 * exits.
 */
export interface Action {
  op: 'action'
  kind: ActionKind
  batch?: boolean
  index: number
}

/**
 * `-samefile`: the entry is the file the reference names. No backend
 * numbers its files, so one file is one path: `path` is where the
 * reference leads, and `real` answers the paths an entry is, the one with
 * every link above its name followed and, where the walk follows links, the
 * one its name leads to. Null compares the entry's own path.
 */
export interface SameFile {
  op: 'samefile'
  path: string
  real: ((virtual: string) => readonly string[]) | null
}

/**
 * `-prune`: true, and a directory it reaches loses its contents, which the
 * walk reads off the entry's evaluation (`Effects`) before it enters the
 * directory.
 */
export interface Prune {
  op: 'prune'
}

export type PredNode =
  | Name
  | Path
  | Regex
  | Lname
  | Type
  | XType
  | Perm
  | Count
  | Used
  | Owner
  | NoOwner
  | Access
  | Size
  | Empty
  | Not
  | And
  | Or
  | TrueNode
  | Action
  | Prune
  | Quit
  | Mtime
  | SameFile

// The place, among the actions a row reached, of a -quit that comes after a
// command run once for the row or a -delete: reached only if each of those
// before it succeeds, which the executor learns as it runs them.
export const QUIT_PLACE = -1
// What stands, among the actions a row reached, before those it goes on to
// when one of its -delete actions fails: that -delete's place comes next,
// then what follows its failure. A -delete that fails is false, so find
// takes up the expression from there, and the executor runs these in place
// of what followed the -delete.
export const ELSE_PLACE = -2

// What evaluating an expression on one entry did besides answer: the
// actions it reached, by their place in the expression's list and in the
// order reached, whether a -prune was reached on a directory, whether a
// -quit ended the evaluation, whether a command run once for the entry or a
// -delete was reached, whose outcome only the executor learns, the -delete
// actions reached, and the time tests the entry carried no mtime for on the
// path that decided the answer so far; a branch whose outcome they could not
// have changed drops them again. `failing` holds the -delete actions an
// evaluation takes to fail.
export interface Effects {
  reached: number[]
  pruned: boolean
  quit?: boolean
  awaits?: boolean
  deferred: Mtime[]
  deletes?: number[]
  failing?: ReadonlySet<number>
}

/** What a find walk filters by: the expression's predicates, parsed. */
export interface FindArgs {
  name?: string | null
  type?: string | null
  minSize?: number | null
  maxSize?: number | null
  maxDepth?: number | null
  minDepth?: number | null
  nameExclude?: string | null
  orNames?: string[] | null
  iname?: string | null
  pathPattern?: string | null
  empty?: boolean | null
  tree?: PredNode | null
  mtimeMin?: number | null
  mtimeMax?: number | null
  depthFirst?: boolean | null
}
