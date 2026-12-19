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

import { createHash } from "node:crypto";
import { eexist } from "@struktoai/mirage-core/errors/fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Accessor,
  BaseVFS,
  command,
  CommandSpec,
  ContentType,
  eisdir,
  enoent,
  enotdir,
  FileStat,
  FileType,
  IOResult,
  MountMode,
  type PathSpec,
  type ReadDirOptions,
  registerVfs,
  Workspace,
} from "@struktoai/mirage-node";
import { type ByteSource, materialize } from "@struktoai/mirage-core/io/types";
import { DirListing } from "@struktoai/mirage-core/types";
import { mountedPath } from "@struktoai/mirage-core/utils/key_prefix";
import { rstripSlash } from "@struktoai/mirage-core/utils/slash";

// A whole custom backend in one script: a BaseVFS whose methods answer
// over your data source. readdir, read and stat are enough for every
// generic command (ls, cat, grep, find, head, wc, ...); write and mkdir
// make the mount writable. Versioning works too, in the shape the content
// calls for: the wiki's pages are the VFS's own, so they ride its state
// and a snapshot rebuilds the mount through the registered name with the
// pages as they were; the feed's live in a service, so the VFS is only
// observed and a load asks for it back rather than restoring a copy.

const ENC = new TextEncoder();
const DEC = new TextDecoder();

type Tree = { [name: string]: Tree | string };

const PAGES: Tree = {
  guides: {
    "quickstart.md": "# Quickstart\nMount anything as a filesystem.\n",
    "deploy.md": "# Deploy\nShip the gateway behind HTTP.\n",
  },
  "notes.md": "Remember: agents just speak bash.\n",
};

class WikiAccessor extends Accessor {
  constructor(
    public pages: Tree,
    readonly knownSizes = true,
  ) {
    super();
  }
}

function node(pages: Tree, key: string): Tree | string {
  let current: Tree | string = pages;
  for (const part of key.split("/").filter((p) => p !== "")) {
    // The errno constructors stamp `code`, which is what the command
    // chokepoints read to answer in GNU's voice: a bare `new Error('ENOENT')`
    // would surface as an internal failure instead.
    if (typeof current === "string") throw enoent(key);
    const child: Tree | string | undefined = current[part];
    if (child === undefined) throw enoent(key);
    current = child;
  }
  return current;
}

function pageEntries(pages: Tree, prefix = ""): [string, string][] {
  return Object.entries(pages).flatMap(([name, child]) =>
    typeof child === "string"
      ? [[`${prefix}${name}`, child] as [string, string]]
      : pageEntries(child, `${prefix}${name}/`),
  );
}

function row(name: string, found: Tree | string, knownSizes: boolean): FileStat {
  if (typeof found !== "string")
    return new FileStat({ name, size: null, type: FileType.DIRECTORY });
  const data = ENC.encode(found);
  // The fingerprint is the content's own hash: the stable identity a
  // snapshot records for every read and a load checks for drift.
  const fingerprint = createHash("sha256")
    .update(data)
    .digest("hex")
    .slice(0, 16);
  return new FileStat({
    name,
    size: knownSizes ? data.length : null,
    type: FileType.FILE,
    content: ContentType.TEXT,
    fingerprint,
  });
}

// Markdown pages read from the accessor's tree.
class PagesVFS extends BaseVFS<WikiAccessor> {
  // Each child is listed as its stat answers it, so a listing also
  // answers the stats of what it names.
  override readdir(path: PathSpec, options?: ReadDirOptions): Promise<DirListing> {
    const found = node(this.accessor.pages, path.vfsPath);
    if (typeof found === "string") throw enotdir(path);
    const known = this.accessor.knownSizes;
    const rows = (folder: Tree) =>
      Object.entries(folder).map(([name, child]) => row(name, child, known));

    // A bounded walk can reuse complete listings one level deeper.
    const seeds = new Map<string, FileStat[]>();
    if ((options?.remainingDepth ?? 1) > 1) {
      for (const [name, child] of Object.entries(found)) {
        if (typeof child !== "string") seeds.set(name, rows(child));
      }
    }
    return Promise.resolve(new DirListing({ entries: rows(found), seeds }));
  }

