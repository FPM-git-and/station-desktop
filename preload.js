// Gives the Station page the same desktop calls it had in Claude's desktop app, as
// window.stationDesktop. The page's runtime (src/runtime/shim.ts) returns it for claude.use('desktop').
const { contextBridge, ipcRenderer } = require('electron')
const { SITE } = { SITE: process.env.STATION_SITE || 'https://blue-plant-0c37af110.3.azurestaticapps.net' }

if (location.origin === new URL(SITE).origin) {
  const call = async (name, ...args) => {
    const r = await ipcRenderer.invoke('desk:' + name, ...args)
    if (!r.ok) {
      const e = new Error(r.message)
      if (r.code) e.code = r.code
      throw e
    }
    return r.value
  }

  // Tray menu items and shortcuts carry callbacks; the app sends back which one to run.
  const cbs = new Map()
  let n = 0
  let trayIds = []
  const keep = (fn) => {
    const id = 'cb' + ++n
    cbs.set(id, fn)
    return id
  }
  ipcRenderer.on('desk:cb', (_e, id) => {
    const fn = cbs.get(id)
    if (fn) fn()
  })
  // Replies typed into a Windows notification.
  const replies = new Map()
  ipcRenderer.on('desk:reply', (_e, id, text) => {
    const fn = replies.get(id)
    if (fn) { replies.delete(id); fn(String(text)) }
  })

  // A small red count on the taskbar icon.
  function badge(text) {
    const c = document.createElement('canvas')
    c.width = c.height = 32
    const g = c.getContext('2d')
    g.fillStyle = '#e1251b'
    g.beginPath()
    g.arc(16, 16, 15, 0, Math.PI * 2)
    g.fill()
    g.fillStyle = '#fff'
    g.font = `bold ${text.length > 2 ? 12 : 18}px Segoe UI, sans-serif`
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(text, 16, 17)
    return c.toDataURL()
  }

  // One listener per event from the app; a page that registers again replaces the old one.
  const on = (ch, fn) => {
    ipcRenderer.removeAllListeners(ch)
    if (typeof fn === 'function') ipcRenderer.on(ch, (_e, ...a) => fn(...a))
  }

  const ALL = ['overlay', 'menu-bar', 'notifications', 'shortcuts', 'full-access']
  const granted = (list) => Object.fromEntries((list && list.length ? list : ALL).map((k) => [k, 'granted']))

  contextBridge.exposeInMainWorld('stationDesktop', {
    window: {
      show: () => call('window.show'),
      hide: () => call('window.hide'),
      close: () => call('window.close'),
      focusMain: (after) => call('window.focusMain', after ? String(after) : ''),
      maximize: (on) => call('window.maximize', on),
      isMaximized: () => call('window.isMaximized'),
      onMaximize: (fn) => on('desk:max', (v) => fn(!!v)),
      onAfter: (fn) => on('desk:after', (v) => fn(String(v || ''))),
      openChat: () => call('window.openChat'),
      minimize: () => call('window.minimize'),
      getBounds: () => call('window.getBounds'),
      setBounds: (b) => call('window.setBounds', b),
      place: (o) => call('window.place', o),
      setOptions: (o) => call('window.setOptions', o),
      setIgnoreMouseEvents: (ignore, o) => call('window.setIgnoreMouseEvents', ignore, o),
    },
    screen: { getAllDisplays: () => call('screen.getAllDisplays') },
    // The installed app has every permission the page asks for.
    permissions: {
      state: async (name) => (name ? 'granted' : granted()),
      request: async (list) => granted(list),
      manage: async () => {},
    },
    notification: {
      show: (o = {}) => {
        const { onReply, ...rest } = o
        let replyId = ''
        if (typeof onReply === 'function') {
          replyId = 'r' + ++n
          replies.set(replyId, onReply)
          if (replies.size > 50) replies.delete(replies.keys().next().value)
        }
        return call('notification.show', { ...rest, replyId })
      },
    },
    tray: {
      set: (o = {}) => {
        for (const id of trayIds) cbs.delete(id)
        trayIds = []
        const menu = (o.menu || []).map((m) => {
          const id = typeof m.click === 'function' ? keep(m.click) : ''
          if (id) trayIds.push(id)
          return { label: String(m.label), id }
        })
        return call('tray.set', { icon: o.icon, title: o.title, toolTip: o.toolTip, menu })
      },
    },
    globalShortcut: { register: (accel, fn) => call('globalShortcut.register', String(accel), keep(fn)) },
    // The desktop bot's own window (1.5.0 and later): stays loaded, shown while The Station is minimised.
    bot: {
      auto: (v) => call('bot.auto', !!v),
      show: (o) => call('bot.show', { hide: !!(o && o.hide) }),
      hide: () => call('bot.hide'),
      ready: () => call('bot.ready'),
      shown: () => call('bot.shown'),
      onShown: (fn) => on('desk:bot', (v) => fn(!!v)),
    },
    // A teammate's bot making a gesture, in front of every window (1.6.0 and later).
    gesture: { open: () => call('gesture.open') },
    app: {
      quit: () => call('app.quit'),
      version: () => call('app.version'),
      update: () => call('app.update'),
      onUpdate: (fn) => on('desk:update', (v) => fn(v)),
      installUpdate: () => call('app.installUpdate'),
      reloadAll: () => call('app.reloadAll'),
      dock: {
        setIcon: (dataUrl) => call('app.setIcon', dataUrl),
        setBadge: (text) => call('app.setBadge', String(text || ''), text ? badge(String(text)) : ''),
      },
    },
    fs: { readdir: (p) => call('fs.readdir', p) },
    dialog: { pick: () => call('dialog.pick') },
    // My list in its own small window (1.7.0 and later).
    list: {
      open: () => call('list.open'),
      close: () => call('list.close'),
      pin: (on) => call('list.pin', !!on),
    },
    // The floating shortcuts bar (its own small window).
    deck: {
      open: () => call('deck.open'),
      close: () => call('deck.close'),
      isOpen: () => call('deck.isOpen'),
      edge: () => call('deck.edge'),
      fit: (size) => call('deck.fit', { width: Number(size && size.width) || 0, height: Number(size && size.height) || 0 }),
      pin: (on) => call('deck.pin', !!on),
      onEdge: (fn) => {
        ipcRenderer.removeAllListeners('desk:deckEdge')
        ipcRenderer.on('desk:deckEdge', (_e, edge) => fn(String(edge)))
      },
    },
    shell: {
      showItemInFolder: (p) => call('shell.showItemInFolder', p),
      openPath: (p) => call('shell.openPath', p),
    },
  })
}
