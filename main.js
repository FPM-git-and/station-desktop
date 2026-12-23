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
// The main window is never the see-through bot window any more (the bot has its own window, below).
let winOpts = state.opts && !state.opts.transparent ? state.opts : DEFAULT_OPTS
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
      // Turns on Chromium's built-in PDF viewer, so PDFs attached in the Station preview inside the app.
      plugins: true,
      // Keeps the compiled Station script on disk from the first load, so opening the app,
      // switching between the dashboard and the desktop bot, and the pop-out chat start faster.
      v8CacheOptions: 'bypassHeatCheck',
    },
  })
  w.setMenuBarVisibility(false)
  if (opts.alwaysOnTop) w.setAlwaysOnTop(true, 'floating')

  w.once('ready-to-show', () => {
    if (show) {
      // Opens maximised if it was maximised when it closed.
      if (w === win && state.max && !transparent) w.maximize()
      // The Shortcuts bar comes up without taking the keyboard from what you are doing.
      if (opts.inactive) return w.showInactive()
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
    if (w === win && !w.isDestroyed() && !transparent && !w.isMinimized() && !w.isMaximized()) saveState({ bounds: w.getBounds() })
  }
  w.on('moved', keep)
  w.on('resized', keep)
  // The desktop bot stands in for The Station while it is minimised, and steps aside when it comes back.
  w.on('minimize', () => {
    if (w === win && botAuto) showBot()
  })
  w.on('restore', () => w === win && hideBot())
  w.on('show', () => w === win && !w.isMinimized() && hideBot())
  w.on('focus', () => w === win && hideBot())
  // Remembered however it was maximised (the page's button, Win+Up, Aero Snap, dragging it off the top).
  w.on('maximize', () => {
    if (w === win) saveState({ max: true })
    if (!w.isDestroyed()) w.webContents.send('desk:max', true)
  })
  w.on('unmaximize', () => {
    if (w === win) saveState({ max: false })
    if (!w.isDestroyed()) w.webContents.send('desk:max', false)
  })
  // Windows shutting down or signing out: let the windows close instead of hiding them in the tray.
  w.on('query-session-end', () => {
    quitting = true
  })
  w.on('session-end', () => {
    quitting = true
  })
  // A crashed page is loaded again instead of staying blank (the tray menu needs a live page too).
  w.webContents.on('render-process-gone', (_e, d) => {
    if (quitting || w.isDestroyed() || d.reason === 'clean-exit') return
    if (w === botWin) botReady = false
    setTimeout(() => !w.isDestroyed() && w.webContents.reload(), 1000)
  })

  // Links to other sites open in the normal browser. The Station's own pages stay in the app.
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|mailto:|msteams:)/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  w.webContents.on('will-navigate', (e, url) => {
    if (isStation(url)) return
    e.preventDefault()
    if (/^(https?:|mailto:)/i.test(url)) shell.openExternal(url)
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

// ---------------------------------------------------------------- My list
// Your private list can leave the bot menu and stay on the screen in its own small window, like the chat.
// It comes back where it was the next time the app starts, unless you closed it.
const LIST_OPTS = { frame: false, minWidth: 280, minHeight: 240 }
let listWin = null
function openList() {
  if (listWin && !listWin.isDestroyed()) {
    if (listWin.isMinimized()) listWin.restore()
    listWin.show()
    listWin.focus()
    return
  }
  const a = screen.getDisplayMatching(win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().bounds).workArea
  const b = onScreen(state.listBounds) || { x: a.x + a.width - 340 - 16, y: a.y + 72, width: 340, height: 480 }
  const w = createWindow({ ...LIST_OPTS, alwaysOnTop: state.listPin !== false }, b, true, START + '?pop=list')
  const keep = () => !w.isDestroyed() && !w.isMinimized() && !w.isMaximized() && saveState({ listBounds: w.getBounds() })
  w.on('moved', keep)
  w.on('resized', keep)
  w.on('close', keep)
  w.on('closed', () => {
    if (listWin === w) listWin = null
    if (!quitting) saveState({ listOpen: false })
  })
  listWin = w
  saveState({ listOpen: true })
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
    deckFront()
    return
  }
  const a = screen.getDisplayMatching(win ? win.getBounds() : screen.getPrimaryDisplay().bounds).workArea
  const b = onScreen(state.deckBounds) || { x: a.x + a.width - 84 - DECK_GAP, y: a.y + Math.round(a.height / 3), width: 84, height: 300 }
  const edge = state.deckEdge || 'right'
  const pinned = state.deckPin !== false
  const w = createWindow({ ...DECK_OPTS, alwaysOnTop: pinned, inactive: true }, b, true, `${START}deck.html?edge=${edge}&pin=${pinned ? 1 : 0}`)
  if (pinned) w.setAlwaysOnTop(true, 'screen-saver')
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
  // Pinned means in front of every window, the bot included. Windows sometimes drops a window from the top
  // (another always-on-top window appears, Show desktop, a full-screen app), so the bar puts itself back.
  w.on('always-on-top-changed', (_e, on) => !on && deckFront())
  w.on('blur', () => setTimeout(deckFront, 60))
  w.on('minimize', () => {
    if (state.deckPin === false) return
    w.restore()
    deckFront()
  })
  w.on('closed', () => {
    if (deckWin === w) deckWin = null
    // Closed some other way than its own close button (Alt+F4): don't bring it back next time.
    if (!quitting) saveState({ deckOpen: false })
  })
  deckWin = w
  saveState({ deckOpen: true })
}
// 'screen-saver' keeps the bar above the bot and the taskbar; 'floating' on Windows lets them cover it.
function deckFront() {
  const w = deckWin
  if (!w || w.isDestroyed() || state.deckPin === false) return
  if (w.isMinimized()) w.restore()
  if (!w.isVisible()) w.showInactive()
  w.setAlwaysOnTop(true, 'screen-saver')
  w.moveTop()
}
// Backstop for the cases Windows does not report.
setInterval(() => {
  if (deckWin && !deckWin.isDestroyed() && state.deckPin !== false && !deckWin.isAlwaysOnTop()) deckFront()
}, 3000)

// ---------------------------------------------------------------- bot gestures
// A teammate sent their bot over: it comes out of a cut in the screen, makes a gesture and goes back in. It plays in its
// own see-through window in front of everything, on the screen you are using. The window never takes the keyboard, lets
// clicks through, and is left out of screenshots and screen sharing, so nobody else sees it in a call. The page
// (gesture.html) closes it when the show is over. The numbers match BotGestures.place in the website's gestures.js.
let gestWin = null
function gestureBounds(a) {
  const k = Math.max(0.8, Math.min(1.6, (0.95 * a.width) / 1600))
  return { x: Math.round(a.x + a.width * 0.75 - 420 * k), y: Math.round(a.y + a.height - 315 * k), width: Math.round(490 * k), height: Math.round(315 * k) }
}
function openGesture() {
  if (gestWin && !gestWin.isDestroyed()) gestWin.destroy()
  const w = new BrowserWindow({
    ...gestureBounds(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'Bot gesture',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  })
  gestWin = w
  w.setIgnoreMouseEvents(true)
  w.setContentProtection(true)
  w.setAlwaysOnTop(true, 'screen-saver')
  const gone = () => !w.isDestroyed() && w.destroy()
  // Whatever happens to the page, nothing is left on the screen.
  const late = setTimeout(gone, 30000)
  w.on('closed', () => {
    clearTimeout(late)
    if (gestWin === w) gestWin = null
  })
  w.webContents.on('did-fail-load', gone)
  w.webContents.on('render-process-gone', gone)
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  w.webContents.on('will-navigate', (e) => e.preventDefault())
  w.once('ready-to-show', () => {
    if (w.isDestroyed()) return
    w.showInactive()
    w.moveTop()
  })
  w.loadURL(START + 'gesture.html')
}

// ---------------------------------------------------------------- desktop bot
// The bot lives in its own see-through window that stays loaded in the background. Minimising The Station shows
// it and bringing The Station back hides it: no reload, no second start-up, no window growing or shrinking.
// The page turns this on with bot.auto(); older pages never do, and keep their own way of switching.
const BOT_OPTS = { frame: false, transparent: true, alwaysOnTop: true, resizable: false, hasShadow: false }
const BOT_SIZE = { width: 400, height: 720 }
let botWin = null
let botReady = false
let botWant = false
let botAuto = false

function botBounds() {
  const ref = win && !win.isDestroyed() ? win.getBounds() : screen.getPrimaryDisplay().bounds
  const a = screen.getDisplayMatching(ref).workArea
  return { x: a.x + a.width - BOT_SIZE.width - 8, y: a.y + a.height - BOT_SIZE.height - 8, ...BOT_SIZE }
}
function ensureBot() {
  if (botWin && !botWin.isDestroyed()) return botWin
  botReady = false
  const w = createWindow(BOT_OPTS, botBounds(), false, START + '?pop=bot')
  w.on('close', (e) => {
    if (quitting) return
    e.preventDefault()
    hideBot()
  })
  w.on('closed', () => {
    if (botWin === w) {
      botWin = null
      botReady = false
    }
  })
  // A reload (or the offline page) means the bot is not ready to be seen until the page says so again.
  w.webContents.on('did-start-loading', () => {
    if (botWin === w) botReady = false
  })
  botWin = w
  return w
}
function showBot() {
  const w = ensureBot()
  botWant = true
  if (!botReady) return
  if (!w.isVisible()) {
    // The Station may have moved to another screen (or a screen was unplugged) since the bot was placed.
    const nb = botBounds()
    if (screen.getDisplayMatching(w.getBounds()).id !== screen.getDisplayMatching(nb).id) w.setBounds(nb)
    w.showInactive()
  }
  w.setAlwaysOnTop(true, 'floating')
  deckFront()
  send('desk:bot', true)
}
function hideBot() {
  botWant = false
  if (botWin && !botWin.isDestroyed() && botWin.isVisible()) botWin.hide()
  send('desk:bot', false)
}

function showWin() {
  if (!win || win.isDestroyed()) {
    win = createWindow(winOpts)
    return
  }
  if (win.isMinimized()) win.restore()
  if (!win.isVisible() && state.max && !win.isMaximized()) win.maximize()
  win.show()
  win.focus()
}

// Frame and see-through can only be set when a window is made, so changing them swaps the window
// for a new one at the same place. The page expects that and calls this again on its next load.
function setOptions(o, w) {
  if (w !== win) {
    // The pop-out chat only changes whether it stays in front. My list has its own call for that (list.pin).
    if (w === listWin) return { applied: 'now', reloading: false }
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
// Absolute paths (or ~) only: a relative path would resolve against the app's start folder (System32 at login).
const home = (p) => {
  const s = String(p || '').replace(/^~(?=$|[\\/])/, os.homedir())
  if (!path.isAbsolute(s)) throw new Error('The Station only opens full paths.')
  return path.resolve(s)
}
// The page has the same rule (deck.js), but this is the one that counts: The Station opens documents and
// folders, never programs, macros, or files that can start one (shortcuts, disk images, installers).
const RISKY = /\.(exe|msi|msp|msix|msixbundle|appx|appxbundle|appref-ms|application|bat|cmd|com|scr|pif|cpl|ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|url|inf|reg|jar|dll|sys|chm|settingcontent-ms|library-ms|search-ms|iso|img|vhd|vhdx|docm|xlsm|xlam|pptm|ppam|dotm|xltm|potm|sldm)$/i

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
// Whether the main window's page is there to answer its menu items (not offline, reloading or crashed).
const pageLive = () => !!(win && !win.isDestroyed() && !win.webContents.isCrashed() && !win.webContents.isLoading() && isStation(win.webContents.getURL()))
function trayMenu(items) {
  const base = items && items.length ? items : [{ label: 'Open The Station', id: '' }]
  const template = base.map((m) => ({
    label: m.label,
    // When the page can't answer, Quit still quits and everything else opens The Station.
    click: () => (m.id && pageLive() ? send('desk:cb', m.id) : /quit/i.test(m.label) ? quit() : showWin()),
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
  if (this.w === botWin) hideBot()
  else this.w.hide()
})
handle('window.close', function () {
  if (this.main) this.w.hide()
  else this.w.close()
})
// From the bot: bring The Station back, and tell it what to open (a mission, a new brief, maximised...).
handle('window.focusMain', function (after) {
  hideBot()
  showWin()
  if (after && typeof after === 'string') send('desk:after', after.slice(0, 200))
})
handle('window.maximize', function (on) {
  const w = this.w
  const want = on === undefined ? !w.isMaximized() : !!on
  if (want) w.maximize()
  else w.unmaximize()
  if (w === win) saveState({ max: want })
  return want
})
handle('window.isMaximized', function () {
  return this.w.isMaximized()
})
// The desktop bot (see above).
handle('bot.auto', function (on) {
  if (!this.main) return false
  botAuto = !!on
  // Load the bot quietly in the background, so the first minimise is as quick as the rest.
  if (botAuto) setTimeout(() => botAuto && ensureBot(), 5000)
  return botAuto
})
handle('bot.show', function (o = {}) {
  if (!this.main) return false
  showBot()
  // Close hides The Station completely (it keeps running in the tray); otherwise it minimises to the taskbar.
  // Until the bot has loaded once, minimise, so there is always something to click.
  if (o && o.hide && botReady) win.hide()
  else win.minimize()
  return true
})
handle('bot.hide', () => hideBot())
handle('bot.ready', function () {
  if (this.w !== botWin) return false
  botReady = true
  if (botWant) showBot()
  return true
})
handle('bot.shown', () => !!(botWin && !botWin.isDestroyed() && botWin.isVisible()))
handle('window.openChat', () => openChat())
// My list in its own window.
handle('list.open', () => openList())
handle('list.close', () => {
  if (listWin && !listWin.isDestroyed()) listWin.close()
})
handle('list.pin', (on) => {
  saveState({ listPin: !!on })
  if (listWin && !listWin.isDestroyed()) listWin.setAlwaysOnTop(!!on, 'floating')
  return !!on
})
// The floating shortcuts bar.
handle('deck.open', () => openDeck())
handle('deck.close', () => {
  saveState({ deckOpen: false })
  if (deckWin && !deckWin.isDestroyed()) deckWin.close()
})
handle('deck.isOpen', () => !!(deckWin && !deckWin.isDestroyed()))
handle('gesture.open', function () {
  if (!this.main) return false
  openGesture()
  return true
})
handle('deck.edge', () => state.deckEdge || 'right')
handle('deck.fit', function (size) {
  if (this.w === deckWin) deckSnap(size)
})
handle('deck.pin', function (on) {
  saveState({ deckPin: !!on })
  if (deckWin && !deckWin.isDestroyed()) {
    if (on) deckFront()
    else deckWin.setAlwaysOnTop(false)
  }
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
  // The pop-out chat restores a size the page remembered: never onto a screen that is no longer there.
  if (win === chatWin && !onScreen(nb)) return cur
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

// A notification that is garbage-collected stops reporting clicks and replies (a reply from the Action Center can
// come minutes later), so each one is kept until it is used or closed. The newest 50 at most.
const NOTES = new Set()
function keepNote(n) {
  NOTES.add(n)
  if (NOTES.size > 50) NOTES.delete(NOTES.values().next().value)
  const drop = () => NOTES.delete(n)
  n.on('close', drop)
  n.on('click', drop)
  n.on('reply', drop)
}
handle('notification.show', function (o = {}) {
  if (!this.main || !Notification.isSupported()) return false
  const n = new Notification({
    title: o.title || 'The Station', body: String(o.body || ''), icon: ICON, silent: !!o.silent,
    // Chat messages can be answered straight from the Windows notification.
    ...(o.replyId ? { hasReply: true, replyPlaceholder: String(o.replyPlaceholder || 'Reply') } : {}),
  })
  keepNote(n)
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
// A downloaded update is offered in The Station and by the bot too ("Restart to update"), not only in a notification.
let updateReady = null
let autoUpdater = null
const broadcast = (ch, ...a) => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && isStation(w.webContents.getURL())) w.webContents.send(ch, ...a)
}
handle('app.update', () => updateReady)
handle('app.installUpdate', () => {
  if (!updateReady || !autoUpdater) return false
  quitting = true
  setImmediate(() => autoUpdater.quitAndInstall(true, true))
  return true
})
// A new version of the Station website: reload every window at once, so they all match.
handle('app.reloadAll', () => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed() && isStation(w.webContents.getURL())) w.webContents.reloadIgnoringCache()
  return true
})

function startUpdates() {
  if (!app.isPackaged) return
  let told = false
  autoUpdater = require('electron-updater').autoUpdater
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.on('update-downloaded', (info) => {
    updateReady = { version: String(info.version || '') }
    broadcast('desk:update', updateReady)
    if (told) return
    told = true
    const n = new Notification({
      title: 'The Station has an update',
      body: `Version ${info.version} is ready. It installs the next time The Station restarts. Click to restart now.`,
      icon: ICON,
    })
    keepNote(n)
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
  setInterval(check, 60 * 60 * 1000)
}

// ---------------------------------------------------------------- start
app.on('second-instance', showWin)
// Another Station window coming forward (the dashboard, the pop-out chat) must not cover a pinned bar.
app.on('browser-window-focus', (_e, w) => w !== deckWin && setTimeout(deckFront, 60))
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
  if (state.listOpen) setTimeout(openList, 3000)
  startUpdates()
})
