// Straight torrent streaming through Rust (librqbit, src-tauri/src/torrent.rs). The episode's file is
// picked here with the same rules as debrid (file name, file index, episode number).
import { invoke, isTauri } from '@tauri-apps/api/core'
import { magnet, pickFile } from '../../../main/debrid'
import * as settings from '../../../main/settings'
import type { ResolveProgress, ResolveRequest } from '../../../shared/types'

type TFile = { path: string; length: number }
let torrentEpoch = 0
const android = isTauri() && /Android|AnisakiTV/i.test(navigator.userAgent)
const opts = () => {
  const s = settings.load()
  return { uploadKib: Math.max(0, s.torrentUploadLimit ?? 0), keep: !!s.torrentKeep }
}

export async function streamTorrent(req: ResolveRequest, onProgress: (p: ResolveProgress) => void): Promise<string> {
  const epoch = torrentEpoch
  const m = magnet(req)
  onProgress({ stage: 'adding', message: 'Eşler aranıyor…' })
  if (android) {
    const start = performance.now()
    console.info('[AnisakiTiming] torrent resolve start', req.infoHash)
    const url = await invoke<string>('torrent_stream_mobile', {
      magnet: m, hash: req.infoHash, index: req.fileIdx ?? null, name: req.filename ?? null,
      episode: req.episode ?? null, ...opts()
    })
    if (epoch !== torrentEpoch) throw new Error('iptal edildi')
    console.info('[AnisakiTiming] torrent URL ready', req.infoHash, Math.round(performance.now() - start), 'ms')
    onProgress({ stage: 'ready', message: 'Hazır' })
    return url
  }
  // The addon already says which file of the torrent is the episode: no separate file listing (that
  // fetched the torrent's metadata from peers twice before anything downloaded).
  // The Rust side then picks the file by its name when it can (the addon's number was off by one in a
  // pack) and by the number otherwise. Without a number (name searches) the file list is read first.
  let index = req.fileIdx
  if (index == null) {
    const files = await invoke<TFile[]>('torrent_files', { magnet: m, uploadKib: opts().uploadKib })
    if (epoch !== torrentEpoch) throw new Error('iptal edildi')
    index = files.indexOf(pickFile<TFile>(files, f => f.path, f => f.length, f => files.indexOf(f), req))
    onProgress({ stage: 'adding', message: 'Eşlere bağlanılıyor…' })
  }
  if (epoch !== torrentEpoch) throw new Error('iptal edildi')
  const url = await invoke<string>('torrent_stream', { magnet: m, hash: req.infoHash, index, name: req.fileIdx != null ? req.filename ?? null : null, ...opts() })
  if (epoch !== torrentEpoch) throw new Error('iptal edildi')
  onProgress({ stage: 'ready', message: 'Hazır' })
  return url
}

export const warmTorrent = () => invoke('torrent_warm', { uploadKib: opts().uploadKib, keep: opts().keep }).catch(() => {})
export const torrentPrefetch = (magnet: string | null) => {
  if (android) return invoke<void>('torrent_metadata_mobile', { magnet, uploadKib: opts().uploadKib }).catch(() => {})
  return Promise.resolve()
}

export const prefetchTorrentMetadata = (req?: ResolveRequest) => {
  void torrentPrefetch(req ? magnet(req) : null)
}

export const stopTorrents = () => {
  torrentEpoch++
  return invoke(android ? 'torrent_stop_mobile' : 'torrent_stop_all', { keep: opts().keep }).catch(() => {})
}
export const torrentStats = (hash: string) => invoke<{ peers: number; down: number; up: number; progress: number } | null>('torrent_stats', { hash })

// The Android entry imports the desktop API before mounting the renderer.
// Read the user's keep and upload settings before starting background discovery.
if (android) {
  const start = performance.now()
  console.info('[AnisakiTiming] torrent warm start', Math.round(start), 'ms')
  void invoke('torrent_warm_mobile', opts()).catch(
    () => console.info('[AnisakiTiming] torrent warm command failed')
  )
}
