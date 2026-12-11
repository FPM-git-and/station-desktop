// The Station desktop app for Windows.
//
// The app is a window around the Station website. It shows whatever is published on the site, so a
// website update reaches everyone the next time the app opens or reloads. The app itself updates
// from the GitHub releases of FPM-git-and/station-desktop (electron-updater), in the background,
// and installs on the next restart.
//
// The page drives the window through window.stationDesktop (preload.js), the same calls the
// artifact made inside Claude's desktop app: window modes (dashboard, pop-out chat, desktop bot),
// tray icon and menu, notifications, Alt+Shift+S, and opening files in the shared FP-Marketing folder.

const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, screen, shell, globalShortcut, ipcMain, session, dialog } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const { SITE, START } = require('./config')

const ORIGIN = new URL(SITE).origin
const ICON = path.join(__dirname, 'build', 'icon.png')
const STATE = () => path.join(app.getPath('userData'), 'state.json')

app.setAppUserModelId('com.firepro.station')
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

// ---------------------------------------------------------------- saved state
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE(), 'utf8'))
  } catch {
    return {}
  }
}
let state = loadState()
function saveState(patch) {
  state = { ...state, ...patch }
  try {
    fs.writeFileSync(STATE(), JSON.stringify(state))
  } catch {
    /* not fatal */
  }
}

// ---------------------------------------------------------------- the window
// Starts as the frameless dashboard, which is what the page asks for in the installed app.
const DEFAULT_OPTS = { frame: false, minWidth: 860, minHeight: 600 }
let win = null
let winOpts = state.opts || DEFAULT_OPTS
let quitting = false
let tray = null

const isStation = (url) => {
  try {
    return new URL(url).origin === ORIGIN
  } catch {
    return false
  }
}
const send = (ch, ...a) => win && !win.isDestroyed() && win.webContents.send(ch, ...a)

function defaultBounds() {
  const a = screen.getPrimaryDisplay().workArea
  const width = Math.min(1280, a.width - 40)
  const height = Math.min(820, a.height - 40)
  return { x: a.x + Math.round((a.width - width) / 2), y: a.y + Math.round((a.height - height) / 2), width, height }
}

// Keeps saved bounds only if they are still on a connected screen.
function onScreen(b) {
  if (!b) return null
  const ok = screen.getAllDisplays().some((d) => {
    const w = d.workArea
    return b.x + 40 < w.x + w.width && b.x + b.width - 40 > w.x && b.y >= w.y - 10 && b.y + 30 < w.y + w.height
  })
  return ok ? b : null
}

const OFFLINE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><title>The Station</title>
<body style="margin:0;height:100vh;display:grid;place-items:center;font-family:Segoe UI,sans-serif;background:#111;color:#eee;-webkit-app-region:drag">
<div style="text-align:center"><h2 style="margin:0 0 8px">The Station can't connect</h2>
<p style="opacity:.75;margin:0">Check your internet connection. Trying again every few seconds.</p></div></body>`)}`

function createWindow(opts, bounds, show = true, url = START) {
  const transparent = !!opts.transparent
  const w = new BrowserWindow({
    ...(bounds || onScreen(state.bounds) || defaultBounds()),
    minWidth: opts.minWidth || 0,
    minHeight: opts.minHeight || 0,
    frame: opts.frame !== false,
    transparent,
    backgroundColor: transparent ? '#00000000' : '#ffffff',
    alwaysOnTop: !!opts.alwaysOnTop,
    resizable: opts.resizable !== false,
    hasShadow: opts.hasShadow !== false,
    skipTaskbar: transparent,
    autoHideMenuBar: true,
    title: 'The Station',
    icon: ICON,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
      // Keeps the compiled Station script on disk from the first load, so opening the app,
      // switching between the dashboard and the desktop bot, and the pop-out chat start faster.
      v8CacheOptions: 'bypassHeatCheck',
    },
  })
  w.setMenuBarVisibility(false)
  if (opts.alwaysOnTop) w.setAlwaysOnTop(true, 'floating')

  w.once('ready-to-show', () => {
    if (show) {
      w.show()
      w.focus()
    }
  })

  // Closing the main window keeps The Station running in the tray, like Teams. The pop-out chat closes.
  w.on('close', (e) => {
    if (quitting || w !== win) return
    e.preventDefault()
    w.hide()
  })
  const keep = () => {
    if (w === win && !w.isDestroyed() && !transparent && !w.isMinimized()) saveState({ bounds: w.getBounds() })
  }
  w.on('moved', keep)
  w.on('resized', keep)

  // Links to other sites open in the normal browser. The Station's own pages stay in the app.
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https:|mailto:|msteams:)/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  w.webContents.on('will-navigate', (e, url) => {
    if (isStation(url)) return
    e.preventDefault()
    if (/^(https:|mailto:)/i.test(url)) shell.openExternal(url)
  })
  // A new page registers its own shortcuts and menu again.
  w.webContents.on('did-navigate', () => {
    if (w === win) globalShortcut.unregisterAll()
  })
  w.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (!isMain || code === -3 || !isStation(url)) return
    w.loadURL(OFFLINE)
    setTimeout(() => !w.isDestroyed() && w.loadURL(url), 8000)
  })

  w.loadURL(url)
  return w
}

