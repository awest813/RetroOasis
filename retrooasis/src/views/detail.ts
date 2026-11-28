import {
  findGame,
  findPlatform,
  catalogExtrasPending,
  loadCatalog,
  platformAccentVar,
  refreshCatalogView,
  reloadUploadedLibrary,
} from '../lib/catalog'
import { archiveHoldsDisk, biosKindFor, biosSpec, hasBios, removeBios, saveBios } from '../lib/bios'
import { coreNeedsThreads, coreOptionsMarkup, normalizePlayCore, romFileTags } from '../lib/cores'
import { resolveCoverUrls, romFilenameFromUrl } from '../lib/covers'
import { coverResourceLinks } from '../lib/coverResources'
import { coverMarkup, escapeAttr, escapeHtml, hydrateCovers } from '../lib/dom'
import { routeEnterClass } from '../lib/motion'
import { hrefFor, navigate } from '../lib/router'
import { launchGame } from '../lib/play'
import { getLocalRomFiles, hasLocalHandle } from '../lib/localLibrary'
import { checkLanService, LAN_CORES, LINK_CORES } from '../lib/lan'
import {
  clearOverride,
  exportOverridesJson,
  formFieldsToPatch,
  getOverride,
  setOverride,
} from '../lib/overrides'
import { sfxToggle } from '../lib/sfx'
import { forgetGameId, getLibretroCovers, getSavePath, getTransferPak, isFavorite, setPendingSave, setTransferPak, toggleFavorite } from '../lib/store'
import { loadGameAchievements } from '../lib/raClient'
import { achievementCardHtml, forgetRaGame, requestAchievementsSettings, type RaCard } from '../lib/raModel'
import { readGameSave, swapWithPreviousSave, type GameSaveInfo } from '../lib/saves'
import { formatBytes, getUploadedRomRecord, removeUploadedRom } from '../lib/uploadedLibrary'
import { friendlyError } from '../lib/userErrors'
import { bindGridFocus } from '../lib/focus'
import { suppressPadBackUntilRelease } from '../lib/input'
import { getInputModality } from '../lib/inputModality'
import { registerViewCleanup } from '../lib/viewLifecycle'
import { icon } from '../lib/icons'

