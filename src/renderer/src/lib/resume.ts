interface Resume {
  ep: number
  t: number
  d: number
  at: number
}

const key = (profileId: string, animeId: number) => `resume:${encodeURIComponent(profileId)}:${animeId}`
const legacyKey = (animeId: number) => `resume:${animeId}`
const ownerKey = 'anisaki:legacy-resume-owner'

// Legacy records have no owner metadata. Keep the first profile's ID even if it is later deleted.
export function legacyResumeOwner(firstProfileId: string | undefined) {
  try {
    const owner = localStorage.getItem(ownerKey)
    if (owner !== null) return owner
    if (!firstProfileId) return
    localStorage.setItem(ownerKey, firstProfileId)
    return firstProfileId
  } catch {}
}

function parseResume(raw: string): Resume | null {
  const value = JSON.parse(raw) as Resume | null
  return value && Number.isInteger(value.ep) && value.ep > 0 &&
    Number.isFinite(value.t) && value.t >= 0 && Number.isFinite(value.d) && value.d > 0 &&
    Number.isFinite(value.at) ? value : null
}

export function readResume(profileId: string, animeId: number, firstProfileId: string | undefined): Resume | null {
  try {
    const scoped = localStorage.getItem(key(profileId, animeId))
    if (scoped !== null) return parseResume(scoped)
    if (legacyResumeOwner(firstProfileId) !== profileId) return null
    const legacy = localStorage.getItem(legacyKey(animeId))
    const resume = legacy === null ? null : parseResume(legacy)
    if (resume) {
      localStorage.setItem(key(profileId, animeId), JSON.stringify(resume))
      localStorage.removeItem(legacyKey(animeId))
    }
    return resume
  } catch {
    return null
  }
}

export function resumeStart(profileId: string, firstProfileId: string | undefined, animeId?: number, episode?: number) {
  if (!animeId || !episode) return
  const resume = readResume(profileId, animeId, firstProfileId)
  if (resume?.ep === episode && resume.t < resume.d) return resume.t
}

export function writeResume(profileId: string, animeId: number, episode: number, time: number, duration: number) {
  if (!Number.isFinite(time) || time <= 0 || !Number.isFinite(duration) || duration <= 0) return
  try {
    localStorage.setItem(key(profileId, animeId), JSON.stringify({ ep: episode, t: Math.round(time), d: Math.round(duration), at: Date.now() }))
    if (legacyResumeOwner(undefined) === profileId) localStorage.removeItem(legacyKey(animeId))
  } catch {}
}

export function clearResume(profileId: string, animeId: number, firstProfileId: string | undefined) {
  try {
    if (legacyResumeOwner(firstProfileId) === profileId) localStorage.removeItem(legacyKey(animeId))
    localStorage.removeItem(key(profileId, animeId))
  } catch {}
}