// ---------------------------------------------------------------- pop-out chat
// The chat opens in a second window, so The Station stays open beside it.
const CHAT_OPTS = { frame: false, minWidth: 340, minHeight: 420 }
let chatWin = null
function openChat() {
  if (chatWin && !chatWin.isDestroyed()) {
    chatWin.show()
    chatWin.focus()
    return
  }
  const a = screen.getDisplayMatching(win ? win.getBounds() : screen.getPrimaryDisplay().bounds).workArea
  const b = onScreen(state.chatBounds) || { x: a.x + a.width - 440 - 16, y: a.y + a.height - 680 - 16, width: 440, height: 680 }
  const pinned = state.chatPin !== false
  const w = createWindow({ ...CHAT_OPTS, alwaysOnTop: pinned }, b, true, START + '?pop=chat')
  const keep = () => !w.isDestroyed() && saveState({ chatBounds: w.getBounds() })
  w.on('moved', keep)
  w.on('resized', keep)
  w.on('closed', () => {
    if (chatWin === w) chatWin = null
  })
  chatWin = w
}

// ---------------------------------------------------------------- shortcuts bar
// Shortcuts can leave the bot menu and float as a small bar of their own. Dropped near the left or right edge of a
// screen it stands up (one under another); near the top or bottom it lies down (side by side). It snaps to that edge.
const DECK_OPTS = { frame: false, transparent: true, resizable: false, hasShadow: false }
const DECK_GAP = 8
let deckWin = null
let deckSnapAt = 0
function deckEdge(b) {
  const a = screen.getDisplayMatching(b).workArea
  const d = {
    left: b.x - a.x,
    right: a.x + a.width - (b.x + b.width),
    top: b.y - a.y,
    bottom: a.y + a.height - (b.y + b.height),
  }
  return Object.keys(d).sort((p, q) => d[p] - d[q])[0]
}
// Keeps the bar flush with its edge, at the size the page asks for, and fully on that screen.
function deckSnap(size) {
  const w = deckWin
  if (!w || w.isDestroyed()) return
  const b = w.getBounds()
  const a = screen.getDisplayMatching(b).workArea
  const width = Math.max(40, Math.min(Math.round((size && size.width) || b.width), a.width - 2 * DECK_GAP))
  const height = Math.max(40, Math.min(Math.round((size && size.height) || b.height), a.height - 2 * DECK_GAP))
  const edge = state.deckEdge || 'right'
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi))
  let x = clamp(b.x, a.x + DECK_GAP, a.x + a.width - width - DECK_GAP)
  let y = clamp(b.y, a.y + DECK_GAP, a.y + a.height - height - DECK_GAP)
  if (edge === 'left') x = a.x + DECK_GAP
  if (edge === 'right') x = a.x + a.width - width - DECK_GAP
  if (edge === 'top') y = a.y + DECK_GAP
  if (edge === 'bottom') y = a.y + a.height - height - DECK_GAP
  deckSnapAt = Date.now()
  w.setBounds({ x, y, width, height })
  saveState({ deckBounds: w.getBounds() })
}
function openDeck() {
  if (deckWin && !deckWin.isDestroyed()) {
    deckWin.showInactive()
    return
  }
  const a = screen.getDisplayMatching(win ? win.getBounds() : screen.getPrimaryDisplay().bounds).workArea
  const b = onScreen(state.deckBounds) || { x: a.x + a.width - 84 - DECK_GAP, y: a.y + Math.round(a.height / 3), width: 84, height: 300 }
  const edge = state.deckEdge || 'right'
  const pinned = state.deckPin !== false
  const w = createWindow({ ...DECK_OPTS, alwaysOnTop: pinned }, b, true, `${START}deck.html?edge=${edge}&pin=${pinned ? 1 : 0}`)
  w.on('moved', () => {
    if (w.isDestroyed() || Date.now() - deckSnapAt < 400) return
    const edge = deckEdge(w.getBounds())
    const was = state.deckEdge || 'right'
    const turned = (edge === 'left' || edge === 'right') !== (was === 'left' || was === 'right')
    saveState({ deckEdge: edge })
    // The page lays itself out for the new side and asks for its size; same side just snaps now.
    if (turned) w.webContents.send('desk:deckEdge', edge)
    else deckSnap()
  })
  w.on('closed', () => {
    if (deckWin === w) deckWin = null
  })
  deckWin = w
  saveState({ deckOpen: true })
}

