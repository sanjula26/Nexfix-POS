import { Component, StrictMode, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { activateWaitingServiceWorker, registerServiceWorker } from './lib/offline'
import { restoreCloudSession } from './lib/supabase'

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Nexfix POS] App rendering failed:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <main className="min-h-screen grid place-items-center bg-slate-950 px-5 py-10 text-white">
          <section role="alert" className="w-full max-w-lg rounded-2xl border border-white/15 bg-white/10 p-6 shadow-2xl">
            <h1 className="text-xl font-bold">Nexfix POS could not finish loading</h1>
            <p className="mt-3 text-sm leading-6 text-slate-200">
              A browser cache or temporary loading problem may have interrupted the app. Your saved shop data has not been cleared.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-6 rounded-xl bg-indigo-500 px-5 py-3 text-sm font-semibold text-white hover:bg-indigo-400"
            >
              Reload website
            </button>
          </section>
        </main>
      )
    }
    return this.props.children
  }
}

function AppBootstrap() {
  const [updateAvailable, setUpdateAvailable] = useState(false)
  const [updating, setUpdating] = useState(false)

  useEffect(() => {
    const onUpdateReady = () => setUpdateAvailable(true)
    window.addEventListener('nexfix:app-update-ready', onUpdateReady)
    void restoreCloudSession().catch((error) => {
      console.error('[Nexfix POS] Cloud session restore failed:', error)
    })
    void registerServiceWorker()
    return () => window.removeEventListener('nexfix:app-update-ready', onUpdateReady)
  }, [])

  const applyUpdate = async () => {
    setUpdating(true)
    const activated = await activateWaitingServiceWorker()
    if (!activated) setUpdating(false)
  }

  return (
    <>
      {updateAvailable && (
        <div role="status" className="fixed inset-x-0 top-0 z-[10000] flex items-center justify-center gap-3 bg-indigo-700 px-4 py-3 text-center text-sm font-medium text-white shadow-lg">
          <span>{updating ? 'Updating Nexfix POS…' : 'A new Nexfix POS version is ready.'}</span>
          <button
            type="button"
            onClick={() => void applyUpdate()}
            disabled={updating}
            className="rounded-lg bg-white px-3 py-1.5 font-semibold text-indigo-800 disabled:opacity-60"
          >
            {updating ? 'Please wait…' : 'Update now'}
          </button>
        </div>
      )}
      <App />
    </>
  )
}

// Vite emits this event when an old page requests a chunk removed by a new deploy.
// Reload once per short window; if it still fails, the React boundary shows recovery UI.
window.addEventListener('vite:preloadError', (event) => {
  const key = 'nexfix_vite_chunk_reload_at'
  try {
    const previousAttempt = Number(sessionStorage.getItem(key) || 0)
    if (Date.now() - previousAttempt < 60000) return
    sessionStorage.setItem(key, String(Date.now()))
    event.preventDefault()
    window.location.reload()
  } catch (error) {
    // If session storage is blocked, let the original preload error reach the error boundary.
    console.error('[Nexfix POS] Could not persist chunk-recovery guard:', error)
  }
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <AppBootstrap />
    </AppErrorBoundary>
  </StrictMode>,
)
