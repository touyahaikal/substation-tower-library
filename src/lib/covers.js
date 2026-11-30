// Cover images live as real files in the repo (public/covers/*), and a book only stores the short path "./covers/name.webp".
// GitHub Pages serves public/ at the site root, but commits made with [skip ci] do not rebuild the site, so a brand-new cover
// may not be on Pages yet. We try ./covers/… first and fall back to raw.githubusercontent.com, and keep an in-session
// preview of anything uploaded in this tab.
export const REL_PREFIX = './covers/'
export const isEmbedded = (u) => typeof u === 'string' && /^data:image\//i.test(u)
export const isRepoCover = (u) => typeof u === 'string' && u.startsWith(REL_PREFIX)
export const slugify = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'cover'
export const repoPathOf = (rel) => 'public/covers/' + rel.slice(REL_PREFIX.length)

const pending = new Map() // ./covers/x.webp -> data URL (shown immediately after upload)
const pagesMiss = new Set() // paths that 404'd on the Pages site this session: go straight to raw next time
let repo = null // { owner, repo, branch }
export const setRepoInfo = (r) => { repo = r && r.owner && r.repo ? { owner: r.owner, repo: r.repo, branch: r.branch || 'main' } : null }
export const rememberPreview = (rel, dataUrl) => pending.set(rel, dataUrl)
export const rawUrl = (rel) => (repo && isRepoCover(rel) ? `https://raw.githubusercontent.com/${repo.owner}/${repo.repo}/${encodeURIComponent(repo.branch)}/${repoPathOf(rel).split('/').map(encodeURIComponent).join('/')}` : '')
export const markPagesMiss = (rel) => pagesMiss.add(rel)

// ordered list of places to try for one cover url
export function coverSources(url) {
  if (!url) return []
  if (!isRepoCover(url)) return [url]
  const out = []
  if (pending.has(url)) out.push(pending.get(url))
  const raw = rawUrl(url)
  if (pagesMiss.has(url) && raw) out.push(raw, url)
  else out.push(url, ...(raw ? [raw] : []))
  return out
}
