// Stand-in for 'node:fs' for the src/main code that runs in the WebView (only settings.json is used):
// files are localStorage entries.
const key = (p: string) => 'fs:' + p

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: string; code?: number; message?: string }
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    /quota/i.test(e.message ?? '')
  )
}

function entryTimestamp(storageKey: string): number {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw || raw[0] !== '{') return 0
    const parsed = JSON.parse(raw) as { at?: unknown; t?: unknown }
    if (typeof parsed.at === 'number' && Number.isFinite(parsed.at)) return parsed.at
    if (typeof parsed.t === 'number' && Number.isFinite(parsed.t)) return parsed.t
  } catch {}
  return 0
}

function collectKeys(): string[] {
  const out: string[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k) out.push(k)
    }
  } catch {}
  return out
}

function removeOldestByPrefix(allKeys: string[], prefix: string, keepCount: number) {
  const matched = allKeys.filter(k => k.startsWith(prefix))
  if (matched.length <= keepCount) return
  const ranked = matched
    .map((k, idx) => ({ k, ts: entryTimestamp(k), idx }))
    .sort((a, b) => a.ts - b.ts || a.idx - b.idx)
  const drop = ranked.length - keepCount
  for (let i = 0; i < drop; i++) {
    try { localStorage.removeItem(ranked[i].k) } catch {}
  }
}

/** Cap resume:* and player.sync:* localStorage entries to at most `maxEntries` each (removing oldest). */
export function prunePlayerStorage(maxEntries = 300): void {
  try {
    const keys = collectKeys()
    removeOldestByPrefix(keys, 'resume:', maxEntries)
    removeOldestByPrefix(keys, 'player.sync:', maxEntries)
  } catch {}
}

function evictForQuota(): void {
  const keys = collectKeys()
  for (const k of keys) {
    if (k.startsWith('anisaki:alc:') || k.startsWith('anisaki:tr:')) {
      try { localStorage.removeItem(k) } catch {}
    }
  }
  const resumeCount = keys.filter(k => k.startsWith('resume:')).length
  const syncCount = keys.filter(k => k.startsWith('player.sync:')).length
  if (resumeCount > 0) removeOldestByPrefix(keys, 'resume:', Math.floor(resumeCount / 2))
  if (syncCount > 0) removeOldestByPrefix(keys, 'player.sync:', Math.floor(syncCount / 2))
}

export function readFileSync(p: string): string {
  const v = localStorage.getItem(key(p))
  if (v == null) throw new Error('ENOENT ' + p)
  return v
}
export function writeFileSync(p: string, data: string) {
  const storageKey = key(p)
  const value = String(data)
  try {
    localStorage.setItem(storageKey, value)
  } catch (err) {
    if (!isQuotaError(err)) throw err
    evictForQuota()
    localStorage.setItem(storageKey, value)
  }
}
export const existsSync = (p: string) => localStorage.getItem(key(p)) != null
export function mkdirSync() {}
export default { readFileSync, writeFileSync, existsSync, mkdirSync }
