import { app, BrowserWindow, shell, nativeImage } from 'electron'
import path from 'path'
import fs from 'fs'
import { registerIpcHandlers } from './ipc'
import { setupTray } from './tray'
import { tokenRefresher } from './tokenRefresher'
import { callbackServer } from './oauth/callbackServer'
import {
  setWorkspaceSeatReadyListener,
  workspaceAutoRotateMonitor
} from './services/workspaceAutoRotate'
import { codexAutoSwitchMonitor } from './services/codexAutoSwitchMonitor'

app.setName('codex-auto-login')
// Không cần GPU process cho app quản lý bảng/form (~150 MB RAM trên Windows)
app.disableHardwareAcceleration()

// Chống gắn debugger từ dòng lệnh hoặc công cụ can thiệp tiến trình
if (app.isPackaged) {
  const dangerousFlags = [
    '--inspect',
    '--inspect-brk',
    '--inspect-port',
    '--remote-debugging-port',
    '--remote-debugging-pipe',
    '--js-flags'
  ]
  const hasDangerousFlag = process.argv.some((arg) =>
    dangerousFlags.some((flag) => arg.toLowerCase().includes(flag))
  )
  if (hasDangerousFlag) {
    app.exit(0)
  }
}

let mainWindow: BrowserWindow | null = null
let isQuitting = false
let shownTrayHint = false

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = ensureMainWindow()
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
}

function getWindowIcon(): Electron.NativeImage | undefined {
  const possiblePaths = [
    path.join(__dirname, '../../resources/icon.png'),
    path.join(app.getAppPath(), 'resources/icon.png'),
    path.join(process.resourcesPath, 'resources/icon.png'),
    path.join(process.resourcesPath, 'icon.png')
  ]
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return nativeImage.createFromPath(p)
    }
  }
  return undefined
}

function createWindow(): BrowserWindow {
  const winIcon = getWindowIcon()
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0f172a',
    ...(winIcon ? { icon: winIcon } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow?.show()
  })

  // Bấm X huỷ cửa sổ (giải phóng toàn bộ Chromium renderer ~90MB) nhưng vẫn giữ tiến trình chính & System Tray chạy ngầm
  mainWindow.on('close', () => {
    if (!isQuitting && !shownTrayHint) {
      shownTrayHint = true
      try {
        const tray = setupTray(mainWindow!, ensureMainWindow)
        if (process.platform === 'win32') {
          tray.displayBalloon({
            title: 'Codex Auto Login đang chạy ngầm',
            content:
              'Ứng dụng đã thu gọn xuống khay hệ thống để tiết kiệm RAM. Nhấp biểu tượng để mở lại hoặc chuột phải chọn "Thoát hẳn".'
          })
        }
      } catch {}
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // Chặn mở DevTools, kiểm tra phần tử và các phím tắt can thiệp mã
  mainWindow.webContents.on('context-menu', (e) => {
    if (app.isPackaged) {
      e.preventDefault()
    }
  })

  if (app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      const isDevToolsKey =
        input.key === 'F12' ||
        (input.control && input.shift && ['I', 'J', 'C'].includes(input.key.toUpperCase())) ||
        (input.control && input.key.toUpperCase() === 'U') // View source
      if (isDevToolsKey) {
        event.preventDefault()
      }
    })

    mainWindow.webContents.on('devtools-opened', () => {
      mainWindow?.webContents.closeDevTools()
    })
  }

  // Load renderer
  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  return mainWindow
}

function ensureMainWindow(): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return mainWindow
  }
  const win = createWindow()
  setupTray(win, ensureMainWindow)
  return win
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return
  // Đăng ký toàn bộ IPC handlers
  registerIpcHandlers()

  // Khởi tạo cửa sổ chính
  const win = ensureMainWindow()

  // Khởi tạo System Tray Windows
  setupTray(win, ensureMainWindow)

  // Tự khôi phục tiến trình Auto-Rotate Seat định kỳ trước để có sẵn Owner ID cho Auto-Switch ưu tiên Seat
  workspaceAutoRotateMonitor.restoreFromDisk()

  // Nối dây 2 chiều giữa Auto-Switch Codex <-> Auto-Rotate Seat:
  // 1) Seat chạm ngưỡng/hết quota hoặc hết hạn token -> trigger Auto-Rotate xử lý ngay (đồng thời chuyển tạm Codex sang Owner nếu chưa có Seat khác)
  // 2) Seat mới vào Workspace hoặc Seat vừa tự đăng nhập lại xong -> chuyển ngược Codex từ Owner về lại Seat ngay
  codexAutoSwitchMonitor.setOwnerAccountResolver(() => workspaceAutoRotateMonitor.getOwnerAccountId())
  codexAutoSwitchMonitor.setWorkspaceMonitorRunningChecker(() =>
    workspaceAutoRotateMonitor.isRunning()
  )
  codexAutoSwitchMonitor.setQuotaExhaustedTrigger((emails) =>
    workspaceAutoRotateMonitor.triggerNow(emails)
  )
  setWorkspaceSeatReadyListener(async ({ email, tokenHealed }) => {
    await codexAutoSwitchMonitor.handleSeatReady(email, { tokenHealed })
  })

  // Khởi động tiến trình làm mới token ngầm định kỳ (nếu được người dùng bật trong Settings)
  tokenRefresher.setProxyQuotaTrigger((emails) => workspaceAutoRotateMonitor.triggerNow(emails))
  tokenRefresher.start().catch((err) => console.error('[TokenRefresher] Error starting:', err))
  codexAutoSwitchMonitor.start().catch((err) => console.error('[CodexAutoSwitch] Error starting:', err))

  app.on('activate', () => {
    ensureMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (isQuitting && process.platform !== 'darwin') {
    tokenRefresher.stop()
    codexAutoSwitchMonitor.stop()
    workspaceAutoRotateMonitor.stop({ persist: false })
    callbackServer.stop()
    app.quit()
  }
})

app.on('before-quit', () => {
  isQuitting = true
  tokenRefresher.stop()
  codexAutoSwitchMonitor.stop()
  workspaceAutoRotateMonitor.stop({ persist: false })
  callbackServer.stop()
})
