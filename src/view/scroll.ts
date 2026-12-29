import {Bounce, rubberBand, rubberBandTravel} from "./rubberband"
import {computeFling, splinePosition, splineVelocity, VelocityTracker} from "./spline"
import {ios} from "./touchselect"

export interface ScrollHost {
	readonly surface: HTMLElement
	readonly dpr: number
	/// The scroll position, always within its range.
	scrollTop: number
	scrollLeft: number
	readonly maxScrollTop: number
	readonly maxScrollLeft: number
	/// How far past an edge the content is drawn (negative: before the
	/// start), on top of the scroll position.
	overscrollTop: number
	overscrollLeft: number
	/// Whether drags and flings go past the edges and spring back.
	readonly rubberBand: boolean
	readonly width: number
	readonly height: number
	/// Fling velocity and wheel multiplier (1 = Android's own feel).
	readonly scrollSpeed: number
	/// Called whenever the scroll position changed or a frame is needed.
	requestFrame(): void
	/// A tap (no drag) at client coordinates.
	onTap(x: number, y: number, event: PointerEvent): void
	/// Offered every touch first; returning true claims the gesture
	/// (e.g. a selection handle), so moves and the release go to
	/// `gestureMove`/`gestureEnd` instead of scrolling.
	claimTouch(x: number, y: number, event: PointerEvent): boolean
	/// A touch held still for the long-press delay. Returning true
	/// claims the rest of the gesture.
	onLongPress(x: number, y: number): boolean
	/// iOS: a touch held still for `HOLD_DELAY`, before the long press.
	onPressHold?(x: number, y: number): void
	/// iOS: whether a touch starting here may lift the selection, which
	/// gives it `LIFT_SLOP` before it scrolls.
	liftable?(x: number, y: number): boolean
	/// Any touch ended (`cancelled`: taken away, e.g. by a platform drag),
	/// before the rest of its handling.
	onPressEnd?(cancelled: boolean): void
	gestureMove(x: number, y: number): void
	/// `cancelled`: the gesture was taken away (pointercancel).
	gestureEnd(x: number, y: number, cancelled?: boolean): void
	/// Scrolling (drag, fling or wheel) started / settled.
	onScrollStart(): void
	onScrollEnd(): void
	/// Targets (e.g. block widget DOM) whose pointers aren't captured, so
	/// their own clicks work; dragging there still scrolls.
	foreignTarget?(target: EventTarget | null): boolean
	/// Called with the event time of input that moved the view, for
	/// input-latency accounting.
	noteInput(time: number): void
}

interface Axis {
	start: number
	distance: number
	duration: number
	/// The velocity it started with (px/s).
	velocity: number
	/// When it started (ms).
	time: number
}

function axisPos(f: Axis, t: number) {
	return f.start + f.distance * splinePosition(t / f.duration)
}

/// Velocity in px/s `t` ms into the fling (OverScroller's getCurrVelocity).
function axisVelocity(f: Axis, t: number) {
	return f.distance / f.duration * 1000 * splineVelocity(t / f.duration)
}

/// When a fling reaches `edge` (ms after it started).
function edgeTime(f: Axis, edge: number) {
	let lo = 0, hi = f.duration
	for (let i = 0; i < 20; i++) {
		let mid = (lo + hi) / 2
		if (f.distance < 0 ? axisPos(f, mid) <= edge : axisPos(f, mid) >= edge) hi = mid
		else lo = mid
	}
	return hi
}

/// A pause between wheel events that ends a wheel gesture (ms).
/// macOS momentum events follow the swipe's without one.
const WHEEL_GAP = 150
/// Wheel distance (px) after which a gesture's axis is decided, and how
/// much one axis must dominate to lock to it.
const RAIL_DECIDE = 8
const RAIL_RATIO = 2
const enum Rail { Undecided, Free, X, Y }

