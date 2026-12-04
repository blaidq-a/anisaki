// TV remote: the arrow keys move between buttons, cards and fields by where they sit on the screen (the
// nearest one in that direction), OK presses, Back goes back (handled in api.ts). The focused element
// scrolls into view and gets a clear frame (mobile.css, html.tv).
const FOCUSABLE = 'button:not(:disabled), a[href], input:not([type=hidden]):not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])'

function visible(el: HTMLElement) {
  const r = el.getBoundingClientRect()
  if (r.width < 4 || r.height < 4) return false
  const s = getComputedStyle(el)
  return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05
}

/** The open dialog / menu / panel keeps the focus inside it (the last opened one when there are several). */
const LAYERS = '.rewatch-ask, .tvpick, .exitask, .whopick, .ctxmenu, .pmenu-pop, .modal-back, .dialog, .sheet, .notif-pop, .dl-pop:popover-open'
function scope(): ParentNode {
  for (const sel of LAYERS.split(', ')) {
    const el = document.querySelector<HTMLElement>(sel)
    if (el && visible(el)) return el
  }
  return document
}

/** Things the remote skips: the header's logo and arrows (the remote has Back), drag arrows on rows, the
 *  search text box itself (its button opens it: moving over it no longer pops up the keyboard), the banner's tags. */
const skip = (el: HTMLElement) =>
  !!el.closest('.hero3 .pills, .navarrows') || el.matches('.dragarrow, .logo') || (el.matches('#search') && document.activeElement !== el)
const candidates = () => [...scope().querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => visible(el) && !skip(el))

