// Subtitle translation for the desktop app (Tauri), same as the old main-process translate.ts: the subtitle
// is read (online file, or embedded in the video via ffmpeg), translated chunk by chunk with
// the on-device Töz model, and written to
// the subtitle folder as it grows, so playback can start long before the end. Finished files are kept.
import { translateAss } from '../../../main/translate-core'
import { readEmbedded, sha16, subExists, subsDir, subtitleText, wrapLines, writeSub } from './subs'
import { localReady, translateLocal, localKey } from './localmt'

export type TranslateSource =
  | { kind: 'addon'; url: string; lang: string }
  /** An embedded subtitle stream; subIndex is its position among the file's subtitle streams (0:s:N) */
  | { kind: 'embedded'; src: string; subIndex: number; lang: string }

type Progress = (p: { done: number; total: number; stage: 'reading' | 'translating'; partial?: string; ahead?: number }) => void

/**
 * Where the viewer is (seconds): the lines around it are translated first, so a film resumed in the middle
 * or a seek forward doesn't wait for everything before it. The player updates it while it plays.
 */
let focusTime = 0
/**
 * Fansub fonts often have no Turkish letters (ğ ş ı İ): libass then draws just those letters in another
 * font, a little bigger and different. Translated subtitles use a font with full Latin coverage instead,
 * keeping sizes, colours and positions.
 */
const SAFE_FONTS = /^(arial|segoe ui|tahoma|verdana|trebuchet ms|calibri|roboto|open sans|noto sans|times new roman|georgia)\b/i
function turkishFonts(head: string) {
  return head.replace(/^(Style:\s*[^,]*,)([^,]*)/gim, (m, pre, font) => (SAFE_FONTS.test(font.trim()) ? m : pre + 'Arial'))
}

const focusListeners = new Set<() => void>()
export const setTranslateFocus = (t: number) => {
  focusTime = Math.max(0, t || 0)
  focusListeners.forEach(f => f())
}
/** Running jobs: several players can wait on the same one; it stops when the last of them cancels. */
const cache = new Map<string, { job: Promise<string>; ctl: AbortController; listeners: Set<Progress>; users: number }>()
const cancelled = () => new Error('Çeviri iptal edildi')
const langFrom = (l: string) => (/^(en|eng)/i.test(l) ? 'en' : 'auto')
const seconds = (stamp: string) => {
  const [h, m, s] = stamp.trim().split(':').map(Number)
  return h * 3600 + m * 60 + s
}
const cue = (row: string) => {
  const [, , start, end] = row.split(',', 4)
  return { start: seconds(start ?? ''), end: seconds(end ?? ''), row }
}
const STALL_MS = 45_000
const PUBLISH_MS = 3_000

