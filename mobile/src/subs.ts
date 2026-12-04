// Download and validate add-on subtitles before handing them to ExoPlayer.
import { getSubtitles } from '../../src/main/addons'
import { load } from '../../src/main/settings'
import { sha16, subtitleText, writeSub } from '../../src/renderer/src/desktop/subs'
import { langCode, langName } from '../../src/renderer/src/lib/subtitles'
import type { AddonSubtitle, PlayPayload, PublicSettings } from '../../src/shared/types'

export interface PlayerSub {
  uri: string
  lang: string
  label: string
  mime: string
}

const uri = (path: string) => 'file://' + path.replace(/\\/g, '/')

function assSeconds(value: string): number {
  const match = /^(\d+):([0-5]\d):([0-5]\d)\.(\d{1,3})$/.exec(value.trim())
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] + '.' + match[4]) : NaN
}

function validSubtitle(text: string, duration?: number | null): boolean {
  let events = false
  let startColumn = -1
  let endColumn = -1
  let textColumn = -1
  let first = Infinity
  let last = 0
  const cues = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const row = line.trim()
    if (row.startsWith('[')) {
      events = row === '[Events]'
      startColumn = endColumn = textColumn = -1
    } else if (events && row.startsWith('Format:')) {
      const columns = row.slice(7).split(',').map(column => column.trim().toLowerCase())
      startColumn = columns.indexOf('start')
      endColumn = columns.indexOf('end')
      textColumn = columns.indexOf('text')
      if (textColumn !== columns.length - 1) textColumn = -1
    } else if (events && startColumn >= 0 && endColumn >= 0 && textColumn >= 0 && row.startsWith('Dialogue:')) {
      const fields = row.slice(9).split(',')
      if (fields.length <= textColumn) continue
      const start = assSeconds(fields[startColumn])
      const end = assSeconds(fields[endColumn])
      const body = fields.slice(textColumn).join(',').replace(/\{[^}]*\}|\\[Nnh]/g, ' ').trim()
      if (!body || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start >= 20) continue
      cues.add([start, end].join(','))
      first = Math.min(first, start)
      last = Math.max(last, end)
    }
  }
  const knownDuration = duration != null && Number.isFinite(duration) && duration > 0 ? duration : undefined
  return cues.size >= 12
    && last - first >= (knownDuration === undefined ? 30 : knownDuration * 0.4)
    && (knownDuration === undefined || last <= knownDuration + Math.max(30, knownDuration * 0.15))
}

/**
 * Subtitles for an episode, best first: the main language (real, else translated from English), then the
 * other preferred languages. Results go into `out` as they are ready, so the caller can start the video with
 * what there is and attach the rest later (the returned promise keeps running in the background).
 */
/**
 * The subtitle list of an episode, asked for once in 10 minutes. The app asks for it as soon as the source
 * search starts (subtitles and sources share the episode ids), so it is ready when the video loads.
 */
const listCache = new Map<string, { at: number; job: Promise<AddonSubtitle[]> }>()
export function subtitleList(type: string, ids: string[]): Promise<AddonSubtitle[]> {
  const key = load().builtinSubs + '|' + type + '|' + ids.join('|')
  const hit = listCache.get(key)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.job
  const job = getSubtitles(type, ids)
  listCache.set(key, { at: Date.now(), job })
  const drop = () => { if (listCache.get(key)?.job === job) listCache.delete(key) }
  job.then(l => { if (!l.length) drop() }, drop)
  return job
}

export async function prepareSubs(p: PlayPayload, s: PublicSettings, status: (msg: string) => void, isCurrent: () => boolean = () => true, out: PlayerSub[] = []): Promise<PlayerSub[]> {
  if (!p.subIds) return out
  const report = (msg: string) => {
    if (isCurrent()) status(msg)
  }
  report('Altyazılar aranıyor…')
  let list: AddonSubtitle[] = []
  try {
    list = await Promise.race([subtitleList(p.subIds.type, p.subIds.ids), new Promise<AddonSubtitle[]>(r => setTimeout(() => r([]), 10000))])
  } catch {
    list = []
  }
  if (!isCurrent()) return out
  const langs = [...new Set([...(s.subLangs.length ? s.subLangs : ['tr', 'en']), 'en'])]
  const byLang = (l: string) => list.filter(x => langCode(x.lang) === l)

  const groups = await Promise.all(langs.map(async lang => {
    const candidates = byLang(lang)
    for (let offset = 0; offset < candidates.length && isCurrent(); offset += 4) {
      const batch = await Promise.all(candidates.slice(offset, offset + 4).map(async (sub, index) => {
        try {
          const text = await subtitleText(sub.url, sub.lang)
          if (!isCurrent() || !validSubtitle(text, p.expectedDuration)) return null
          const file = await writeSub((await sha16(sub.url)) + '.ass', text)
          return { uri: uri(file), lang, label: `${langName(lang)} #${offset + index + 1}`, mime: 'text/x-ssa' }
        } catch {
          return null
        }
      }))
      const usable = batch.filter(candidate => candidate !== null)
      if (usable.length) return usable
    }
    return []
  }))
  if (!isCurrent()) return out
  out.push(...groups.flat())
  return out
}
