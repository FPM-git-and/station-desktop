# The Station for Windows

The desktop app around the Station website (Electron). It holds no data and no passwords:
everything the team sees comes from the website after they sign in.

- `main.js` makes the window, tray icon, notifications and Alt+Shift+S, and updates the app.
- `preload.js` gives the Station page its desktop calls (`window.stationDesktop`).
- `config.js` says which website the app opens.

Website changes reach everyone straight away. To ship a new version of the app itself, raise
`version` in `package.json` and push to `main`: the release workflow builds the installer and
publishes it, and installed apps update on their next restart.

Run it locally: `npm install`, then `npm start`.
