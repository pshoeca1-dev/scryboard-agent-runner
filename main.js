// Scryboard Agent Runner -- proof-of-concept build, phase 4.
//
// Phase 1 proved an agent could be downloaded, unpacked, and run once.
// Phase 2 made it remember what's installed and keep ticking across
// restarts. Phase 3 made it backgroundable (a tray icon; closing the
// window no longer quits). Phase 4 (current, in agent-runner.js) adds
// packages (a small vetted list, bundled with the app, not installed live)
// and secrets (prompted for at install time, stored the same secure way as
// the token). The prompt-for-secrets flow lives partly here: beginInstall
// either finishes right away or hands back what to ask for, and the
// renderer calls complete-install once the buyer's typed them in.
//
// Still not here: code signing.

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, Notification, dialog, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs/promises')
const { execFile } = require('node:child_process')
const { register } = require('node:module')
const { pathToFileURL } = require('node:url')
const { AgentManager } = require('./agent-runner')
const { PlaybackManager } = require('./playback')
const { loadSettings, saveSettings } = require('./store')

// Registered before any agent ever ticks: without this, only an agent's
// entry file (agent.mjs) actually reloads when its code changes -- any
// file it imports (lib/*.mjs) gets cached by Node's module loader the
// first time anything pulls it in, for the rest of this process's life,
// no matter how many times it's edited on disk afterward. See
// esm-cache-bust.mjs for the full story and why this bit Paul in the field.
register('./esm-cache-bust.mjs', pathToFileURL(__filename).href)

// Agents only tick while this app is running, so an app that isn't running
// is indistinguishable from agents that quietly stopped working -- come
// back to a campaign after a week away and your widgets are simply gone,
// with nothing on screen explaining why. Starting with the machine is what
// makes "it just keeps working" true, and it's the norm for background
// apps of this kind.
//
// Applied once, on first run only, so turning it off afterwards sticks
// instead of being re-enabled on every launch. The main window shows the
// state and lets it be switched off -- silently adding yourself to
// startup is exactly the behaviour that earns an app a bad reputation.
async function applyStartOnLoginDefault() {
  const settings = await loadSettings()
  if (settings.loginDefaultApplied) return
  try {
    app.setLoginItemSettings({ openAtLogin: true })
  } catch {
    // Not fatal -- some environments don't allow it, and the app still
    // works, it just won't start on its own.
  }
  await saveSettings({ ...settings, loginDefaultApplied: true })
}

// Electron's file dialog filters on extensions, not the MIME types a
// manifest declares in `accept` -- this is the (small, known) translation
// between the two. Anything not in this map is dropped from the filter
// rather than failing the dialog outright; an unrecognized MIME type just
// means "no extension filter for that one," not "reject the picker."
const MIME_TO_EXTENSIONS = {
  'application/pdf': ['pdf'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
}

function acceptToFilters(accept) {
  const extensions = [...new Set((accept || []).flatMap((m) => MIME_TO_EXTENSIONS[m] || []))]
  if (extensions.length === 0) return [{ name: 'All files', extensions: ['*'] }]
  return [{ name: 'Supported files', extensions }]
}

const PROTOCOL = 'scryboard-agent'

// Windows launches a brand-new process for a protocol click. Without this,
// clicking a link while the app's already open would spawn a second,
// separate copy instead of handing the link to the one already running.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

let mainWindow = null
let tray = null
let pendingUrl = null
let manager = null
let playbackManager = null
let isQuitting = false
let hasShownTrayHint = false

function extractProtocolUrl(argv) {
  return argv.find((arg) => arg.startsWith(`${PROTOCOL}://`)) ?? null
}

function registerProtocolHandler() {
  // In development (running via `electron .`, not a packaged .exe), Windows
  // needs to be told the exact command line to relaunch with -- this is
  // Electron's own documented pattern for that case.
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])])
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL)
  }
}

// The placeholder gold square this used to draw in code is gone -- it was
// only ever there to prove a distinct tray icon appears. This is the real
// logo. assets/icon.svg is the source of truth; the PNGs beside it are
// generated from it by `npm run build:icons`, because nativeImage doesn't
// read SVG.
const ASSETS = path.join(__dirname, 'assets')

function loadIcon(file) {
  const image = nativeImage.createFromPath(path.join(ASSETS, file))
  if (image.isEmpty()) {
    // createFromPath returns a blank image rather than throwing, and a
    // blank tray icon is invisible -- the app looks like it failed to
    // start at all. Worth a line in the log rather than silence.
    console.error(`Icon ${file} is missing or unreadable. Run \`npm run build:icons\`.`)
  }
  return image
}

// Windows draws the tray at 16px, or 32px on a HiDPI display. Supplying
// both beats handing it one size and letting it rescale, which is where
// tray icons usually turn to mush.
function createTrayIcon() {
  const icon = loadIcon('icon-16.png')
  const hidpi = loadIcon('icon-32.png')
  if (!icon.isEmpty() && !hidpi.isEmpty()) {
    icon.addRepresentation({ scaleFactor: 2, buffer: hidpi.toPNG() })
  }
  return icon
}

