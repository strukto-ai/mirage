export const VfsSupport = ({ services }) => {
  const [query, setQuery] = useState("")
  const words = query.trim().toLowerCase().split(/\s+/)
  const aliases = {
    "grep -rw": ["grep -rx"],
    "rg -w": ["rg -x"],
    "ls -R": ["dir -R", "vdir -R"],
    "md5sum": ["md5", "cksum -a md5"],
  }
  const variants = command => {
    if (command === "sha*sum") {
      return ["sha1", "sha224", "sha256", "sha384", "sha512"].flatMap(
        algo => [algo + "sum", "cksum -a " + algo]
      )
    }
    if (command.startsWith("sha")) return ["cksum -a " + command.slice(0, -3)]
    return aliases[command] ?? []
  }
  const matches = services.map(service => {
    const name = (service.name + " " + service.slug).toLowerCase()
    const groups = [...(service.rows ?? [])]
    if (service.walk) {
      groups.push(
        [["find", "du", "ls -R", "tree", "rg --files"], service.walk],
        [["zip -r", "tar -c"], "Reads only the files selected for the archive."],
      )
      if (service.slug !== "github" && service.slug !== "hf_buckets") {
        groups.push([["cp -r"], "Can reuse the listing for copies within this mount."])
      }
    }
    const matchesCommand = command => {
      const text = command.toLowerCase().replace(/^grep -r([wx])$/, "grep -r$1 -$1")
      return words.every(word => name.includes(word) || text.includes(word))
    }
    const rows = groups.flatMap(([commands, detail]) => {
      const labels = commands.flatMap(command => matchesCommand(command)
        ? [command]
        : variants(command).filter(matchesCommand))
      return labels.length ? [{ labels, detail }] : []
    })
    return { ...service, rows }
  }).filter(service => service.rows.length)
  const service = ({ slug, name, logo, rows }) => (
    <section key={slug} className="relative border-b border-zinc-200 dark:border-zinc-800">
      <details key={query} open={Boolean(query.trim())} className="vfs-service">
        <summary className="flex min-h-14 cursor-pointer items-center gap-2 py-3 pr-20">
          {logo && <img src={logo} alt="" width="20" height="20" className="h-5 w-5 shrink-0 object-contain" />}
          <strong className="text-base font-semibold">{name}</strong>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
            className="shrink-0 text-zinc-500" aria-hidden="true">
            <path d="m6 3 5 5-5 5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </summary>
        <dl className="pb-3 divide-y divide-zinc-100 dark:divide-zinc-800">
          {rows.map(({ labels, detail }) => (
            <div key={labels[0]} className="vfs-command" style={{ "--rows": labels.length + 1 }}>
              {labels.map(label => (
                <dt key={label} className="pl-3 sm:pl-7 font-mono text-xs leading-5 whitespace-nowrap">{label}</dt>
              ))}
              <dd className="border-l border-zinc-200 pl-4 text-sm leading-5 text-zinc-600 dark:border-zinc-700 dark:text-zinc-300">{detail}</dd>
            </div>
          ))}
        </dl>
      </details>
      <div className="absolute right-0 top-3 flex items-center gap-2">
        {["Python", "TypeScript"].map(lang => (
          <a key={lang}
            href={`/${lang.toLowerCase()}/vfs/${slug}${slug === "sql" ? "" : "#integration"}`}
            aria-label={`${name} in ${lang}`}
            title={`${name} in ${lang}`}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md hover:bg-zinc-100 focus-visible:ring-2 dark:hover:bg-zinc-800">
            <img noZoom src={`/images/${lang.toLowerCase()}-logo.svg`} alt="" width="20" height="20" className="h-5 w-5 object-contain" />
          </a>
        ))}
      </div>
    </section>
  )

  return (
    <div className="not-prose my-4">
      <style>{`
        .vfs-service > summary { display: flex; list-style: none; }
        .vfs-service > summary::-webkit-details-marker { display: none; }
        .vfs-service[open] > summary svg { transform: rotate(90deg); }
        .vfs-command {
          display: grid;
          grid-template-columns: minmax(7rem, max-content) minmax(0, 1fr);
          align-items: center;
          gap: .375rem 1rem;
          padding: .625rem 0;
        }
        .vfs-command dt { grid-column: 1; }
        .vfs-command dd {
          grid-column: 2;
          grid-row: 1 / var(--rows);
          align-self: stretch;
          display: flex;
          align-items: center;
        }
        .vfs-more[open] summary span:first-child,
        .vfs-more:not([open]) summary span:last-child { display: none; }
        @media (max-width: 640px) {
          .vfs-command { grid-template-columns: minmax(6rem, max-content) minmax(0, 1fr); gap: .25rem .75rem; }
        }
      `}</style>
      <div className="flex items-center gap-2 rounded-lg border border-zinc-300 px-3 dark:border-zinc-700 focus-within:ring-1">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
        </svg>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)}
          aria-label="Filter by service or command"
          placeholder="Filter by service or command"
          className="min-w-0 flex-1 bg-transparent py-2.5 text-sm outline-none" />
        <span role="status" className="text-xs text-zinc-500 dark:text-zinc-400">
          {matches.length} {matches.length === 1 ? "service" : "services"}
        </span>
      </div>
      <details className="mt-3 text-sm leading-6">
        <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">Flags and aliases</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>For literal searches, <code>-x</code> can use the same word index as <code>-w</code>. Mirage checks the full line.</li>
          <li><code>dir -R</code> and <code>vdir -R</code> work like <code>ls -R</code>. Depth limits on <code>find</code>, <code>rg</code> and <code>tree</code> use per-folder listings.</li>
          <li><code>md5</code> also works for <code>md5sum</code>. Use <code>cksum -a</code> with a listed algorithm for hex output. Verification reads the file.</li>
        </ul>
      </details>
      {matches.length === 0 && (
        <p className="py-4 text-sm">No matches. Try Slack or grep.</p>
      )}
      {query.trim() ? matches.map(service) : (
        <>
          {matches.slice(0, 5).map(service)}
          <details className="vfs-more">
            <summary className="cursor-pointer py-4 text-sm font-medium">
              <span>Show all {matches.length} services</span>
              <span>Show fewer services</span>
            </summary>
            {matches.slice(5).map(service)}
          </details>
        </>
      )}
    </div>
  )
}