/// Touch slop in CSS px (ViewConfiguration's 8dp).
const TOUCH_SLOP = 8
/// Minimum and maximum fling velocity (ViewConfiguration, dp/s).
const MIN_FLING = 50
const MAX_FLING = 8000
/// Android's default long-press timeout.
export const LONG_PRESS_DELAY = 400
/// iOS lifts a platform drag between 300 and 400ms into a press, and
/// only if no text field has focus by then (`onPressHold`).
const HOLD_DELAY = 250
/// Touch slop for a press that may lift the selection on iOS. A finger
/// held on a phone drifts past 8px (seen in a device log, never in the
/// Simulator's touches), which turned the press into a scroll before
/// `HOLD_DELAY` and kept the lift from ever starting.
const LIFT_SLOP = 24
/// Repeated flicks add up, like Android's scroller flywheel and Chrome's
/// own touch scrolling (FlingBooster). A touch stops a fling at once
/// (Android's ScrollView and RecyclerView abort it on ACTION_DOWN), but
/// the fling is remembered: flicking on in its direction adds the
/// velocity it started with to the new one, as Chrome does. (Adding what
/// was left of it, like OverScroller, made repeated flicks level off
/// where a DOM editor's keep getting faster: Acode#3230.) The finger has
/// to keep pushing that way, checked every FLYWHEEL_CHECK ms of its
/// samples (AbsListView's FLYWHEEL_TIMEOUT): slower than MIN_FLING,
/// against it, or held still (the velocity of samples over 100ms apart
/// is 0) forgets the fling.
/// Without it every flick started from rest. (The fling used to keep
/// running for those 40ms, checked by a timer, but Blink holds timers
/// back for ~100ms after a touchstart, so a tap stopped it ~100ms and
/// ~400px late: Acode#3076.)
const FLYWHEEL_CHECK = 40
/// Both the fling, when the finger lands, and the new flick must be this
/// fast (CSS px/s) to add up (Chrome's kMinBoostFlingSpeed).
const MIN_BOOST = 350
/// Accumulated flings are capped at this multiple of MAX_FLING.
const MAX_BOOST = 3
/// How much one axis must dominate the start of a drag to lock it to
/// that axis (Chrome's kMinSnapRatio).
const LOCK_RATIO = 1.25

/// Owns scrolling: the editor never uses native overflow scrolling,
/// so the content is always drawn for the exact position shown and a
/// fling can't outrun rendering.
export class ScrollController {
	/// The finger down, or null. No number can stand for "none": WebKit's
	/// touch ids start anywhere in the int32 range, negative ones included.
	private pointerId: number | null = null
	private startX = 0
	private startY = 0
	private lastX = 0
	private lastY = 0
	private dragging = false
	private slop = TOUCH_SLOP
	private lockX = false
	private lockY = false
	private stoppedFling = false
	private vx = new VelocityTracker()
	private vy = new VelocityTracker()
	private flingY: Axis | null = null
	private flingX: Axis | null = null
	/// Springing back from past an edge (`ScrollHost.rubberBand`).
	private bounceY: Bounce | null = null
	private bounceX: Bounce | null = null
	/// The fling the current touch stopped, kept while the finger pushes
	/// its way, so that flicking on adds to it.
	private flywheel: {y: Axis | null, x: Axis | null} | null = null
	/// Time of the last flywheel check (or touch sample).
	private flywheelAt = 0
	/// Accumulated scroll position at the finger, unclamped, so a drag
	/// past an edge has to come back before the content moves.
	private fingerTop = 0
	private fingerLeft = 0
	/// The host claimed the current gesture.
	private claimed = false
	private longPressTimer: ReturnType<typeof setTimeout> | null = null
	private holdTimer: ReturnType<typeof setTimeout> | null = null
	private wheelTimer: ReturnType<typeof setTimeout> | null = null
	private scrolling = false

	constructor(readonly host: ScrollHost) {
		let dom = host.surface
		dom.addEventListener("pointerdown", this.onDown)
		dom.addEventListener("pointermove", this.onMove)
		dom.addEventListener("pointerup", this.onUp)
		dom.addEventListener("pointercancel", this.onCancel)
		dom.addEventListener("wheel", this.onWheel, {passive: false})
	}

	/// Moving by itself: a fling, or a bounce at an edge.
	get flinging() { return !!(this.flingX || this.flingY || this.bounceX || this.bounceY) }

	get active() { return this.dragging || this.flinging }

