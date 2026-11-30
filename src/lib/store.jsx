import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { sampleBooks, sampleCollections, defaultSettings, sampleChallenges, sampleTasks } from './sampleData.js'
import { DEFAULT_RATES } from './currency.js'
import { uid, todayStr, blankBook, migrateBook, syncYears, SCHEMA_VERSION, unitTotal, tagList, TAG_FIELD } from './utils.js'
import { titleKey } from './groups.js'
import { resolveMode, APPEARANCE_KEYS } from './themes.js'
import * as gh from './github.js'
import { parseDataUrl } from './image.js'
import { isEmbedded, isRepoCover, slugify, repoPathOf, setRepoInfo, rememberPreview, REL_PREFIX } from './covers.js'

const Ctx = createContext(null)
export const useStore = () => useContext(Ctx)

// No localStorage anywhere. Library data lives only in React memory (and on GitHub when logged in).
// The admin token + sync target live in sessionStorage so closing the tab logs you out.
const SS_ADMIN = 'bt.admin.session'

const freshData = () => ({
  schemaV: SCHEMA_VERSION,
  books: sampleBooks().map((b) => migrateBook(b, 1)),
  collections: sampleCollections(),
  challenges: sampleChallenges(),
  tasks: sampleTasks(),
  readDays: [todayStr(new Date(Date.now() - 86400000)), todayStr(new Date(Date.now() - 2 * 86400000))],
  pausedDays: [],
  planned: [], // {id, date, bookId, pages}
  settings: { ...defaultSettings(), rates: { ...DEFAULT_RATES } },
  badgesSeen: [],
  tournament: null,
})

const loadAdmin = () => {
  try {
    return JSON.parse(sessionStorage.getItem(SS_ADMIN)) || null
  } catch {
    return null
  }
}

// Every entry needs its own id. Later duplicates get a fresh id (the first one keeps its id, so references stay valid).
const dedupeIds = (books) => {
  const seen = new Set()
  let changed = false
  const out = books.map((b) => {
    if (b.id && !seen.has(b.id)) {
      seen.add(b.id)
      return b
    }
    changed = true
    let id = uid()
    while (seen.has(id)) id = uid()
    seen.add(id)
    return { ...b, id }
  })
  return { books: out, changed }
}

// What changes on a book when its status changes (dates + year fields stay in step)
const statusPatch = (b, status, extra = {}) => {
  const p = { status, ...extra }
  const t = todayStr()
  const y = new Date().getFullYear()
  if (status === 'bought' && !b.yearBought && b.status === 'wishlist') p.yearBought = y
  if (status === 'reading' || status === 'paused') {
    if (!b.startDate) {
      p.startDate = t
      p.yearStarted = y
    }
    if (b.status === 'finished' && status === 'reading') {
      p.currentPage = 0
      p.finishDate = ''
      p.yearFinished = ''
      p.startDate = t
      p.yearStarted = y
    }
  }
  if (status === 'finished') {
    p.finishDate = t
    p.yearFinished = y
    p.reads = (b.reads || 0) + (b.status === 'finished' ? 0 : 1)
    p.currentPage = unitTotal(b) || b.currentPage || 0
  }
  return p
}