function showWin() {
  if (!win || win.isDestroyed()) {
    win = createWindow(winOpts)
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// Frame and see-through can only be set when a window is made, so changing them swaps the window
// for a new one at the same place. The page expects that and calls this again on its next load.
function setOptions(o, w) {
  if (w !== win) {
    // The pop-out chat only changes whether it stays in front.
    w.setAlwaysOnTop(!!o.alwaysOnTop, 'floating')
    saveState({ chatPin: !!o.alwaysOnTop })
    return { applied: 'now', reloading: false }
  }
  const cur = winOpts
  winOpts = { ...o }
  saveState({ opts: winOpts })
  const swap = (o.frame !== false) !== (cur.frame !== false) || !!o.transparent !== !!cur.transparent
  if (swap) {
    const b = win.getBounds()
    const nb = o.width && o.height ? { x: b.x, y: b.y, width: o.width, height: o.height } : b
    setTimeout(() => {
      const old = win
      win = createWindow(o, nb)
      win.once('ready-to-show', () => old && !old.isDestroyed() && old.destroy())
    }, 120)
    return { applied: 'now', reloading: true }
  }
  win.setAlwaysOnTop(!!o.alwaysOnTop, 'floating')
  win.setMinimumSize(o.minWidth || 0, o.minHeight || 0)
  win.setResizable(o.resizable !== false)
  win.setHasShadow(o.hasShadow !== false)
  if (o.width && o.height) win.setSize(o.width, o.height)
  return { applied: 'now', reloading: false }
}

function place(o = {}, w = win) {
  const b = w.getBounds()
  const a = screen.getDisplayMatching(b).workArea
  const [minW, minH] = w.getMinimumSize()
  const width = Math.max(o.width || b.width, minW)
  const height = Math.max(o.height || b.height, minH)
  const m = o.margin || 0
  const anchor = o.anchor || 'center'
  let x = a.x + Math.round((a.width - width) / 2)
  let y = a.y + Math.round((a.height - height) / 2)
  if (anchor.includes('right')) x = a.x + a.width - width - m
  if (anchor.includes('left')) x = a.x + m
  if (anchor.includes('bottom')) y = a.y + a.height - height - m
  if (anchor.includes('top')) y = a.y + m
  w.setBounds({ x, y, width, height })
  return w.getBounds()
}

// ---------------------------------------------------------------- files
const home = (p) => path.resolve(String(p || '').replace(/^~(?=$|[\\/])/, os.homedir()))
// Same rule as the page: The Station opens documents and folders, never programs or macros.
const RISKY = /\.(exe|msi|msix|appx|bat|cmd|com|scr|pif|cpl|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|reg|jar|dll|docm|xlsm|pptm|dotm|xltm|potm)$/i

async function readdir(p) {
  const dir = home(p)
  const items = await fs.promises.readdir(dir, { withFileTypes: true })
  return Promise.all(
    items.slice(0, 2000).map(async (d) => {
      const e = { name: d.name, isDirectory: d.isDirectory(), isFile: d.isFile() }
      if (e.isFile && items.length <= 500) {
        try {
          const s = await fs.promises.stat(path.join(dir, d.name))
          e.size = s.size
          e.mtimeMs = s.mtimeMs
        } catch {
          /* leave out */
        }
      }
      return e
    }),
  )
}

// ---------------------------------------------------------------- tray
function trayMenu(items) {
  const base = items && items.length ? items : [{ label: 'Open The Station', id: '' }]
  const template = base.map((m) => ({
    label: m.label,
    click: () => (m.id ? send('desk:cb', m.id) : showWin()),
  }))
  if (!base.some((m) => /quit/i.test(m.label))) template.push({ type: 'separator' }, { label: 'Quit The Station', click: quit })
  return Menu.buildFromTemplate(template)
}
function ensureTray() {
  if (tray) return
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }))
  tray.setToolTip('The Station')
  tray.setContextMenu(trayMenu())
  tray.on('click', showWin)
}
function quit() {
  quitting = true
  app.quit()
}