	/// Stop momentum. Content past an edge still has to spring back, but
	/// then stays there: a bounce thrown back into the content would go
	/// on as a fling under whatever took over (the wheel, a selection
	/// handle).
	stop(time = performance.now()) {
		let host = this.host
		this.flingX = this.flingY = null
		this.flywheel = null
		if (this.bounceY?.returns) this.bounceY = this.bounce(host.overscrollTop, 0, time, host.height)
		if (this.bounceX?.returns) this.bounceX = this.bounce(host.overscrollLeft, 0, time, host.width)
	}

	/// Checked on the finger's samples and its release (no timer: see
	/// FLYWHEEL_CHECK): forget each stopped fling axis the finger isn't
	/// pushing along.
	private checkFlywheel(time: number) {
		let w = this.flywheel
		if (!w || time - this.flywheelAt < FLYWHEEL_CHECK) return
		let keep = (f: Axis | null, v: number) =>
			f && Math.abs(v) >= MIN_FLING && Math.sign(v) == Math.sign(f.distance) ? f : null
		w.y = keep(w.y, this.vy.velocity(time))
		w.x = keep(w.x, this.vx.velocity(time))
		this.flywheelAt = time
		if (!w.x && !w.y) this.flywheel = null
	}

	/// The position was set from outside (a scrollbar, `scrollTo`):
	/// momentum mustn't carry on from where the fling was.
	cancelFling() {
		this.host.overscrollTop = this.host.overscrollLeft = 0
		if (!this.flinging) return
		this.stop()
		this.bounceX = this.bounceY = null
		if (!this.dragging) this.endScroll()
	}

	/// The content above moved by `dy` (rows re-measured): move an
	/// ongoing drag or fling along, so it continues smoothly.
	shift(dy: number) {
		if (this.flingY) this.flingY.start += dy
		this.fingerTop += dy
	}

	private startScroll() {
		if (this.scrolling) return
		this.scrolling = true
		this.host.onScrollStart()
	}

	private endScroll() {
		if (!this.scrolling) return
		this.scrolling = false
		this.host.onScrollEnd()
	}

	private clearLongPress() {
		if (this.longPressTimer != null) clearTimeout(this.longPressTimer)
		if (this.holdTimer != null) clearTimeout(this.holdTimer)
		this.longPressTimer = this.holdTimer = null
	}

	private onDown = (e: PointerEvent) => {
		if (e.pointerType == "mouse" || this.pointerId != null) return
		this.pointerId = e.pointerId
		this.startX = this.lastX = e.clientX
		this.startY = this.lastY = e.clientY
		// WebKit never lifts a platform drag (text to other apps) from a
		// pointer captured explicitly; a touch is captured implicitly by
		// its target anyway, and its events bubble here.
		if (!ios && !this.host.foreignTarget?.(e.target)) this.host.surface.setPointerCapture(e.pointerId)
		let wasFlinging = this.flinging
		let stopped = {y: this.flingY, x: this.flingX}
		this.claimed = this.host.claimTouch(e.clientX, e.clientY, e)
		// The fling stops where it was last drawn. A bounce does too,
		// held by the finger, unless that's busy with something else.
		this.stop(e.timeStamp)
		if (!this.claimed) this.bounceX = this.bounceY = null
		if (wasFlinging && !this.flinging) this.endScroll()
		if (wasFlinging && !this.claimed) {
			let fast = (f: Axis | null) => f && Math.abs(axisVelocity(f, e.timeStamp - f.time)) >= MIN_BOOST ? f : null
			this.flywheel = {y: fast(stopped.y), x: fast(stopped.x)}
			this.flywheelAt = e.timeStamp
		}
		if (this.claimed) return
		this.clearLongPress()
		this.slop = !wasFlinging && ios && this.host.liftable?.(e.clientX, e.clientY) ? LIFT_SLOP : TOUCH_SLOP
		if (!wasFlinging && ios && this.host.onPressHold) this.holdTimer = setTimeout(() => {
			this.holdTimer = null
			if (this.pointerId != null && !this.dragging) this.host.onPressHold!(this.lastX, this.lastY)
		}, HOLD_DELAY)
		if (!wasFlinging) this.longPressTimer = setTimeout(() => {
			this.longPressTimer = null
			if (this.pointerId != null && !this.dragging && this.host.onLongPress(this.lastX, this.lastY)) this.claimed = true
		}, LONG_PRESS_DELAY)
		this.dragging = false
		this.lockX = this.lockY = false
		this.stoppedFling = wasFlinging
		this.vx.reset()
		this.vy.reset()
		let host = this.host
		this.fingerTop = host.scrollTop + rubberBandTravel(host.overscrollTop, host.height)
		this.fingerLeft = host.scrollLeft + rubberBandTravel(host.overscrollLeft, host.width)
		this.track(e.clientX, e.clientY, e.timeStamp)
	}

