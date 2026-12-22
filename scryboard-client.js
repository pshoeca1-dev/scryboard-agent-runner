// The Scryboard client handed to an agent's tick(scryboard) function.
//
// Deliberately NOT a copy-paste of agent-runtime/scryboard.mjs (the
// version developers test against locally) -- that one reads its token
// from an environment variable, which is fine for running one agent by
// hand, but the runner will eventually run several agents at once, each
// with its own token, in the same process. This is a factory instead:
// call it once per agent with that agent's own token, get back a client
// bound to just that agent.
//
// Same method surface as agent-runtime/scryboard.mjs and the sandbox's
// version in src/lib/agentSandbox.ts, so an agent's tick() function reads
// identically regardless of which of the three actually runs it.
//
// `playback` is this runner's one addition to that shared surface with a
// real implementation behind it: { play(spec), stop(), capabilities: Set }
// bound to this agent by agent-runner.js. The capability gate lives HERE,
// where the agent's declared set is known -- the manager past it only
// validates the media itself.

const fsPromises = require('node:fs/promises')
const { MEDIA_TYPES, MAX_MEDIA_BYTES } = require('./playback')

// No single Scryboard request may take longer than this. Node's fetch has
// no overall timeout of its own, and a request that never answers would
// otherwise hold the whole tick (see TICK_TIMEOUT_MS in agent-runner.js).
const REQUEST_TIMEOUT_MS = 2 * 60 * 1000