// ---------------------------------------------------------------- calls from the page
// Only the Station website may use these.
function handle(name, fn) {
  ipcMain.handle('desk:' + name, async (e, ...args) => {
    if (!e.senderFrame || !isStation(e.senderFrame.url)) throw new Error('not-allowed')
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w || w.isDestroyed()) return { ok: false, message: 'window-closed' }
    try {
      return { ok: true, value: await fn.call({ w, main: w === win }, ...args) }
    } catch (err) {
      return { ok: false, message: String((err && err.message) || err), code: err && err.code }
    }
  })
}

// Window calls act on the window that asked. Tray, notifications, the shortcut and the taskbar
// count belong to the main window, so a pop-out chat does not repeat them.
handle('window.show', function () {
  if (this.main) return showWin()
  this.w.show()
  this.w.focus()
})
handle('window.hide', function () {
  this.w.hide()
})
handle('window.close', function () {
  if (this.main) this.w.hide()
  else this.w.close()
})
handle('window.focusMain', () => showWin())
handle('window.openChat', () => openChat())
// The floating shortcuts bar.
handle('deck.open', () => openDeck())
handle('deck.close', () => {
  saveState({ deckOpen: false })
  if (deckWin && !deckWin.isDestroyed()) deckWin.close()
})
handle('deck.isOpen', () => !!(deckWin && !deckWin.isDestroyed()))
handle('deck.edge', () => state.deckEdge || 'right')
handle('deck.fit', function (size) {
  if (this.w === deckWin) deckSnap(size)
})
handle('deck.pin', function (on) {
  saveState({ deckPin: !!on })
  if (deckWin && !deckWin.isDestroyed()) deckWin.setAlwaysOnTop(!!on, 'floating')
  return !!on
})
handle('window.minimize', function () {
  this.w.minimize()
})
handle('window.getBounds', function () {
  return this.w.getBounds()
})
handle('window.setBounds', function (b) {
  const win = this.w
  const cur = win.getBounds()
  const nb = { ...cur }
  for (const k of ['x', 'y', 'width', 'height']) if (Number.isFinite(b && b[k])) nb[k] = Math.round(b[k])
  win.setBounds(nb)
  return win.getBounds()
})
handle('window.place', function (o) {
  return place(o, this.w)
})
handle('window.setOptions', function (o) {
  return setOptions(o || {}, this.w)
})
handle('window.setIgnoreMouseEvents', function (ignore, o) {
  this.w.setIgnoreMouseEvents(!!ignore, o && o.forward ? { forward: true } : undefined)
})

handle('screen.getAllDisplays', () => {
  const p = screen.getPrimaryDisplay()
  return [p, ...screen.getAllDisplays().filter((d) => d.id !== p.id)].map((d) => ({
    id: d.id,
    bounds: d.bounds,
    workArea: d.workArea,
    scaleFactor: d.scaleFactor,
  }))
})

