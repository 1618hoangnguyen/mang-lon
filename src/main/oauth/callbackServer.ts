import http from 'http'
import { URL } from 'url'
import { CALLBACK_PORT } from './client'

interface PendingRequest {
  resolve: (code: string) => void
  reject: (err: Error) => void
  timeout: NodeJS.Timeout
}

export class CallbackServer {
  private server: http.Server | null = null
  private pending: Map<string, PendingRequest> = new Map()
  private cockpitImports: Map<string, any> = new Map()
  private isListening = false

  public async start(): Promise<void> {
    if (this.isListening && this.server) return

    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        if (!req.url) {
          res.writeHead(400)
          res.end('Bad Request')
          return
        }

        const parsedUrl = new URL(req.url, `http://localhost:${CALLBACK_PORT}`)

        if (parsedUrl.pathname === '/auth/callback') {
          const code = parsedUrl.searchParams.get('code')
          const state = parsedUrl.searchParams.get('state')
          const error = parsedUrl.searchParams.get('error')

          if (!state) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end('<h3>❌ Lỗi: Thiếu tham số state</h3>')
            return
          }

          const pendingReq = this.pending.get(state)
          if (!pendingReq) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end('<h3>❌ Lỗi: State không hợp lệ hoặc đã hết hạn</h3>')
            return
          }

          clearTimeout(pendingReq.timeout)
          this.pending.delete(state)

          if (error) {
            pendingReq.reject(new Error(`OAuth Error: ${error}`))
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(`<h3>❌ Đăng nhập thất bại: ${error}</h3>`)
            return
          }

          if (code) {
            pendingReq.resolve(code)
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(`
              <!DOCTYPE html>
              <html>
                <body style="font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0;">
                  <div style="text-align: center; background: #1e293b; padding: 2.5rem 3rem; border-radius: 1rem; border: 1px solid #334155; box-shadow: 0 20px 25px -5px rgb(0 0 0 / 0.5);">
                    <div style="font-size: 3rem; margin-bottom: 0.5rem;">✅</div>
                    <h2 style="margin: 0 0 0.5rem 0; color: #10b981; font-size: 1.5rem;">Đăng nhập thành công!</h2>
                    <p style="margin: 0; color: #94a3b8; font-size: 0.95rem;">Bạn có thể đóng tab này và quay lại ứng dụng Codex Auto Login.</p>
                  </div>
                </body>
              </html>
            `)
          } else {
            pendingReq.reject(new Error('No authorization code received'))
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end('<h3>❌ Không nhận được authorization code</h3>')
          }
        } else if (parsedUrl.pathname.startsWith('/api/cockpit/')) {
          const token = parsedUrl.pathname.replace('/api/cockpit/', '').trim()
          const bundle = this.cockpitImports.get(token)
          if (!bundle) {
            res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: 'Import session expired or not found' }))
            return
          }

          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*'
          })
          res.end(JSON.stringify(bundle))
        } else {
          res.writeHead(404)
          res.end('Not Found')
        }
      })

      this.server.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE') {
          console.warn(`[CallbackServer] Port ${CALLBACK_PORT} already in use. Assuming previous instance alive.`)
          this.isListening = true
          resolve()
        } else {
          reject(err)
        }
      })

      this.server.listen(CALLBACK_PORT, '127.0.0.1', () => {
        this.isListening = true
        console.log(`[CallbackServer] Listening on http://127.0.0.1:${CALLBACK_PORT}/auth/callback`)
        resolve()
      })
    })
  }

  public registerState(state: string, timeoutMs: number = 180000): Promise<string> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(state)
        reject(new Error('Hết thời gian chờ phản hồi OAuth (Timeout)'))
      }, timeoutMs)

      this.pending.set(state, { resolve, reject, timeout })
    })
  }

  public cancelState(state: string, reason?: string): void {
    const pendingReq = this.pending.get(state)
    if (pendingReq) {
      clearTimeout(pendingReq.timeout)
      this.pending.delete(state)
      pendingReq.reject(new Error(reason || 'OAuth state cancelled'))
    }
  }

  public registerCockpitImport(token: string, bundle: any, timeoutMs: number = 600000): void {
    this.cockpitImports.set(token, bundle)
    setTimeout(() => {
      this.cockpitImports.delete(token)
    }, timeoutMs)
  }

  public stop(): void {
    if (this.server) {
      this.server.close()
      this.server = null
      this.isListening = false
    }
    for (const [, p] of this.pending) {
      clearTimeout(p.timeout)
      p.reject(new Error('Server stopped'))
    }
    this.pending.clear()
  }
}

export const callbackServer = new CallbackServer()
