import { Component, type ErrorInfo, type ReactNode } from 'react'

export interface ErrorBoundaryProps {
  children: ReactNode
  /** Optional handler for "Ana sayfaya dön" (e.g. navigate to home route). */
  onHome?: () => void
  /** Layout scope: 'page' inside main content, 'root' full viewport, 'overlay' player window. */
  scope?: 'root' | 'page' | 'overlay'
}

interface ErrorBoundaryState {
  error: Error | null
}

function isChunkLoadError(error: Error | null): boolean {
  if (!error) return false
  const name = error.name ?? ''
  const msg = error.message ?? ''
  return (
    name === 'ChunkLoadError' ||
    /ChunkLoadError/i.test(msg) ||
    /Failed to fetch dynamically imported module/i.test(msg) ||
    /Importing a module script failed/i.test(msg) ||
    /Loading chunk [\w-]+ failed/i.test(msg)
  )
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary]', import.meta.env.DEV ? error : 'Component render failed', info.componentStack)
  }

  private reset = () => {
    this.setState({ error: null })
  }

  private reload = () => {
    window.location.reload()
  }

  private goHome = () => {
    this.setState({ error: null })
    if (this.props.onHome) {
      this.props.onHome()
      return
    }
    if (this.props.scope === 'overlay' && typeof window !== 'undefined') {
      const close = (window as { api?: { playerClose?: () => Promise<unknown> } }).api?.playerClose
      if (close) {
        void close().catch(() => window.location.reload())
        return
      }
    }
    if (window.location.hash) window.location.hash = ''
    window.location.reload()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    const scope = this.props.scope ?? 'page'
    const chunkError = isChunkLoadError(error)
    const message = error.message?.trim() || String(error)

    return (
      <div className={`errbound ${scope}`} role="alert">
        <div className="panel errbound-card">
          <h2>Bir şeyler ters gitti</h2>
          <p className="error errbound-msg">{message}</p>
          <div className="row-btns">
            {chunkError ? (
              <button type="button" className="btn" onClick={this.reload}>
                Yeniden yükle
              </button>
            ) : (
              <button type="button" className="btn" onClick={this.reset}>
                Tekrar dene
              </button>
            )}
            <button type="button" className="btn ghost" onClick={this.goHome}>
              Ana sayfaya dön
            </button>
          </div>
        </div>
      </div>
    )
  }
}