function move(dir: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight', from?: HTMLElement) {
  const cur = from ?? (document.activeElement as HTMLElement | null)
  // the banner's genre / format tags are left out: Down from the top goes straight to Play
  // The TV's rail takes part only for Left (into it) and for its own keys: a page's Up / Down / Right never land there
  const rail0 = document.querySelector<HTMLElement>('.tvrail')
  const from0 = from ?? (document.activeElement as HTMLElement | null)
  const railKeys = dir === 'ArrowLeft' || (!!rail0 && !!from0 && rail0.contains(from0))
  const all = candidates().filter(el => !rail0 || railKeys || !rail0.contains(el))
  if (!all.length) return
  // a menu / dialog just opened: start inside it
  if (scope() !== document && (!cur || !(scope() as HTMLElement).contains(cur))) return void focus(all[0])
  // the TV's icon rail (components/tv/TvRail.tsx) is a column of its own: Up / Down move in it, Right comes back
  // to the page, and Left from the page's first column (nothing else on that row) enters it
  const rail = document.querySelector<HTMLElement>('.tvrail')
  if (rail && cur && rail.contains(cur)) {
    if (dir === 'ArrowUp' || dir === 'ArrowDown') {
      const to = pick(all.filter(el => rail.contains(el)), cur, dir)
      if (to) focus(to)
    } else if (dir === 'ArrowRight') backToPage(cur)
    return
  }
  if (scope() === document && rail && cur && cur !== document.body && all.includes(cur) && dir === 'ArrowLeft' && !pick(all.filter(el => !rail.contains(el)), cur, dir)) return void focusRail(cur)
  // focus dropped but the element is still there (the WebView took the focus back for a moment): go on from it
  if ((!cur || cur === document.body) && lastEl?.isConnected && all.includes(lastEl)) return void move.call(null, dir, lastEl)
  // focus lost (the element under it went away): carry on from where it was
  if (!cur || cur === document.body || !all.includes(cur)) {
    if (!last) return void focus(all[0])
    const lx = last.left + last.width / 2, ly = last.top + last.height / 2
    const near = (el: HTMLElement) => { const b = el.getBoundingClientRect(); return Math.hypot(b.left + b.width / 2 - lx, b.top + b.height / 2 - ly) }
    return void focus(all.reduce((p, el) => (near(el) < near(p) ? el : p)))
  }
  // Keşfet's genre button (open): Down enters its grid at the first chip (not the one beside it)
  if (dir === 'ArrowDown' && cur.matches('.fsel-btn[aria-expanded="true"]')) {
    const first = all.find(el => el.closest('.genregrid'))
    if (first) return void focus(first)
  }
  // Up / Down stay in the column they are in (settings list | settings, Keşfet's filters | results, the
  // anime page's side | main), and only cross to the next column when there is nothing more above / below
  if (dir === 'ArrowUp' || dir === 'ArrowDown') {
    const col = cur.closest(COLUMNS)
    if (col) {
      const inCol = pick(all.filter(el => el !== cur && col.contains(el)), cur, dir)
      if (inCol) return void focus(inCol)
    }
  }
  // Between the header and the page: Up from the page stays in the page while there is anything above (the
  // part scrolled away under the header included), and only then goes to the header; Down from the header
  // goes to the top of the page, not to whatever happens to sit below it on screen.
  const content = document.querySelector('.content')
  if (content && scope() === document) {
    const inPage = content.contains(cur)
    if (!inPage && dir === 'ArrowDown') {
      const top = all.filter(el => content.contains(el)).sort((x, y) => (x.compareDocumentPosition(y) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      const ct = content.getBoundingClientRect().top
      // the first item of the page that is not scrolled away, else the very first
      const first = top.find(el => el.getBoundingClientRect().bottom > ct + 4) ?? top[0]
      if (first) return void focus(first)
    }
    if (inPage && dir === 'ArrowUp') {
      const a0 = cur.getBoundingClientRect()
      const above = all.filter(el => content.contains(el) && el !== cur && el.getBoundingClientRect().bottom <= a0.top + 4)
      // on the TV nothing is above the page's top (the rail is a column of its own): the focus stays
      if (!above.length) return void (!rail && focus(nearestIn(all.filter(el => !content.contains(el)), a0) ?? cur))
      return void focus(pick(above, cur, dir) ?? cur)
    }
  }
  const best = pick(all, cur, dir)
  if (best) return void focus(best)
  // Left / Right found nothing in line (Keşfet: the search box's clear button sits above the first row of
  // results): the nearest item of the next column on that side, by height
  if ((dir === 'ArrowLeft' || dir === 'ArrowRight') && cur.closest(COLUMNS)) {
    const a = cur.getBoundingClientRect()
    const ay = a.top + a.height / 2
    const side = all.filter(el => {
      const b = el.getBoundingClientRect()
      return el !== cur && (dir === 'ArrowRight' ? b.left >= a.right - 2 : b.right <= a.left + 2)
    })
    const near = side.reduce<HTMLElement | null>((p, el) => {
      const d = (x: HTMLElement) => { const b = x.getBoundingClientRect(); return Math.abs(b.top + b.height / 2 - ay) + Math.abs((dir === 'ArrowRight' ? b.left - a.right : a.left - b.right)) * 0.3 }
      return !p || d(el) < d(p) ? el : p
    }, null)
    if (near) focus(near)
  }
}

/** The page item the focus came from when it went into the TV's rail (Right brings it back). */
let railFrom: HTMLElement | null = null

/** The rail item at the height of `from` (or the current page's item when there is no origin). */
function focusRail(from: HTMLElement | null) {
  const rail = document.querySelector<HTMLElement>('.tvrail')
  if (!rail) return
  const items = [...rail.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible)
  if (!items.length) return
  if (from && !rail.contains(from)) railFrom = from
  const mid = (el: HTMLElement) => { const b = el.getBoundingClientRect(); return b.top + b.height / 2 }
  const to = from
    ? items.reduce((p, el) => (Math.abs(mid(el) - mid(from)) < Math.abs(mid(p) - mid(from)) ? el : p))
    : items.find(el => el.getAttribute('aria-current') === 'page') ?? items[0]
  focus(to)
}

/** Right out of the rail: back to the page item it was entered from, else the nearest one at that height. */
function backToPage(from: HTMLElement) {
  const rail = document.querySelector<HTMLElement>('.tvrail')
  if (!rail) return
  const page = candidates().filter(el => !rail.contains(el))
  const to = railFrom && railFrom.isConnected && visible(railFrom) && page.includes(railFrom) ? railFrom : nearestY(page, from)
  if (to) focus(to)
}

/** The element of the list nearest to the height of `from` (on screen). */
function nearestY(list: HTMLElement[], from: HTMLElement) {
  const r = from.getBoundingClientRect()
  const y = r.top + r.height / 2
  let best: HTMLElement | null = null
  let bd = Infinity
  for (const el of list) {
    const b = el.getBoundingClientRect()
    const d = Math.abs(b.top + b.height / 2 - y)
    if (d < bd) (bd = d), (best = el)
  }
  return best
}

/** Into the page after a rail item opened it (its main button, else its first control). */
function enterPage(tries = 0) {
  // the focus already went on (the search box Ara opens, a menu): leave it there
  const a = document.activeElement as HTMLElement | null
  if (a && a !== document.body && !a.closest('.tvrail')) return
  const page = document.querySelector<HTMLElement>('.content')
  if (!page) return
  // the page's first controls fade in: looked at again for a moment
  const el = page.querySelector<HTMLElement>('[data-tv-start], .pill-play') ?? [...page.querySelectorAll<HTMLElement>(FOCUSABLE)].find(visible)
  if (el) return focus(el)
  if (tries < 12) setTimeout(() => enterPage(tries + 1), 150)
}

/** Side-by-side columns of a page. */
const COLUMNS = '.settings-nav, .settings-main, .filters, .discover > :not(.filters), .d2-side, .d2-main, .tvrail'

function nearestIn(list: HTMLElement[], r: DOMRect) {
  const x = r.left + r.width / 2
  let best: HTMLElement | null = null
  let bd = Infinity
  for (const el of list) {
    const b = el.getBoundingClientRect()
    const d = Math.abs(b.left + b.width / 2 - x)
    if (d < bd) (bd = d), (best = el)
  }
  return best
}

/** The nearest element in that direction (Android's FocusFinder rule). */
function pick(all: HTMLElement[], cur: HTMLElement, dir: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight') {
  const a = cur.getBoundingClientRect()
  const ax = a.left + a.width / 2, ay = a.top + a.height / 2
  let best: HTMLElement | null = null
  let bestScore = Infinity
  for (const el of all) {
    if (el === cur) continue
    const b = el.getBoundingClientRect()
    const bx = b.left + b.width / 2, by = b.top + b.height / 2
    // Android's own rule (FocusFinder): distance along the arrow counts 13× more than off to the side;
    // off to the side is measured between the edges, so a wide item right below counts as straight below
    let main: number, side: number
    if (dir === 'ArrowRight') (main = b.left - a.right), (side = Math.max(0, b.top - a.bottom, a.top - b.bottom) + Math.abs(by - ay) * 0.1)
    else if (dir === 'ArrowLeft') (main = a.left - b.right), (side = Math.max(0, b.top - a.bottom, a.top - b.bottom) + Math.abs(by - ay) * 0.1)
    else if (dir === 'ArrowDown') (main = b.top - a.bottom), (side = Math.max(0, b.left - a.right, a.left - b.right) + Math.abs(bx - ax) * 0.1)
    else (main = a.top - b.bottom), (side = Math.max(0, b.left - a.right, a.left - b.right) + Math.abs(bx - ax) * 0.1)
    if (main < -4) continue
    // left / right stay in the same row (else the end of the header jumped to a row of cards far below)
    if ((dir === 'ArrowLeft' || dir === 'ArrowRight') && (b.bottom <= a.top + 2 || b.top >= a.bottom - 2)) continue
    const score = 13 * Math.max(0, main) ** 2 + side ** 2
    if (score < bestScore) (bestScore = score), (best = el)
  }
  return best
}

/** Where the focus last was (on screen), for when the element under it goes away. */
let last: DOMRect | null = null
let lastEl: HTMLElement | null = null
let lostAt = 0
/** What the remote last moved to (Android's own focus moves don't count): the place to go back to. */
let chosen: HTMLElement | null = null
/** The list (select) whose picker is open: Back puts the focus back on it. */
let pickerFrom: HTMLElement | null = null

/** The page is drawn at a zoom on a TV (mobile.css): screen distances are that much smaller than CSS ones. */
const zoom = () => parseFloat(getComputedStyle(document.documentElement).zoom) || 1

function scroller(el: HTMLElement, axis: 'x' | 'y'): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const s = getComputedStyle(p)
    const o = axis === 'y' ? s.overflowY : s.overflowX
    if (/(auto|scroll)/.test(o) && (axis === 'y' ? p.scrollHeight > p.clientHeight + 2 : p.scrollWidth > p.clientWidth + 2)) return p
  }
  return null
}