  // readsRanges stays false, so a byte window is cut from the whole page
  // for us and the offset and size can be left off here.
  override read(path: PathSpec): Promise<Uint8Array> {
    const found = node(this.accessor.pages, path.vfsPath);
    if (typeof found !== "string") throw eisdir(path);
    return Promise.resolve(ENC.encode(found));
  }

  override stat(path: PathSpec): Promise<FileStat> {
    const found = node(this.accessor.pages, path.vfsPath);
    const trimmed = rstripSlash(path.virtual);
    const name = trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
    return Promise.resolve(row(name, found, this.accessor.knownSizes));
  }

  // Optional: say which pages may hold a text, and grep and rg read only
  // those. What they print is unchanged; null reads every page.
  // mountedPath names a page key at the prefix the walk runs under.
  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    const fold = (value: string) =>
      opts.ignoreCase ? value.toLowerCase() : value;
    return Promise.resolve(
      pageEntries(this.accessor.pages)
        .filter(([, page]) => fold(page).includes(fold(text)))
        .map(([key]) => mountedPath(path, `/${key}`)),
    );
  }
}

// Optional: a bespoke domain verb, registered alongside the generics.
const wikiTitles = command({
  name: "wiki_titles",
  vfs: "wiki",
  spec: new CommandSpec(),
  fn: (accessor) => {
    const pages = (accessor as WikiAccessor).pages;
    const titles = ["guides/quickstart.md", "guides/deploy.md"].flatMap(
      (page) =>
        String(node(pages, page))
          .split("\n")
          .filter((line) => line.startsWith("# "))
          .map((line) => line.slice(2)),
    );
    return [ENC.encode(`${titles.join("\n")}\n`), new IOResult()];
  },
});

class WikiVFS extends PagesVFS {
  readonly wiki: WikiAccessor;

  constructor(pages: Tree = PAGES) {
    // A copy, so a live workspace and one loaded from its snapshot never
    // share pages.
    const wiki = new WikiAccessor(structuredClone(pages));
    super({
      name: "wiki",
      accessor: wiki,
      vfsMd: "A team wiki rendered as markdown files.",
      commands: wikiTitles,
      supportsSnapshot: true,
    });
    this.wiki = wiki;
  }

  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    const parts = path.vfsPath.split("/").filter((p) => p !== "");
    const name = parts.pop() ?? "";
    let current: Tree = this.wiki.pages;
    for (const part of parts) {
      const next = (current[part] ??= {});
      if (typeof next === "string") throw enotdir(path);
      current = next;
    }
    current[name] = DEC.decode(await materialize(data));
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    const parts = path.vfsPath.split("/").filter((p) => p !== "");
    let current: Tree = this.wiki.pages;
    for (const [i, part] of parts.entries()) {
      const leaf = i === parts.length - 1;
      let next = current[part];
      if (next === undefined) {
        if (!leaf && !parents) throw enoent(path);
        next = current[part] = {};
      } else if (leaf && (!parents || typeof next === "string")) {
        throw eexist(path);
      }
      if (typeof next === "string") throw enotdir(path);
      current = next;
    }
    if (parts.length === 0 && !parents) throw eexist(path);
    return Promise.resolve();
  }

  // The pages are this VFS's own content, not a remote backend's,
  // so they ride its state: a snapshot or a version rebuilds the mount
  // with them and nothing has to be handed back by hand. A backend over
  // a remote service keeps the default state instead and is only
  // observed, through the fingerprints its stat reports.
  override getState(): { type: string; pages: Tree } {
    return { type: this.name, pages: structuredClone(this.wiki.pages) };
  }

  // Typed against the saved shape the loader hands back (`type` plus
  // whatever getState wrote), which is what makes the class a VFS.
  override loadState(state: { type: string; pages?: Tree }): void {
    this.wiki.pages = structuredClone(state.pages ?? {});
  }
}

