// Stand-in for 'electron' when src/main code runs in the Tauri WebView.
// Settings live in the WebView's storage under the user's profile (see fs.ts).
import { invoke, isTauri } from '@tauri-apps/api/core'

export const app = { getPath: (_name?: string) => 'anisaki', getName: () => 'Anisaki' }
let available = false
const native = (operation: 'encrypt' | 'decrypt', value: string) =>
  invoke<string>('credential_crypto', { operation, value })

export const safeStorage = {
  isEncryptionAvailable: () => available,
  async encryptString(value: string) {
    try {
      const ciphertext = await native('encrypt', value)
      available = true
      return ciphertext
    } catch (error) {
      available = false
      throw error
    }
  },
  async decryptString(ciphertext: string) {
    return native('decrypt', ciphertext)
  },
  async initialize() {
    if (!isTauri()) return
    const probe = 'Anisaki credential storage check'
    try {
      if (await safeStorage.decryptString(await safeStorage.encryptString(probe)) !== probe) {
        throw new Error('Credential verification failed')
      }
    } catch (error) {
      available = false
      throw error
    }
  }
}
export default { app, safeStorage }
