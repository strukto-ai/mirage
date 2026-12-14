export const VfsSupport = ({ services }) => {
  const [query, setQuery] = useState("")
  const words = query.trim().toLowerCase().split(/\s+/)
  const matches = services.map(service => {
    const name = (service.name + " " + service.slug).toLowerCase()
    const rows = service.rows.filter(([commands]) => {
      const flags = commands.toLowerCase().replace("sha*sum", "sha1sum sha224sum sha256sum sha384sum sha512sum")
      return words.every(word => name.includes(word) || flags.includes(word))
    })
    return { ...service, rows }
  }).filter(service => service.rows.length)
  const service = ({ slug, name, logo, rows }) => (
    <section key={slug} className="border-b border-zinc-200 py-5 dark:border-zinc-800">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {logo && <img src={logo} alt="" width="20" height="20" className="h-5 w-5 object-contain" />}
        <strong className="mr-auto text-base font-semibold">{name}</strong>
        {["Python", "TypeScript"].map(lang => (
          <a key={lang}
            href={`/${lang.toLowerCase()}/vfs/${slug}${slug === "sql" ? "" : "#integration"}`}
            aria-label={`${name} in ${lang}`}
            className="text-xs text-zinc-600 underline underline-offset-4 dark:text-zinc-400">
            {lang}
          </a>
        ))}
      </div>
      <dl className="space-y-2">
        {rows.map(([commands, detail]) => (
          <div key={commands} className="vfs-command">
            <dt className="font-mono text-xs leading-5">
              {commands.split(", ").map((command, index) => (
                <span key={command}>{index > 0 && ", "}<span className="whitespace-nowrap">{command}</span></span>
              ))}
            </dt>
            <dd className="text-sm leading-5 text-zinc-600 dark:text-zinc-300">{detail}</dd>
          </div>
        ))}
      </dl>
    </section>
  )

  return (
    <div className="not-prose my-4">
      <style>{`
        .vfs-command { display: grid; grid-template-columns: min(32%, 13rem) 1fr; gap: 1rem; }
        .vfs-more[open] summary span:first-child,
        .vfs-more:not([open]) summary span:last-child { display: none; }
        @media (max-width: 640px) {
          .vfs-command { grid-template-columns: 1fr; gap: .15rem; }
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
