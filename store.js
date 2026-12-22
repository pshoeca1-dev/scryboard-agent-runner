// Persistence for installed agents -- survives app restarts.
//
// Everything except the token is plain JSON (name, manifest, timestamps --
// none of it sensitive). The token is the one real secret here, so it's
// encrypted with the operating system's own credential protection
// (Keychain on macOS, DPAPI on Windows) via Electron's built-in
// safeStorage before it ever touches disk -- no extra dependency needed
// for that.

const { app, safeStorage } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')

function storePath() {
  return path.join(app.getPath('userData'), 'installed-agents.json')
}

function agentFilesDir(id) {
  return path.join(app.getPath('userData'), 'agents', id)
}

async function loadStore() {
  try {
    const raw = await fs.readFile(storePath(), 'utf8')
    return JSON.parse(raw)
  } catch {
    return []
  }
}

async function saveStore(records) {
  await fs.mkdir(path.dirname(storePath()), { recursive: true })
  await fs.writeFile(storePath(), JSON.stringify(records, null, 2))
}

// Small app-level settings, separate from the agent list. Kept as its own
// file so a settings write can never risk the installed-agents list.
function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json')
}

async function loadSettings() {
  try {
    return JSON.parse(await fs.readFile(settingsPath(), 'utf8'))
  } catch {
    return {}
  }
}

async function saveSettings(settings) {
  await fs.mkdir(path.dirname(settingsPath()), { recursive: true })
  await fs.writeFile(settingsPath(), JSON.stringify(settings, null, 2))
}

// Names for the Scryboard accounts this computer's apps are connected
// under: { [account code]: { number, name } }. Scryboard only ever tells the
// Runner an opaque code for an account (never a name or email: an app can
// read anything the Runner can, so that would hand the buyer's name to every
// app developer). So the Runner numbers accounts itself -- Account 1,
// Account 2 -- and the person can give each one a name of their own. Its own
// file, like settings.json, so a write here can't risk the agent list.
function accountsPath() {
  return path.join(app.getPath('userData'), 'accounts.json')
}

async function loadAccounts() {
  try {
    const parsed = JSON.parse(await fs.readFile(accountsPath(), 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

async function saveAccounts(accounts) {
  await fs.mkdir(path.dirname(accountsPath()), { recursive: true })
  await fs.writeFile(accountsPath(), JSON.stringify(accounts, null, 2))
}

function encryptToken(token) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('Secure storage is not available on this system -- cannot safely save a token.')
  }
  return safeStorage.encryptString(token).toString('base64')
}

function decryptToken(encrypted) {
  return safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
}

module.exports = {
  loadStore, saveStore, agentFilesDir, encryptToken, decryptToken,
  loadSettings, saveSettings, loadAccounts, saveAccounts,
}
