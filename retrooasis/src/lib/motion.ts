/** Route entrance is armed once per navigation, then consumed by the view that stays on screen. */

let routeEnterArmed = false
let consumedAt = 0

function reducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function armRouteEnter(): void {
  routeEnterArmed = !reducedMotion()
  consumedAt = 0
}

export function disarmRouteEnter(): void {
  // Catalog extras replace the first paint almost immediately. That replacement
  // is the page the user actually sees, so it should still play the entrance.
  if (consumedAt && performance.now() - consumedAt < 500 && !reducedMotion()) {
    routeEnterArmed = true
    consumedAt = 0
    return
  }
  routeEnterArmed = false
  consumedAt = 0
}

/** True only for the first settled view of a fresh visit. Later redraws of that page get false. */
export function consumeRouteEnter(): boolean {
  const armed = routeEnterArmed
  routeEnterArmed = false
  if (armed) consumedAt = performance.now()
  return armed
}

export function routeEnterClass(): string {
  return consumeRouteEnter() ? ' ro-view--enter' : ''
}

export function smoothScroll(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
}