// `signal` is the tick's own abort signal from agent-runner.js: once a
// tick is abandoned for running too long, every call it still makes
// fails immediately instead of writing after the Runner gave up on it.
// `showFile` (0.2.20) is this app's own file-reveal from file-reveal.js,
// bound to its output/ folder by agent-runner.js; null where there is no
// folder to show (the dice lane).
function createClient({ token, baseUrl, playback = null, signal = null, showFile: reveal = null }) {
  function requestSignal() {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  async function request(path, options = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      signal: requestSignal(),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    })

    let body
    try {
      body = await res.json()
    } catch {
      throw new Error(`Scryboard returned a non-JSON response (HTTP ${res.status})`)
    }

    if (!res.ok) {
      throw new Error(body.error ? `${body.error} (HTTP ${res.status})` : `Request failed (HTTP ${res.status})`)
    }

    return body.data
  }

  async function get(resource, params = {}) {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value != null) search.set(key, String(value))
    }
    const query = search.toString()
    return request(`/api/agent/${resource}${query ? `?${query}` : ''}`)
  }

  async function getActiveSession() {
    const sessions = await get('sessions')
    return sessions.find((s) => s.status === 'active') ?? null
  }

  // preferred_height: optional 1-12 grid rows, a hint for how tall the
  // card first opens (the reference client has had it since phase BH;
  // this one silently dropped it until 0.2.5).
  async function pushWidget({ widget, layout, placement = 'session_dashboard', visibility = 'dm', session_id = null, preferred_height = null }) {
    if (!widget) throw new Error('pushWidget needs a `widget` name')
    if (!layout) throw new Error('pushWidget needs a `layout`')
    return request('/api/agent/widgets', {
      method: 'POST',
      body: JSON.stringify({ widget, layout, placement, visibility, session_id, preferred_height }),
    })
  }

  async function setCharacterData(category, data) {
    if (!category) throw new Error('setCharacterData needs a `category`')
    return request('/api/agent/character', {
      method: 'POST',
      body: JSON.stringify({ category, data }),
    })
  }

  async function updateCharacterData(category, updater, fallback = {}) {
    const character = await get('character')
    if (Array.isArray(character)) {
      throw new Error('Got every player\'s data back -- this needs a player-scope token, not a DM one.')
    }
    const current = character?.character_data?.[category] ?? fallback
    const next = await updater(current)
    await setCharacterData(category, next)
    return next
  }

  async function proposeExtractions(layer, items) {
    if (!layer) throw new Error('proposeExtractions needs a `layer`')
    if (!Array.isArray(items)) throw new Error('proposeExtractions needs an `items` array')
    return request('/api/agent/extractions', {
      method: 'POST',
      body: JSON.stringify({ layer, items }),
    })
  }

  // Structured import into the World Bible as CONFIRMED canon with
  // provenance (canon_import write scope, DM-scope token, world_bible
  // only). Mirrors agent-runtime/scryboard.mjs importCanon exactly; see
  // docs/agent-api.md#importing-canon in the Scryboard repo.
  async function importCanon({ layer = 'world_bible', items } = {}) {
    if (!Array.isArray(items) || items.length === 0) throw new Error('importCanon needs a non-empty `items` array')
    return request('/api/agent/canon-import', {
      method: 'POST',
      body: JSON.stringify({ layer, items }),
    })
  }

  // { role, allowed, reason, layers } -- never throws for a valid token.
  async function canonImportStatus() {
    return request('/api/agent/canon-import')
  }

  // visibility: optional 'table' for an image meant for a table-visible
  // widget (players may then load it); leave it out and the server's
  // default applies. Only sent when given, so an app passing it to an
  // older Scryboard is harmless.
  async function uploadMedia({ data, alt = null, visibility = null }) {
    if (!data) throw new Error('uploadMedia needs `data` (Buffer or Uint8Array of image bytes)')
    const form = new FormData()
    form.set('file', new Blob([data]))
    if (alt) form.set('alt', alt)
    if (visibility) form.set('visibility', visibility)
    const res = await fetch(`${baseUrl}/api/agent/media`, {
      method: 'POST',
      signal: requestSignal(),
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    })
    let body
    try {
      body = await res.json()
    } catch {
      throw new Error(`Scryboard returned a non-JSON response (HTTP ${res.status})`)
    }
    if (!res.ok) {
      throw new Error(body.error ? `${body.error} (HTTP ${res.status})` : `Request failed (HTTP ${res.status})`)
    }
    return body.data
  }

  async function setMediaTier(mediaId, tier) {
    if (!mediaId) throw new Error('setMediaTier needs a `mediaId`')
    return request(`/api/agent/media/${mediaId}`, {
      method: 'PATCH',
      body: JSON.stringify({ tier }),
    })
  }

  async function setItemAttributes(layer, itemId, attributes) {
    if (!layer) throw new Error('setItemAttributes needs a `layer`')
    if (!itemId) throw new Error('setItemAttributes needs an `itemId`')
    return request('/api/agent/item-attributes', {
      method: 'POST',
      body: JSON.stringify({ layer, item_id: itemId, attributes }),
    })
  }

  async function getActions(params = {}) {
    return get('actions', params)
  }

  // Text the buyer typed in answer to questions this app declared in its
  // manifest's `settings` block. Returns { values, items } -- `values` for
  // install-wide questions, `items` keyed by the item keys most recently
  // pushed with setSettingItems().
  //
  // Distinct from this runner's OWN `inputs` manifest field, which is a
  // file picker prompted for at install. Settings are text, collected by
  // Scryboard's own UI, and editable by the buyer at any time.
  //
  // No read scope needed -- declaring the setting in the manifest IS the
  // declaration. Outside a marketplace install (a hand-issued token, local
  // development) this returns empty rather than failing, so the same agent
  // code runs in both.
  async function getSettings() {
    return request('/api/agent/settings')
  }

  // Tell Scryboard WHICH things this app wants a per-item settings box
  // for. Only meaningful when the manifest declares a setting with
  // `"scope": "item"`.
  //
  // The only thing an app may write about settings: which items exist,
  // never what any value is. `placeholder` is greyed-out suggestion text
  // shown while a box is empty. Replaced wholesale on every call -- the
  // app is the authority on what it currently offers, so send the full
  // list each time. Values typed against an item that stops being sent are
  // kept and come back if it returns. Limit: 50.
  async function setSettingItems(items) {
    if (!Array.isArray(items)) throw new Error('setSettingItems needs an array of { key, label, placeholder? }')
    return request('/api/agent/settings/items', {
      method: 'POST',
      body: JSON.stringify({ items }),
    })
  }

  async function writeEvent({ event_type, payload, session_id = null, participants = [] }) {
    if (!event_type) throw new Error('writeEvent needs an `event_type`')
    if (!payload || typeof payload !== 'object') throw new Error('writeEvent needs a `payload` object')
    return request('/api/agent/events', {
      method: 'POST',
      body: JSON.stringify({ event_type, payload, session_id, participants }),
    })
  }

  async function getEvents(params = {}) {
    return get('events', params)
  }

  // App memory (0.2.19): the app's own small store on Scryboard, one per
  // install, the same store a browser app uses. Values are any JSON; a null
  // value deletes the key; getState() with no key returns everything.
  async function getState(key) {
    return request(key == null ? '/api/agent/state' : `/api/agent/state?key=${encodeURIComponent(key)}`)
  }

  async function setState(key, value) {
    if (!key) throw new Error('setState needs a `key`')
    return request('/api/agent/state', {
      method: 'POST',
      body: JSON.stringify({ key, value: value === undefined ? null : value }),
    })
  }

  // Shared looks (0.2.21): one picture and one appearance line per
  // character, World Bible entry or monster. Keys: a player's member id (or
  // 'mine'), '<layer>:<item id>', or a monster name. Needs the "looks" read
  // or write scope. A suggestion is taken at once only for a player's own
  // app on their own character, or the DM's trusted looks app; otherwise it
  // waits for the DM or the player. Returns { status }.
  async function getLooks(options = {}) {
    const keys = options.keys == null ? null : (Array.isArray(options.keys) ? options.keys : [options.keys])
    return get('looks', { kind: options.kind || null, keys: keys ? keys.join(',') : null })
  }

  async function suggestLook(kind, key, look = {}) {
    if (!kind) throw new Error('suggestLook needs a `kind`')
    if (!key) throw new Error('suggestLook needs a `key`')
    if (!look.mediaId && !look.appearance) throw new Error('suggestLook needs a mediaId, an appearance, or both')
    return request('/api/agent/looks', {
      method: 'POST',
      body: JSON.stringify({ kind, key, media_id: look.mediaId || null, appearance: look.appearance || null, name: look.name || null }),
    })
  }

  // Change the live fight: damage, heal, temp_hp, set, death_save, condition,
  // turn, set_turn, add, remove, undo. Needs the "combat" write scope; a DM's
  // copy can change anyone, a player's only their own character, and every
  // change is logged and undoable. The same call a panel makes.
  const fight = {
    act(sessionId, action) {
      return request('/api/agent/fight', {
        method: 'POST',
        body: JSON.stringify({ session_id: sessionId, action }),
      })
    },
  }

  // The dice service. roll: ask Scryboard for a roll, and it decides who rolls.
  // The rest is for a dice app ("provides": ["dice"]): what's waiting (also its
  // check-in), "I've got this one" before rolling, the dice that came up, and
  // "can't do this one".
  const dice = {
    // This Runner calls an app's answerDice() apart from its tick (0.2.18).
    lane: true,
    active() {
      return request('/api/agent/dice/active')
    },
    roll(notation, options = {}) {
      return request('/api/agent/dice', {
        method: 'POST',
        body: JSON.stringify({ notation: String(notation), label: options.label }),
      })
    },
    pending() {
      return request('/api/agent/dice/requests')
    },
    claim(id) {
      return request('/api/agent/dice/requests', { method: 'POST', body: JSON.stringify({ id, action: 'claim' }) })
    },
    answer(id, values) {
      return request('/api/agent/dice/requests', { method: 'POST', body: JSON.stringify({ id, action: 'answer', values }) })
    },
    decline(id) {
      return request('/api/agent/dice/requests', { method: 'POST', body: JSON.stringify({ id, action: 'decline' }) })
    },
  }

  // Play media on this machine. Requires the matching capability in the
  // agent's manifest ('plays_audio' for audio/*): the buyer consented to
  // that at install, and an app that never declared it gets an error, not
  // a sound. spec: { data (Buffer/Uint8Array) or file (path),
  // contentType, title?, volume? (0..1) }.
  async function playMedia({ data, file, contentType, title, volume } = {}) {
    if (!playback) {
      throw new Error('Media playback is not available in this runner build.')
    }
    if (!contentType) throw new Error('playMedia needs a `contentType` (e.g. "audio/mpeg")')
    const family = String(contentType).split('/')[0]
    const media = MEDIA_TYPES[family]
    if (!media) {
      throw new Error(`Unsupported media type "${contentType}" -- audio only for now`)
    }
    if (!playback.capabilities.has(media.capability)) {
      throw new Error(`This app's manifest does not declare the "${media.capability}" capability`)
    }
    let bytes = data
    if (!bytes && file) bytes = await fsPromises.readFile(file)
    if (!bytes || bytes.length === 0) throw new Error('playMedia needs `data` (bytes) or `file` (a path)')
    if (bytes.length > MAX_MEDIA_BYTES) {
      throw new Error(`Media too large to play (${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)}MB max)`)
    }
    return playback.play({ bytes, contentType, title, volume })
  }

  // Convenience for the audio case; contentType defaults to MP3.
  async function playAudio(dataOrFile, opts = {}) {
    const spec = typeof dataOrFile === 'string' ? { file: dataOrFile } : { data: dataOrFile }
    return playMedia({ contentType: 'audio/mpeg', ...opts, ...spec })
  }

  // Stops this app's own playback (never another app's). Safe to call
  // when nothing is playing.
  async function stopMedia() {
    if (playback) playback.stop()
  }

  // ------------------------------------------------------------
  // Services through Scryboard (server-held keys): Scryboard holds the
  // key, this app never does. Same surface as agent-runtime/scryboard.mjs.
  // ------------------------------------------------------------

  // Longer than REQUEST_TIMEOUT_MS: Scryboard may wait up to two minutes
  // for the provider, twice for Claude.
  function serviceSignal(ms) {
    const timeout = AbortSignal.timeout(ms)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  // An Error carrying err.status (and err.type for Claude) with the
  // server's plain sentence, e.g. "You've used all 25 of this month's uses".
  async function serviceError(res) {
    let body = null
    try { body = await res.json() } catch { /* not JSON */ }
    const message = (body && (typeof body.message === 'string' ? body.message : body.error?.message ?? body.error))
      || `Request failed (HTTP ${res.status})`
    const err = new Error(typeof message === 'string' ? message : JSON.stringify(message))
    err.status = res.status
    if (body?.error?.type) err.type = body.error.type
    return err
  }

  // Claude on the buyer's own Anthropic key saved in Scryboard. Takes and
  // returns exactly what Anthropic's Messages API does.
  async function claude(params) {
    const res = await fetch(`${baseUrl}/api/agent/services/claude/v1/messages`, {
      method: 'POST',
      signal: serviceSignal(5 * 60 * 1000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
    })
    if (!res.ok) throw await serviceError(res)
    return res.json()
  }

  // Speech in one of the developer's ElevenLabs voices, on the developer's
  // key. Returns { audio: Buffer (MP3), uses: { used, limit, period,
  // resetsAt } | null }.
  async function speak({ voice_id, text, model_id, voice_settings } = {}) {
    const res = await fetch(`${baseUrl}/api/agent/services/elevenlabs/tts`, {
      method: 'POST',
      signal: serviceSignal(3 * 60 * 1000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ voice_id, text, model_id, voice_settings }),
    })
    if (!res.ok) throw await serviceError(res)
    const audio = Buffer.from(await res.arrayBuffer())
    const limit = res.headers.get('x-scryboard-uses-limit')
    const uses = limit ? {
      used: Number(res.headers.get('x-scryboard-uses')),
      limit: Number(limit),
      period: res.headers.get('x-scryboard-uses-period'),
      resetsAt: res.headers.get('x-scryboard-uses-reset'),
    } : null
    return { audio, uses }
  }

  // Opens the system file browser on one file in this app's output/
  // folder (0.2.20). Never opens or runs the file itself.
  async function showFile(relPath) {
    if (!reveal) throw new Error('showFile is not available here')
    return reveal(relPath)
  }

  return {
    get,
    getActiveSession,
    pushWidget,
    setCharacterData,
    updateCharacterData,
    proposeExtractions,
    importCanon,
    canonImportStatus,
    uploadMedia,
    setMediaTier,
    setItemAttributes,
    getActions,
    getSettings,
    setSettingItems,
    writeEvent,
    getEvents,
    getState,
    setState,
    getLooks,
    suggestLook,
    fight,
    dice,
    playMedia,
    playAudio,
    stopMedia,
    claude,
    speak,
    showFile,
  }
}

module.exports = { createClient }
