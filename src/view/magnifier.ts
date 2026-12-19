import {roundRectPath} from "../core/atlas"

/// Options for the touch selection magnifier.
export interface MagnifierConfig {
	/// Magnification. Default 1.25 (Android's, sora-editor's and UIKit's).
	zoom?: number
	/// Size in CSS px. Defaults to sora-editor's actual size: 70 tall,
	/// and 250 device pixels per whole device pixel ratio wide (its
	/// formula truncates the density: ~190 at DPR 2.625, 250 at 2 or
	/// 3), at most 3/5 of the view. With the "ios" style, UIKit's on
	/// iOS 26: 115 by 85.
	width?: number
	height?: number
}

/// Text larger than this (CSS px) is readable under the finger: no
/// magnifier, like sora-editor's 28sp limit.
const MAX_FONT_SIZE = 28
/// The center of UIKit's loupe sits this far above the row's (CSS px),
/// whatever the row's height.
const IOS_RISE = 75

/// A loupe over the text a finger is selecting, like Android's text
/// magnifier: the handle (or the long-pressed selection end) hides the
/// text it's on. It's a small 2D canvas over the editor that copies the
/// region around the dragged point out of the GPU canvas, scaled, right
/// after each frame is drawn (a WebGL or WebGPU canvas can be read in
/// the task that drew it). It costs nothing unless a finger drags.
export class Magnifier {
	readonly dom: HTMLCanvasElement
	private cx: CanvasRenderingContext2D | null = null
	private shown = false
	private size = {w: 0, h: 0, dpr: 0}
	private left = NaN
	private top = NaN
	/// The "ios" loupe's glass, drawn over the copied text.
	private glass: HTMLCanvasElement | null = null
	private glassDark = false
	private fade: Animation | null = null
	private grow: Animation | null = null

	constructor(parent: HTMLElement, private config: MagnifierConfig = {}, private style: "android" | "ios" = "android") {
		let dom = this.dom = document.createElement("canvas")
		dom.className = "cm-canvasMagnifier"
		dom.setAttribute("aria-hidden", "true")
		Object.assign(dom.style, {
			position: "absolute", left: "0", top: "0", display: "none", pointerEvents: "none", zIndex: "5",
			willChange: "transform",
			...style == "ios"
				// UIKit's loupe, a glass capsule (its shadow is set with the glass).
				? {borderRadius: "999px"}
				// sora-editor's: 8dp corners, 4dp elevation.
				: {borderRadius: "8px", boxShadow: "0 2px 6px rgba(0,0,0,0.4)"}
		} satisfies Partial<CSSStyleDeclaration>)
		parent.appendChild(dom)
	}

	/// Show the magnifier centered on point `x, y` (CSS px in the view),
	/// copying from `source`, the canvas just drawn (with the "ios"
	/// style, `y` is the middle of the dragged row). `view` is the view's
	/// size and line height. `background` is an opaque CSS color painted
	/// under the copy: a see-through canvas (a picture behind the
	/// editor) has translucent pixels, which an opaque 2D canvas would
	/// otherwise blend onto black and then onto its own previous frame,
	/// smearing the moving text.
	show(source: HTMLCanvasElement, x: number, y: number, view: {width: number, height: number, lineHeight: number, fontSize: number, dark: boolean},
		background: string | null = null) {
		if (view.fontSize > MAX_FONT_SIZE || !view.width || !source.width) {
			this.hide()
			return
		}
		let ios = this.style == "ios"
		let zoom = this.config.zoom ?? 1.25, lh = view.lineHeight
		let dpr = window.devicePixelRatio || 1, size = this.size
		let w = Math.round(Math.min(this.config.width ?? Math.min(ios ? 115 : Math.max(1, Math.floor(dpr)) * 250 / dpr, view.width * 0.6), view.width))
		let h = Math.round(this.config.height ?? (ios ? 85 : 70))
		if (w != size.w || h != size.h || dpr != size.dpr) {
			size.w = w; size.h = h; size.dpr = dpr
			this.dom.width = Math.round(w * dpr)
			this.dom.height = Math.round(h * dpr)
			this.dom.style.width = w + "px"
			this.dom.style.height = h + "px"
			this.cx = this.glass = null
		}
		let cx = this.cx ??= this.dom.getContext("2d", {alpha: false})
		if (!cx) return
		// The source region, kept inside the canvas (at the view's edges
		// the content stops following the finger, as on Android).
		let scale = source.width / view.width
		let sw = w / zoom, sh = h / zoom
		let sx = Math.max(0, Math.min(view.width - sw, x - sw / 2)), sy = Math.max(0, Math.min(view.height - sh, y - sh / 2))
		if (background) {
			cx.fillStyle = background
			cx.fillRect(0, 0, this.dom.width, this.dom.height)
		}
		cx.imageSmoothingEnabled = true
		cx.drawImage(source, sx * scale, sy * scale, sw * scale, sh * scale, 0, 0, this.dom.width, this.dom.height)
		if (ios) {
			if (!this.glass || this.glassDark != view.dark) this.glass = this.drawGlass(view.dark)
			cx.drawImage(this.glass, 0, 0)
		}
		// A row above the point, clear of the finger (sora-editor's).
		let left = Math.max(0, Math.min(view.width - w, x - w / 2)), top = Math.max(0, ios ? y - IOS_RISE - h / 2 : y - lh - h)
		if (left != this.left || top != this.top) {
			this.left = left
			this.top = top
			this.dom.style.transform = `translate(${left}px, ${top}px)`
		}
		if (!this.shown) {
			this.shown = true
			this.dom.style.display = "block"
			if (ios) this.animate(true)
		}
	}