/**
 * Focus, and bring it into view like a TV app: the row it is in moves to the middle of the screen (what is
 * above and below stays in sight); anything near the top of the page scrolls the page back to the very top
 * (the banner, the header); in a sideways row the cards slide along.
 */
let lastMove = 0

function focus(el: HTMLElement) {
  // held / fast presses scroll at once: a new smooth scroll on every press stuttered and crawled
  const now = performance.now()
  const behavior: ScrollBehavior = now - lastMove < 280 ? 'auto' : 'smooth'
  lastMove = now
  lastEl = chosen = el
  // A text box reached with the arrows is only passed over: read-only until OK, or the TV's keyboard
  // jumped up on every box the focus crossed (Keşfet's search). OK makes it editable (tvKey).
  if (isText(el) && !el.readOnly) (el.readOnly = true), el.setAttribute('data-tv-ro', '')
  el.focus({ preventScroll: true })
  const z = zoom()
  const r = el.getBoundingClientRect()
  const hs = scroller(el, 'x')
  if (hs) {
    const sr = hs.getBoundingClientRect()
    const pad = 48 * z
    if (r.left < sr.left + pad) hs.scrollBy({ left: (r.left - sr.left - pad) / z, behavior })
    else if (r.right > sr.right - pad) hs.scrollBy({ left: (r.right - sr.right + pad) / z, behavior })
  }
  const vs = scroller(el, 'y')
  // something that stays put while the page scrolls (Keşfet's filters, the settings list): the page stays too
  let fixedPart = false
  for (let p: HTMLElement | null = el; p && p !== vs; p = p.parentElement) if (/sticky|fixed/.test(getComputedStyle(p).position)) fixedPart = true
  if (vs && !fixedPart) {
    const sr = vs.getBoundingClientRect()
    const y = (r.top - sr.top) / z + vs.scrollTop // where it is on the page, in the page's own units
    const h = r.height / z
    const top = y < vs.clientHeight * 0.55 ? 0 : y + h / 2 - vs.clientHeight * 0.5
    if (Math.abs(top - vs.scrollTop) > 4) vs.scrollTo({ top, behavior })
  }
}

