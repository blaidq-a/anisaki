function httpUrl(input: string): URL | undefined {
  if (typeof input !== 'string' || !/^https?:\/\/[^/]/i.test(input) || /[\\\x00-\x1f\x7f]/.test(input)) return
  try {
    const url = new URL(input)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url
  } catch {
    return undefined
  }
}

export function isHttpUrl(input: string): boolean {
  return httpUrl(input) !== undefined
}

export function isSafeRemoteUrl(input: string, opts?: { allowHostOf?: string }): boolean {
  const url = httpUrl(input)
  if (!url) return false
  const host = url.hostname.replace(/\.$/, '')
  const allowed = opts?.allowHostOf && httpUrl(opts.allowHostOf)?.hostname.replace(/\.$/, '')
  if (host === allowed) return true

  // URL canonicalizes alternate IPv4 forms and brackets IPv6 literals, including mapped addresses.
  if (host.startsWith('[') || host === 'localhost' || host.endsWith('.localhost')) return false
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true
  const [a, b] = host.split('.').map(Number)
  // 0/8 "this network", loopback, private ranges, link-local and 100.64/10 (carrier-grade NAT)
  return a !== 0 && a !== 127 && a !== 10 &&
    !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) &&
    !(a === 100 && b >= 64 && b <= 127)
}

export function redactUrlError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('?')[0].replace(/https?:\/\/[^\s<>"'()]+/gi, value => {
    const url = httpUrl(value)
    if (!url) return '…'
    const path = url.pathname.split('/').map(segment => {
      let decoded = segment
      try {
        decoded = decodeURIComponent(segment)
      } catch {
        return '…'
      }
      return /(?:^|[=;|])[a-z\d+_/-]{25,}={0,2}(?=$|[;|])/i.test(decoded) ? '…' : segment
    }).join('/')
    return url.origin + path
  })
}
