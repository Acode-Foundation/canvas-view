import {expect, test} from "bun:test"
import {ScrollController, type ScrollHost} from "../src/view/scroll"

// Touches with exact timestamps on a bare scroll host, so velocities
// don't depend on how fast the machine delivers events.
function scroller(options: {maxScrollLeft?: number, scrollSpeed?: number} = {}) {
	let listeners: Record<string, (e: unknown) => void> = {}
	let nothing = () => {}
	let top = 100000, left = 500, maxLeft = options.maxScrollLeft ?? 1000
	left = Math.min(left, maxLeft)
	let host = {
		surface: {
			addEventListener: (type: string, f: (e: unknown) => void) => { listeners[type] = f },
			removeEventListener: nothing, setPointerCapture: nothing
		},
		dpr: 2, width: 400, height: 800, maxScrollTop: 1e6, maxScrollLeft: maxLeft, rubberBand: false,
		scrollSpeed: options.scrollSpeed ?? 1, overscrollTop: 0, overscrollLeft: 0,
		get scrollTop() { return top },
		set scrollTop(v) { top = Math.max(0, Math.min(1e6, v)) },
		get scrollLeft() { return left },
		set scrollLeft(v) { left = Math.max(0, Math.min(maxLeft, v)) },
		requestFrame: nothing, onTap: nothing, claimTouch: () => false, onLongPress: () => false,
		gestureMove: nothing, gestureEnd: nothing, onScrollStart: nothing, onScrollEnd: nothing, noteInput: nothing
	}
	let flings: {vx: number, vy: number}[] = []
	let ctl = new ScrollController(host as unknown as ScrollHost), fling = ctl.fling
	ctl.fling = (vx, vy, now) => {
		flings.push({vx, vy})
		fling.call(ctl, vx, vy, now)
	}
	let now = 1000, x = 0, y = 0
	let send = (type: string) => listeners["pointer" + type]({
		type: "pointer" + type, pointerId: 1, pointerType: "touch", clientX: x, clientY: y, timeStamp: now, target: null, preventDefault: nothing
	})
	let t = {
		host, flings,
		/// Let `ms` pass, in 60Hz frames.
		wait(ms: number) {
			for (let end = now + ms; now < end;) ctl.step(now = Math.min(end, now + 1000 / 60))
		},
		down() {
			x = 200
			y = 600
			send("down")
		},
		/// Move by (dx, dy) at `speed` px/s, sampled every 8ms.
		move(dx: number, dy: number, speed: number) {
			let steps = Math.round(Math.hypot(dx, dy) / speed * 1000 / 8), x0 = x, y0 = y
			for (let i = 1; i <= steps; i++) {
				now += 8
				x = x0 + dx * i / steps
				y = y0 + dy * i / steps
				send("move")
			}
		},
		up() { send("up") },
		/// Returns the velocity the flick was released with, scrolling down.
		flick(dy = -200, speed = 2500) {
			t.down()
			t.move(0, dy, speed)
			t.up()
			return flings[flings.length - 1].vy
		}
	}
	return t
}

test("repeated flicks add up in full, like Chrome's", () => {
	for (let pause of [100, 300]) {
		let t = scroller(), speeds: number[] = []
		for (let i = 0; i < 6; i++) {
			speeds.push(t.flick())
			t.wait(pause)
		}
		speeds.forEach((v, i) => expect(v).toBeCloseTo(2500 * (i + 1), 0))
	}
})

test("flicks add up to at most three times the fastest fling, scaled by the scroll speed", () => {
	for (let scrollSpeed of [1, 0.5]) {
		let t = scroller({scrollSpeed}), v = 0
		for (let i = 0; i < 6; i++) {
			v = t.flick(-300, 6000)
			t.wait(100)
		}
		expect(v).toBeCloseTo(24000 * scrollSpeed, 0)
	}
})

test("a flick the other way, after a pause on the text, or on a fling almost over starts fresh", () => {
	let t = scroller()
	t.flick()
	t.wait(100)
	expect(t.flick(200)).toBeCloseTo(-2500, 0)

	t = scroller()
	t.flick()
	t.wait(100)
	t.down()
	t.wait(120)
	t.move(0, -200, 2500)
	t.up()
	expect(t.flings[1].vy).toBeCloseTo(2500, 0)

	t = scroller()
	t.flick()
	t.wait(900)
	expect(t.flick()).toBeCloseTo(2500, 0)
})

test("a drag loses only the touch slop, however fast it starts", () => {
	for (let speed of [500, 2500, 5000]) {
		let t = scroller(), top = t.host.scrollTop
		t.down()
		t.move(0, -200, speed)
		expect(t.host.scrollTop - top).toBeCloseTo(192, 6)
	}
})

test("drags lock to an axis like Chrome's, and move freely only near the diagonal", () => {
	let drag = (degrees: number, maxScrollLeft?: number) => {
		let t = scroller({maxScrollLeft}), top = t.host.scrollTop, left = t.host.scrollLeft
		let angle = degrees * Math.PI / 180
		t.down()
		t.move(-200 * Math.sin(angle), -200 * Math.cos(angle), 2500)
		t.up()
		t.wait(50)
		return {down: t.host.scrollTop > top, right: t.host.scrollLeft > left}
	}
	for (let a of [0, 20, 35]) expect(drag(a)).toEqual({down: true, right: false})
	for (let a of [42, 48]) expect(drag(a)).toEqual({down: true, right: true})
	for (let a of [55, 70, 90]) expect(drag(a)).toEqual({down: false, right: true})
	// Nothing to scroll sideways (wrapped lines): a sideways swipe isn't a
	// vertical scroll.
	for (let a of [0, 35, 45]) expect(drag(a, 0)).toEqual({down: true, right: false})
	for (let a of [55, 70, 90]) expect(drag(a, 0)).toEqual({down: false, right: false})
})