const isText = (t: Element | null): t is HTMLInputElement | HTMLTextAreaElement =>
  !!t && (t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'submit'].includes((t as HTMLInputElement).type)))

/** Set a form value the way typing would (React only notices values set through the element's own setter). */
function setValue(el: HTMLInputElement | HTMLSelectElement, v: string, ev: 'input' | 'change') {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, v)
  el.dispatchEvent(new Event(ev, { bubbles: true }))
}

/**
 * One remote key. On a TV the app's Android side sends every arrow and OK here (MainActivity: inside a text
 * box the WebView kept them, and the first press of all got lost); a keyboard on other devices comes through
 * the keydown listener below. Answers true when the key was used.
 */
function tvKey(key: string): boolean {
  const t = document.activeElement as HTMLElement | null
  // the profile picker with the focus lost: OK picks the profile the remote is on (the last used one)
  // (also when the focus is outside the picker: the ring tile, else the last used one)
  if (key === 'Enter' && document.querySelector('.whopick') && !(t && t !== document.body && t.closest('.whopick'))) {
    const p = document.querySelector<HTMLElement>('.whopick .tv-focus') ?? document.querySelector<HTMLElement>('.whopick [data-last]') ?? document.querySelector<HTMLElement>('.whopick .whopick-p')
    if (p) return focus(p), p.click(), true
  }
  if (key.startsWith('Arrow')) {
    // sliders: left / right change the value
    if (t instanceof HTMLInputElement && t.type === 'range' && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      const step = Number(t.step) || 1
      const v = Math.min(Number(t.max || 100), Math.max(Number(t.min || 0), Number(t.value) + (key === 'ArrowRight' ? step : -step)))
      setValue(t, String(v), 'input')
      return true
    }
    move(key as any)
    return true
  }
  if (key === 'ContextMenu') {
    // OK held: the menu a right click opens on a computer (add to list, hide…)
    if (!t || t === document.body) return false
    const r = t.getBoundingClientRect()
    t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
    return true
  }
  if (key === 'Enter') {
    if (!t || t === document.body) return false
    // lists open a picker with every choice (they used to step to the next choice on each press)
    if (t instanceof HTMLSelectElement) return void openPicker(t), true
    // the search button: open the box and the TV's keyboard
    if (t.matches('.searchbox')) {
      const input = t.querySelector<HTMLInputElement>('#search')
      if (input) (input.focus(), (window as any).AnisakiTV?.keyboard?.())
      return true
    }
    if (isText(t)) {
      if (t.hasAttribute('data-tv-ro')) {
        t.readOnly = false
        t.removeAttribute('data-tv-ro')
        ;(window as any).AnisakiTV?.typing?.(true)
        ;(window as any).AnisakiTV?.keyboard?.()
        return true
      }
      return false // the Android side brings up the keyboard
    }
    t.click()
    // a rail item that opens a page: the focus goes into the page (the bell and the profile open their own menus)
    if (t.closest('.tvrail') && !t.closest('.tvrail-bell, .tvrail-profile')) setTimeout(() => enterPage(), 300)
    return true
  }
  return false
}

