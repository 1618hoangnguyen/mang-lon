import { app, Tray, Menu, nativeImage, BrowserWindow } from 'electron'
import path from 'path'
import fs from 'fs'
import { vault } from './store/vault'
import { settingsManager } from './store/settings'
import { recordActivityEvent } from './store/activityLog'
import {
  useAccountForCodex,
  getCurrentCodexEmail,
  restartRunningCodexAppServers
} from './codexSwitch'

let tray: Tray | null = null
let trackedWindow: BrowserWindow | null = null
let windowFactory: (() => BrowserWindow) | null = null

const FALLBACK_ICON_BASE64 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAO0lEQVR4nGNgoAUQ2Nn4HxumSDNRhhDSjNcQYjVjNYRUzRiGjBpABQMojkaqJCRiDcGrmZAhRGkmFQAAgOdkjGyympIAAAAASUVORK5CYII='

function showMainWindow(win?: BrowserWindow | null): void {
  let target = win && !win.isDestroyed() ? win : trackedWindow
  if ((!target || target.isDestroyed()) && windowFactory) {
    target = windowFactory()
    trackedWindow = target
  }
  if (target && !target.isDestroyed()) {
    if (target.isMinimized()) target.restore()
    target.show()
    target.focus()
  }
}

export async function updateTrayMenu(mainWindow?: BrowserWindow | null): Promise<void> {
  if (!tray) return
  if (mainWindow && !mainWindow.isDestroyed()) {
    trackedWindow = mainWindow
  }
  const targetWin = trackedWindow

  const currentEmail = getCurrentCodexEmail()
  const accounts = await vault.list()

  const accountItems: Electron.MenuItemConstructorOptions[] = accounts.map((acc) => ({
    label: `${acc.email} (${acc.planType || 'free'})`,
    type: 'radio',
    checked: Boolean(currentEmail && acc.email.toLowerCase() === currentEmail.toLowerCase()),
    click: async () => {
      const res = await useAccountForCodex(acc)
      if (res.success) {
        const settings = await settingsManager.get().catch(() => null)
        if (settings?.autoSwitchCodexRestartOnSwitch !== false) {
          await restartRunningCodexAppServers({
            resumePaseo: settings?.autoSwitchCodexResumePaseo !== false
          }).catch(() => {})
        }
        const switchPayload = {
          email: acc.email,
          message: `Đã chuyển tài khoản Codex CLI sang ${acc.email} (từ khay hệ thống)`
        }
        recordActivityEvent('codex:switched', switchPayload)
        if (targetWin && !targetWin.isDestroyed()) {
          targetWin.webContents.send('codex:switched', switchPayload)
        }
      }
      await updateTrayMenu(targetWin)
    }
  }))

  const contextMenu = Menu.buildFromTemplate([
    {
      label: currentEmail ? `Tài khoản Codex: ${currentEmail}` : 'Codex: (Chưa cấu hình)',
      enabled: false
    },
    { type: 'separator' },
    ...(accountItems.length > 0
      ? [
          { label: '--- Chọn tài khoản cho Codex CLI ---', enabled: false },
          ...accountItems,
          { type: 'separator' }
        ]
      : [{ label: '(Chưa có tài khoản trong Vault)', enabled: false }, { type: 'separator' }]),
    {
      label: 'Mở cửa sổ Auto Login Codex',
      click: () => showMainWindow(targetWin)
    },
    {
      label: 'Ẩn xuống khay hệ thống',
      click: () => {
        if (targetWin && !targetWin.isDestroyed()) {
          targetWin.close()
        }
      }
    },
    {
      label: 'Làm mới danh sách',
      click: () => {
        updateTrayMenu(targetWin)
      }
    },
    { type: 'separator' },
    {
      label: 'Thoát hẳn',
      click: () => {
        app.quit()
      }
    }
  ])

  tray.setContextMenu(contextMenu)
}

export function setupTray(
  mainWindow: BrowserWindow,
  ensureWindow?: () => BrowserWindow
): Tray {
  trackedWindow = mainWindow
  if (ensureWindow) {
    windowFactory = ensureWindow
  }
  if (tray) return tray

  let icon = nativeImage.createFromDataURL(FALLBACK_ICON_BASE64)
  const possiblePaths = [
    path.join(__dirname, '../../resources/icon.png'),
    path.join(app.getAppPath(), 'resources/icon.png'),
    path.join(process.resourcesPath, 'resources/icon.png'),
    path.join(process.resourcesPath, 'icon.png')
  ]
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      icon = nativeImage.createFromPath(p)
      break
    }
  }

  tray = new Tray(icon)
  tray.setToolTip('Codex Auto Login - Đang chạy ngầm')

  tray.on('click', () => {
    const target = trackedWindow
    if (target && !target.isDestroyed() && target.isVisible() && !target.isMinimized()) {
      target.close()
    } else {
      showMainWindow(target)
    }
  })

  tray.on('double-click', () => {
    showMainWindow(trackedWindow)
  })

  updateTrayMenu(mainWindow)

  return tray
}
