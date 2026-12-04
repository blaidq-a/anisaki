import './desktop/install'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { prunePlayerStorage } from './desktop/shims/fs'
import { startI18n } from './lib/i18n'
import './styles.css'

prunePlayerStorage(300)
startI18n()
createRoot(document.getElementById('root')!).render(
  <ErrorBoundary scope="root">
    <App />
  </ErrorBoundary>
)
