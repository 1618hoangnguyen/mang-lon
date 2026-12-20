import React, { useEffect, useState } from 'react'
import { CheckCircle2, AlertCircle, Info, X } from 'lucide-react'

export type ToastType = 'success' | 'error' | 'info'

interface ToastItem {
  id: string
  type: ToastType
  message: string
  leaving?: boolean
}

type ToastListener = (toast: ToastItem, durationMs: number) => void

const listeners = new Set<ToastListener>()

export function showToast(type: ToastType, message: string, durationMs = 4200): void {
  const clean = (message || '').trim()
  if (!clean) return
  const item: ToastItem = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    type,
    message: clean
  }
  for (const fn of listeners) {
    fn(item, durationMs)
  }
}

export default function ToastContainer(): JSX.Element | null {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismiss = (id: string) => {
    setToasts((prev) => prev.map((t) => (t.id === id ? { ...t, leaving: true } : t)))
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 280)
  }

  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = []

    const onToast: ToastListener = (item, durationMs) => {
      setToasts((prev) => {
        // Tránh spam liên tiếp cùng nội dung giống hệt nhau
        const filtered = prev.filter((t) => !(t.message === item.message && t.type === item.type))
        return [...filtered.slice(-3), item]
      })

      const fadeTimer = setTimeout(() => {
        dismiss(item.id)
      }, Math.max(1500, durationMs))
      timers.push(fadeTimer)
    }

    listeners.add(onToast)
    return () => {
      listeners.delete(onToast)
      for (const t of timers) clearTimeout(t)
    }
  }, [])

  if (toasts.length === 0) return null

  return (
    <div
      aria-live="polite"
      className="fixed top-4 right-4 z-[9999] flex flex-col gap-2 w-[calc(100vw-2rem)] max-w-md pointer-events-none"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`pointer-events-auto flex items-start gap-2.5 px-3.5 py-2.5 rounded-xl border text-xs font-medium shadow-2xl backdrop-blur-md transition-all duration-300 ${
            t.leaving ? 'opacity-0 translate-y-2 scale-95' : 'opacity-100 translate-y-0 scale-100'
          } ${
            t.type === 'success'
              ? 'bg-emerald-950/95 text-emerald-200 border-emerald-500/40'
              : t.type === 'error'
              ? 'bg-rose-950/95 text-rose-200 border-rose-500/40'
              : 'bg-slate-900/95 text-slate-200 border-slate-700'
          }`}
        >
          {t.type === 'success' ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0 mt-0.5" />
          ) : t.type === 'error' ? (
            <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
          ) : (
            <Info className="h-4 w-4 text-sky-400 shrink-0 mt-0.5" />
          )}
          <span className="flex-1 leading-relaxed break-words">{t.message}</span>
          <button
            type="button"
            onClick={() => dismiss(t.id)}
            className="text-slate-400 hover:text-white transition shrink-0 mt-0.5"
            aria-label="Đóng thông báo"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      ))}
    </div>
  )
}