/** A list's choices as big buttons (TV): pick one with OK, Back closes. */
function openPicker(sel: HTMLSelectElement) {
  document.querySelector('.tvpick')?.remove()
  pickerFrom = sel
  const box = document.createElement('div')
  box.className = 'tvpick'
  const label = sel.closest('label')?.firstChild?.textContent?.trim() || sel.getAttribute('aria-label') || ''
  box.innerHTML = `<div class="tvpick-panel" role="listbox"><h3></h3><div class="tvpick-list"></div></div>`
  box.querySelector('h3')!.textContent = label
  const list = box.querySelector('.tvpick-list')!
  let current: HTMLElement | null = null
  for (const o of [...sel.options]) {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = o.textContent
    if (o.selected) (b.setAttribute('aria-selected', 'true'), (current = b))
    b.onclick = () => {
      setValue(sel, o.value, 'change')
      box.remove()
      focus(sel)
    }
    list.appendChild(b)
  }
  box.onclick = e => e.target === box && (box.remove(), focus(sel))
  document.body.appendChild(box)
  focus(current ?? (list.firstElementChild as HTMLElement))
}

/** Closes the topmost picker / menu / dialog; false when nothing was open. */
export function closeLayer(): boolean {
  const rewatch = document.querySelector<HTMLButtonElement>('.rewatch-ask [data-a=no]')
  if (rewatch) return rewatch.click(), true
  const pick = document.querySelector<HTMLElement>('.tvpick, .exitask')
  if (pick) {
    // a list's picker goes back to its list; the exit question to whatever had the focus
    const back = pick.classList.contains('exitask') ? chosen : pickerFrom ?? chosen
    pickerFrom = null
    pick.remove()
    if (back?.isConnected) focus(back)
    return true
  }
  if (document.querySelector('.pmenu-pop')) return document.querySelector<HTMLElement>('.pmenu-btn')?.click(), true
  // Keşfet's genre grid: closes, and the focus goes back to its "Tüm türler" button
  const genres = document.querySelector('.genregrid')
  const genreBtn = document.querySelector<HTMLElement>('.fsel-btn[aria-expanded="true"]')
  if (genres && genreBtn) return genreBtn.click(), focus(genreBtn), true
  // the notifications popup: its bell closes it and keeps the focus
  const bell = document.querySelector<HTMLElement>('.notif-wrap .iconbtn.bell')
  if (document.querySelector('.notif-pop') && bell) return bell.click(), focus(bell), true
  const layer = scope()
  if (layer instanceof HTMLElement && layer.matches('.dl-pop')) {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    return true
  }
  if (document.querySelector('.ctxmenu, .modal-back, .dialog, .sheet, .shist, .notif-pop')) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.activeElement instanceof HTMLElement && document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    return true
  }
  // TV: Back from the page goes to the icon rail first; Back on the rail goes on (home, exit question) as before
  const a = document.activeElement as HTMLElement | null
  if (document.querySelector('.tvrail') && a && a !== document.body && a.closest('.content')) return focusRail(a), true
  return false
}

