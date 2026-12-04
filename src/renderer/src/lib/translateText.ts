import { localReady, translateLocal } from '../desktop/localmt'

export async function translateEnToTr(text: string): Promise<string> {
  if (!text.trim()) return text
  if (!(await localReady('tr'))) throw new Error('Cihazda çeviri modeli hazır değil.')
  const [translated] = await translateLocal([text], 'en', 'tr')
  if (!translated.trim()) throw new Error('Çeviri boş döndü.')
  return translated
}

export async function translateManyEnToTr(texts: string[]): Promise<string[]> {
  const out: string[] = []
  for (const text of texts) out.push(await translateEnToTr(text).catch(() => text))
  return out
}