handle('notification.show', function (o = {}) {
  if (!this.main || !Notification.isSupported()) return false
  const n = new Notification({
    title: o.title || 'The Station', body: String(o.body || ''), icon: ICON, silent: !!o.silent,
    // Chat messages can be answered straight from the Windows notification.
    ...(o.replyId ? { hasReply: true, replyPlaceholder: String(o.replyPlaceholder || 'Reply') } : {}),
  })
  n.on('click', showWin)
  if (o.replyId) n.on('reply', (e, legacy) => {
    const text = String((e && e.reply) || legacy || '').slice(0, 4000)
    if (text.trim()) send('desk:reply', o.replyId, text)
  })
  n.show()
  return true
})

handle('tray.set', function (o = {}) {
  if (!this.main) return false
  ensureTray()
  if (o.icon) {
    const img = nativeImage.createFromDataURL(o.icon)
    if (!img.isEmpty()) tray.setImage(img.resize({ width: 16, height: 16 }))
  }
  tray.setToolTip(String(o.toolTip || o.title || 'The Station').slice(0, 127))
  tray.setContextMenu(trayMenu(o.menu))
  return true
})

handle('globalShortcut.register', function (accel, id) {
  if (!this.main) return false
  globalShortcut.unregister(accel)
  if (!globalShortcut.register(accel, () => send('desk:cb', id))) throw new Error('That shortcut is taken by another app.')
  return true
})

handle('app.quit', () => quit())
handle('app.setIcon', function (dataUrl) {
  if (!this.main) return
  const img = nativeImage.createFromDataURL(String(dataUrl || ''))
  if (!img.isEmpty()) win.setIcon(img)
})
handle('app.setBadge', function (text, dataUrl) {
  if (!this.main) return
  const img = dataUrl ? nativeImage.createFromDataURL(dataUrl) : null
  win.setOverlayIcon(text && img && !img.isEmpty() ? img : null, text ? `${text} waiting for you` : '')
})

handle('fs.readdir', (p) => readdir(p))
handle('shell.showItemInFolder', (p) => shell.showItemInFolder(home(p)))
handle('shell.openPath', async (p) => {
  const full = home(p)
  if (RISKY.test(full)) throw new Error('The Station does not open programs or macro files.')
  const err = await shell.openPath(full)
  if (err) throw new Error(err)
  return ''
})
handle('app.version', () => app.getVersion())
// Shortcuts: pick any files to pin (Windows can't mix files and folders in one picker).
handle('dialog.pick', async function () {
  const r = await dialog.showOpenDialog(this.w, { title: 'Pin files to Shortcuts', properties: ['openFile', 'multiSelections'] })
  return r.canceled ? [] : r.filePaths.slice(0, 24)
})

// ---------------------------------------------------------------- updates
function startUpdates() {
  if (!app.isPackaged) return
  let told = false
  const { autoUpdater } = require('electron-updater')
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('update-downloaded', (info) => {
    if (told) return
    told = true
    const n = new Notification({
      title: 'The Station has an update',
      body: `Version ${info.version} is ready. It installs the next time The Station restarts. Click to restart now.`,
      icon: ICON,
    })
    n.on('click', () => {
      quitting = true
      autoUpdater.quitAndInstall(true, true)
    })
    n.show()
  })
  autoUpdater.on('error', () => {
    /* tries again at the next check */
  })
  const check = () => autoUpdater.checkForUpdates().catch(() => {})
  setTimeout(check, 15000)
  setInterval(check, 4 * 60 * 60 * 1000)
}

// ---------------------------------------------------------------- start
app.on('second-instance', showWin)
app.on('before-quit', () => {
  quitting = true
})
app.on('window-all-closed', () => {
  /* stays in the tray */
})
app.on('will-quit', () => globalShortcut.unregisterAll())

app.whenReady().then(() => {
  // The site may show notifications and copy to the clipboard. Nothing else (camera, location...).
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb, details) => {
    cb(isStation(details.requestingUrl || wc.getURL()) && ['notifications', 'clipboard-sanitized-write', 'fullscreen'].includes(perm))
  })
  // Starts with Windows, in the tray, like Teams. Set once; people can turn it off in Windows settings.
  if (app.isPackaged && !state.loginSet) {
    app.setLoginItemSettings({ openAtLogin: true, args: ['--hidden'] })
    saveState({ loginSet: true })
  }
  ensureTray()
  win = createWindow(winOpts, null, !process.argv.includes('--hidden'))
  if (state.deckOpen) setTimeout(openDeck, 2500)
  startUpdates()
})