export function askRewatch(): Promise<boolean> {
  return new Promise(resolve => {
    const back = document.activeElement
    const box = document.createElement('div')
    box.className = 'rewatch-ask tvpick'
    box.innerHTML = `<div class="tvpick-panel" role="alertdialog" aria-modal="true" aria-labelledby="rewatch-question">
      <h3 id="rewatch-question">Bu animeyi yeniden mi izliyorsun?</h3>
      <div class="exitask-row"><button type="button" data-a="no">Hayır</button><button type="button" data-a="yes">Evet</button></div>
    </div>`
    const finish = (accepted: boolean) => {
      box.remove()
      if (back instanceof HTMLElement && back.isConnected) focus(back)
      resolve(accepted)
    }
    const no = box.querySelector<HTMLButtonElement>('[data-a=no]')!
    no.onclick = () => finish(false)
    box.querySelector<HTMLButtonElement>('[data-a=yes]')!.onclick = () => finish(true)
    box.onclick = e => { if (e.target === box) finish(false) }
    box.onkeydown = e => { if (e.key === 'Escape') finish(false) }
    document.body.appendChild(box)
    focus(no)
  })
}

/** "Uygulamadan çıkılsın mı?" (Back on the home page) */
export function askExit(exit: () => void) {
  if (document.querySelector('.exitask')) return
  const box = document.createElement('div')
  box.className = 'exitask tvpick'
  box.innerHTML = `<div class="tvpick-panel"><h3>Uygulamadan çıkılsın mı?</h3><div class="exitask-row"><button type="button" data-a="no">Vazgeç</button><button type="button" data-a="yes">Çık</button></div></div>`
  box.querySelector<HTMLElement>('[data-a=no]')!.onclick = () => closeLayer()
  box.querySelector<HTMLElement>('[data-a=yes]')!.onclick = () => exit()
  box.onclick = e => e.target === box && closeLayer()
  document.body.appendChild(box)
  const no = box.querySelector<HTMLElement>('[data-a=no]')!
  if (isTvMode) focus(no)
}
let isTvMode = false