	/// Velocity follows the finger itself (like Android's
	/// VelocityTracker), in scroll direction: not the scroll position,
	/// which a riding fling, edges and the slop move differently.
	private track(x: number, y: number, time: number) {
		this.vx.add(time, -x)
		this.vy.add(time, -y)
		this.checkFlywheel(time)
	}

	private onMove = (e: PointerEvent) => {
		if (e.pointerId != this.pointerId) return
		if (this.claimed) {
			e.preventDefault()
			this.host.noteInput(e.timeStamp)
			this.host.gestureMove(e.clientX, e.clientY)
			return
		}
		let events = e.getCoalescedEvents?.() ?? []
		if (!events.length) events = [e]
		for (let ev of events) this.moveTo(ev.clientX, ev.clientY, ev.timeStamp)
		if (this.dragging) {
			e.preventDefault()
			this.host.noteInput(e.timeStamp)
			this.host.requestFrame()
		}
	}

	private moveTo(x: number, y: number, time: number) {
		this.track(x, y, time)
		if (!this.dragging) {
			let dx = x - this.startX, dy = y - this.startY
			if (Math.hypot(dx, dy) < this.slop) return
			this.dragging = true
			this.clearLongPress()
			this.startScroll()
			// Lock to the dominant axis unless the gesture is clearly
			// diagonal, also when only the other one scrolls: a sideways
			// swipe over wrapped lines isn't a vertical scroll.
			if (Math.abs(dy) > Math.abs(dx) * LOCK_RATIO) this.lockY = true
			else if (Math.abs(dx) > Math.abs(dy) * LOCK_RATIO) this.lockX = true
			// Start moving from the slop boundary so there is no jump, and
			// the rest of a fast flick's first sample isn't lost.
			let slop = this.slop / Math.hypot(dx, dy)
			this.lastX = this.startX + dx * slop
			this.lastY = this.startY + dy * slop
		}
		let dx = x - this.lastX, dy = y - this.lastY
		this.lastX = x
		this.lastY = y
		if (!this.lockX) {
			this.fingerTop -= dy
			let host = this.host, max = host.maxScrollTop
			host.scrollTop = this.fingerTop
			host.overscrollTop = this.pastEdge(this.fingerTop, max, host.height)
		}
		if (!this.lockY) {
			this.fingerLeft -= dx
			let host = this.host, max = host.maxScrollLeft
			host.scrollLeft = this.fingerLeft
			host.overscrollLeft = this.pastEdge(this.fingerLeft, max, host.width)
		}
	}

	/// How far past the edges a finger at `pos` pulls the content. Like
	/// a DOM scroller, only along an axis that scrolls.
	private pastEdge(pos: number, max: number, size: number) {
		if (max <= 0 || !this.host.rubberBand) return 0
		return rubberBand(pos < 0 ? pos : Math.max(0, pos - max), size)
	}

	/// Let go of content held past an edge without throwing it.
	private release(time: number) {
		if (this.host.overscrollTop || this.host.overscrollLeft) this.fling(0, 0, time)
	}

