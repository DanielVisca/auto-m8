// Sorting and grouping for the board picker. Grouping is a cheap local clustering on board names:
// the phrase shared by the most boards becomes a header ("Dashboards v2"), repeated until no phrase
// is shared by two boards. Two-word phrases win ties over single words, so "Dashboards v2" beats
// "Dashboards". No model call: it runs on every keystroke and must be instant.
export type BoardSort = 'modified' | 'created' | 'name' | 'grouped'
type Sortable = { id: string; name: string; updated_at: number; created_at?: number | null; last_used_at?: number | null; opened_at?: number | null }

const STOP = new Set('a an and are as at be by for from in into is it of on or plan the to with vs via our my new'.split(' '))
const stem = (w: string) => w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w
const words = (name: string) => name.replace(/^plan:\s*/i, '').split(/[^\p{L}\p{N}-]+/u).filter(Boolean)

const modified = (b: Sortable) => Math.max(b.updated_at ?? 0, b.last_used_at ?? 0, b.opened_at ?? 0)
export function sortBoards<T extends Sortable>(list: T[], sort: BoardSort): T[] {
  const by = sort === 'created' ? (b: T) => -(b.created_at ?? b.updated_at ?? 0)
    : sort === 'name' ? null : (b: T) => -modified(b)
  return [...list].sort((a, b) => by ? by(a) - by(b) : words(a.name).join(' ').localeCompare(words(b.name).join(' '), undefined, { sensitivity: 'base', numeric: true }))
}

export function groupBoards<T extends Sortable>(list: T[]): { label: string; boards: T[] }[] {
  // Each board's candidate phrases: single words and adjacent pairs, keyed by stemmed lowercase.
  const phrases = new Map<string, { label: Map<string, number>; ids: Set<string>; pair: boolean }>()
  for (const b of list) {
    const ws = words(b.name)
    const keys = new Map<string, string>()
    ws.forEach((w, i) => {
      const k = stem(w.toLowerCase())
      if (!STOP.has(k) && k.length > 2 && !/^\d+$/.test(k)) keys.set(k, w)
      const n = ws[i + 1]
      if (n) { const k2 = stem(n.toLowerCase()); if (!STOP.has(k) && !STOP.has(k2)) keys.set(`${k} ${k2}`, `${w} ${n}`) }
    })
    for (const [k, surface] of keys) {
      const p = phrases.get(k) ?? { label: new Map(), ids: new Set(), pair: k.includes(' ') }
      p.ids.add(b.id); p.label.set(surface, (p.label.get(surface) ?? 0) + 1); phrases.set(k, p)
    }
  }
  const left = new Map(list.map(b => [b.id, b]))
  const groups: { label: string; boards: T[] }[] = []
  for (;;) {
    let best: { k: string; score: number; ids: string[] } | null = null
    for (const [k, p] of phrases) {
      const ids = [...p.ids].filter(id => left.has(id))
      if (ids.length < 2) continue
      const score = ids.length * (p.pair ? 2 : 1)
      if (!best || score > best.score || (score === best.score && p.pair && !best.k.includes(" "))) best = { k, score, ids }
    }
    if (!best) break
    const p = phrases.get(best.k)!
    const surface = [...p.label].sort((a, b) => b[1] - a[1])[0][0]
    groups.push({ label: surface[0].toUpperCase() + surface.slice(1), boards: best.ids.map(id => left.get(id)!) })
    best.ids.forEach(id => left.delete(id))
  }
  groups.forEach(g => { g.boards = sortBoards(g.boards, 'modified') })
  groups.sort((a, b) => b.boards.length - a.boards.length)
  if (left.size) groups.push({ label: groups.length ? 'Other' : '', boards: sortBoards([...left.values()], 'modified') })
  return groups
}