// The taskbar and alt-tab pull from this one, both of which want something
// considerably bigger than the tray does.
function createWindowIcon() {
  return loadIcon('icon-256.png')
}

function showWindow() {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function updateTrayMenu(list) {
  if (!tray) return
  const agents = list ?? manager?.list() ?? []
  const running = agents.filter((a) => a.enabled && a.status !== 'error').length
  tray.setToolTip(`Scryboard App Runner — ${running}/${agents.length} app(s) running`)

  const menu = Menu.buildFromTemplate([
    { label: 'Open Scryboard App Runner', click: showWindow },
    { type: 'separator' },
    {
      label: 'Start on login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        isQuitting = true
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)
}

function sendAgentList(list) {
  if (mainWindow) mainWindow.webContents.send('agent-list', list)
  updateTrayMenu(list)
}

function sendInstallError(message) {
  if (mainWindow) mainWindow.webContents.send('install-error', message)
}

async function handleInstallUrl(rawUrl) {
  try {
    const result = await manager.beginInstall(rawUrl)
    if (result && result.needsFolder) {
      // A personal agent -- nothing was downloaded, because its code is
      // already on this machine. The renderer asks where, then calls
      // provide-agent-folder below.
      if (mainWindow) mainWindow.webContents.send('folder-needed', result)
    } else if (result && result.needsSecrets) {
      // Doesn't finish here -- the renderer prompts for these, then calls
      // complete-install (below) with what was entered.
      if (mainWindow) mainWindow.webContents.send('secrets-needed', result)
    } else {
      sendAgentList(result)
    }
  } catch (err) {
    sendInstallError(err.message)
  }
}

function createTray() {
  tray = new Tray(createTrayIcon())
  tray.on('click', showWindow)
  updateTrayMenu(manager?.list() ?? [])
}

function createWindow(startHidden = false) {
  mainWindow = new BrowserWindow({
    width: 640,
    height: 560,
    icon: createWindowIcon(),
    // Launched at login -> stay tray-only until clicked open; launched by
    // hand (double-click, activate) -> show right away as before.
    show: !startHidden,
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  })
  mainWindow.loadFile('index.html')

  // The actual "backgroundable" behavior lives here: closing the window
  // hides it instead of destroying it, so every installed agent keeps
  // ticking. Only the tray's own Quit (or an OS-level quit) sets
  // isQuitting and lets the close through for real.
  mainWindow.on('close', (event) => {
    if (isQuitting) return
    event.preventDefault()
    mainWindow.hide()
    if (!hasShownTrayHint) {
      hasShownTrayHint = true
      new Notification({
        title: 'Still running',
        body: 'Scryboard App Runner keeps your apps running in the background. Right-click the tray icon to reopen or quit.',
      }).show()
    }
  })

  mainWindow.webContents.once('did-finish-load', () => {
    sendAgentList(manager.list())
    if (pendingUrl) {
      const url = pendingUrl
      pendingUrl = null
      handleInstallUrl(url)
    }
  })
}

registerProtocolHandler()

app.on('second-instance', (_event, argv) => {
  const url = extractProtocolUrl(argv)
  if (url) handleInstallUrl(url)
  showWindow()
})

app.on('open-url', (event, url) => {
  // macOS's equivalent of second-instance for protocol links.
  event.preventDefault()
  if (mainWindow) handleInstallUrl(url)
  else pendingUrl = url
})

app.on('activate', () => {
  // macOS convention: clicking the dock icon with no window open should
  // bring one back.
  if (mainWindow) showWindow()
  else if (manager) createWindow()
})

app.on('before-quit', () => {
  isQuitting = true
})

app.whenReady().then(async () => {
  await applyStartOnLoginDefault()

  // Media playback (the plays_audio capability). Status changes go
  // straight to the main window's now-playing bar; the bar's Stop button
  // comes back through the stop-playback handler below.
  playbackManager = new PlaybackManager((status) => {
    if (mainWindow) mainWindow.webContents.send('playback-status', status)
  })

  manager = new AgentManager(sendAgentList, playbackManager)
  await manager.init() // resumes ticking every previously-installed, enabled agent

  createTray()

  const url = extractProtocolUrl(process.argv)
  if (url) pendingUrl = url
  createWindow(app.getLoginItemSettings().wasOpenedAtLogin)
})

// Backgroundability means closing every window must NOT quit anymore --
// the tray is what keeps the app (and every agent's ticking) alive now.
// Quitting only happens via the tray's own Quit item or an OS-level quit
// (both go through before-quit above).
app.on('window-all-closed', () => {
  // Intentionally does nothing.
})

ipcMain.handle('manual-install', (_event, url) => handleInstallUrl(url))
ipcMain.handle('list-agents', () => (manager ? manager.list() : []))
ipcMain.handle('remove-agent', (_event, id) => manager.remove(id))
ipcMain.handle('set-enabled', (_event, id, enabled) => manager.setEnabled(id, enabled))
ipcMain.handle('set-account-name', (_event, accountKey, name) => manager.setAccountName(accountKey, name))
ipcMain.handle('complete-install', async (_event, pendingId, secretValues, inputFiles) => {
  try {
    const list = await manager.completeInstall(pendingId, secretValues, inputFiles)
    sendAgentList(list)
  } catch (err) {
    sendInstallError(err.message)
  }
})
ipcMain.handle('cancel-install', (_event, pendingId) => manager.cancelInstall(pendingId))

// Surfaced in the window as well as the tray menu -- an app that adds
// itself to startup should say so somewhere you'd actually look.
ipcMain.handle('get-start-on-login', () => app.getLoginItemSettings().openAtLogin)
ipcMain.handle('set-start-on-login', (_event, enabled) => {
  app.setLoginItemSettings({ openAtLogin: !!enabled })
  updateTrayMenu(manager?.list() ?? [])
  return app.getLoginItemSettings().openAtLogin
})

// Folder picker for a personal agent's own code. Same shape as
// choose-input-files: the renderer never sees or touches the path itself
// beyond displaying it.
ipcMain.handle('choose-agent-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
  if (result.canceled) return null
  return result.filePaths[0] ?? null
})

ipcMain.handle('provide-agent-folder', async (_event, pendingId, folderPath) => {
  try {
    const result = await manager.provideAgentFolder(pendingId, folderPath)
    if (result && result.needsSecrets) {
      if (mainWindow) mainWindow.webContents.send('secrets-needed', result)
    } else if (result && result.installed) {
      sendAgentList(result.installed)
    }
  } catch (err) {
    sendInstallError(err.message)
  }
})

// Must run in the main process -- the renderer never gets raw filesystem
// access, same posture as every other Electron app. Returns the picked
// absolute paths (or an empty array if the buyer cancelled); the renderer
// only ever sees filenames for display, never touches the files itself.
ipcMain.handle('choose-input-files', async (_event, { accept, multiple }) => {
  const properties = ['openFile']
  if (multiple) properties.push('multiSelections')
  const result = await dialog.showOpenDialog(mainWindow, {
    properties,
    filters: acceptToFilters(accept),
  })
  if (result.canceled) return []
  return result.filePaths
})

// Standalone re-pick, outside the install/update flow -- the "Files"
// button on an already-installed agent's row.
ipcMain.handle('update-agent-inputs', async (_event, id, key, filePaths) => {
  try {
    const list = await manager.updateAgentInputFiles(id, key, filePaths)
    sendAgentList(list)
  } catch (err) {
    sendInstallError(err.message)
  }
})
// Standalone re-entry of secret values -- the "Update keys" button on an
// already-installed agent's row. Same shape as update-agent-inputs above.
ipcMain.handle('update-agent-secrets', async (_event, id, secretValues, applyToAll) => {
  try {
    const list = await manager.updateAgentSecrets(id, secretValues, !!applyToAll)
    sendAgentList(list)
  } catch (err) {
    sendInstallError(err.message)
  }
})
// Opens the agent's own folder in Explorer/Finder -- the answer to "where
// did the file it made for me go," which until now only I could answer by
// reading AppData paths out of the source. Prefers output/ directly, since
// that's the whole reason anyone clicks this -- landing one level up from
// the actual file (Paul hit exactly this) just adds a click every time.
// Falls back to the agent's main folder for one that hasn't written
// anything yet, or never writes output at all -- there's still
// scryboard.json and its code to see there.
ipcMain.handle('open-agent-folder', async (_event, id) => {
  const dir = manager.getAgentDir(id)
  if (!dir) return
  const outputDir = path.join(dir, 'output')
  const hasOutputDir = await fs.stat(outputDir).then((s) => s.isDirectory()).catch(() => false)
  const target = hasOutputDir ? outputDir : dir
  // shell.openPath doesn't reliably navigate INTO a folder on Windows --
  // tested and confirmed it can instead just highlight the folder inside
  // whatever Explorer window is already open nearby, without entering it.
  // Spawning explorer.exe directly with the path is what actually lands
  // you inside it.
  execFile('explorer.exe', [target], (err) => {
    // explorer.exe's own exit code is not a reliable success/failure
    // signal (it reports non-zero even when the window opened fine), so
    // this is best-effort logging, not a user-facing error like the old
    // shell.openPath path had.
    if (err) console.error(`Could not open ${target}:`, err.message)
  })
})
ipcMain.handle('acknowledge-output', async (_event, id) => {
  sendAgentList(await manager.acknowledgeOutput(id))
})

ipcMain.handle('update-agent', async (_event, id) => {
  try {
    const result = await manager.updateAgent(id)
    if (result && result.needsSecrets) {
      if (mainWindow) mainWindow.webContents.send('secrets-needed', result)
    } else {
      sendAgentList(result)
    }
  } catch (err) {
    sendInstallError(err.message)
  }
})

// ---- Media playback (plays_audio) ----
// The hidden playback page reports ended/error here; the main window's
// Stop button and status queries come through the two handlers below.
ipcMain.on('playback-page-event', (_event, kind, detail) => {
  playbackManager?.handlePageEvent(kind, detail)
})
ipcMain.handle('stop-playback', () => playbackManager?.stop())
ipcMain.handle('playback-status', () => playbackManager?.status() ?? { playing: false })
