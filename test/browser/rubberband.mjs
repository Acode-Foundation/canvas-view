// Browser tests for iOS's rubber band (`rubberBand`): drags past the
// edges, bounces after releases and flings, and what they leave alone.
// Forced on, since the browser here isn't iOS's.
//
//   node test/browser/rubberband.mjs [--backend=webgl2|webgpu] [--stall=100]
//
// `--stall` makes every frame take that long (ms). What has to happen
// during a bounce (a few tens of ms) is tested with the scroller's clock
// controlled, so that slow frames can't miss it.

import {launch, parseArgs, phonePage, serveDemo, sleep} from "../../bench/harness.mjs"

const args = parseArgs()
const backend = args.backend ?? "webgl2"
const server = await serveDemo()
const browser = await launch(args)

let failures = 0, passes = 0
function check(name, ok, detail = "") {
	if (ok) passes++
	else failures++
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : "  " + detail}`)
}

async function open(query) {
	const page = await phonePage(browser)
	page.on("pageerror", e => check("no page errors", false, String(e)))
	await page.goto(`${server.url}/index.html?backend=${backend}&bare=1&${query}`)
	await page.waitForFunction("window.ready === true")
	await sleep(200)
	const cdp = await page.createCDPSession()
	// While `clock` is set, momentum stands still at that time, whatever
	// frames are drawn, and only `tick` moves it on.
	await page.evaluate(() => {
		let s = view.scroller, step = s.step
		window.clock = null
		s.step = now => step.call(s, clock ?? now)
		window.freeze = () => { clock = performance.now() }
		window.tick = ms => {
			clock += ms
			s.step(clock)
			return view.scrollDOM.scrollTop
		}
		// To the end, in 60Hz frames; the positions on the way.
		window.finish = () => {
			let path = []
			while (view.scrolling && path.length < 600) path.push(tick(1000 / 60))
			clock = null
			return path
		}
		window.flingTo = (v, until) => {
			s.fling(0, v, clock)
			for (let i = 0, last = 0; i < 600; i++) {
				let top = tick(4)
				if (until(top, last)) return
				last = top
			}
			throw new Error("the fling never got there")
		}
		// An input event at the clock's time.
		window.input = event => {
			Object.defineProperty(event, "timeStamp", {value: clock})
			let dom = view.scrollDOM, capture = dom.setPointerCapture
			// There's no real pointer to capture.
			dom.setPointerCapture = () => {}
			dom.dispatchEvent(event)
			dom.setPointerCapture = capture
		}
		window.finger = (type, y) => input(new PointerEvent(type, {pointerId: 7, pointerType: "touch", clientX: 200, clientY: y, bubbles: true, cancelable: true}))
	})
	if (args.stall) await page.evaluate(ms => {
		let f = () => {
			for (let end = performance.now() + ms; performance.now() < end;);
			requestAnimationFrame(f)
		}
		requestAnimationFrame(f)
	}, +args.stall)
	const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints: type == "touchEnd" ? [] : [{x, y, id: 1}]})
	const t = {
		page, touch,
		frames: () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))),
		down: (x, y) => touch("touchStart", x, y),
		// Down and past the slop at once: a wait between them could
		// become a long press.
		start: (x, y, x2, y2) => Promise.all([touch("touchStart", x, y), touch("touchMove", x2, y2)]),
		up: () => touch("touchEnd"),
		async move(x1, y1, x2, y2, steps = 10, delay = 0) {
			for (let i = 1; i <= steps; i++) {
				await touch("touchMove", x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps)
				if (delay) await sleep(delay)
			}
		},
		state: () => page.evaluate(() => ({
			top: view.scrollDOM.scrollTop, left: view.scrollDOM.scrollLeft, base: view.scrollTop, baseLeft: view.scrollLeft,
			max: view.maxScrollTop, maxLeft: view.maxScrollLeft, height: view.height, scrolling: view.scrolling,
			line1: view.coordsAtPos(0)?.top, head: view.state.selection.main.head
		})),
		settle: () => page.waitForFunction("!view.scrolling", {timeout: 8000}),
		// Rows (device px) of the text area with anything but background, from the top.
		firstInk: () => page.evaluate(() => new Promise(resolve => {
			view.requestFrame()
			// Right after the view's own frame callback: a GPU canvas can only be read then.
			requestAnimationFrame(() => {
				let c = view.scrollDOM.querySelector("canvas"), copy = document.createElement("canvas")
				copy.width = c.width
				copy.height = c.height
				let cx = copy.getContext("2d")
				cx.drawImage(c, 0, 0)
				let x = Math.ceil(view.contentLeft * devicePixelRatio), w = Math.floor(c.width * 0.8) - x
				let data = cx.getImageData(x, 0, w, c.height).data
				for (let y = 0; y < c.height; y++) for (let i = y * w * 4, end = i + w * 4; i < end; i += 4)
					if (data[i] + data[i + 1] + data[i + 2] > 380) return resolve(y / devicePixelRatio)
				resolve(-1)
			})
		}))
	}
	return t
}
const band = (travel, size) => travel * 0.55 * size / (travel * 0.55 + size)

async function vertical() {
	const t = await open("kind=js&lines=400&rubberBand=1&activeLine=0&sticky=3")
	let rest = await t.state(), ink = await t.firstInk()

	await t.page.evaluate(() => { view.recordStats = true })
	await t.start(200, 250, 200, 260)
	await t.page.evaluate(() => { view.stats.length = 0 })
	await t.move(200, 260, 200, 460)
	await t.frames()
	let held = await t.state(), want = band(202, held.height)
	check("a drag past the top pulls the text down with resistance", Math.abs(-held.top - want) < 1, JSON.stringify({held, want}))
	check("the scroll position stays in range", held.base == 0, JSON.stringify(held))
	check("coordsAtPos follows the pulled text", Math.abs(held.line1 - rest.line1 + held.top) < 0.01, JSON.stringify({held, rest}))
	let pulled = await t.firstInk()
	check("the pulled text is drawn there (pixels)", Math.abs(pulled - ink + held.top) < 1, JSON.stringify({ink, pulled, top: held.top}))
	let work = await t.page.evaluate(() => view.stats.map(s => [s.rebuilt, s.atlasTexels]))
	check("pulling rebuilds and uploads nothing", work.length > 0 && work.every(([rebuilt, texels]) => !rebuilt && !texels), JSON.stringify(work))

	await sleep(120)
	await t.page.evaluate(() => freeze())
	await t.up()
	await t.frames()
	let path = await t.page.evaluate(() => finish()), end = await t.state()
	check("let go, it settles at the top", end.top === 0 && end.base === 0, JSON.stringify(end))
	check("without swinging past it, over many frames", path.every((v, i) => v <= 0 && (!i || v >= path[i - 1] - 0.01)) &&
		new Set(path.filter(v => v < 0)).size > 8, JSON.stringify(path.map(v => +v.toFixed(1))))
	check("nothing was selected or placed", end.head == rest.head)

	// The other end.
	await t.page.evaluate(() => { view.scrollTop = 1e9 })
	await t.frames()
	await t.start(200, 600, 200, 590)
	await t.move(200, 590, 200, 390)
	await t.frames()
	let bottom = await t.state()
	check("a drag past the bottom pulls the text up", Math.abs(bottom.top - bottom.max - want) < 1 && bottom.base == bottom.max, JSON.stringify(bottom))
	// A finger coming back unwinds it 1:1 with the way out (202px: the
	// first 10 less the touch slop, and 200).
	await t.move(200, 390, 200, 640)
	await t.frames()
	let undone = await t.state()
	check("dragging back leaves the band and scrolls on", Math.abs(undone.max - undone.top - 48) < 1 && undone.top == undone.base, JSON.stringify(undone))
	await sleep(120)
	await t.up()
	await t.settle()

	// Flings into both edges.
	for (let [name, from, v] of [["top", 300, -4000], ["bottom", -300, 4000]]) {
		await t.page.evaluate(from => { view.scrollTop = from < 0 ? view.maxScrollTop + from : from }, from)
		let path = await t.page.evaluate(v => {
			freeze()
			view.scroller.fling(0, v, clock)
			return finish()
		}, v), s = await t.state()
		let over = name == "top" ? -Math.min(...path) : Math.max(...path) - s.max
		check(`a fling reaching the ${name} overshoots`, over > 60 && over < 135, `${over}`)
		check(`and comes back to the ${name}`, s.top == (name == "top" ? 0 : s.max) && s.top == s.base, JSON.stringify(s))
	}

	// Catching a bounce holds it; letting go finishes it and is no tap.
	let headBefore = (await t.state()).head
	let bounce = () => t.page.evaluate(() => {
		freeze()
		view.scrollTop = 100
		flingTo(-4000, top => top < -40)
	})
	let thaw = () => t.page.evaluate(() => { clock = null })
	await bounce()
	await t.down(200, 400)
	await t.frames()
	await thaw()
	let caught = await t.state()
	await sleep(100)
	let still = await t.state()
	check("a touch holds a bounce where it is", caught.top < 0 && caught.top == still.top, JSON.stringify({caught, still}))
	await t.move(200, 400, 200, 410, 1)
	await t.move(200, 410, 200, 412, 1)
	await t.frames()
	let moved = await t.state()
	check("and drags it on from there without a jump", moved.top < still.top && still.top - moved.top < 2, JSON.stringify({still, moved}))
	await sleep(120)
	await t.up()
	await t.settle()
	check("then it settles", (await t.state()).top === 0)
	await bounce()
	await t.down(200, 400)
	await t.up()
	await t.frames()
	await thaw()
	await t.settle()
	let tapped = await t.state()
	check("a tap on a bounce only holds it a moment", tapped.top === 0 && tapped.head == headBefore, JSON.stringify(tapped))

	// Thrown back into the content.
	let before = await t.page.evaluate(() => {
		freeze()
		finger("pointerdown", 250)
		for (let y = 270; y <= 450; y += 20) { tick(8); finger("pointermove", y) }
		for (let y = 430; y >= 330; y -= 20) { tick(8); finger("pointermove", y) }
		let top = view.scrollDOM.scrollTop
		finger("pointerup", 330)
		finish()
		return {top}
	})
	let thrown = await t.state()
	check("thrown back from past the edge, it scrolls on into the text", before.top < 0 && thrown.top > 5 && thrown.top == thrown.base, JSON.stringify({before, thrown}))

	// The app takes over.
	await bounce()
	let set = await t.page.evaluate(() => {
		let over = view.scrollDOM.scrollTop
		view.scrollDOM.scrollTop = 500
		return {over, top: view.scrollDOM.scrollTop, next: tick(20)}
	})
	await thaw()
	await t.frames()
	let kept = await t.state()
	check("a scrollTop write ends the bounce", set.over < 0 && set.top == 500 && set.next == 500 && kept.top == 500 && !kept.scrolling, JSON.stringify({set, kept}))

	// Text thrown back from past the edge goes on as a fling, unless
	// other input takes over before it's back.
	let throwBack = then => t.page.evaluate(then => {
		freeze()
		view.scrollTop = 0
		view.overscrollTop = -80
		view.scroller.fling(0, 1500, clock)
		// It's back after about 59ms.
		let over = tick(30)
		if (then == "wheel") input(new WheelEvent("wheel", {deltaY: 50, bubbles: true, cancelable: true}))
		if (then == "claim") {
			let host = view.scroller.host, claim = host.claimTouch
			host.claimTouch = () => true
			finger("pointerdown", 300)
			host.claimTouch = claim
		}
		let after = view.scrollDOM.scrollTop - view.scrollTop, next = tick(1) - view.scrollTop
		finish()
		let end = view.scrollDOM.scrollTop
		if (then == "claim") {
			freeze()
			finger("pointercancel", 300)
			clock = null
		}
		return {over, after, next, end}
	}, then)
	let plain = await throwBack("nothing")
	check("thrown back, it scrolls on (nothing else happening)", plain.over < 0 && plain.end > 20, JSON.stringify(plain))
	let wheeled = await throwBack("wheel")
	check("the wheel takes over: no fling after it", wheeled.over < 0 && wheeled.end == 50, JSON.stringify(wheeled))
	check("without the text jumping", wheeled.over == wheeled.after && Math.abs(wheeled.next - wheeled.over) < 2, JSON.stringify(wheeled))
	let claimed = await throwBack("claim")
	check("a touch taken by a selection handle: no fling under it", claimed.over < 0 && claimed.end === 0, JSON.stringify(claimed))

	// Live, and off means the edge stops the text.
	await t.page.evaluate(() => { view.reconfigure({rubberBand: false}); view.scrollTop = 0 })
	await t.down(200, 250)
	await t.move(200, 250, 200, 450)
	await t.frames()
	let off = await t.state()
	await t.up()
	check("rubberBand: false stops at the edge", off.top === 0, JSON.stringify(off))
	await t.page.close()
}

async function others() {
	// Horizontally, and only along axes that scroll.
	const t = await open("kind=longline&lines=50&rubberBand=1&wrap=0")
	await t.start(150, 300, 160, 300)
	await t.move(160, 300, 360, 300)
	await t.frames()
	let held = await t.state()
	check("a drag past the left edge pulls the text right", Math.abs(-held.left - band(202, 412)) < 1 && held.baseLeft == 0 && held.top === 0, JSON.stringify(held))
	await t.up()
	await t.settle()
	check("and it settles", (await t.state()).left === 0)
	await t.page.close()

	const short = await open("kind=js&lines=5&rubberBand=1&wrap=1&pastEnd=0")
	await short.down(200, 250)
	await short.move(200, 250, 200, 500)
	await short.frames()
	let s = await short.state()
	await short.up()
	check("a document that fits doesn't bounce, like a DOM scroller", s.max == 0 && s.top === 0 && s.left === 0, JSON.stringify(s))
	await short.page.close()

	const other = await open("kind=js&lines=400")
	await other.down(200, 250)
	await other.move(200, 250, 200, 500)
	await other.frames()
	let o = await other.state()
	await other.up()
	check("off by default outside iOS", o.top === 0, JSON.stringify(o))
	await other.page.close()

	// A fast fling in a small editor used to overshoot by more than its
	// height, which no drag can: caught there, the text snapped back.
	const small = await open("kind=js&lines=400&rubberBand=1")
	await small.page.evaluate(() => { document.getElementById("editor").style.flex = "0 0 100px" })
	await small.page.waitForFunction("Math.abs(view.height - 100) < 1")
	let y = await small.page.evaluate(() => view.scrollDOM.getBoundingClientRect().top + 20)
	await small.page.evaluate(() => {
		freeze()
		view.scrollTop = 100
		// The top of the bounce.
		flingTo(-8000, (top, last) => top < 0 && top > last)
	})
	await small.down(200, y)
	await small.frames()
	await small.page.evaluate(() => { clock = null })
	let caught = await small.state()
	await small.move(200, y, 200, y + 10, 1)
	await small.move(200, y + 10, 200, y + 12, 1)
	await small.frames()
	let dragged = await small.state()
	check("small editor: a caught bounce doesn't jump", caught.top < -20 && Math.abs(dragged.top - caught.top) < 2, JSON.stringify({caught: caught.top, dragged: dragged.top}))
	await small.move(200, y + 12, 200, y - 48)
	await small.frames()
	let back = await small.state()
	check("and follows the finger back", back.top - dragged.top > 8, JSON.stringify({dragged: dragged.top, back: back.top}))
	await small.up()
	await small.settle()
	await small.page.close()

	const page = await browser.newPage()
	await page.setUserAgent({userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"})
	await page.goto(`${server.url}/index.html?kind=js&lines=400&backend=${backend}&bare=1`)
	await page.waitForFunction("window.ready === true")
	check("on by default on iOS", await page.evaluate(() => view.rubberBand))
	await page.close()
}

await vertical()
await others()
await browser.close()
server.close()
console.log(`${passes} passed, ${failures} failed (${backend})`)
process.exit(failures ? 1 : 0)
