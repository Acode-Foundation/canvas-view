import {describe, expect, test} from "bun:test"
import {Bounce, rubberBand, rubberBandTravel} from "../src/view/rubberband"

describe("rubber band", () => {
	test("resists more the further it's pulled, and never passes the view's size", () => {
		expect(rubberBand(0, 500)).toBe(0)
		expect(rubberBand(10, 500)).toBeCloseTo(5.4, 1)
		expect(rubberBand(200, 500) - rubberBand(100, 500)).toBeLessThan(rubberBand(100, 500))
		expect(rubberBand(1e6, 500)).toBeLessThan(500)
		expect(rubberBand(-200, 500)).toBe(-rubberBand(200, 500))
	})

	test("matches iOS: 265px past the edge of a 500px scroller", () => {
		expect(rubberBand(265, 500)).toBeCloseTo(113, 0)
	})

	test("travel is the inverse", () => {
		for (let x of [-300, -20, 0, 5, 150, 900]) expect(rubberBandTravel(rubberBand(x, 700), 700)).toBeCloseTo(x, 6)
	})
})

describe("bounce", () => {
	// Peaks of flings recorded in Safari on iOS 26: velocity at the edge → px.
	test("a fling into an edge overshoots like iOS and comes back", () => {
		for (let [v, peak, tolerance] of [[1240, 47, 6], [3500, 124, 8], [5800, 197, 8]]) {
			let b = new Bounce(0, v, 1000, 500), max = 0
			for (let t = 1000; t < 2500; t++) max = Math.max(max, b.at(t))
			expect(Math.abs(max - peak)).toBeLessThan(tolerance)
			expect(b.done(1000)).toBe(false)
			expect(b.done(1100)).toBe(false)
			expect(b.done(2500)).toBe(true)
			expect(b.returns).toBe(null)
		}
	})

	// The recording: 116px held, let go. The ~20ms from the touch to the
	// first frame are only known to a few ms, hence the tolerance.
	test("let go of at rest, it settles without crossing the edge", () => {
		let b = new Bounce(-116, 0, 0, 500)
		expect(b.returns).toBe(null)
		for (let [t, y] of [[31, -101], [99, -57], [182, -27], [300, -9]]) expect(Math.abs(b.at(t - 20) - y)).toBeLessThan(5)
		for (let t = 0, prev = -116; t < 1500; t += 5) {
			expect(b.at(t)).toBeGreaterThanOrEqual(prev)
			expect(b.at(t)).toBeLessThanOrEqual(0)
			prev = b.at(t)
		}
	})

	test("never goes further than half the view, or than it was pulled", () => {
		for (let size of [60, 100, 412, 800]) for (let v of [0, 500, 4000, 8000]) for (let pulled of [0, 0.2, 0.45, 0.7, 0.95]) for (let dir of [-1, 1]) {
			let from = pulled * size * dir, b = new Bounce(from, v * dir, 0, size), max = 0
			for (let t = 0; t < 1500; t += 2) {
				expect(b.at(t) * dir).toBeGreaterThanOrEqual(0)
				max = Math.max(max, b.at(t) * dir)
			}
			expect(max).toBeLessThanOrEqual(Math.max(size / 2, Math.abs(from)) + 1e-6)
			// So a finger catching it anywhere continues from there.
			expect(rubberBand(rubberBandTravel(max, size), size)).toBeCloseTo(max, 6)
		}
	})

	test("thrown back, it reaches the edge moving into the content", () => {
		let back = new Bounce(-79, 750, 0, 500).returns!
		expect(back.time).toBeGreaterThan(80)
		expect(back.time).toBeLessThan(200)
		expect(back.velocity).toBeGreaterThan(50)
		expect(back.velocity).toBeLessThan(750)
	})
})
