export const VfsSupport = () => {
  const root = useRef(null)
  const [query, setQuery] = useState("")
  const [count, setCount] = useState(0)
  const [all, setAll] = useState(false)
  const initial = useRef(true)
  const filtering = Boolean(query.trim())

  useEffect(() => {
    const services = root.current.closest(".vfs-index").querySelectorAll(".vfs-service")
    const words = query.trim().toLowerCase().split(/\s+/)
    const aliases = {
      "grep -rw": ["grep -rx"],
      "rg -w": ["rg -x"],
      "cp -r": ["cp -R", "cp --recursive"],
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

    let shown = 0
    for (const [index, service] of services.entries()) {
      const details = service.querySelector("details")
      const summary = details.querySelector("summary")
      const slug = summary.querySelector("[id]").id
      const name = (summary.textContent + " " + slug + (slug === "redis" ? " upstash" : "")).toLowerCase()
      const matches = label => {
        const text = label.toLowerCase().replace(/^grep -r([wx])$/, "grep -r$1 -$1")
        return words.every(word => name.includes(word) || text.includes(word))
      }
      let visible = matches("")
      for (const row of service.querySelectorAll("li")) {
        let match = false
        for (const code of row.querySelectorAll("code")) {
          const label = code.dataset.label ?? code.textContent
          code.dataset.label = label
          const labels = matches(label) ? [label] : variants(label).filter(matches)
          code.hidden = !labels.length
          code.textContent = labels.join("\n")
          if (labels.length) match = true
        }
        row.hidden = !match
        if (match) visible = true
      }
      if (visible) shown++
      const linked = initial.current && window.location.hash === "#" + slug
      service.hidden = !visible
      if (linked && index >= 5) setAll(true)
      details.open = linked || (visible && filtering)
    }
    initial.current = false
    setCount(shown)
  }, [query])

  return (
    <div ref={root} className="not-prose vfs-filter">
      <div className="flex items-center gap-2 rounded-lg border border-zinc-300 px-3 dark:border-zinc-700 focus-within:ring-1">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
        </svg>
        <input type="search" value={query} onChange={event => { setQuery(event.target.value); setAll(false) }}
          aria-label="Filter by service or command"
          placeholder="Filter by service or command"
          className="min-w-0 flex-1 bg-transparent py-2.5 text-sm outline-none" />
        <span role="status" className="text-xs text-zinc-500 dark:text-zinc-400">
          {count} {count === 1 ? "service" : "services"}
        </span>
      </div>
      {count === 0 && filtering && <p className="py-4 text-sm">No matches. Try Slack or grep.</p>}
      {!filtering && (
        <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
          className="py-4 text-left text-sm font-medium">
          {all ? "Show fewer services" : `Show all ${count} services`}
        </button>
      )}
    </div>
  )
}