// The other half of the design: content that lives in a remote service.
// This object stands in for that service. The VFS holds no copy of
// it and keeps the default state, which says the mount has to be handed
// back live, so a snapshot pins what it read (through the fingerprints
// stat reports) and a load without the live VFS is refused rather
// than answered with an empty mount. Nothing registers it: a mount that
// is handed back needs no name in any registry. It defines no write, so
// the mount is read-only.
const FEED: Tree = { "status.md": "All systems go.\n" };

class FeedVFS extends PagesVFS {
  constructor() {
    super({
      name: "feed",
      accessor: new WikiAccessor(FEED, false),
      vfsMd: "A status feed rendered as markdown.",
      supportsSnapshot: true,
    });
  }
}

async function show(ws: Workspace, line: string, prompt = "$"): Promise<void> {
  const io = await ws.shell(line);
  const out =
    io.exitCode === 0
      ? io.stdoutText
      : `${io.stderrText}exit ${String(io.exitCode)}\n`;
  console.log(`${prompt} ${line}\n${out}`);
}

async function main(): Promise<void> {
  // Registered up front: the name is what a snapshot rebuilds the mount
  // through, the same way workspace config names it.
  registerVfs("wiki", () => Promise.resolve(new WikiVFS()));
  const ws = new Workspace(
    {
      "/wiki/": new WikiVFS(),
      "/nested/wiki/": [new WikiVFS(), MountMode.READ],
      "/feed/": new FeedVFS(),
    },
    { mode: MountMode.WRITE },
  );

  for (const line of [
    "find /wiki -maxdepth 2 -name '*.md'",
    "ls /wiki/guides",
    "cat /wiki/notes.md",
    "grep -r Quickstart /wiki/",
    "wc -l /wiki/guides/quickstart.md",
    "wiki_titles",
    "cat /wiki/missing.md",
    "cat /feed/status.md",
    "cat /wiki/guides/*.md",
    "cat /nested/wiki/notes.md",
    "echo changed > /nested/wiki/notes.md",
    "cat /nested/wiki/notes.md",
    "wc -c /feed/status.md",
    "rm /feed/status.md",
    "gzip -c /feed/status.md | gunzip",
    "mkdir /wiki/new/child",
    "test ! -e /wiki/new && echo no-partial-parent",
    "mkdir -p /wiki/new/child",
    "mkdir /wiki/new/child",
    "mkdir -p /wiki/new/child",
    "mkdir -p /wiki/notes.md/child",
    "mkdir /wiki/guides/empty",
    "cp -r /wiki/guides /wiki/copied",
    "ls /wiki/copied",
    "cat /wiki/copied/quickstart.md",
    "rm -r /wiki/copied /wiki/notes.md",
    "rm -d /wiki/copied/empty /wiki/notes.md",
    "cp -r /nested/wiki/guides /nested/wiki/copied",
  ]) {
    await show(ws, line);
  }

  // The pages are versioned state: write one, snapshot, change it, and
  // the workspace loaded from the snapshot serves the page as it was
  // while the live one keeps the change. The registered name rebuilds
  // /wiki/ with no override; /feed/ is only observed, so a load that does
  // not hand it back is refused, naming the mount, and never restores it
  // as an empty directory.
  await show(ws, "echo '# Runbook' > /wiki/runbook.md");
  const tar = join(mkdtempSync(join(tmpdir(), "wiki-")), "wiki.tar");
  await ws.snapshot(tar);
  await show(ws, "echo '# Runbook, revised' > /wiki/runbook.md");
  let refused = false;
  try {
    await Workspace.load(tar);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.includes("/feed/")) throw err;
    refused = true;
    console.log("load: refused, /feed/ must be handed back live");
  }
  if (!refused) throw new Error("a load without /feed/ was not refused");
  const restored = await Workspace.load(tar, {}, { "/feed/": new FeedVFS() });
  console.log("load: ok with /feed/ handed back\n");
  await show(ws, "cat /wiki/runbook.md", "live$");
  await show(restored, "cat /wiki/runbook.md", "restored$");
  await show(restored, "cat /feed/status.md", "restored$");

  await restored.close();
  await ws.close();
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
