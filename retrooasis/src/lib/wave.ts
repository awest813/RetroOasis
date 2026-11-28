/** Animated XMB-style wave background (canvas). */

type Cleanup = () => void

let waveActive = true
let wakeWave: (() => void) | null = null

/** Pause drawing when the XMB shell is not showing. */
export function setWaveActive(on: boolean): void {
  waveActive = on
  if (on) wakeWave?.()
}

type Point = { x: number; y: number }
type Band = { amp: number; len: number; speed: number; y: number; alpha: number }

export function mountWave(canvas: HTMLCanvasElement): Cleanup {
  const ctx = canvas.getContext('2d')
  if (!ctx) return () => undefined

  let raf = 0
  let running = true
  let width = 0
  let height = 0
  let dpr = 1
  let wasActive = true
  let lastDraw = 0
  let accent = '#2ee6d6'
  let gradientKey = ''
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const points: Point[] = []
  let fills: CanvasGradient[] = []
  let glow: CanvasGradient | null = null

  const readAccent = () => {
    const next = getComputedStyle(document.documentElement).getPropertyValue('--ro-accent').trim() || '#2ee6d6'
    if (next === accent) return
    accent = next
    gradientKey = ''
  }

  const resize = () => {
    // A soft background doesn't need a full retina bitmap. Cap the buffer so the fill stays cheap.
    dpr = Math.min(window.devicePixelRatio || 1, 1.25)
    width = canvas.clientWidth
    height = canvas.clientHeight
    canvas.width = Math.max(1, Math.floor(width * dpr))
    canvas.height = Math.max(1, Math.floor(height * dpr))
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    gradientKey = ''
    if (reduced && waveActive && !document.hidden && !raf) raf = requestAnimationFrame(draw)
  }

  const bandsFor = (): Band[] => [
    { amp: 16, len: 0.0075, speed: 0.42, y: height * 0.4, alpha: 0.14 },
    { amp: 26, len: 0.006, speed: 0.3, y: height * 0.48, alpha: 0.2 },
    { amp: 34, len: 0.0048, speed: 0.22, y: height * 0.56, alpha: 0.17 },
    { amp: 20, len: 0.0085, speed: 0.36, y: height * 0.64, alpha: 0.11 },
    { amp: 14, len: 0.01, speed: 0.5, y: height * 0.72, alpha: 0.08 },
  ]

  const ensureGradients = (bands: Band[]) => {
    const key = `${accent}|${width}|${height}`
    if (key === gradientKey && glow) return
    gradientKey = key
    fills = bands.map((band) => {
      const fill = ctx.createLinearGradient(0, band.y - band.amp, 0, band.y + 70)
      fill.addColorStop(0, accent)
      fill.addColorStop(0.45, accent)
      fill.addColorStop(1, 'transparent')
      return fill
    })
    const next = ctx.createRadialGradient(
      width * 0.35,
      height * 0.55,
      20,
      width * 0.45,
      height * 0.58,
      width * 0.55,
    )
    next.addColorStop(0, accent)
    next.addColorStop(1, 'transparent')
    glow = next
  }

  const drawRibbon = (
    t: number,
    band: Band,
    fill: CanvasGradient,
    count: number,
    step: number,
  ) => {
    for (let i = 0; i < count; i++) {
      const x = i * step
      const y =
        band.y +
        Math.sin(x * band.len + t * band.speed) * band.amp +
        Math.sin(x * band.len * 0.42 - t * band.speed * 0.65) * (band.amp * 0.4) +
        Math.sin(x * band.len * 1.7 + t * band.speed * 0.25) * (band.amp * 0.12)
      const point = points[i]
      point.x = x
      point.y = y
    }

    ctx.beginPath()
    ctx.moveTo(points[0].x, points[0].y)
    for (let i = 1; i < count; i++) ctx.lineTo(points[i].x, points[i].y)
    for (let i = count - 1; i >= 0; i--) ctx.lineTo(points[i].x, points[i].y + 48)
    ctx.closePath()
    ctx.globalAlpha = band.alpha * 0.22
    ctx.fillStyle = fill
    ctx.fill()

    ctx.beginPath()
    ctx.moveTo(points[0].x, points[0].y)
    for (let i = 1; i < count; i++) ctx.lineTo(points[i].x, points[i].y)
    ctx.strokeStyle = accent
    ctx.globalAlpha = band.alpha
    ctx.lineWidth = 1.6
    ctx.stroke()
  }

  const draw = (t: number) => {
    if (!running) return
    if (!waveActive || document.hidden) {
      if (wasActive) {
        ctx.clearRect(0, 0, width, height)
        wasActive = false
      }
      raf = 0
      return
    }
    wasActive = true
    if (!reduced) raf = requestAnimationFrame(draw)
    else raf = 0
    // The ribbons move slowly. Drawing every other frame is the same motion at half the cost.
    if (!reduced && t - lastDraw < 32) return
    lastDraw = t
    if (!width || !height) return

    const time = reduced ? 0 : t * 0.001
    ctx.clearRect(0, 0, width, height)

    const bands = bandsFor()
    ensureGradients(bands)
    // About 180 samples across the screen. The waves are hundreds of pixels long, so this stays smooth.
    const step = Math.max(8, Math.round(width / 180))
    const count = Math.floor(width / step) + 1
    while (points.length < count) points.push({ x: 0, y: 0 })
    for (let i = 0; i < bands.length; i++) drawRibbon(time, bands[i], fills[i], count, step)

    if (glow) {
      ctx.globalAlpha = 0.05
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, width, height)
    }
    ctx.globalAlpha = 1
  }

  wakeWave = () => {
    if (!running || raf || document.hidden) return
    raf = requestAnimationFrame(draw)
  }

  const onVisibility = () => {
    if (!document.hidden) wakeWave?.()
  }

  resize()
  readAccent()
  raf = requestAnimationFrame(draw)
  window.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('resize', resize)
  document.addEventListener('visibilitychange', onVisibility)
  const accentObserver = new MutationObserver(readAccent)
  accentObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-accent'] })
  const ro =
    typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => resize()) : null
  ro?.observe(canvas)

  return () => {
    running = false
    wakeWave = null
    cancelAnimationFrame(raf)
    window.removeEventListener('resize', resize)
    window.visualViewport?.removeEventListener('resize', resize)
    document.removeEventListener('visibilitychange', onVisibility)
    accentObserver.disconnect()
    ro?.disconnect()
  }
}