export async function translateToFile(source: TranslateSource, names: string[], onProgress: Progress, to = 'tr', signal?: AbortSignal): Promise<string> {
  to = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(to) ? to : 'tr'
  if (!(await localReady(to))) throw new Error('Cihazda çeviri modeli bu dil için hazır değil.')
  const parts = ['v4', source, names, to, await localKey(to), 'rules-3', 'fonts-1']
  const key = await sha16(JSON.stringify(parts))
  const name = `${to}-${key}.ass`
  const dir = await subsDir()
  // subs_write returns a canonical Windows path. mpv_command accepts the regular drive path.
  const path = (file: string) => `${dir}\\${file}`
  signal?.throwIfAborted()
  if ((await subExists(name)) && (await subExists(name + '.done'))) return path(name)
  let entry = cache.get(key)
  if (!entry) {
    const ctl = new AbortController()
    const listeners = new Set<Progress>()
    const job = runWithWatchdog(ctl.signal, p => listeners.forEach(l => l(p)))
    entry = { job, ctl, listeners, users: 0 }
    cache.set(key, entry)
    const e = entry
    job.then(() => cache.get(key) === e && cache.delete(key), () => cache.get(key) === e && cache.delete(key))
  }
  const e = entry
  e.users++
  e.listeners.add(onProgress)
  const leave = () => {
    signal?.removeEventListener('abort', stop)
    e.listeners.delete(onProgress)
    if (--e.users === 0 && cache.get(key) === e) {
      cache.delete(key)
      e.ctl.abort()
    }
  }
  let stop!: () => void
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(cancelled())
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
  })
  return Promise.race([e.job, aborted]).finally(leave)

  async function runWithWatchdog(signal: AbortSignal, onProgress: Progress): Promise<string> {
    const completed = new Set<string>()
    const out: ReturnType<typeof cue>[] = []
    const partialId = crypto.randomUUID()
    let version = 0
    for (let retry = 0; ; retry++) {
      signal.throwIfAborted()
      const ctl = new AbortController()
      const attempt = AbortSignal.any([signal, ctl.signal])
      let lastProgress = performance.now()
      let phase = 'reading subtitle'
      const progress = (next = phase) => {
        phase = next
        lastProgress = performance.now()
      }
      const tick = setInterval(() => {
        if (performance.now() - lastProgress < STALL_MS) return
        ctl.abort(new Error(`No progress for ${STALL_MS / 1000}s while ${phase}`))
      }, 1000)
      let stop!: () => void
      const aborted = new Promise<never>((_, reject) => {
        stop = () => reject(attempt.reason)
        attempt.addEventListener('abort', stop, { once: true })
      })
      try {
        return await Promise.race([run(attempt, onProgress, progress, completed, out, () => `${to}-${key}-${partialId}-${++version}.ass`), aborted])
      } catch (error) {
        if (signal.aborted || (!ctl.signal.aborted && !String(error).includes('Subtitle inference timed out'))) throw error
        console.warn('[subtitle translation] stalled', { position: focusTime, retry: retry + 1 })
        if (retry >= 2) throw error
      } finally {
        clearInterval(tick)
        attempt.removeEventListener('abort', stop)
        ctl.abort()
      }
    }
  }

  async function run(signal: AbortSignal, onProgress: Progress, progress: (phase?: string) => void,
    completed: Set<string>, out: ReturnType<typeof cue>[], partialName: () => string): Promise<string> {
    const engine = (t: string[], f: string, l: string, p?: (d: number) => void) =>
      translateLocal(t, f, l, n => { progress('translating cues'); p?.(n) }, signal)
    const from = langFrom(source.lang)
    let head = ''
    let lastPublish = -Infinity
    let lastReadReport = -Infinity
    // Lines waiting for translation (sorted by time), and whether the whole subtitle has been read yet
    const todo: ReturnType<typeof cue>[] = []
    let total = 0
    let readAll = false
    let waitingForRead = true
    let wake: (() => void) | undefined
    const poke = () => wake?.()
    const wait = async () => {
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, 500)
        function done() {
          clearTimeout(timer)
          wake = undefined
          signal.removeEventListener('abort', done)
          resolve()
        }
        wake = done
        signal.addEventListener('abort', done, { once: true })
      })
    }
    const text = () => (out.sort((x, y) => x.start - y.start), turkishFonts(head) + out.map(o => o.row).join('\n') + '\n')
    // Two readers can find the same row (the one from the start and the one from where the viewer jumped)
    const seen = new Set(completed)
    const add = (rows: string[]) => {
      rows = rows.filter(r => !seen.has(r) && (seen.add(r), true))
      if (!rows.length) return
      for (const row of rows) {
        const c = cue(row)
        if (Number.isFinite(c.start) && Number.isFinite(c.end)) todo.push(c)
      }
      todo.sort((x, y) => x.start - y.start)
      total += rows.length
      poke()
    }
    /** How far translation reaches without a gap from the viewer's position (for the progress text) */
    // How far the readers have got: the one from the start, and the one from where the viewer jumped
    let readTo = 0
    let jump: { from: number; to: number; ctl: AbortController } | null = null
    let jumpFailedAt = -Infinity
    const covers = (t: number) => readAll || readTo >= t || (!!jump && jump.from <= t && jump.to >= t)
    const ahead = () => {
      // the viewer is past what has been read: that part of the file is being read now (-1)
      if (!covers(focusTime)) return -1
      const pending = todo.find(t => t.end > focusTime)
      const boundary = readAll ? Infinity : Math.max(readTo, jump && jump.from <= focusTime ? jump.to : 0)
      return Math.min(boundary, pending ? Math.max(focusTime, pending.start) : Infinity)
    }
    /** Next batch: the untranslated lines from just before the viewer's position on, else the earliest left. */
    const nextBatch = (size: number) => {
      let i = todo.findIndex(t => t.end > focusTime)
      if (i < 0) i = 0
      return todo.splice(i, size)
    }

    const worker = async () => {
      let published = out.length
      while (true) {
        signal.throwIfAborted()
        if (out.length !== published && performance.now() - lastPublish >= PUBLISH_MS) {
          progress('publishing partial subtitles')
          const file = partialName()
          await writeSub(file, text())
          signal.throwIfAborted()
          lastPublish = performance.now()
          published = out.length
          onProgress({ stage: 'translating', done: out.length, total: readAll ? total : 0, partial: path(file), ahead: ahead() })
        }
        if (readAll && !todo.length) return
        if (!head || !todo.length || (!readAll && jump && !covers(focusTime))) {
          if (!waitingForRead) progress('reading subtitle')
          waitingForRead = true
          await wait()
          continue
        }
        waitingForRead = false
        const batch = nextBatch(8)
        progress('translating cues')
        const tr = await translateAss(head + batch.map(b => b.row).join('\n'), engine, from, names,
          () => progress('translating cues'), to)
        signal.throwIfAborted()
        for (const row of tr.split(/\r?\n/)) if (row.startsWith('Dialogue:')) out.push(cue(row))
        batch.forEach(b => completed.add(b.row))
      }
    }

    if (source.kind === 'addon') {
      const ass = await subtitleText(source.url, source.lang)
      const lines = ass.split(/\r?\n/)
      const ev = lines.findIndex((l, i) => /^Format:/.test(l) && lines.slice(0, i).some(x => x.trim() === '[Events]'))
      head = wrapLines(lines.slice(0, ev + 1).join('\n') + '\n')
      add(lines.slice(ev + 1).filter(l => l.startsWith('Dialogue:')))
      readAll = true
      await worker()
    } else {
      onProgress({ stage: 'reading', done: 0, total: 0 })
      const reading = readEmbedded(
        source.src,
        source.subIndex,
        n => {
          if (waitingForRead && (!jump || covers(focusTime))) progress('reading subtitle')
          if (!out.length && performance.now() - lastReadReport >= 500) {
            lastReadReport = performance.now()
            onProgress({ stage: 'reading', done: n, total: 0 })
          }
        },
        h => { head = h; poke() },
        rows => {
          for (const row of rows) readTo = Math.max(readTo, cue(row).start || 0)
          add(rows)
        },
        signal
      ).then(() => { readAll = true; total = seen.size; poke(); jump?.ctl.abort() })
      // ffmpeg reads the file from the start (slowly over a torrent): when the viewer jumps past what it
      // has read, a second reader starts a little before that spot, so those lines come in seconds.
      const follow = () => {
        if (readAll || signal.aborted || focusTime < readTo + 20 || covers(focusTime + 20)) return
        if (jump && focusTime >= jump.from && focusTime <= jump.to + 90) return // that reader gets there soon
        if (performance.now() - jumpFailedAt < 5000) return
        jump?.ctl.abort()
        const ctl = new AbortController()
        const j = { from: Math.max(0, focusTime - 20), to: Math.max(0, focusTime - 20), ctl }
        jump = j
        readEmbedded(source.src, source.subIndex, () => {
          if (waitingForRead) progress('reading subtitle near playback')
        }, h => { head ||= h; poke() }, rows => {
          for (const row of rows) j.to = Math.max(j.to, cue(row).start || 0)
          add(rows)
        }, AbortSignal.any([signal, ctl.signal]), j.from).then(() => {
          j.to = Infinity
          poke()
        }, () => {
          if (jump === j) { jump = null; poke() }
          if (ctl.signal.aborted || signal.aborted) return
          jumpFailedAt = performance.now()
          console.warn('[subtitle translation] seek extraction failed')
        })
      }
      focusListeners.add(follow)
      const tick = setInterval(follow, 2000)
      try {
        follow()
        await Promise.all([reading, worker()])
      } finally {
        focusListeners.delete(follow)
        clearInterval(tick)
        ;(jump as { ctl: AbortController } | null)?.ctl.abort()
      }
    }
    signal.throwIfAborted()
    if (!out.length) throw new Error('Altyazıda çevrilecek satır bulunamadı')
    progress('saving finished subtitles')
    await writeSub(name, text())
    signal.throwIfAborted()
    await writeSub(name + '.done', '')
    return path(name)
  }
}