	/// The glass over the text: shading from the edges, a bright rim and
	/// the shadow below, with values sampled from iOS 26's loupe (its
	/// edge refraction is left out). Drawn once per size and theme.
	private drawGlass(dark: boolean) {
		let el = document.createElement("canvas"), cx = el.getContext("2d")!
		let w = el.width = this.dom.width, h = el.height = this.dom.height, dpr = this.size.dpr, r = Math.min(w, h) / 2
		this.glassDark = dark
		this.dom.style.boxShadow = `0 6px 16px rgba(0,0,0,${dark ? 0.3 : 0.18})`
		let capsule = (inset: number) => roundRectPath(cx, inset, inset, w - inset * 2, h - inset * 2, r - inset)
		cx.fillStyle = `rgba(0,0,0,${dark ? 0.07 : 0.035})`
		cx.fillRect(0, 0, w, h)
		if (dark) {
			let up = cx.createLinearGradient(0, h, 0, h - 26 * dpr)
			up.addColorStop(0, "rgba(255,255,255,0.08)")
			up.addColorStop(1, "rgba(255,255,255,0)")
			cx.fillStyle = up
			cx.fillRect(0, 0, w, h)
		} else {
			// The shadow a frame around the capsule casts into it. The frame
			// itself is off the canvas: its edge would show as an outline.
			cx.save()
			cx.translate(-w * 4, 0)
			cx.shadowOffsetX = w * 4
			cx.shadowColor = "rgba(0,0,0,0.13)"
			cx.shadowBlur = 14 * dpr
			cx.fillStyle = "#000"
			cx.beginPath()
			cx.rect(-w, -h, w * 3, h * 3)
			capsule(0)
			cx.fill("evenodd")
			cx.restore()
		}
		// Light catches the rim at the top left and bottom right.
		let line = Math.max(1, Math.round(dpr * 0.6)), rim = cx.createLinearGradient(r * 0.4, 0, w - r * 0.4, h)
		rim.addColorStop(0, "rgba(255,255,255,0.6)")
		rim.addColorStop(0.5, "rgba(255,255,255,0.22)")
		rim.addColorStop(1, "rgba(255,255,255,0.7)")
		cx.strokeStyle = rim
		cx.lineWidth = line
		cx.beginPath()
		capsule(line / 2)
		cx.stroke()
		return el
	}

	/// UIKit's loupe grows out of the text and shrinks back into it. The
	/// animation is added to the transform that positions the loupe; a
	/// browser that can't add animations (Safari before 16) does without.
	private animate(show: boolean) {
		this.fade?.cancel()
		this.grow?.cancel()
		this.fade = this.grow = null
		if (typeof KeyframeEffect == "undefined" || !("composite" in KeyframeEffect.prototype) ||
			matchMedia("(prefers-reduced-motion: reduce)").matches) return false
		let timing = {duration: show ? 180 : 130, easing: show ? "cubic-bezier(0.2, 0.9, 0.3, 1)" : "ease-in", fill: show ? "none" : "forwards"} as const
		let frames = (small: Keyframe, full: Keyframe) => show ? [small, full] : [full, small]
		this.grow = this.dom.animate(frames({transform: "translateY(45%) scale(0.45, 0.6)"}, {transform: "translateY(0) scale(1, 1)"}), {...timing, composite: "add"})
		this.fade = this.dom.animate(frames({opacity: 0}, {opacity: 1}), timing)
		return true
	}

	hide() {
		if (!this.shown) return
		this.shown = false
		if (this.style == "ios" && this.animate(false)) {
			let fade = this.fade!
			fade.onfinish = () => { if (this.fade == fade) this.dom.style.display = "none" }
		} else {
			this.dom.style.display = "none"
		}
	}

	get visible() { return this.shown }

	destroy() { this.dom.remove() }
}