	private onUp = (e: PointerEvent) => {
		if (e.pointerId != this.pointerId) return
		this.pointerId = null
		this.clearLongPress()
		this.host.onPressEnd?.(false)
		if (this.claimed) {
			this.claimed = false
			this.host.gestureEnd(e.clientX, e.clientY)
			return
		}
		if (!this.dragging) {
			// A tap that stopped a fling only stops it.
			this.flywheel = null
			this.release(e.timeStamp)
			if (!this.stoppedFling) this.host.onTap(e.clientX, e.clientY, e)
			return
		}
		this.dragging = false
		let now = e.timeStamp
		// The drag follows the finger 1:1; speed settings scale the fling.
		let speed = this.host.scrollSpeed
		let clamp = (v: number, max: number) => Math.max(-max, Math.min(max, v))
		let vy = this.lockX ? 0 : clamp(this.vy.velocity(now) * speed, MAX_FLING * speed)
		let vx = this.lockY ? 0 : clamp(this.vx.velocity(now) * speed, MAX_FLING * speed)
		// Flicking on in the direction of the fling the touch stopped adds
		// that fling's starting velocity to the new one.
		this.checkFlywheel(now)
		let w = this.flywheel
		if (w) {
			let boost = (f: Axis | null, v: number) => {
				if (!f || Math.abs(v) < MIN_BOOST || Math.sign(f.velocity) != Math.sign(v)) return v
				return clamp(v + f.velocity, MAX_FLING * MAX_BOOST * speed)
			}
			vy = boost(w.y, vy)
			vx = boost(w.x, vx)
		}
		this.stop()
		this.fling(vx, vy, now)
		if (!this.flinging) this.endScroll()
	}

	private onCancel = (e: PointerEvent) => {
		if (e.pointerId != this.pointerId) return
		this.pointerId = null
		this.clearLongPress()
		this.host.onPressEnd?.(true)
		if (this.claimed) {
			this.claimed = false
			this.host.gestureEnd(this.lastX, this.lastY, true)
		}
		this.dragging = false
		this.stop()
		if (!this.flinging) this.release(e.timeStamp)
		if (!this.flinging) this.endScroll()
	}

	/// Start a fling with a velocity in CSS px/s. Content past an edge
	/// springs back instead, starting with that velocity.
	fling(vx: number, vy: number, now = performance.now()) {
		let host = this.host
		this.bounceY = host.overscrollTop ? this.bounce(host.overscrollTop, vy, now, host.height) : null
		this.bounceX = host.overscrollLeft ? this.bounce(host.overscrollLeft, vx, now, host.width) : null
		this.flingY = this.bounceY ? null : this.axis(vy, host.scrollTop, now)
		this.flingX = this.bounceX ? null : this.axis(vx, host.scrollLeft, now)
		if (this.flinging) {
			this.startScroll()
			host.requestFrame()
		}
	}

	private axis(v: number, start: number, time: number): Axis | null {
		if (Math.abs(v) < MIN_FLING) return null
		let f = computeFling(v, this.host.dpr)
		return f.duration > 0 ? {start, distance: f.distance, duration: f.duration, velocity: v, time} : null
	}

	/// Flicks that added up can be faster than any single one: they
	/// don't throw the content further past an edge.
	private bounce(offset: number, v: number, time: number, size: number) {
		return new Bounce(offset, Math.max(-MAX_FLING, Math.min(MAX_FLING, v)), time, size)
	}

	/// Advance momentum to the frame time. Returns true while animating.
	step(now: number) {
		if (!this.flinging) return false
		let host = this.host
		// Bounces first: one thrown back into the content goes on as a
		// fling, and a fling reaching an edge starts one, in this frame.
		if (this.bounceY) {
			let back = this.bounceY.returns
			if (back && now >= back.time) {
				this.bounceY = null
				host.overscrollTop = 0
				this.flingY = this.axis(back.velocity, host.scrollTop, back.time)
			}
		}
		if (this.bounceX) {
			let back = this.bounceX.returns
			if (back && now >= back.time) {
				this.bounceX = null
				host.overscrollLeft = 0
				this.flingX = this.axis(back.velocity, host.scrollLeft, back.time)
			}
		}
		if (this.flingY) {
			let f = this.flingY, max = host.maxScrollTop, top = axisPos(f, now - f.time)
			host.scrollTop = top
			// Only the edge it moves toward ends it: a fling starting at the
			// top is at 0 on its first frame.
			let edge = f.distance < 0 ? top <= 0 : top >= max
			if (edge && max > 0 && host.rubberBand) this.bounceY = this.hitEdge(f, f.distance < 0 ? 0 : max, host.height)
			if (edge || now - f.time >= f.duration) this.flingY = null
		}
		if (this.flingX) {
			let f = this.flingX, max = host.maxScrollLeft, left = axisPos(f, now - f.time)
			host.scrollLeft = left
			let edge = f.distance < 0 ? left <= 0 : left >= max
			if (edge && max > 0 && host.rubberBand) this.bounceX = this.hitEdge(f, f.distance < 0 ? 0 : max, host.width)
			if (edge || now - f.time >= f.duration) this.flingX = null
		}
		if (this.bounceY) {
			let done = this.bounceY.done(now)
			host.overscrollTop = done ? 0 : this.bounceY.at(now)
			if (done) this.bounceY = null
		}
		if (this.bounceX) {
			let done = this.bounceX.done(now)
			host.overscrollLeft = done ? 0 : this.bounceX.at(now)
			if (done) this.bounceX = null
		}
		if (!this.flinging) this.endScroll()
		return this.flinging
	}