export function StoreProvider({ children }) {
  const [data, setData] = useState(freshData)
  const [admin, setAdmin] = useState(loadAdmin) // {token, login, avatar, owner, repo, branch, path}
  const [syncState, setSyncState] = useState('idle') // idle | synced | syncing | dirty | error
  const [syncError, setSyncError] = useState('')
  const [readOnly, setReadOnly] = useState(false)
  const [toast, setToast] = useState(null) // {id, msg, kind}
  const [confirmReq, setConfirmReq] = useState(null) // in-page confirmation dialog (never window.confirm)
  const toastTimer = useRef(null)
  const dirtyRef = useRef(false)
  const timer = useRef(null)
  const dataRef = useRef(data)
  dataRef.current = data
  const undoRef = useRef([]) // earlier snapshots of the library (in memory only), for Ctrl+Z
  const undoAt = useRef(0)

  const flash = useCallback((msg, kind = 'info') => {
    setToast({ id: Date.now(), msg, kind })
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), kind === 'error' ? 5000 : 2800)
  }, [])

  // ask({title, message, confirmLabel, danger}) -> Promise<boolean>, rendered as an in-app dialog
  const ask = useCallback((opts) => new Promise((resolve) => setConfirmReq({ ...opts, resolve })), [])
  const answerConfirm = (v) => {
    if (confirmReq) confirmReq.resolve(v)
    setConfirmReq(null)
  }

  // Theme attributes on <html>
  useEffect(() => {
    const s = data.settings, el = document.documentElement
    const apply = () => {
      el.dataset.theme = s.theme
      el.dataset.mode = resolveMode(s.mode)
    }
    apply()
    el.dataset.pattern = s.pattern || 'plain'
    el.dataset.density = s.patternDensity || 'balanced'
    el.dataset.intensity = s.patternIntensity || 'soft'
    el.dataset.spacing = s.spacing || 'roomy'
    el.dataset.text = s.textSize || 'normal'
    if (s.mode !== 'auto' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener?.('change', apply)
    return () => mq.removeEventListener?.('change', apply)
  }, [data.settings.theme, data.settings.mode, data.settings.pattern, data.settings.patternDensity, data.settings.patternIntensity, data.settings.spacing, data.settings.textSize])

  const migratingRef = useRef(false)
  const autoMigRef = useRef(false)

  // ----- Sync: one JSON file in your repo, via the GitHub Contents API -----
  const shaRef = useRef(null)
  const repairedRef = useRef(false)
  const savingRef = useRef(false)
  const loadingRef = useRef(false)
  const adminRef = useRef(admin)
  adminRef.current = admin

  const fail = (e) => {
    setSyncState('error')
    setSyncError(e.message || String(e))
  }

  const applyRemote = (remote) => {
    undoRef.current = []
    const base = freshData()
    // theme + mode are per-visit display choices: keep what is on screen
    const keep = {}
    APPEARANCE_KEYS.forEach((k) => { keep[k] = dataRef.current.settings[k] })
    const ver = remote.schemaV || 1
    remote = remote && typeof remote === 'object' ? remote : {}
    const arr = (v) => (Array.isArray(v) ? v : [])
    const fixed = dedupeIds(arr(remote.books).filter((b) => b && typeof b === 'object').map((b) => migrateBook(b, ver)))
    const rs = remote.settings && typeof remote.settings === 'object' ? remote.settings : {}
    if (fixed.changed) repairedRef.current = true // repaired duplicate ids: save the corrected file back to GitHub
    setData({
      ...base, ...remote, schemaV: SCHEMA_VERSION, books: fixed.books,
      collections: arr(remote.collections).filter((c) => c && typeof c === 'object').map((c) => ({ ...c, bookIds: arr(c.bookIds) })),
      challenges: arr(remote.challenges).filter((c) => c && typeof c === 'object'),
      tasks: arr(remote.tasks).filter((c) => c && typeof c === 'object'),
      readDays: arr(remote.readDays), pausedDays: arr(remote.pausedDays), planned: arr(remote.planned), badgesSeen: arr(remote.badgesSeen),
      settings: { ...base.settings, ...rs, tags: rs.tags && typeof rs.tags === 'object' ? rs.tags : null, ...keep, rates: { ...DEFAULT_RATES, ...(rs.rates && typeof rs.rates === 'object' ? rs.rates : {}) } },
    })
  }

  // Commit the current data (PUT with the latest sha). Edits made while a save is running are picked up by the same loop.
  const save = useCallback(async (manual) => {
    const a = adminRef.current
    if (!a || loadingRef.current) return
    if (savingRef.current) {
      dirtyRef.current = true
      return
    }
    clearTimeout(timer.current)
    savingRef.current = true
    setSyncState('syncing')
    try {
      do {
        dirtyRef.current = false
        const payload = dataRef.current
        try {
          shaRef.current = await gh.writeFile(a, payload, shaRef.current)
        } catch (e) {
          if (!e.conflict) throw e
          const cur = await gh.readFile(a)
          shaRef.current = await gh.writeFile(a, payload, cur ? cur.sha : null)
        }
      } while (dirtyRef.current)
      setSyncState('synced')
      setSyncError('')
      if (manual) flash('Saved to GitHub')
    } catch (e) {
      dirtyRef.current = true
      fail(e)
    } finally {
      savingRef.current = false
    }
  }, [])

  // After loading from GitHub: nothing is pending, unless the loaded data had to be repaired (then save the fix soon)
  const settleAfterLoad = () => {
    const repaired = repairedRef.current
    repairedRef.current = false
    dirtyRef.current = repaired
    if (repaired) {
      clearTimeout(timer.current)
      timer.current = setTimeout(() => save(false), 2500)
    }
    return repaired
  }

  // Replace what's on screen with the file currently on GitHub
  const reload = useCallback(async (silent) => {
    const a = adminRef.current
    if (!a) return
    if (silent !== true && dirtyRef.current && !(await ask({ title: 'Discard unsaved changes?', message: 'You have changes that are not saved to GitHub yet. Reloading replaces them with the file on GitHub.', confirmLabel: 'Reload and discard', danger: true }))) return
    loadingRef.current = true
    setSyncState('loading')
    try {
      const r = await gh.readFile(a)
      if (r) {
        shaRef.current = r.sha
        applyRemote(r.data)
      } else shaRef.current = null // file doesn't exist yet: the first save creates it
      setSyncState(settleAfterLoad() ? 'dirty' : 'synced')
      setSyncError('')
      if (silent !== true) flash('Reloaded from GitHub')
    } catch (e) {
      fail(e)
    } finally {
      loadingRef.current = false
    }
  }, [])

  const login = async ({ token, owner, repo, branch, path }) => {
    const user = await gh.verifyToken(token)
    await gh.checkRepo(token, owner, repo)
    const a = { token, login: user.login, avatar: user.avatar_url, owner, repo, branch: branch || 'main', path: path || 'data/library.json' }
    const cur = await gh.readFile(a)
    let note
    if (cur) {
      shaRef.current = cur.sha
      applyRemote(cur.data)
      note = `loaded ${a.path}`
    } else {
      shaRef.current = await gh.writeFile(a, dataRef.current, null)
      note = `created ${a.path}`
    }
    try {
      sessionStorage.setItem(SS_ADMIN, JSON.stringify(a))
    } catch {}
    setAdmin(a)
    setReadOnly(false)
    setSyncState(settleAfterLoad() ? 'dirty' : 'synced')
    setSyncError('')
    return { ...user, note }
  }

  const logout = async () => {
    if (dirtyRef.current && !(await ask({ title: 'Log out with unsaved changes?', message: 'Some changes have not reached GitHub yet. Logging out will lose them.', confirmLabel: 'Log out anyway', danger: true }))) return false
    try {
      sessionStorage.removeItem(SS_ADMIN)
    } catch {}
    clearTimeout(timer.current)
    setAdmin(null)
    shaRef.current = null
    dirtyRef.current = false
    setSyncState('idle')
    setSyncError('')
    return true
  }

  // Auto-save: every change is committed 2.5 s after the last edit, so rapid clicks become one commit
  useEffect(() => {
    if (!admin || readOnly || !dirtyRef.current) return
    setSyncState((s) => (s === 'syncing' ? s : 'dirty'))
    clearTimeout(timer.current)
    timer.current = setTimeout(() => save(false), 2500)
    return () => clearTimeout(timer.current)
    // eslint-disable-next-line
  }, [data])

  // Opening the site in a tab that still holds the session token: load the latest from GitHub
  useEffect(() => {
    if (admin) reload(true)
    // eslint-disable-next-line
  }, [])

  // Nothing is kept on this computer, so warn before closing with unsaved edits
  useEffect(() => {
    const h = (e) => {
      if (admin && (syncState === 'dirty' || syncState === 'syncing' || syncState === 'error')) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
  }, [admin, syncState])

  // Visitor mode (no token): read the public JSON from the repo, read-only.
  // Sources: ?repo=owner/name in the URL, ./config.json, or the repo this *.github.io site is served from.
  useEffect(() => {
    if (admin) return
    let dead = false
    ;(async () => {
      const cands = []
      const q = new URLSearchParams(window.location.search)
      if (q.get('repo') && q.get('repo').includes('/')) {
        const [owner, repo] = q.get('repo').split('/')
        cands.push({ owner, repo, branch: q.get('branch') || 'main', path: q.get('path') || 'data/library.json' })
      }
      try {
        const r = await fetch('./config.json', { cache: 'no-store' })
        if (r.ok) {
          const c = await r.json()
          if (c && c.owner && c.repo) cands.push({ owner: c.owner, repo: c.repo, branch: c.branch || 'main', path: c.path || 'data/library.json' })
          else if (c && typeof c.publicSource === 'string' && /^https?:/.test(c.publicSource)) cands.push({ url: c.publicSource })
        }
      } catch {}
      const m = window.location.hostname.match(/^([^.]+)\.github\.io$/)
      const repoName = window.location.pathname.split('/')[1]
      if (m && repoName) cands.push({ owner: m[1], repo: repoName, branch: 'main', path: 'data/library.json' })
      for (const c of cands) {
        try {
          const remote = c.url ? await gh.readUrl(c.url) : await gh.readPublic(c)
          if (dead || !remote || !Array.isArray(remote.books)) continue
          if (remote.settings && remote.settings.visitorPublicEnabled === false) return // owner chose to keep it private
          if (c.owner) setRepoInfo(c)
          applyRemote(remote)
          setReadOnly(true)
          return
        } catch {}
      }
    })()
    return () => {
      dead = true
    }
    // eslint-disable-next-line
  }, [admin])

  // Visitor escape hatch: leave the owner's read-only library for a blank in-memory demo copy
  const switchToLocalCopy = () => {
    setReadOnly(false)
    setData(freshData())
  }

  // Mutate helper — blocks edits in read-only visitor mode
  // returns true when the change was applied (false when blocked, e.g. read-only view)
  const mutate = useCallback(
    (fn) => {
      if (readOnly) {
        flash('Read-only view — log in as Admin to edit', 'error')
        return false
      }
      if (loadingRef.current) {
        flash('Still loading from GitHub — try again in a moment', 'error')
        return false
      }
      // one undo step per burst of edits (typing in a field counts as one)
      const now = Date.now()
      if (now - undoAt.current > 900) {
        undoRef.current.push(dataRef.current)
        if (undoRef.current.length > 40) undoRef.current.shift()
      }
      undoAt.current = now
      dirtyRef.current = true
      setData((d) => fn(d))
      return true
    },
    [readOnly, flash]
  )

  // ----- Actions -----
  // Delete cover files nobody uses any more. Waits 20 s and re-checks, so Ctrl+Z (undo) still finds the file.
  const cleanupCovers = (urls) => {
    const a = adminRef.current
    if (!a || dataRef.current.settings.cleanCovers === false) return
    const cand = [...new Set(urls.filter(isRepoCover))]
    if (!cand.length) return
    setTimeout(async () => {
      const used = new Set(dataRef.current.books.map((b) => (b.cover || {}).url))
      for (const rel of cand) {
        if (used.has(rel)) continue
        try { await gh.deleteFile(a, repoPathOf(rel)) } catch {}
      }
    }, 20000)
  }
  const actions = useMemo(() => {
    const patchBook = (id, patch) => mutate((d) => ({ ...d, books: d.books.map((b) => (b.id === id ? { ...b, ...(typeof patch === 'function' ? patch(b) : patch) } : b)) }))
    const logPages = (d, bookId, pages, date = todayStr()) => {
      const books = d.books.map((b) => {
        if (b.id !== bookId) return b
        const log = [...b.readingLog, { id: uid(), date, pages: Number(pages) || 0 }]
        return { ...b, readingLog: log }
      })
      return { ...d, books, readDays: d.readDays.includes(date) ? d.readDays : [...d.readDays, date] }
    }
    return {
      addBook: (book) => mutate((d) => ({ ...d, books: dedupeIds([syncYears({ ...blankBook(), ...book }), ...d.books]).books })),
      addBooks: (list) => mutate((d) => ({ ...d, books: dedupeIds([...list.map((b) => syncYears({ ...blankBook(), ...b })), ...d.books]).books })),
      updateBook: (id, patch) => {
        const old = dataRef.current.books.find((b) => b.id === id)
        const ok = patchBook(id, patch)
        // replacing a cover: the old file in public/covers/ may now be orphaned
        if (ok && old && patch && typeof patch === 'object' && patch.cover && patch.cover.url !== (old.cover || {}).url) cleanupCovers([(old.cover || {}).url])
        return ok
      },
      deleteBooks: (ids) => {
        const urls = dataRef.current.books.filter((b) => ids.includes(b.id)).map((b) => (b.cover || {}).url)
        const ok = mutate((d) => ({ ...d, books: d.books.filter((b) => !ids.includes(b.id)) }))
        if (ok) cleanupCovers(urls)
        return ok
      },
      // Admin: put a (already compressed) image into public/covers/ and return the short ./covers/… path.
      // Guest: nothing can be committed, so the data URL is kept for this session only.
      uploadCover: async (dataUrl, { title = '' } = {}) => {
        const a = adminRef.current
        const parsed = parseDataUrl(dataUrl)
        if (!a || !parsed) return dataUrl
        const name = `${slugify(title)}-${Date.now()}.${parsed.ext}`
        await gh.putBinary(a, `public/covers/${name}`, parsed.base64)
        const rel = REL_PREFIX + name
        rememberPreview(rel, dataUrl)
        return rel
      },
      // Move every embedded (data:image/…) cover into public/covers/ and rewrite its url to ./covers/…
      migrateCovers: async ({ auto = false } = {}) => {
        const a = adminRef.current
        if (!a) { flash('Log in as Admin to migrate covers', 'error'); return null }
        if (migratingRef.current) return null
        const todo = dataRef.current.books.filter((b) => isEmbedded((b.cover || {}).url))
        if (!todo.length) { if (!auto) flash('No embedded covers found, nothing to migrate', 'success'); return { done: 0, total: 0 } }
        migratingRef.current = true
        const byData = new Map() // identical images share one file
        const results = new Map()
        let done = 0, failed = 0, lastErr = ''
        try {
          for (const b of todo) {
            const from = b.cover.url
            try {
              let rel = byData.get(from)
              if (!rel) {
                const parsed = parseDataUrl(from)
                if (!parsed) throw new Error('unreadable image')
                const name = `${slugify(b.title)}-${b.id}.${parsed.ext}`
                await gh.putBinary(a, `public/covers/${name}`, parsed.base64)
                rel = REL_PREFIX + name
                rememberPreview(rel, from)
                byData.set(from, rel)
              }
              results.set(b.id, { from, rel })
              done++
            } catch (e) {
              failed++
              lastErr = e.message || String(e)
            }
            flash(`Migrating covers… ${done + failed} of ${todo.length}`)
          }
          // only rewrite entries whose cover is still the image we uploaded (it may have been edited meanwhile)
          if (results.size) mutate((d) => ({ ...d, books: d.books.map((b) => { const x = results.get(b.id); return x && b.cover && b.cover.url === x.from ? { ...b, cover: { ...b.cover, url: x.rel } } : b }) }))
          flash(failed ? `Migrated ${done} of ${todo.length} covers (${failed} failed: ${lastErr})` : `Migrated ${done} of ${todo.length} covers to public/covers/`, failed ? 'error' : 'success')
        } finally {
          migratingRef.current = false
        }
        return { done, total: todo.length, failed }
      },
      setHidden: (ids, hidden) => mutate((d) => ({ ...d, books: d.books.map((b) => (ids.includes(b.id) ? { ...b, hidden } : b)) })),
      setStatus: (id, status, extra = {}) => patchBook(id, (b) => statusPatch(b, status, extra)),
      // one commit for many entries (e.g. Volumes 1-25 -> Finished)
      bulkSetStatus: (ids, status) =>
        mutate((d) => ({ ...d, books: d.books.map((b) => (ids.includes(b.id) ? { ...b, ...statusPatch(b, status) } : b)) })),
      // the series cover is whichever volume of the title has isSeriesCover
      setSeriesCover: (id) =>
        mutate((d) => {
          const me = d.books.find((b) => b.id === id)
          if (!me) return d
          const k = titleKey(me.title)
          return { ...d, books: d.books.map((b) => (titleKey(b.title) === k ? { ...b, isSeriesCover: b.id === id } : b)) }
        }),
      // explicit "Save" of a page number: finishes at the last page, starts reading otherwise
      savePage: (id, value) =>
        mutate((d) => {
          const b = d.books.find((x) => x.id === id)
          if (!b) return d
          const total = unitTotal(b) || 0
          let page = Math.max(0, Number(value) || 0)
          if (total) page = Math.min(page, total)
          const delta = page - (Number(b.currentPage) || 0)
          let patch = { currentPage: page }
          if (total > 0 && page >= total) patch = { ...statusPatch(b, 'finished'), currentPage: page }
          else if (page > 0 && (b.status === 'wishlist' || b.status === 'bought')) patch = { ...statusPatch(b, 'reading'), currentPage: page }
          else if (page > 0 && b.status === 'finished') patch = { ...statusPatch(b, 'reading'), currentPage: page }
          const t = todayStr()
          const books = d.books.map((x) => (x.id !== id ? x : { ...x, ...patch, readingLog: delta > 0 ? [...x.readingLog, { id: uid(), date: t, pages: delta }] : x.readingLog }))
          return { ...d, books, readDays: delta > 0 && !d.readDays.includes(t) ? [...d.readDays, t] : d.readDays }
        }),
      readAgain: (id) =>
        patchBook(id, (b) => ({ status: 'reading', currentPage: 0, startDate: todayStr(), yearStarted: new Date().getFullYear(), finishDate: '', yearFinished: '', review: { ...b.review } })),
      // +/- buttons: relative, computed from the latest state so rapid clicks never overwrite each other
      bumpPage: (id, delta) => patchBook(id, (b) => { const t = unitTotal(b) || 0; const n = Math.max(0, (Number(b.currentPage) || 0) + delta); return { currentPage: t ? Math.min(t, n) : n } }),
      setCurrentPage: (id, val) => patchBook(id, (b) => ({ currentPage: Math.max(0, Number(val) || 0) })),
      logReading: (bookId, pages, date) => mutate((d) => logPages(d, bookId, pages, date)),
      quickRead: () => mutate((d) => ({ ...d, readDays: d.readDays.includes(todayStr()) ? d.readDays : [...d.readDays, todayStr()] })),
      pauseToday: () => mutate((d) => ({ ...d, pausedDays: d.pausedDays.includes(todayStr()) ? d.pausedDays : [...d.pausedDays, todayStr()] })),
      setSettings: (patch) => mutate((d) => ({ ...d, settings: { ...d.settings, ...patch } })),
      setCollections: (fn) => mutate((d) => ({ ...d, collections: fn(d.collections) })),
      setChallenges: (fn) => mutate((d) => ({ ...d, challenges: fn(d.challenges) })),
      setTasks: (fn) => mutate((d) => ({ ...d, tasks: fn(d.tasks) })),
      setPlanned: (fn) => mutate((d) => ({ ...d, planned: fn(d.planned) })),
      setTournament: (t) => mutate((d) => ({ ...d, tournament: t })),
      // ----- characters (stored on the volume they belong to) -----
      saveCharacter: (bookId, char, fromBookId) =>
        mutate((d) => {
          const from = fromBookId || bookId
          let books = d.books
          if (from !== bookId) books = books.map((b) => (b.id === from ? { ...b, characters: (b.characters || []).filter((c) => c.id !== char.id), relations: (b.relations || []).filter((r) => r.from !== char.id && r.to !== char.id) } : b))
          books = books.map((b) => {
            if (b.id !== bookId) return b
            const list = b.characters || []
            const i = list.findIndex((c) => c.id === char.id)
            if (i >= 0) return { ...b, characters: list.map((c) => (c.id === char.id ? { ...c, ...char } : c)) }
            const n = list.length
            return { ...b, characters: [...list, { x: 30 + (n % 4) * 160, y: 30 + Math.floor(n / 4) * 100, ...char }] }
          })
          return { ...d, books }
        }),
      deleteCharacter: (bookId, charId) =>
        mutate((d) => ({ ...d, books: d.books.map((b) => (b.id === bookId ? { ...b, characters: (b.characters || []).filter((c) => c.id !== charId), relations: (b.relations || []).filter((r) => r.from !== charId && r.to !== charId) } : b)) })),
      // ----- tags & labels (genres / moods / tropes / content warnings) -----
      addTag: (kind, name) =>
        mutate((d) => {
          const cur = tagList(d.settings, d.books, kind)
          if (cur.some((t) => t.toLowerCase() === name.toLowerCase())) return d
          return { ...d, settings: { ...d.settings, tags: { ...(d.settings.tags || {}), [kind]: [...cur, name] } } }
        }),
      renameTag: (kind, from, to) =>
        mutate((d) => {
          const f = TAG_FIELD[kind]
          const cur = tagList(d.settings, d.books, kind).map((t) => (t.toLowerCase() === from.toLowerCase() ? to : t))
          const books = d.books.map((b) => ((b[f] || []).some((t) => t.toLowerCase() === from.toLowerCase()) ? { ...b, [f]: [...new Set(b[f].map((t) => (t.toLowerCase() === from.toLowerCase() ? to : t)))] } : b))
          return { ...d, books, settings: { ...d.settings, tags: { ...(d.settings.tags || {}), [kind]: [...new Map(cur.map((t) => [t.toLowerCase(), t])).values()] } } }
        }),
      deleteTag: (kind, name) =>
        mutate((d) => {
          const f = TAG_FIELD[kind]
          const cur = tagList(d.settings, d.books, kind).filter((t) => t.toLowerCase() !== name.toLowerCase())
          const books = d.books.map((b) => ((b[f] || []).some((t) => t.toLowerCase() === name.toLowerCase()) ? { ...b, [f]: b[f].filter((t) => t.toLowerCase() !== name.toLowerCase()) } : b))
          return { ...d, books, settings: { ...d.settings, tags: { ...(d.settings.tags || {}), [kind]: cur } } }
        }),
      undo: () => {
        const prev = undoRef.current.pop()
        if (!prev) return false
        undoAt.current = 0
        dirtyRef.current = true
        setData(prev)
        return true
      },
      canUndo: () => undoRef.current.length > 0,
      resetDemo: () => {
        dirtyRef.current = true
        setReadOnly(false)
        setData((d) => ({ ...freshData(), settings: { ...freshData().settings, ...Object.fromEntries(APPEARANCE_KEYS.map((k) => [k, d.settings[k]])), name: d.settings.name } }))
      },
      importData: (obj) => {
        if (!obj || !Array.isArray(obj.books)) throw new Error('Not a valid library file')
        dirtyRef.current = true
        applyRemote(obj)
      },
      // theme/mode do not count as library edits, but they live in settings so they sync too
    }
    // eslint-disable-next-line
  }, [mutate])

  // where covers can be fetched from when ./covers/… isn't on the Pages site yet
  useEffect(() => { if (admin) setRepoInfo(admin) }, [admin])
  // When an admin is logged in and the file has loaded, move any embedded covers into public/covers/ once per session
  useEffect(() => {
    if (!admin) { autoMigRef.current = false; return }
    if (syncState !== 'synced' || autoMigRef.current || readOnly) return
    autoMigRef.current = true
    if (dataRef.current.books.some((b) => isEmbedded((b.cover || {}).url))) actions.migrateCovers({ auto: true })
    // eslint-disable-next-line
  }, [admin, syncState])

  const value = {
    ...data,
    data,
    actions,
    admin,
    login,
    logout,
    save,
    reload,
    syncState,
    syncError,
    readOnly,
    switchToLocalCopy,
    flash,
    toast,
    ask,
    confirmReq,
    answerConfirm,
  }
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
