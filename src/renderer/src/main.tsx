import React, { useState, useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './index.css'
import {
  installWebApiBridgeIfNeeded,
  connectWebEvents,
  getStoredWebToken,
  setStoredWebToken
} from './webApiBridge'

const isWebMode = installWebApiBridgeIfNeeded()

function WebRoot(): JSX.Element {
  const [checking, setChecking] = useState<boolean>(isWebMode)
  const [needsAuth, setNeedsAuth] = useState<boolean>(false)
  const [password, setPassword] = useState<string>('')
  const [error, setError] = useState<string>('')

  useEffect(() => {
    if (!isWebMode) return

    const onAuthRequired = () => setNeedsAuth(true)
    window.addEventListener('codex:auth-required', onAuthRequired)

    fetch('/api/health')
      .then((r) => r.json())
      .then(async (info) => {
        if (info?.authRequired) {
          const saved = getStoredWebToken()
          if (saved) {
            const v = await fetch('/api/auth/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: saved })
            })
            if (v.ok) {
              connectWebEvents()
              setNeedsAuth(false)
              return
            }
          }
          setNeedsAuth(true)
        } else {
          connectWebEvents()
        }
      })
      .catch(() => {})
      .finally(() => setChecking(false))

    return () => window.removeEventListener('codex:auth-required', onAuthRequired)
  }, [])

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    try {
      const res = await fetch('/api/auth/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: password.trim() })
      })
      if (res.ok) {
        setStoredWebToken(password.trim())
        connectWebEvents()
        setNeedsAuth(false)
      } else {
        setError('Mật khẩu không đúng!')
      }
    } catch {
      setError('Không kết nối được tới máy chủ VPS')
    }
  }

  if (checking) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-slate-950 text-slate-300 text-sm">
        Đang kết nối Codex Manager Web...
      </div>
    )
  }

  if (needsAuth) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-slate-950 p-4">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-6 space-y-4 shadow-xl"
        >
          <div>
            <h1 className="text-lg font-bold text-slate-100">Codex Manager Web (VPS)</h1>
            <p className="text-xs text-slate-400 mt-1">
              Nhập mật khẩu Web UI (biến môi trường WEB_PASSWORD) để truy cập
            </p>
          </div>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Nhập mật khẩu..."
            autoFocus
            className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-sm text-slate-100 focus:outline-none focus:border-emerald-500"
          />
          {error && <div className="text-xs text-rose-400">{error}</div>}
          <button
            type="submit"
            className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold transition"
          >
            Đăng nhập
          </button>
        </form>
      </div>
    )
  }

  return <App />
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <WebRoot />
  </React.StrictMode>
)