	/// The bounce of a fling reaching `edge`: from when it got there (not
	/// from the frame that noticed), with the velocity it had.
	private hitEdge(f: Axis, edge: number, size: number) {
		let t = edgeTime(f, edge)
		return this.bounce(0, axisVelocity(f, t), f.time + t, size)
	}

	/// The current wheel gesture (events less than WHEEL_GAP apart,
	/// momentum included). Like a browser latching a wheel gesture to one
	/// scroller, the first event decides whether the whole gesture is the
	/// view's: one that can't move it (at an edge, or nothing to scroll)
	/// goes to the page, so two-finger swipes navigate back/forward and
	/// the page scrolls, as over a DOM editor. `rail` locks a gesture to
	/// one axis once its start clearly goes that way, like Chrome
	/// (MouseWheelRailsFilterMac) and AppKit do for trackpads, whose
	/// vertical swipes carry some horizontal motion.
	private wheel: {own: boolean, rail: Rail, ax: number, ay: number} | null = null

	private onWheel = (e: WheelEvent) => {
		// Pinch zoom (ctrlKey on trackpads) is the browser's.
		if (e.ctrlKey) return
		let unit = (e.deltaMode == 1 ? 20 : e.deltaMode == 2 ? this.host.surface.clientHeight : 1) * this.host.scrollSpeed
		let dx = e.deltaX * unit, dy = e.deltaY * unit
		if (e.shiftKey && !dx) {
			dx = dy
			dy = 0
		}
		let g = this.wheel
		if (!g) g = this.wheel = {own: this.canScroll(dx, dy), rail: Rail.Undecided, ax: 0, ay: 0}
		if (this.wheelTimer != null) clearTimeout(this.wheelTimer)
		this.wheelTimer = setTimeout(this.endWheel, WHEEL_GAP)
		if (!g.own) return
		e.preventDefault()
		this.stop(e.timeStamp)
		if (g.rail == Rail.Undecided) {
			g.ax += Math.abs(dx)
			g.ay += Math.abs(dy)
			if (g.ax + g.ay >= RAIL_DECIDE)
				g.rail = g.ay > RAIL_RATIO * g.ax ? Rail.Y : g.ax > RAIL_RATIO * g.ay ? Rail.X : Rail.Free
		}
		// Undecided: follow the dominant axis so far, so the first events
		// don't drift either.
		let rail = g.rail == Rail.Undecided ? (g.ay >= g.ax ? Rail.Y : Rail.X) : g.rail
		if (rail == Rail.Y) dx = 0
		else if (rail == Rail.X) dy = 0
		this.startScroll()
		this.host.scrollTop += dy
		this.host.scrollLeft += dx
		this.host.noteInput(e.timeStamp)
		this.host.requestFrame()
	}

	private canScroll(dx: number, dy: number) {
		let h = this.host
		return dy < 0 && h.scrollTop > 0 || dy > 0 && h.scrollTop < h.maxScrollTop ||
			dx < 0 && h.scrollLeft > 0 || dx > 0 && h.scrollLeft < h.maxScrollLeft
	}

	private endWheel = () => {
		this.wheelTimer = null
		this.wheel = null
		this.endScroll()
	}

	destroy() {
		this.clearLongPress()
		this.flywheel = null
		if (this.wheelTimer != null) clearTimeout(this.wheelTimer)
		let dom = this.host.surface
		dom.removeEventListener("pointerdown", this.onDown)
		dom.removeEventListener("pointermove", this.onMove)
		dom.removeEventListener("pointerup", this.onUp)
		dom.removeEventListener("pointercancel", this.onCancel)
		dom.removeEventListener("wheel", this.onWheel)
	}
}
