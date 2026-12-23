# The Station for Windows

The desktop app around the Station website (Electron). It holds no data and no passwords:
everything the team sees comes from the website after they sign in.

- `main.js` makes the window, tray icon, notifications and Alt+Shift+S, and updates the app.
  The desktop bot has its own see-through window (`?pop=bot`) that stays loaded: minimising The Station shows it,
  bringing The Station back hides it, so nothing reloads or resizes (1.5.0). A downloaded update is offered in the
  page and by the bot ("Restart now"), and a new website version can reload every window at once.
  A teammate's bot gesture plays in a see-through window in front of everything (1.6.0): it lets clicks through,
  never takes the keyboard, and is left out of screen sharing.
  My list can sit in its own small window (`?pop=list`, 1.7.0): it remembers its place, size and pin, and comes back
  at the next start unless it was closed.
- `preload.js` gives the Station page its desktop calls (`window.stationDesktop`).
- `config.js` says which website the app opens.

Website changes reach everyone straight away. To ship a new version of the app itself, raise
`version` in `package.json` and push to `main`: the release workflow builds the installer and
publishes it, and installed apps update on their next restart.

Run it locally: `npm install`, then `npm start`.