export function startTvNavigation() {
  isTvMode = true
  // the search box is a button on a TV (OK opens it): it can have the focus without its text box
  const markSearch = () => document.querySelector('.searchbox')?.setAttribute('tabindex', '0')
  markSearch()
  new MutationObserver(markSearch).observe(document.body, { childList: true, subtree: true })
  ;(window as any).__tvKey = tvKey
  ;(window as any).__tvRefocus = () => {
    const el = chosen
    if (el?.isConnected && visible(el) && document.activeElement !== el) (el.focus({ preventScroll: true }), (lastEl = el))
  }
  // tell the Android side when a text box has the focus (its left / right move the cursor there)
  const bridge = () => (window as any).AnisakiTV as { typing(b: boolean): void } | undefined
  const editing = (t: Element | null) => isText(t) && !t.readOnly
  document.addEventListener('focusin', e => bridge()?.typing(editing(e.target as Element)))
  // cold start: the WebView gets the window focus a moment late, so the profile picker's tile is put back in
  // focus each time the window (or the page) comes back
  const profileTile = () => {
    if (!document.querySelector('.whopick')) return
    const tile = document.querySelector<HTMLElement>('.whopick [data-last]') ?? document.querySelector<HTMLElement>('.whopick .whopick-p')
    if (tile) focus(tile)
  }
  window.addEventListener('focus', profileTile)
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && profileTile())
  document.addEventListener('focusout', e => {
    // left again: read-only for the next pass
    const t = e.target as Element
    if (isText(t) && !t.readOnly && t.closest('.content, .topbar')) (t.readOnly = true), t.setAttribute('data-tv-ro', '')
    setTimeout(() => bridge()?.typing(editing(document.activeElement)), 0)
  })
  document.addEventListener(
    'keydown',
    e => {
      const t = e.target as HTMLElement
      // inside a text box left / right move the cursor; up / down leave it
      if (isText(t) && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ')) return
      if (e.key.startsWith('Arrow') || e.key === 'Enter') {
        if (tvKey(e.key)) e.preventDefault()
      }
    },
    true
  )
  document.addEventListener('focusin', e => { if (e.target instanceof HTMLElement && e.target !== document.body) lastEl = e.target })
  // where the focus was, measured when it is needed (the page may have scrolled since)
  document.addEventListener('focusout', e => { if (e.target instanceof HTMLElement && e.target.isConnected) last = e.target.getBoundingClientRect() })
  // Focus lost (back from the player, another page opened, the focused button went away): after a moment
  // it goes to the page's main button, else to whatever is nearest to where it was. Never left nowhere.
  setInterval(() => {
    if (!document.hasFocus()) return
    // "Kim izliyor?": the remote stays on a profile tile (the last one used first)
    const who = document.querySelector<HTMLElement>('.whopick')
    if (who) {
      if (!who.contains(document.activeElement)) {
        const tile = who.querySelector<HTMLElement>('[data-last]') ?? who.querySelector<HTMLElement>('.whopick-p')
        if (tile) focus(tile)
      }
      return
    }
    const a = document.activeElement
    // a menu / dialog opened (profile menu, long-press menu…): the remote goes into it
    const layer = scope()
    if (layer !== document && !(layer as HTMLElement).contains(a)) {
      const first = candidates()[0]
      if (first) return focus(first)
    }
    if (a && a !== document.body && a.isConnected) return void (lostAt = 0)
    if (!lostAt) lostAt = Date.now()
    // back from the player on the same page: where it was
    if (lastEl?.isConnected && visible(lastEl) && scope().contains(lastEl)) return focus(lastEl)
    const main = document.querySelector<HTMLElement>('.content [data-tv-start], .content .pill-play, .content .btn.primary')
    if (main && visible(main)) return focus(main)
    // a page still loading gets a few seconds to show its main button
    if (Date.now() - lostAt < 3500) return
    const all = [...document.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible)
    if (!all.length) return
    if (!last) return focus(all[0])
    const lx = last.left + last.width / 2, ly = last.top + last.height / 2
    const d = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return Math.hypot(r.left + r.width / 2 - lx, r.top + r.height / 2 - ly) }
    focus(all.reduce((p, el) => (d(el) < d(p) ? el : p)))
  }, 700)
  // something to start from: Play on the banner once the page has it (the shows load after the app)
  let tries = 0
  const start = setInterval(() => {
    // the profile picker puts the focus on a profile itself; after it, Play gets it
    if (document.querySelector('.whopick')) return
    if (document.activeElement && document.activeElement !== document.body) return clearInterval(start)
    const first = document.querySelector<HTMLElement>('.pill-play') ?? (++tries > 20 ? document.querySelector<HTMLElement>('.content button, .topnav button, button') : null)
    if (first) (focus(first), clearInterval(start))
  }, 500)
}
