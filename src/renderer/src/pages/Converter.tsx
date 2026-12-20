import React, { useState, useEffect } from 'react'
import { FileCode2, ArrowRightLeft, Copy, Download, Check, Sparkles } from 'lucide-react'
import { TargetFormat } from '../../../main/converter/formatConverter'

export default function ConverterPage(): JSX.Element {
  const [inputJson, setInputJson] = useState<string>('')
  const [outputJson, setOutputJson] = useState<string>('')
  const [targetFormat, setTargetFormat] = useState<TargetFormat>('cpa')
  const [detectedCount, setDetectedCount] = useState<number>(0)
  const [copied, setCopied] = useState<boolean>(false)
  const [error, setError] = useState<string>('')

  const formats: { id: TargetFormat; name: string; desc: string }[] = [
    { id: 'cpa', name: 'CLIProxyAPI (CPA)', desc: 'File codex-<email>.json' },
    { id: 'cockpit', name: 'Cockpit Tools', desc: 'Mảng token hoặc bundle Cockpit' },
    { id: 'nineRouter', name: '9router', desc: 'Object connections[...] cho 9router' },
    { id: 'codexAuthJson', name: 'Codex CLI', desc: '~/.codex/auth.json' },
    { id: 'axonHub', name: 'AxonHub', desc: 'Format token hệ sinh thái AxonHub' },
    { id: 'codexManager', name: 'Codex Manager', desc: 'JSON quản lý của Codex Manager' },
    { id: 'sub2apiAccount', name: 'Sub2API', desc: 'Payload account của Sub2API' }
  ]

  useEffect(() => {
    if (!inputJson.trim()) {
      setOutputJson('')
      setDetectedCount(0)
      setError('')
      return
    }

    const timer = setTimeout(async () => {
      try {
        const res = await window.api?.converter.convert({
          rawJson: inputJson,
          format: targetFormat
        })

        if (res?.success) {
          setOutputJson(JSON.stringify(res.result, null, 2))
          setDetectedCount(res.count)
          setError('')
        } else {
          setError(res?.error || 'Không thể chuyển đổi')
          setOutputJson('')
          setDetectedCount(0)
        }
      } catch (err: any) {
        setError(err?.message || String(err))
        setOutputJson('')
        setDetectedCount(0)
      }
    }, 250)

    return () => clearTimeout(timer)
  }, [inputJson, targetFormat])

  const handleCopy = () => {
    if (!outputJson) return
    navigator.clipboard.writeText(outputJson)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleDownload = () => {
    if (!outputJson) return
    const blob = new Blob([outputJson], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${targetFormat}_converted_${Date.now()}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex flex-col lg:h-full space-y-4">
      <div>
        <h2 className="text-xl font-bold tracking-tight text-slate-100">
          Chuyển đổi định dạng Session (Converter)
        </h2>
        <p className="text-xs text-slate-400">
          Dán session JSON từ bất kỳ nguồn nào (ChatGPT Web, Cockpit, 9router, CPA...) để chuyển đổi qua lại giữa 7 định dạng
        </p>
      </div>

      {/* Target Format selector */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        {formats.map((f) => (
          <button
            key={f.id}
            onClick={() => setTargetFormat(f.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition border ${
              targetFormat === f.id
                ? 'bg-emerald-600 text-white border-emerald-500 shadow-sm'
                : 'bg-slate-900 text-slate-400 border-slate-800 hover:text-slate-200'
            }`}
          >
            {f.name}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 flex-1">
        {/* Input */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-slate-300">
              Dán session JSON đầu vào (Hỗ trợ session thô, mảng, object bất kỳ):
            </label>
            {detectedCount > 0 && (
              <span className="text-xs text-emerald-400 font-medium">
                Tìm thấy: {detectedCount} session
              </span>
            )}
          </div>
          <textarea
            value={inputJson}
            onChange={(e) => setInputJson(e.target.value)}
            placeholder='Dán JSON tại đây: {"accessToken": "...", "chatgptAccountId": "..."} hoặc mảng connections của 9router...'
            className="flex-1 w-full p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-100 placeholder-slate-600 font-mono resize-none focus:outline-none focus:border-emerald-500"
          />
        </div>

        {/* Output */}
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 flex flex-col space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-slate-300">
              Kết quả định dạng: <span className="text-emerald-400 font-bold uppercase">{targetFormat}</span>
            </label>
            <div className="flex items-center gap-2">
              <button
                onClick={handleCopy}
                disabled={!outputJson}
                className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition disabled:opacity-50"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? 'Đã copy' : 'Copy JSON'}</span>
              </button>
              <button
                onClick={handleDownload}
                disabled={!outputJson}
                className="flex items-center gap-1 px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Tải file</span>
              </button>
            </div>
          </div>
          <textarea
            readOnly
            value={
              error
                ? `❌ ${error}`
                : outputJson || 'Kết quả sau khi chuyển đổi sẽ hiển thị tại đây...'
            }
            className={`flex-1 w-full p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono resize-none focus:outline-none ${
              error ? 'text-rose-400' : 'text-slate-300'
            }`}
          />
        </div>
      </div>
    </div>
  )
}
