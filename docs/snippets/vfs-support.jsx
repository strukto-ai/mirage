export const VfsSupport = ({ services }) => {
  const [query, setQuery] = useState("")
  const words = query.trim().toLowerCase().split(/\s+/)
  const matches = services.map(service => {
    const name = (service.name + " " + service.slug).toLowerCase()
    const groups = [...(service.rows ?? [])]
    if (service.walk) {
      groups.push(
        [["find", "du", "ls -R", "tree"], service.walk],
        [["zip -r", "tar -c"], "Selects files from the listing, then reads their contents."],
      )
    }
    const rows = groups.flatMap(([commands, detail]) => {
      const labels = commands.filter(command => {
        const text = command === "sha*sum"
          ? "sha*sum sha1sum sha224sum sha256sum sha384sum sha512sum"
          : command.toLowerCase()
        return words.every(word => name.includes(word) || text.includes(word))
      })
      return labels.length ? [{ labels, detail }] : []
    })
    return { ...service, rows }
  }).filter(service => service.rows.length)
  const service = ({ slug, name, logo, rows }) => (
    <section key={slug} className="border-b border-zinc-200 py-5 dark:border-zinc-800">
      <div className="mb-2 flex items-center gap-2">
        {logo && <img src={logo} alt="" width="20" height="20" className="h-5 w-5 object-contain" />}
        <strong className="flex-1 text-base font-semibold">{name}</strong>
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
      <dl className="divide-y divide-zinc-100 dark:divide-zinc-800">
        {rows.map(({ labels, detail }) => (
          <div key={labels[0]} className="vfs-command" style={{ "--rows": labels.length + 1 }}>
            {labels.map(label => (
              <dt key={label} className="pl-3 sm:pl-7 font-mono text-xs leading-5 whitespace-nowrap">{label}</dt>
            ))}
            <dd className="border-l border-zinc-200 pl-4 text-sm leading-5 text-zinc-600 dark:border-zinc-700 dark:text-zinc-300">{detail}</dd>
          </div>
        ))}
      </dl>
    </section>
  )

  return (
    <div className="not-prose my-4">
      <style>{`
        .vfs-command {
          display: grid;
          grid-template-columns: 6.5rem 1fr;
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
          .vfs-command { grid-template-columns: 5.5rem 1fr; gap: .25rem .75rem; }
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