export async function renderGameDetail(root: HTMLElement, gameId: string): Promise<void> {
  let active = true
  let focusCleanup: (() => void) | null = null
  let editing = false
  let menuOpen = false
  const lanAbort = new AbortController()
  const raAbort = new AbortController()
  let paint: (restoreFocusId?: string) => void = () => {}

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    if (editing) {
      // Cancel the metadata form instead of leaving the page.
      event.preventDefault()
      event.stopPropagation()
      editing = false
      paint('ro-options-btn')
      return
    }
    if (!menuOpen) return
    // Close the menu without triggering the global Escape/back shortcut.
    event.preventDefault()
    event.stopPropagation()
    menuOpen = false
    paint('ro-options-btn')
  }

  registerViewCleanup(() => {
    active = false
    lanAbort.abort()
    raAbort.abort()
    document.removeEventListener('keydown', onKey)
    focusCleanup?.()
    focusCleanup = null
  })

  const catalog = await loadCatalog()
  if (!active) return
  const game = findGame(catalog, gameId)

  if (!game && catalogExtrasPending()) {
    // A shared link opened before the library finished loading: wait, the shelf re-renders when it does.
    root.innerHTML = `
      <section class="ro-view${routeEnterClass()}">
        <div class="ro-empty" role="status">
          <p class="ro-empty__title">Loading your library…</p>
          <p class="ro-empty__body">One moment.</p>
        </div>
      </section>
    `
    return
  }

  if (!game) {
    root.innerHTML = `
      <section class="ro-view${routeEnterClass()}">
        <div class="ro-empty">
          <p class="ro-empty__title">Game not found</p>
          <p class="ro-empty__body">That title isn’t on this shelf anymore.</p>
          <div class="ro-btn-row ro-btn-row--center">
            <a class="ro-btn ro-btn--primary" href="${hrefFor('/')}" data-ro-focusable="true">Home</a>
            <a class="ro-btn ro-btn--ghost" href="${hrefFor('/library')}" data-ro-focusable="true">Library</a>
          </div>
        </div>
      </section>
    `
    const empty = root.querySelector<HTMLElement>('.ro-empty')
    if (empty) focusCleanup = bindGridFocus(empty)
    root.querySelector<HTMLElement>('[data-ro-focusable="true"]')?.focus()
    return
  }

  const platform = findPlatform(catalog, game.platform)
  const cover = resolveCoverUrls(
    game.platform,
    game.title,
    game.cover,
    getLibretroCovers() && !game.demo,
    game.romFilename ?? romFilenameFromUrl(game.file),
  )
  let favorited = isFavorite(game.id)
  let busy = false
  const linkSystem = LINK_CORES.has(normalizePlayCore(game.core))
  // N64 Transfer Pak (Pokémon Stadium): any Game Boy / Color game in the library.
  const transferCarts = normalizePlayCore(game.core) === 'n64' && !game.demo
    ? catalog.games.filter(g => normalizePlayCore(g.core) === 'gb' && !g.demo).sort((a, b) => a.title.localeCompare(b.title))
    : []
  let transferPakId = transferCarts.some(g => g.id === getTransferPak(game.id)) ? getTransferPak(game.id) : ''
  const lanCandidate = (LAN_CORES.has(normalizePlayCore(game.core)) || linkSystem) && !game.demo
  const lanCheck = lanCandidate ? checkLanService(lanAbort.signal) : null
  let lan = false
  // Online card state: checking → ready, or the reason hosting isn't available here.
  type OnlineState = 'checking' | 'ready' | 'off' | 'needs-core' | 'needs-link'
  let onlineState: OnlineState = 'checking'
  const ONLINE_STATE_TEXT: Record<OnlineState, string> = { checking: 'Checking…', ready: 'Ready', off: 'Host app not running', 'needs-core': 'Needs setup', 'needs-link': 'Needs setup' }
  const onlineHelp = (state: OnlineState): string => ({
    checking: '',
    ready: '',
    off: 'To host, run the RetroOasis host app on this computer and open the address it shows.',
    'needs-core': 'This system needs a one-time setup on this computer first.',
    'needs-link': 'Trade & link needs a one-time setup on this computer first.',
  })[state]
  // Show the file as named on disk, not the percent-encoded URL (local:// ids mean nothing to people).
  let fileLabel = game.romFilename ?? game.file
  try { fileLabel = decodeURIComponent(fileLabel) } catch { /* keep the raw text */ }
  if (game.source === 'upload') {
    const record = await getUploadedRomRecord(game.id)
    if (!active) return
    const name = record?.filename || 'Saved on this device'
    fileLabel = name.replace(/\.[^.]+$/, '') || name
    if (record?.parts && record.parts.length > 1) {
      fileLabel = `${record.parts[0]} + ${record.parts.length - 1} more`
    }
  }

  const startPlay = async (focusId: string, lanHost: boolean | 'link' = false): Promise<void> => {
    if (busy || !active) return
    busy = true
    paint(focusId)
    const status = root.querySelector<HTMLElement>('#ro-play-status')
    if (status && !game.demo) {
      status.hidden = false
      status.textContent = lanHost === 'link' ? 'Opening Trade & link…' : 'Starting emulator…'
    }
    try {
      await launchGame(game, undefined, lanHost, transferCarts.find(g => g.id === transferPakId), biosKind)
    } catch (err) {
      if (!active) return
      busy = false
      paint(focusId)
      const el = root.querySelector<HTMLElement>('#ro-play-status')
      if (el) {
        el.hidden = false
        el.textContent = friendlyError(err, 'Couldn’t start that game. Try again.')
      }
    }
  }

  // Save data card: this game's battery save, a save file to use instead, and the save kept
  // before the last import, trade or Transfer Pak session. The player records the save's
  // path the first time the game starts.
  let saveInfo: GameSaveInfo | null = null
  const savePath = getSavePath(game.id)
  const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '')
  const showSave = (message?: string) => {
    const state = root.querySelector<HTMLElement>('#ro-save-state')
    const detail = root.querySelector<HTMLElement>('#ro-save-detail')
    if (!state || !detail) return
    // The player stores a game's untouched cartridge RAM when it closes: not a save yet.
    const blank = (bytes?: Uint8Array) => { let other = 0; for (const b of bytes ?? []) if (b !== 0 && b !== 0xff && ++other > 16) return false; return true }
    const save = saveInfo?.save && !blank(saveInfo.save.bytes) ? saveInfo.save : null
    const previous = saveInfo?.previous && !blank(saveInfo.previous.bytes) ? saveInfo.previous : null
    state.textContent = !saveInfo ? 'Checking…' : save ? 'Saved' : 'No save yet'
    root.querySelector('#ro-save-card')?.setAttribute('data-state', save ? 'ready' : 'none')
    detail.textContent = message ?? (!saveInfo ? ''
      : save ? `Last saved ${when(save.modified)} · ${formatBytes(save.bytes?.length ?? 0)}.${previous ? ` The save from before ${when(previous.modified)} is kept too.` : ''}`
        : savePath ? 'Save in the game to keep your progress here, or start from a .sav or .srm file.'
          : 'Play once to create a save, or start from a .sav or .srm file.')
    root.querySelector<HTMLElement>('#ro-save-download')!.hidden = !save
    root.querySelector<HTMLElement>('#ro-save-restore')!.hidden = !previous
  }
  const loadSave = async () => {
    saveInfo = savePath ? await readGameSave(savePath).catch(() => ({ save: null, previous: null })) : { save: null, previous: null }
    if (active) showSave()
  }
  const bindSaveCard = () => {
    if (!root.querySelector('#ro-save-card')) return
    showSave()
    if (!saveInfo) void loadSave()
    const input = root.querySelector<HTMLInputElement>('#ro-save-file')!
    root.querySelector('#ro-save-use')?.addEventListener('click', () => { input.value = ''; input.click() })
    input.addEventListener('change', async () => {
      const file = input.files?.[0]
      if (!file) return
      if (file.size === 0 || file.size > 2 * 1024 * 1024) { showSave('That doesn’t look like a save file (saves are under 2 MB).'); return }
      try { setPendingSave(game.id, file.name, new Uint8Array(await file.arrayBuffer())) }
      catch { showSave('This browser couldn’t hold that save file. Try a smaller file or another browser.'); return }
      showSave(`Starting ${game.title} with ${file.name}. Your current save is kept as the previous save.`)
      void startPlay('ro-save-use')
    })
    root.querySelector('#ro-save-download')?.addEventListener('click', () => {
      const save = saveInfo?.save
      if (!save?.bytes) return
      const url = URL.createObjectURL(new Blob([save.bytes], { type: 'application/octet-stream' }))
      const link = Object.assign(document.createElement('a'), { href: url, download: save.key.split('/').pop() || `${game.title}.srm` })
      document.body.append(link); link.click(); link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    })
    root.querySelector('#ro-save-restore')?.addEventListener('click', async () => {
      if (!savePath || !saveInfo?.previous) return
      if (!window.confirm(`Go back to the save from ${when(saveInfo.previous.modified)}? Your current save is kept, so you can switch back.`)) return
      try {
        await swapWithPreviousSave(savePath)
        await loadSave()
        showSave(`Restored the save from before. The one you replaced is now the previous save.`)
      } catch (error) { showSave(friendlyError(error, 'Couldn’t restore that save. Close other game tabs and try again.')) }
    })
  }

  // BIOS card: a system file some games can't start without (Famicom Disk System: disksys.rom).
  let biosKind = biosKindFor(game)
  if (!biosKind && normalizePlayCore(game.core) === 'nes') {
    const holdsDisk = await archiveHoldsDisk(game, async () => {
      if (game.source === 'upload') { const rec = await getUploadedRomRecord(game.id); return rec ? new Blob([rec.bytes]) : null }
      if (hasLocalHandle(game.id)) return (await getLocalRomFiles(game.id))[0] ?? null
      const res = await fetch(game.file, { cache: 'force-cache' })
      return res.ok ? await res.blob() : null
    })
    if (holdsDisk) biosKind = 'fds'
  }
  if (!active) return
  let biosPresent = biosKind ? await hasBios(biosKind) : false
  if (!active) return
  const bindBiosCard = () => {
    if (!biosKind || !root.querySelector('#ro-bios-card')) return
    const spec = biosSpec(biosKind)
    const detail = root.querySelector<HTMLElement>('#ro-bios-detail')!
    const input = root.querySelector<HTMLInputElement>('#ro-bios-file')!
    root.querySelector('#ro-bios-add')?.addEventListener('click', () => { input.value = ''; input.click() })
    input.addEventListener('change', async () => {
      const file = input.files?.[0]
      if (!file) return
      try {
        await saveBios(biosKind, file)
        biosPresent = true
        paint('ro-bios-add')
      } catch (error) { detail.textContent = friendlyError(error, `Couldn’t keep that file. Try ${spec.filename} again.`) }
    })
    root.querySelector('#ro-bios-remove')?.addEventListener('click', async () => {
      try {
        await removeBios(biosKind)
        biosPresent = false
        paint('ro-bios-add')
      } catch (error) { detail.textContent = friendlyError(error, 'Couldn’t remove that file.') }
    })
  }

  let raCard: RaCard = { state: 'checking', message: 'Checking achievements…' }
  let raListMode = 0
  let raToken = 0
  const paintRa = () => {
    const current = root.querySelector('#ro-ra-card')
    if (!current) return
    const holder = document.createElement('div')
    holder.innerHTML = achievementCardHtml(raCard, raListMode)
    const next = holder.firstElementChild
    if (!next) return
    current.replaceWith(next)
    next.querySelector('#ro-ra-retry')?.addEventListener('click', () => { void loadRa(true) })
    next.querySelector('#ro-ra-settings')?.addEventListener('click', () => { requestAchievementsSettings() })
    next.querySelector('#ro-ra-more')?.addEventListener('click', () => {
      raListMode = raListMode === 0 ? 1 : 2
      paintRa()
      root.querySelector<HTMLElement>('#ro-ra-more, #ro-ra-card .ro-online-card__actions [data-ro-focusable="true"]')?.focus()
    })
    next.querySelectorAll<HTMLImageElement>('img[data-fallback]').forEach((img) => {
      img.addEventListener('error', () => {
        const nextSrc = img.dataset.fallback
        if (!nextSrc) return
        img.removeAttribute('data-fallback')
        if (img.getAttribute('src') !== nextSrc) img.src = nextSrc
      })
    })
  }
  const loadRa = async (fresh = false) => {
    if (game.demo) return
    const token = ++raToken
    if (fresh) raListMode = 0
    raCard = { state: 'checking', message: fresh ? 'Checking again…' : 'Checking achievements…' }
    paintRa()
    try {
      const next = await loadGameAchievements(game, {
        fresh,
        signal: raAbort.signal,
        onStatus: (message) => {
          if (!active || token !== raToken) return
          raCard = { state: 'checking', message }
          paintRa()
        },
      })
      if (!active || token !== raToken) return
      raCard = next
      paintRa()
    } catch (err) {
      if (!active || token !== raToken || raAbort.signal.aborted) return
      raCard = { state: 'error', message: err instanceof Error && err.message ? err.message : 'Couldn’t load achievements.' }
      paintRa()
    }
  }

  paint = (restoreFocusId?: string) => {
    if (!active) return
    focusCleanup?.()
    focusCleanup = null
    const over = getOverride(game.id)
    const playCore = normalizePlayCore(game.core)
    const threadBadge = coreNeedsThreads(playCore)
      ? '<span class="ro-badge" title="PSP, DOS and 3DS games need a recent browser and a fast device. See Settings → Advanced → Thread support.">Demanding</span>'
      : ''
    const libraryHref = platform
      ? hrefFor(`/library/${platform.id}`)
      : hrefFor('/library')
    const showMenu = menuOpen && !editing
    root.innerHTML = `
      <section class="ro-view ro-detail${routeEnterClass()}">
        <div class="ro-detail__cover">
          ${coverMarkup(game.title, platformAccentVar(platform?.accent ?? 'sega'), cover, platform?.shortName ?? game.platform)}
        </div>
        <div class="ro-stack">
          <p class="ro-kicker">
            <a href="${hrefFor('/')}">Home</a>
            <span aria-hidden="true"> / </span>
            <a href="${hrefFor('/library')}">Library</a>
            ${
              platform
                ? `<span aria-hidden="true"> / </span><a href="${hrefFor(`/library/${platform.id}`)}">${escapeHtml(platform.shortName)}</a>`
                : ''
            }
          </p>
          <h1 class="ro-title">${escapeHtml(game.title)}</h1>
          <p class="ro-lede ro-detail__meta" title="${escapeAttr(fileLabel)} · emulator core ${escapeAttr(playCore)}">
            <strong>${escapeHtml(platform?.name ?? playCore)}</strong>${[romFileTags(game.romFilename), game.year != null ? String(game.year) : '', game.developer ?? ''].filter(Boolean).map((part) => ` · ${escapeHtml(part)}`).join('')}
          </p>
          ${
            game.demo || game.tags?.includes('disc-set') || over || threadBadge
              ? `<div class="ro-detail__badges">
            ${game.demo ? '<span class="ro-badge">Sample</span>' : ''}
            ${game.tags?.includes('disc-set') ? '<span class="ro-badge">Disc set</span>' : ''}
            ${over ? '<span class="ro-badge">Edited locally</span>' : ''}
            ${threadBadge}
          </div>`
              : ''
          }
          ${
            game.description
              ? `<p class="ro-lede">${escapeHtml(game.description)}</p>`
              : ''
          }

          ${
            game.demo
              ? `<p class="ro-muted">This is a sample entry for exploring the UI — the ROM file isn’t included. Use <a href="${hrefFor('/upload')}">Add ROM</a> or link a folder in <a href="${hrefFor('/settings')}">Settings</a> to play a real game.</p>`
              : ''
          }
          ${
            game.source === 'upload'
              ? `<p class="ro-muted">Saved on this device. Clearing this site’s browser data will remove it too.</p>`
              : ''
          }
          <p class="ro-muted" id="ro-play-status" role="status" aria-live="polite" hidden></p>
          <div class="ro-btn-row ro-detail__actions"${busy ? ' aria-busy="true"' : ''}>
            ${
              game.demo
                ? `<a class="ro-btn ro-btn--primary ro-btn--lg" href="${hrefFor('/upload')}" data-ro-focusable="true">Add ROM</a>`
                : `<button type="button" class="ro-btn ro-btn--primary ro-btn--lg" id="ro-play" data-ro-focusable="true"${busy ? ' disabled' : ''}>${busy ? 'Starting…' : 'Play'}</button>`
            }
            <button
              type="button"
              class="ro-btn ro-btn--ghost"
              id="ro-options-btn"
              data-ro-focusable="true"
              aria-expanded="${showMenu}"
              ${showMenu ? 'aria-controls="ro-options-menu"' : ''}
            >${icon('add')} Options</button>
          </div>
          ${
            showMenu
              ? `
          <div class="ro-options" id="ro-options-menu" role="group" aria-label="Game options">
            <p class="ro-options__label" aria-hidden="true">Options</p>
            <button type="button" class="ro-options__item" id="ro-menu-favorite" data-ro-focusable="true" aria-pressed="${favorited}">
              ${icon('favorite', favorited)}<span>${favorited ? 'Favorited' : 'Favorite'}</span>
            </button>
            <button type="button" class="ro-options__item" id="ro-edit" data-ro-focusable="true">
              ${icon('edit')}<span>Edit metadata</span>
            </button>
            <a class="ro-options__item" href="${hrefFor('/saves')}" data-ro-focusable="true">${icon('saves')}<span>Local saves</span></a>
            <a class="ro-options__item" href="${libraryHref}" data-ro-focusable="true">${icon('back')}<span>Back to library</span></a>
            ${
              game.demo
                ? `<button type="button" class="ro-options__item" id="ro-demo-play" data-ro-focusable="true"${busy ? ' disabled' : ''}>${icon('play')}<span>Try sample anyway</span></button>`
                : ''
            }
            ${
              game.source === 'upload'
                ? `<button type="button" class="ro-options__item ro-options__item--danger" id="ro-remove-upload" data-ro-focusable="true">${icon('remove')}<span>Remove from library</span></button>`
                : ''
            }
          </div>`
              : ''
          }
          <div class="ro-detail__panels">
          ${normalizePlayCore(game.core) === 'nds' && !game.demo ? `
          <section class="ro-online-card" aria-labelledby="ro-online-title" id="ro-online" data-state="off">
            <div class="ro-online-card__head">
              <h2 class="ro-online-card__title" id="ro-online-title">Play with a friend</h2>
              <span class="ro-online-card__state">Not available</span>
            </div>
            <p class="ro-muted ro-online-card__text">DS multiplayer uses the console’s own wireless, which the browser emulator doesn’t have, so this game plays single-player here.</p>
          </section>` : ''}
          ${lanCandidate ? `
          <section class="ro-online-card" aria-labelledby="ro-online-title" id="ro-online" data-state="${onlineState}">
            <div class="ro-online-card__head">
              <h2 class="ro-online-card__title" id="ro-online-title">${linkSystem ? 'Trade &amp; link' : 'Play with a friend'}</h2>
              <span class="ro-online-card__state" id="ro-online-state">${ONLINE_STATE_TEXT[onlineState]}</span>
            </div>
            <p class="ro-muted ro-online-card__text">${linkSystem
              ? 'Link cable for trades and battles. Your friend brings their own game and save.'
              : normalizePlayCore(game.core) === 'n64'
                ? 'Up to 4 friends join from their browser. They don’t need the game.'
                : 'A friend joins from their browser. They don’t need the game.'}</p>
            <p class="ro-muted ro-online-card__help" id="ro-online-help"${onlineHelp(onlineState) ? '' : ' hidden'}>${onlineHelp(onlineState)} <a href="${hrefFor('/settings')}">Online play setup</a></p>
            <div class="ro-btn-row ro-online-card__actions">
              <button type="button" class="ro-btn${lan ? ' ro-btn--primary' : ''}" id="ro-host-lan" data-ro-focusable="true"${busy || !lan ? ' disabled' : ''}>${linkSystem ? 'Start Trade &amp; link' : 'Host a room'}</button>
            </div>
          </section>` : ''}
          ${
            transferCarts.length || (normalizePlayCore(game.core) === 'n64' && /stadium/i.test(game.title))
              ? `<section class="ro-online-card ro-tpk-card" aria-labelledby="ro-tpk-title">
              <div class="ro-online-card__head">
                <h2 class="ro-online-card__title" id="ro-tpk-title">Transfer Pak</h2>
                <span class="ro-online-card__state">Controller 1</span>
              </div>
              ${transferCarts.length ? `<label class="ro-muted ro-transfer-pak">Game Boy cartridge
              <select class="ro-input" id="ro-transfer-pak" data-ro-focusable="true" aria-describedby="ro-transfer-pak-help">
                <option value="">None</option>
                ${transferCarts.map(g => `<option value="${escapeAttr(g.id)}"${g.id === transferPakId ? ' selected' : ''}>${escapeHtml(g.title)}</option>`).join('')}
              </select></label>` : `<p class="ro-muted">Add a Game Boy or Game Boy Color game with <a href="${hrefFor('/upload')}">Add ROM</a> to plug it in here.</p>`}
              <details class="ro-tpk-card__more">
                <summary data-ro-focusable="true">How it works</summary>
                <ul class="ro-tpk-card__facts" id="ro-transfer-pak-help">
                  <li><strong>Games</strong> Stadium: Red, Blue, Yellow. Stadium 2: those plus Gold, Silver, Crystal.</li>
                  <li><strong>Save</strong> Uses the cartridge’s RetroOasis save (Save data on its game page). Save it in a Pokémon Center first. Changes go back to it, with a backup.</li>
                  <li><strong>Not yet</strong> GB Tower (playing the Game Boy game on the TV).</li>
                </ul>
              </details>
            </section>`
              : ''
          }
          ${game.demo ? '' : `<section class="ro-online-card ro-save-card" id="ro-save-card" aria-labelledby="ro-save-title">
            <div class="ro-online-card__head">
              <h2 class="ro-online-card__title" id="ro-save-title">Save data</h2>
              <span class="ro-online-card__state" id="ro-save-state">Checking…</span>
            </div>
            <p class="ro-muted ro-online-card__text" id="ro-save-detail" role="status" aria-live="polite"></p>
            <div class="ro-btn-row ro-online-card__actions">
              <button type="button" class="ro-btn" id="ro-save-use" data-ro-focusable="true"${busy ? ' disabled' : ''}>Use a save file</button>
              <button type="button" class="ro-btn ro-btn--ghost" id="ro-save-download" data-ro-focusable="true" hidden>Download</button>
              <button type="button" class="ro-btn ro-btn--ghost" id="ro-save-restore" data-ro-focusable="true" hidden>Restore previous save</button>
            </div>
            <input type="file" id="ro-save-file" accept=".sav,.srm,.sa1,.sra,.fla,.eep,.mpk,.mcr,.mcd,.dsv,application/octet-stream" hidden />
          </section>`}
          ${biosKind ? `<section class="ro-online-card" id="ro-bios-card" aria-labelledby="ro-bios-title" data-state="${biosPresent ? 'ready' : 'none'}">
            <div class="ro-online-card__head">
              <h2 class="ro-online-card__title" id="ro-bios-title">${escapeHtml(biosSpec(biosKind).label)} BIOS</h2>
              <span class="ro-online-card__state" id="ro-bios-state">${biosPresent ? 'Added' : 'Needed'}</span>
            </div>
            <p class="ro-muted ro-online-card__text" id="ro-bios-detail" role="status" aria-live="polite">${biosPresent
              ? `${escapeHtml(biosSpec(biosKind).filename)} is kept on this device and used when you play.`
              : `Needs <b>${escapeHtml(biosSpec(biosKind).filename)}</b> (${biosSpec(biosKind).size / 1024} KB) to start. Add your copy; it stays on this device.`}</p>
            <div class="ro-btn-row ro-online-card__actions">
              <button type="button" class="ro-btn" id="ro-bios-add" data-ro-focusable="true"${busy ? ' disabled' : ''}>${biosPresent ? 'Replace file' : `Add ${escapeHtml(biosSpec(biosKind).filename)}`}</button>
              ${biosPresent ? '<button type="button" class="ro-btn ro-btn--ghost" id="ro-bios-remove" data-ro-focusable="true">Remove</button>' : ''}
            </div>
            <input type="file" id="ro-bios-file" accept=".rom,.bin" hidden />
          </section>` : ''}
          ${game.demo ? '' : '<section class="ro-online-card ro-ra-card" id="ro-ra-card" data-state="checking" aria-labelledby="ro-ra-title"></section>'}
          </div>
          ${
            editing
              ? `
            <form class="ro-stack ro-meta-form" id="ro-meta-form">
              <label class="ro-muted">Title <input class="ro-input" name="title" value="${escapeAttr(over?.title ?? game.title)}" /></label>
              <label class="ro-muted">Core
                <select class="ro-input" name="core">
                  ${coreOptionsMarkup(over?.core ?? game.core)}
                </select>
              </label>
              <label class="ro-muted">Year <input class="ro-input" name="year" value="${escapeAttr(String(over?.year ?? game.year ?? ''))}" /></label>
              <label class="ro-muted">Developer <input class="ro-input" name="developer" value="${escapeAttr(over?.developer ?? game.developer ?? '')}" /></label>
              <label class="ro-muted">Cover URL <input class="ro-input" name="cover" aria-describedby="ro-cover-help" placeholder="https://example.com/cover.png" value="${escapeAttr(over?.cover ?? game.cover ?? '')}" /></label>
              <p class="ro-muted" id="ro-cover-help">Paste a direct image URL, rather than a game page. If external art won’t load, use an image hosted with your ROM library or a matching cover in your linked folder.</p>
              ${coverResourceLinks()}
              <label class="ro-muted">Description <textarea class="ro-input" name="description" rows="3">${escapeHtml(over?.description ?? game.description ?? '')}</textarea></label>
              <div class="ro-btn-row">
                <button type="submit" class="ro-btn ro-btn--primary" data-ro-focusable="true">Save locally</button>
                <button type="button" class="ro-btn ro-btn--ghost" id="ro-cancel-edit" data-ro-focusable="true">Cancel</button>
                <button type="button" class="ro-btn ro-btn--ghost" id="ro-clear-over" data-ro-focusable="true">Clear edits</button>
                <button type="button" class="ro-btn ro-btn--ghost" id="ro-export-over" data-ro-focusable="true">Export edits</button>
              </div>
              <p class="ro-muted">Edits stay on this device. Export JSON to back them up or reuse them on another build.</p>
            </form>`
              : ''
          }
        </div>
      </section>
    `

    hydrateCovers(root)
    paintRa()

    root.querySelector('#ro-play')?.addEventListener('click', () => void startPlay('ro-play'))
    root.querySelector('#ro-host-lan')?.addEventListener('click', () => void startPlay('ro-host-lan', linkSystem ? 'link' : true))

    root.querySelector('#ro-demo-play')?.addEventListener('click', () => void startPlay('ro-demo-play'))
    bindSaveCard()
    bindBiosCard()
    root.querySelector<HTMLSelectElement>('#ro-transfer-pak')?.addEventListener('change', event => {
      transferPakId = (event.target as HTMLSelectElement).value
      setTransferPak(game.id, transferPakId)
    })

    root.querySelector('#ro-options-btn')?.addEventListener('click', () => {
      menuOpen = !menuOpen
      sfxToggle()
      paint(menuOpen ? 'ro-menu-favorite' : 'ro-options-btn')
      // On a phone the menu opens below the fold; bring it up so the tap visibly did something.
      if (menuOpen) {
        const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches
        root.querySelector('#ro-options-menu')?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' })
      }
    })

    root.querySelector('#ro-menu-favorite')?.addEventListener('click', () => {
      sfxToggle()
      favorited = toggleFavorite(game.id)
      paint('ro-menu-favorite')
    })

    root.querySelector('#ro-edit')?.addEventListener('click', () => {
      editing = true
      menuOpen = false
      paint()
    })

    root.querySelector('#ro-remove-upload')?.addEventListener('click', async () => {
      if (!window.confirm(`Remove “${game.title}” from your library on this device?`)) {
        suppressPadBackUntilRelease()
        return
      }
      suppressPadBackUntilRelease()
      try {
        await removeUploadedRom(game.id)
        if (!active) return
        forgetGameId(game.id)
        forgetRaGame(game.id)
        await reloadUploadedLibrary()
        if (!active) return
        navigate('/library')
      } catch (err) {
        if (!active) return
        const el = root.querySelector<HTMLElement>('#ro-play-status')
        if (el) {
          el.hidden = false
          el.textContent = friendlyError(err, 'Couldn’t remove that game. Try again.')
        }
      }
    })

    root.querySelector('#ro-meta-form')?.addEventListener('submit', (event) => {
      event.preventDefault()
      const form = event.target as HTMLFormElement
      const data = new FormData(form)
      try {
        setOverride(
          game.id,
          formFieldsToPatch(game, {
            title: String(data.get('title') || ''),
            core: String(data.get('core') || ''),
            year: String(data.get('year') || ''),
            developer: String(data.get('developer') || ''),
            cover: String(data.get('cover') || ''),
            description: String(data.get('description') || ''),
          }, getOverride(game.id)),
        )
        editing = false
        refreshCatalogView()
      } catch (err) {
        const el = root.querySelector<HTMLElement>('#ro-play-status')
        if (el) {
          el.hidden = false
          el.textContent = friendlyError(err, 'Couldn’t save those edits.')
        }
      }
    })

    root.querySelector('#ro-cancel-edit')?.addEventListener('click', () => {
      editing = false
      paint('ro-options-btn')
    })

    root.querySelector('#ro-clear-over')?.addEventListener('click', () => {
      clearOverride(game.id)
      refreshCatalogView()
    })

    root.querySelector('#ro-export-over')?.addEventListener('click', () => {
      const blob = new Blob([exportOverridesJson()], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'retrooasis-overrides.json'
      a.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
    })

    const focusRoot =
      root.querySelector<HTMLElement>('.ro-stack') ??
      root.querySelector<HTMLElement>('.ro-detail__actions')
    if (focusRoot) focusCleanup = bindGridFocus(focusRoot)
    const preferred = restoreFocusId
      ? root.querySelector<HTMLElement>(`#${restoreFocusId}`)
      : editing
      ? root.querySelector<HTMLElement>('#ro-meta-form input')
      : root.querySelector<HTMLElement>('#ro-play, .ro-detail__actions [data-ro-focusable="true"]')
    // Focus stays on Play for the next key or D-pad press, but touch and mouse players keep the
    // page at the top: on a phone, scrolling Play into view hid the cover art and title.
    preferred?.focus(getInputModality() === 'mouse' ? { preventScroll: true } : undefined)
  }

  document.addEventListener('keydown', onKey)
  paint()
  if (!game.demo) void loadRa()
  if (lanCheck) void lanCheck.then(result => {
    if (!active) return
    lan = result.state === 'ready' && result.info.cores.includes(normalizePlayCore(game.core))
    onlineState = lan ? 'ready' : result.state !== 'ready' ? 'off' : linkSystem ? 'needs-link' : 'needs-core'
    const card = root.querySelector<HTMLElement>('#ro-online')
    if (card) card.dataset.state = onlineState
    const stateLine = root.querySelector<HTMLElement>('#ro-online-state')
    if (stateLine) stateLine.textContent = ONLINE_STATE_TEXT[onlineState]
    const help = root.querySelector<HTMLElement>('#ro-online-help')
    if (help?.firstChild) { help.firstChild.textContent = `${onlineHelp(onlineState)} `; help.hidden = !onlineHelp(onlineState) }
    const button = root.querySelector<HTMLButtonElement>('#ro-host-lan')
    if (button) { button.disabled = busy || !lan; button.classList.toggle('ro-btn--primary', lan) }
  })
  document.title = `RetroOasis · ${game.title}`
  const crumb = document.querySelector('.ro-brand__sub')
  if (crumb) crumb.textContent = game.title
}
