// The physics of UIKit's scroll view past its edges: how far content
// follows a finger there, and how it springs back.
//
// The constants were fitted to an `overflow: auto` element in Safari on
// iOS 26 (Simulator): recorded drags, releases and flings into an edge
// are reproduced to about 1px (rms).

/// How much of a drag past an edge moves the content, at the edge.
const RESISTANCE = 0.55
/// The spring's angular frequency (1/s). It's critically damped: it
/// never swings through the edge by itself.
const OMEGA = 10.9
/// Releasing past an edge pulls the content back at once, by this many
/// px/s per px past it, on top of the finger's velocity.
const RELEASE_PULL = 9
/// The furthest a bounce throws the content, as a share of the view's
/// size. Only small views (or very fast flings) get there. Without it
/// a fling overshot by more than a small view's whole size, where no
/// drag can hold it (`rubberBand` never passes the size): caught
/// there, the text snapped back and then stuck.
const MAX_BOUNCE = 0.5
/// Closer to the edge than this (CSS px) is at rest.
const AT_REST = 0.15

/// How far past the edge content is drawn when the finger went `travel`
/// px past it, in a view of `size` px (both signed the same way).
export function rubberBand(travel: number, size: number) {
	let x = Math.abs(travel) * RESISTANCE
	return Math.sign(travel) * x * size / (x + size)
}

/// The inverse of `rubberBand`: where a finger catching content
/// `offset` px past the edge is on its way.
export function rubberBandTravel(offset: number, size: number) {
	let x = Math.min(Math.abs(offset), size * 0.99)
	return Math.sign(offset) * x * size / ((size - x) * RESISTANCE)
}

/// Content springing back to an edge. Its distance past it is a function
/// of time, like a fling's position, so slow frames don't change it.
export class Bounce {
	private slope: number

	/// `offset` is the distance past the edge at `time` (ms): 0 for a
	/// fling arriving there. `velocity` is the content's (px/s), or the
	/// finger's when it let go past the edge. `size` is the view's.
	constructor(readonly offset: number, velocity: number, readonly time: number, size: number) {
		let slope = velocity + (OMEGA - RELEASE_PULL) * offset
		// `at` never exceeds |offset| + |slope| / (OMEGA * e). A finger
		// may have pulled further than the limit already: from there it
		// only comes back.
		let out = Math.sign(offset || slope)
		let max = Math.max(0, size * MAX_BOUNCE - Math.abs(offset)) * OMEGA * Math.E
		this.slope = slope * out > max ? max * out : slope
	}

	/// Distance past the edge at `now`.
	at(now: number) {
		let t = Math.max(0, now - this.time) / 1000
		return (this.offset + this.slope * t) * Math.exp(-OMEGA * t)
	}

	/// When content thrown back from past the edge reaches it, and how
	/// fast: it goes on scrolling from there. Null when it only settles.
	get returns(): {time: number, velocity: number} | null {
		if (!this.offset || this.slope * this.offset >= 0) return null
		let t = -this.offset / this.slope
		return {time: this.time + t * 1000, velocity: this.slope * Math.exp(-OMEGA * t)}
	}

	/// Whether it has come to rest (not while still on its way out).
	done(now: number) {
		return (now - this.time) / 1000 * OMEGA > 2 && Math.abs(this.at(now)) < AT_REST
	}
}
