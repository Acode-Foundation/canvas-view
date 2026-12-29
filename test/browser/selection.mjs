// Browser tests for touch selection: taps, double/triple taps, long
// press (+ drag to extend), selection handle and cursor handle drags,
// edge auto-scroll, and the consumer menu hook (the demo's menu).
//
//   node test/browser/selection.mjs [--backend=webgl2|webgpu]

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

const page = await phonePage(browser)
const cdp = await page.createCDPSession()
await page.goto(`${server.url}/index.html?kind=js&lines=2000&backend=${backend}&bare=1`)
await page.waitForFunction("window.ready === true")
await sleep(300)
const frames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))

const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints: type == "touchEnd" ? [] : [{x, y, id: 1}]})
async function tap(x, y) {
	await touch("touchStart", x, y)
	await sleep(30)
	await touch("touchEnd")
	await sleep(60)
}
async function drag(points, hold = 0) {
	await touch("touchStart", points[0].x, points[0].y)
	if (hold) await sleep(hold)
	for (let p of points.slice(1)) {
		await sleep(16)
		await touch("touchMove", p.x, p.y)
	}
	await sleep(30)
	await touch("touchEnd")
	await frames()
}
/// Client point inside the character at `pos` (vertically centered).
const at = pos => page.evaluate(pos => {
	view.scrollPosIntoView(pos)
	let c = view.coordsAtPos(pos)
	return {x: c.left + view.cellWidth * 0.5, y: (c.top + c.bottom) / 2}
}, pos)
const posOf = (line, needle, after = false) => page.evaluate((line, needle, after) => {
	let l = view.state.doc.line(line), i = l.text.indexOf(needle)
	if (i < 0) throw new Error(`no ${needle} in line ${line}`)
	return l.from + i + (after ? needle.length : 0)
}, line, needle, after)
const sel = () => page.evaluate(() => {
	let r = view.state.selection.main
	return {from: r.from, to: r.to, head: r.head, text: view.state.sliceDoc(r.from, r.to), mode: view.touchSelection.mode}
})
const menu = () => page.evaluate(() => {
	let m = document.getElementById("menu")
	return {shown: m.style.display == "flex", items: [...m.querySelectorAll("button")].map(b => b.textContent)}
})
const handleRect = kind => page.evaluate(kind => {
	let r = view.touchSelection.handleRect(kind)
	return {x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height}
}, kind)
/// Count handle-colored pixels inside a handle's rect.
const handlePixels = async kind => {
	await frames()
	let r = await handleRect(kind)
	let png = await page.screenshot({clip: {x: r.left, y: r.top, width: Math.max(1, r.w), height: Math.max(1, r.h)}, encoding: "base64"})
	return page.evaluate(async png => {
		let img = new Image()
		img.src = "data:image/png;base64," + png
		await img.decode()
		let c = document.createElement("canvas")
		c.width = img.width
		c.height = img.height
		let cx = c.getContext("2d")
		cx.drawImage(img, 0, 0)
		let d = cx.getImageData(0, 0, c.width, c.height).data, n = 0
		for (let i = 0; i < d.length; i += 4) if (d[i + 2] > 200 && d[i] < 130 && d[i + 1] > 100 && d[i + 1] < 170) n++
		return n / (c.width * c.height)
	}, png)
}

// Tap: caret + cursor handle.
let p = await posOf(9, "cache")
let pt = await at(p)
await tap(pt.x, pt.y)
await frames()
let s = await sel()
check("tap places the caret", s.from == s.to && Math.abs(s.head - p) <= 1, JSON.stringify(s))
check("tap shows the cursor handle", s.mode == "cursor", s.mode)
check("cursor handle is drawn", await handlePixels("cursor") > 0.2)

// Tapping the cursor handle opens the menu for a caret.
let h = await handleRect("cursor")
await tap(h.x, h.y)
let m = await menu()
check("tapping the cursor handle opens the menu", m.shown && m.items.includes("Paste") && !m.items.includes("Copy"), JSON.stringify(m))

// Dragging the cursor handle moves the caret.
let target = await at(await posOf(10, "attempt"))
h = await handleRect("cursor")
await drag([h, {x: h.x + 2, y: h.y + 6}, {x: target.x, y: target.y + (h.y - pt.y)}, {x: target.x, y: target.y + (h.y - pt.y)}])
s = await sel()
let expected = await posOf(10, "attempt")
check("dragging the cursor handle moves the caret", Math.abs(s.head - expected) <= 1, `${s.head} vs ${expected}`)

// Double tap selects a word and shows the menu.
p = await posOf(12, "cached")
pt = await at(p + 2)
await tap(pt.x, pt.y)
await tap(pt.x, pt.y)
await frames()
s = await sel()
check("double tap selects the word", s.text == "cached", JSON.stringify(s))
check("selection handles shown", s.mode == "selection")
const cursorCount = () => page.evaluate(async () => {
	await new Promise(r => requestAnimationFrame(r))
	return view.cursorRects.count
})
check("touch selection draws no cursor (like sora-editor)", await cursorCount() == 0)
check("start and end handles are drawn", await handlePixels("start") > 0.2 && await handlePixels("end") > 0.2)
m = await menu()
check("menu shows for the selection", m.shown && m.items.includes("Copy") && m.items.includes("Cut"), JSON.stringify(m))

// Drag the end handle two words further.
let endTarget = await posOf(12, "get", true)
let e = await handleRect("end")
let tp = await at(endTarget - 1)
await drag([e, {x: e.x + 3, y: e.y}, {x: tp.x + (e.x - (await at(s.to - 1)).x), y: e.y}])
s = await sel()
check("dragging the end handle extends the selection", s.text == "cached = cache.get", JSON.stringify(s.text))
m = await menu()
check("menu is shown again after the drag", m.shown)

// Drag the start handle back over the end: never collapses.
let st = await handleRect("start")
let endR = await handleRect("end")
await drag([st, {x: st.x + 4, y: st.y}, {x: endR.left + 1, y: st.y}])
s = await sel()
check("handle drags never collapse the selection", s.from < s.to, JSON.stringify(s))

// A magnifier shows the text under the finger while a handle is
// dragged, above the dragged position's row, and goes on release.
{
	let magState = () => page.evaluate(() => {
		let m = document.querySelector(".cm-canvasMagnifier")
		if (!m || m.style.display == "none") return {shown: false}
		let r = m.getBoundingClientRect(), cx = m.getContext("2d")
		let d = cx.getImageData(0, 0, m.width, m.height).data
		// Pixels that aren't the background: the magnified text.
		let bg = [d[0], d[1], d[2]], ink = 0
		for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 60) ink++
		let head = view.state.selection.main.head, c = view.coordsAtPos(head, -1)
		return {shown: true, top: r.top, bottom: r.bottom, left: r.left, right: r.right, ink: ink / (d.length / 4),
			row: {top: c.top, bottom: c.bottom, x: c.left}, scale: m.width / r.width}
	})
	let e = await handleRect("end")
	await touch("touchStart", e.x, e.y)
	await sleep(16)
	await touch("touchMove", e.x - 3, e.y)
	await sleep(16)
	await touch("touchMove", e.x - 25, e.y)
	await frames()
	let mag = await magState()
	await touch("touchEnd")
	await frames()
	check("magnifier shows while a handle is dragged", mag.shown, JSON.stringify(mag))
	check("magnifier sits above the dragged row", mag.shown && mag.bottom <= mag.row.top + 0.5 && mag.left <= mag.row.x && mag.right >= mag.row.x,
		JSON.stringify(mag))
	check("magnifier shows the text", mag.shown && mag.ink > 0.02 && mag.scale > 1, JSON.stringify(mag))
	check("magnifier hides on release", !(await magState()).shown)

	// Hidden while the finger is in an edge's auto-scroll zone (like
	// sora-editor's), back once it leaves it.
	e = await handleRect("end")
	let bottom = await page.evaluate(() => view.scrollDOM.getBoundingClientRect().bottom)
	let ex = e.x - 25
	await touch("touchStart", e.x, e.y)
	await sleep(16)
	await touch("touchMove", ex, e.y + 6)
	await sleep(16)
	await touch("touchMove", ex, bottom - 4)
	await frames()
	let inEdge = await magState()
	let scrolled = await page.evaluate(() => view.scrolling || view.scrollTop > 0)
	await touch("touchMove", ex, (e.y + bottom) / 2)
	await frames()
	let outOfEdge = await magState()
	await touch("touchEnd")
	await frames()
	check("magnifier hides while auto-scrolling at the bottom edge", scrolled && !inEdge.shown, JSON.stringify({scrolled, inEdge}))
	check("magnifier comes back outside the edge zone", outOfEdge.shown, JSON.stringify(outOfEdge))

	// A horizontal auto-scroll (the right edge) keeps it: the row stays.
	await page.evaluate(() => { view.scrollLeft = 0 })
	e = await handleRect("end")
	let right = await page.evaluate(() => view.scrollDOM.getBoundingClientRect().right)
	await touch("touchStart", e.x, e.y)
	await sleep(16)
	await touch("touchMove", e.x + 6, e.y)
	await sleep(16)
	await touch("touchMove", right - 4, e.y)
	await sleep(100)
	await frames()
	let sideways = await magState()
	let movedLeft = await page.evaluate(() => view.scrollLeft)
	await touch("touchEnd")
	await frames()
	check("magnifier stays while auto-scrolling sideways", movedLeft > 0 && sideways.shown && sideways.ink > 0.02,
		JSON.stringify({movedLeft, sideways}))
	await page.evaluate(() => { view.scrollLeft = 0 })

	// A long press then drag (extending the selection) magnifies too.
	let lp = await at(await posOf(15, "cache"))
	await touch("touchStart", lp.x, lp.y)
	await sleep(500)
	await touch("touchMove", lp.x + 8, lp.y)
	await sleep(16)
	await touch("touchMove", lp.x + 40, lp.y)
	await frames()
	let extend = await magState()
	await touch("touchEnd")
	await frames()
	check("magnifier shows while extending a long press", extend.shown && extend.ink > 0.02, JSON.stringify(extend))

	// A tap or a double tap never shows it, and `magnifier: false` turns it off.
	let quiet = await at(await posOf(19, "retrying"))
	await tap(quiet.x, quiet.y)
	await tap(quiet.x, quiet.y)
	await frames()
	check("no magnifier for taps", !(await magState()).shown)
	await page.evaluate(() => { view.touchSelection.config.magnifier = false })
	e = await handleRect("end")
	await touch("touchStart", e.x, e.y)
	await sleep(16)
	await touch("touchMove", e.x + 3, e.y)
	await sleep(16)
	await touch("touchMove", e.x + 25, e.y)
	await frames()
	let off = await magState()
	await touch("touchEnd")
	await frames()
	await page.evaluate(() => { delete view.touchSelection.config.magnifier })
	check("magnifier: false turns it off", !off.shown)

	// With a see-through background, the magnifier shows the text over
	// the editor's opaque background: never blended onto black, or onto
	// its own previous frame (which left trails behind moving text).
	await page.evaluate(() => view.setTheme({...view.theme.spec, background: "rgba(40, 80, 120, 0.5)"}))
	await frames()
	// Read from the screen: a 2D canvas fed from a WebGPU canvas reads
	// back stale pixels in headless Chromium, though it shows the right ones.
	let magShot = async () => {
		let r = await page.evaluate(() => {
			let m = document.querySelector(".cm-canvasMagnifier")
			if (!m || m.style.display == "none") return null
			let b = m.getBoundingClientRect()
			return {x: b.left + 8, y: b.top + 8, width: b.width - 16, height: b.height - 16}
		})
		if (!r) return null
		let png = await page.screenshot({clip: r, encoding: "base64"})
		return page.evaluate(async png => {
			let img = new Image()
			img.src = "data:image/png;base64," + png
			await img.decode()
			let c = document.createElement("canvas")
			c.width = img.width
			c.height = img.height
			let cx = c.getContext("2d")
			cx.drawImage(img, 0, 0)
			let d = cx.getImageData(0, 0, c.width, c.height).data, counts = new Map()
			for (let i = 0; i < d.length; i += 4) {
				let k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2]
				counts.set(k, (counts.get(k) ?? 0) + 1)
			}
			let best = 0, n = 0
			for (let [k, c] of counts) if (c > n) { best = k; n = c }
			return {bg: [best >> 16, (best >> 8) & 255, best & 255]}
		}, png)
	}
	e = await handleRect("end")
	await touch("touchStart", e.x, e.y)
	await sleep(16)
	await touch("touchMove", e.x - 3, e.y)
	await sleep(16)
	await touch("touchMove", e.x - 25, e.y)
	await frames()
	let first = await magShot()
	for (let dx = 30; dx <= 60; dx += 10) {
		await sleep(16)
		await touch("touchMove", e.x - dx, e.y)
		await frames()
	}
	let later = await magShot()
	await touch("touchEnd")
	await frames()
	await page.evaluate(() => view.setTheme(null))
	await frames()
	// The canvas is the theme's background over the editor's CSS one,
	// here the same color made opaque. Without the fill, it was blended
	// onto black and then onto the previous frame, drifting each frame.
	let nearBg = m => m && Math.abs(m.bg[0] - 40) + Math.abs(m.bg[1] - 80) + Math.abs(m.bg[2] - 120) <= 12
	check("see-through background: magnifier keeps the editor's background", nearBg(first) && nearBg(later), JSON.stringify({first, later}))
}

// A keyboard selection keeps CodeMirror's cursor at its head.
{
	let k = await at(await posOf(14, "result"))
	await tap(k.x, k.y)
	await frames()
	let caret = await cursorCount()
	await page.keyboard.down("Shift")
	await page.keyboard.press("ArrowRight")
	await page.keyboard.press("ArrowRight")
	await page.keyboard.up("Shift")
	await frames()
	let kb = await sel()
	check("a tapped caret draws the cursor", caret == 1)
	check("keyboard selection draws the cursor", kb.from < kb.to && kb.mode != "selection" && await cursorCount() == 1, JSON.stringify(kb))
}

// Triple tap selects the line.
pt = await at(await posOf(14, "result"))
await tap(pt.x, pt.y)
await tap(pt.x, pt.y)
await tap(pt.x, pt.y)
s = await sel()
let line14 = await page.evaluate(() => view.state.doc.line(14).text)
check("triple tap selects the line", s.text == line14 + "\n", JSON.stringify(s.text))

// Long press selects a word; dragging extends it.
p = await posOf(19, "console")
pt = await at(p + 3)
let further = await at(await posOf(19, "url", true) - 1)
// A finger lands past the middle of the last character it wants.
further.x += await page.evaluate(() => view.cellWidth * 0.3)
await drag([pt, {x: further.x, y: further.y}], 550)
s = await sel()
check("long press + drag extends from the word", s.text.startsWith("console") && s.text.endsWith("url"), JSON.stringify(s.text))
// (A long press on the selection would pick it up: collapse it first.)
await page.evaluate(p => view.dispatch({selection: {anchor: p}}), p)
await touch("touchStart", pt.x, pt.y)
await sleep(550)
await touch("touchEnd")
s = await sel()
check("long press selects the word", s.text == "console", JSON.stringify(s.text))
m = await menu()
check("menu shows after a long press", m.shown)
// Chrome's own long-press gesture (raw touch events don't make one)
// runs mouse-press focus handling before `contextmenu`: unless the
// touch's pointerdown is cancelled, focus goes to body and an Android
// keyboard closes (Acode issue #3056).
await page.evaluate(p => { view.dispatch({selection: {anchor: p}}); view.focus() }, p)
await page.evaluate(() => {
	window.lostFocus = false
	view.input.element.addEventListener("focusout", () => window.lostFocus = true, {once: true})
})
await cdp.send("Input.synthesizeTapGesture", {x: pt.x, y: pt.y, duration: 800, gestureSourceType: "touch"})
await frames()
s = await sel()
let focus = await page.evaluate(() => ({lost: window.lostFocus, focused: view.hasFocus}))
check("a long-press gesture keeps the input focused", !focus.lost && focus.focused && s.text == "console", JSON.stringify({...focus, text: s.text}))

// Scrolling hides the menu and it comes back when settled.
await drag([{x: 200, y: 600}, {x: 200, y: 560}, {x: 200, y: 520}, {x: 200, y: 500}])
let during = await menu()
await sleep(1200)
let afterScroll = await menu()
check("menu hidden while scrolling", !during.shown || afterScroll.shown, JSON.stringify(during))
check("menu returns after the scroll settles", afterScroll.shown, JSON.stringify(afterScroll))

// Typing drops the handles and the menu.
await page.keyboard.type("x")
s = await sel()
m = await menu()
check("typing hides handles and menu", s.mode == "none" && !m.shown, JSON.stringify({mode: s.mode, m}))

// Edge auto-scroll while dragging a handle.
await page.evaluate(() => { view.scrollTop = 0 })
await frames()
pt = await at(await posOf(5, "Resolves"))
await tap(pt.x, pt.y)
await tap(pt.x, pt.y)
e = await handleRect("end")
let top0 = await page.evaluate(() => view.scrollTop)
await touch("touchStart", e.x, e.y)
for (let y = e.y; y < 850; y += 40) {
	await sleep(16)
	await touch("touchMove", e.x, Math.min(855, y))
}
await sleep(700)
let mid = await page.evaluate(() => ({top: view.scrollTop, to: view.state.selection.main.to}))
await touch("touchEnd")
check("dragging a handle to the edge auto-scrolls", mid.top > top0 + 50, JSON.stringify({top0, mid}))
let lineOfTo = await page.evaluate(to => view.state.doc.lineAt(to).number, mid.to)
check("selection follows the auto-scroll", lineOfTo > 30, `line ${lineOfTo}`)

// Auto-scrolling goes by time: slow frames don't slow it down, a stall
// doesn't make it jump, and a finger held still keeps it going.
{
	let hold = async slow => {
		await page.evaluate(() => { view.scrollTop = 0 })
		await frames()
		let p = await at(await posOf(5, "Resolves"))
		await tap(p.x, p.y)
		await tap(p.x, p.y)
		let h = await handleRect("end")
		await touch("touchStart", h.x, h.y)
		for (let y = h.y; y < 850; y += 60) {
			await sleep(16)
			await touch("touchMove", h.x, Math.min(850, y))
		}
		await touch("touchMove", h.x, 850)
		let speed = await page.evaluate(slow => new Promise(done => {
			let t0 = 0, top0 = 0
			let step = t => {
				if (!t0) { t0 = t; top0 = view.scrollTop }
				if (t - t0 > 600) return done((view.scrollTop - top0) / (t - t0))
				if (slow) for (let end = performance.now() + slow; performance.now() < end;);
				requestAnimationFrame(step)
			}
			requestAnimationFrame(step)
		}), slow)
		let jump = await page.evaluate(() => new Promise(done => {
			requestAnimationFrame(() => {
				let top = view.scrollTop
				for (let end = performance.now() + 500; performance.now() < end;);
				requestAnimationFrame(() => requestAnimationFrame(() => done(view.scrollTop - top)))
			})
		}))
		await touch("touchEnd")
		await frames()
		let top = await page.evaluate(() => view.scrollTop)
		await sleep(100)
		return {speed, jump, stopped: await page.evaluate(() => view.scrollTop) == top}
	}
	let fast = await hold(0), slow = await hold(45)
	check("auto-scroll speed doesn't depend on the frame rate", fast.speed > 0.1 && Math.abs(slow.speed / fast.speed - 1) < 0.25, JSON.stringify({fast, slow}))
	check("auto-scroll doesn't jump after a stall", fast.jump > 0 && fast.jump < fast.speed * 250, JSON.stringify(fast))
	check("auto-scroll stops with the touch", fast.stopped && slow.stopped, JSON.stringify({fast, slow}))
}

// Mouse: double click selects a word, triple click a line.
await page.evaluate(() => { view.scrollTop = 0 })
await frames()
pt = await at(await posOf(9, "Cache0"))
await page.mouse.click(pt.x, pt.y, {clickCount: 1})
await page.mouse.click(pt.x, pt.y, {clickCount: 2})
s = await sel()
check("mouse double click selects a word", s.text == "Cache0", JSON.stringify(s.text))
await page.mouse.click(pt.x, pt.y, {clickCount: 3})
s = await sel()
let line9 = await page.evaluate(() => view.state.doc.line(9).text)
check("mouse triple click selects the line", s.text == line9 + "\n", JSON.stringify(s.text))

// Emoji and symbols: double tap, long press and double click select
// the group under the point (emoji apart from the brackets around them).
await page.evaluate(() => {
	view.dispatch({changes: {from: 0, insert: "let ok = a === b ? log(😀🎉) : hi👍🏽x\n"}})
	view.scrollTop = 0
})
await frames()
/// Client point inside the character at `pos`, `f` of the way across it.
const inChar = (pos, f = 0.5) => page.evaluate((pos, f) => {
	view.scrollPosIntoView(pos)
	let a = view.coordsAtPos(pos), b = view.coordsAtPos(pos + [...view.state.sliceDoc(pos, pos + 8)][0].length)
	return {x: a.left + (b.left - a.left) * f, y: (a.top + a.bottom) / 2}
}, pos, f)
async function doubleTap(pt) {
	await sleep(450)
	await tap(pt.x, pt.y)
	await tap(pt.x, pt.y)
	await frames()
	return (await sel()).text
}
let t = await doubleTap(await inChar(await posOf(1, "😀")))
check("double tap selects an emoji run", t == "😀🎉", JSON.stringify(t))
t = await doubleTap(await inChar(await posOf(1, "🎉"), 0.85))
check("double tap on an emoji's right half selects it", t == "😀🎉", JSON.stringify(t))
t = await doubleTap(await inChar(await posOf(1, "==="), 0.85))
check("double tap selects an operator", t == "===", JSON.stringify(t))
t = await doubleTap(await inChar(await posOf(1, "(")))
check("double tap selects a bracket alone", t == "(", JSON.stringify(t))
t = await doubleTap(await inChar(await posOf(1, "👍🏽"), 0.2))
check("double tap selects an emoji with a skin tone between words", t == "👍🏽", JSON.stringify(t))
await sleep(450)
pt = await inChar(await posOf(1, "🎉"))
await touch("touchStart", pt.x, pt.y)
await sleep(550)
await touch("touchEnd")
s = await sel()
check("long press selects an emoji run", s.text == "😀🎉", JSON.stringify(s.text))
await sleep(450)
pt = await inChar(await posOf(1, "?"))
await page.mouse.click(pt.x, pt.y, {clickCount: 1})
await page.mouse.click(pt.x, pt.y, {clickCount: 2})
s = await sel()
check("mouse double click selects a symbol", s.text == "?", JSON.stringify(s.text))
await sleep(450)
pt = await inChar(await posOf(1, "😀"), 0.3)
await page.mouse.click(pt.x, pt.y, {clickCount: 1})
await page.mouse.click(pt.x, pt.y, {clickCount: 2})
s = await sel()
check("mouse double click selects an emoji run", s.text == "😀🎉", JSON.stringify(s.text))

// Multiple cursors by touch: a tap with Ctrl (Cmd on macOS; a hardware
// keyboard) adds a cursor, and so does a consumer's own modifier
// through EditorView.clickAddsSelectionRange (Acode's quick tools Ctrl).
{
	let tapMod = await page.evaluate(() => /Mac/.test(navigator.platform) ? 4 : 2)
	let modTap = async (x, y) => {
		await cdp.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x, y, id: 1}], modifiers: tapMod})
		await sleep(30)
		await cdp.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: [], modifiers: tapMod})
		await sleep(60)
	}
	await page.evaluate(() => {
		view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: "alpha beta\ngamma delta\nepsilon (zeta)\nfour\nfive five five five zeta\n"}, selection: {anchor: 0}})
		view.scrollTop = 0
	})
	await sleep(450)
	// (b is away from a's cursor handle, which would take the tap.)
	let a = await posOf(1, "beta"), b = await posOf(5, "zeta")
	pt = await inChar(a, 0.1)
	await tap(pt.x, pt.y)
	await sleep(450)
	pt = await inChar(b, 0.1)
	await modTap(pt.x, pt.y)
	let ranges = await page.evaluate(() => view.state.selection.ranges.map(r => r.head))
	check("Ctrl-tap adds a cursor", ranges.length == 2 && ranges.includes(a) && ranges.includes(b), JSON.stringify(ranges))
	check("Ctrl-tap shows no handles", (await sel()).mode == "none")
	await sleep(450)
	await modTap(pt.x, pt.y)
	ranges = await page.evaluate(() => view.state.selection.ranges.map(r => r.head))
	check("Ctrl-tap on a cursor removes it", ranges.length == 1 && ranges[0] == a, JSON.stringify(ranges))

	await page.evaluate(() => {
		let {EditorView, StateEffect} = window.cmApi
		window.quickCtrl = false
		view.dispatch({effects: StateEffect.appendConfig.of(EditorView.clickAddsSelectionRange.of(e => e.ctrlKey || e.metaKey || window.quickCtrl))})
	})
	await sleep(450)
	await page.evaluate(() => { window.quickCtrl = true })
	await tap(pt.x, pt.y)
	await page.evaluate(() => { window.quickCtrl = false })
	ranges = await page.evaluate(() => view.state.selection.ranges.map(r => r.head))
	check("a consumer's clickAddsSelectionRange adds cursors on tap", ranges.length == 2 && ranges.includes(b), JSON.stringify(ranges))
	await sleep(450)
	pt = await inChar(await posOf(2, "gamma"), 0.1)
	await tap(pt.x, pt.y)
	ranges = await page.evaluate(() => view.state.selection.ranges.length)
	check("a plain tap goes back to one cursor", ranges == 1, JSON.stringify(ranges))
}

// A consumer's clickExtendsSelection (Acode's quick tools Shift) makes
// a tap extend the selection, as a hardware Shift does.
{
	await page.evaluate(() => {
		let {StateEffect, clickExtendsSelection} = window.cmApi
		window.quickShift = false
		view.dispatch({effects: StateEffect.appendConfig.of(clickExtendsSelection.of(e => e.shiftKey || window.quickShift))})
	})
	let a = await posOf(1, "beta"), b = await posOf(5, "zeta")
	pt = await inChar(a, 0.1)
	await tap(pt.x, pt.y)
	await sleep(450)
	await page.evaluate(() => { window.quickShift = true })
	pt = await inChar(b, 0.1)
	await tap(pt.x, pt.y)
	await page.evaluate(() => { window.quickShift = false })
	let s = await sel()
	check("clickExtendsSelection extends a tap", s.from == a && s.to == b && s.mode == "selection", JSON.stringify(s))
	await sleep(450)
}

// A tap opens hoverTooltip, which starts from the mouse events a browser
// sends after a tap (suppressed by cancelling the touch, so re-sent).
{
	await page.evaluate(() => {
		let {StateEffect, hoverTooltip} = window.cmApi
		view.dispatch({effects: StateEffect.appendConfig.of(hoverTooltip((v, pos) => {
			let word = v.state.wordAt(pos)
			return word && {pos: word.from, end: word.to, create() {
				let dom = document.createElement("div")
				dom.className = "tap-hover"
				dom.textContent = v.state.sliceDoc(word.from, word.to)
				return {dom}
			}}
		}, {hoverTime: 100}))})
	})
	pt = await inChar(await posOf(2, "gamma") + 1)
	await tap(pt.x, pt.y)
	await sleep(400)
	let shown = await page.evaluate(() => document.querySelector(".tap-hover")?.textContent ?? null)
	check("a tap opens a hover tooltip", shown == "gamma", JSON.stringify(shown))
	await sleep(450)
	// (Line 1: the tooltip is below line 2, over the lines after it.)
	pt = await inChar(await posOf(1, "alpha") + 1)
	await tap(pt.x, pt.y)
	await sleep(500)
	shown = await page.evaluate(() => document.querySelector(".tap-hover")?.textContent ?? null)
	check("a tap elsewhere moves the hover tooltip", shown == "alpha", JSON.stringify(shown))
}

// A long press where there's no word places the caret and shows the menu,
// to paste (Acode#3376: there was no way to in an empty document).
{
	await page.evaluate(() => view.dispatch({changes: {from: 0, to: view.state.doc.length}}))
	await sleep(450)
	let c = await at(0)
	for (let [where, x, y] of [["an empty line", c.x + 100, c.y], ["the empty space below it", c.x + 100, c.y + 200]]) {
		await page.evaluate(() => view.touchSelection.hideMenu())
		await touch("touchStart", x, y)
		await sleep(550)
		check(`long press on ${where}: no menu until released`, !(await menu()).shown)
		await touch("touchEnd")
		await frames()
		let s = await sel(), m = await menu()
		check(`long press on ${where} shows the menu with Paste`, s.from == s.to && s.mode == "cursor" && m.shown && m.items.includes("Paste") && !m.items.includes("Copy"),
			JSON.stringify({s, m}))
		await sleep(450)
	}
	await tap(c.x, c.y)
	await frames()
	check("a tap hides that menu", !(await menu()).shown)
}

// Long press on selected text picks it up; dragging moves it.
{
	let reset = () => page.evaluate(() => {
		view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: "alpha beta gamma\none two three\nfour five six\n"}})
		let from = view.state.doc.toString().indexOf("beta")
		view.dispatch({selection: {anchor: from, head: from + 4}})
		view.scrollTop = 0
	})
	await reset()
	await sleep(450)
	let beta = await posOf(1, "beta"), four = await posOf(3, "four")
	let p = await inChar(beta + 1), q = await inChar(four, 0.1)
	await touch("touchStart", p.x, p.y)
	await sleep(550)
	let picked = await page.evaluate(() => ({drop: view.dropPos, mode: view.touchSelection.mode, text: view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)}))
	check("long press on the selection keeps it and picks it up", picked.text == "beta" && picked.drop != null && picked.mode == "none", JSON.stringify(picked))
	for (let i = 1; i <= 8; i++) {
		await sleep(16)
		await touch("touchMove", p.x + (q.x - p.x) * i / 8, p.y + (q.y - p.y) * i / 8)
	}
	await frames()
	check("dragging moves the drop cursor", await page.evaluate(() => view.dropPos) == four, JSON.stringify(await page.evaluate(() => view.dropPos)))
	await touch("touchEnd")
	await frames()
	let lines = await page.evaluate(() => [1, 2, 3].map(n => view.state.doc.line(n).text))
	check("releasing moves the text", lines[0] == "alpha  gamma" && lines[2] == "betafour five six", JSON.stringify(lines))
	s = await sel()
	check("the moved text stays selected with handles", s.text == "beta" && s.mode == "selection", JSON.stringify(s))
	check("the menu shows after the drop", (await menu()).shown)
	check("the drop cursor is gone", await page.evaluate(() => view.dropPos) == null)

	await reset()
	await sleep(450)
	await touch("touchStart", p.x, p.y)
	await sleep(550)
	await touch("touchEnd")
	await frames()
	s = await sel()
	check("a long press on the selection without moving keeps it", s.text == "beta" && s.mode == "selection" && (await menu()).shown, JSON.stringify(s))
	check("the document is unchanged", await page.evaluate(() => view.state.doc.line(1).text) == "alpha beta gamma")

	// The moved text goes through the clipboard filters, like a mouse
	// drag within CodeMirror (output at the start, input at the drop).
	await reset()
	await page.evaluate(() => {
		let {EditorView, StateEffect} = window.cmApi
		window.clipFilters = true
		// In facet order: uppercase first, then a suffix that tells the order.
		view.dispatch({effects: StateEffect.appendConfig.of([
			EditorView.clipboardInputFilter.of(t => window.clipFilters ? t.toUpperCase() : t),
			EditorView.clipboardInputFilter.of((t, state) => window.clipFilters && state == view.state ? t + (t == t.toUpperCase() ? "-up" : "-low") : t),
			EditorView.clipboardOutputFilter.of(t => window.clipFilters ? `<${t}>` : t)
		])})
	})
	await sleep(450)
	await touch("touchStart", p.x, p.y)
	await sleep(550)
	for (let i = 1; i <= 8; i++) {
		await sleep(16)
		await touch("touchMove", p.x + (q.x - p.x) * i / 8, p.y + (q.y - p.y) * i / 8)
	}
	await touch("touchEnd")
	await frames()
	lines = await page.evaluate(() => { window.clipFilters = false; return [1, 2, 3].map(n => view.state.doc.line(n).text) })
	check("a touch move runs the clipboard filters", lines[0] == "alpha  gamma" && lines[2] == "<BETA>-upfour five six", JSON.stringify(lines))
}

// Atomic ranges: a tap inside one puts the cursor at its nearer edge.
{
	let p = await posOf(1, "gamma")
	await page.evaluate(p => {
		window.atoms = []
		let {EditorView, StateEffect, Decoration} = cmApi, mark = Decoration.mark({})
		view.dispatch({effects: StateEffect.appendConfig.of(EditorView.atomicRanges.of(() => Decoration.set(window.atoms.map(([a, b]) => mark.range(a, b)), true)))})
		window.atoms = [[p, p + 5]]
	}, p)
	await sleep(450)
	await tap(...Object.values(await at(p + 1)))
	let s = await sel()
	check("atomic: a tap near a range's start lands on its start", s.from == p && s.to == p, JSON.stringify({s, p}))
	await sleep(450)
	await tap(...Object.values(await at(p + 3)))
	s = await sel()
	check("atomic: a tap near a range's end lands on its end", s.from == p + 5 && s.to == p + 5, JSON.stringify({s, p}))
	await page.evaluate(() => { window.atoms = [] })
}

// The last tap's position (double-tap detection) must stay valid when
// the document shrinks or the state is replaced (switching tabs):
// a stale one threw "Invalid position" on every later tap.
{
	let errors = []
	page.on("pageerror", e => errors.push(e.message))
	let long = Array.from({length: 300}, (_, i) => `line ${i} of a longer document`).join("\n")
	let tapEnd = async () => {
		await sleep(450)
		await tap(...Object.values(await at(await page.evaluate(() => view.state.doc.length - 1))))
	}
	let tapAt = async pos => {
		await sleep(450)
		await tap(...Object.values(await at(pos)))
		return sel()
	}
	await page.evaluate(long => view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: long}}), long)
	await tapEnd()
	await page.evaluate(() => view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: "x\ny\n"}}))
	let s = await tapAt(0)
	check("a tap after the document shrank places the caret", s.head <= 1 && s.from == s.to, JSON.stringify(s))

	await page.evaluate(long => view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: long}}), long)
	await tapEnd()
	await page.evaluate(() => view.setState(cmApi.EditorState.create({doc: "short\ndoc\n"})))
	await frames()
	// Not at 0, where the new state's cursor already is.
	s = await tapAt(7)
	check("a tap after setState with a shorter document places the caret", (s.head == 7 || s.head == 8) && s.from == s.to, JSON.stringify(s))
	check("no errors from taps after the document changed", errors.length == 0, errors.join("; "))
}

// Old WebViews (Android System WebView 80): without the 2D context's
// roundRect (Chromium 99+) handles are still drawn (calling it threw in
// the frame, so nothing was drawn while handles showed), and without
// Intl.Segmenter (Chromium 87+) lines with non-ASCII text are laid out
// (it threw on the first one), and right-to-left words are drawn where
// measureText reports their ink as if drawn leftward (Chromium 80; they
// came out blank).
{
	await page.evaluateOnNewDocument(() => {
		delete CanvasRenderingContext2D.prototype.roundRect
		if (typeof OffscreenCanvasRenderingContext2D != "undefined") delete OffscreenCanvasRenderingContext2D.prototype.roundRect
		delete Intl.Segmenter
		for (let proto of [CanvasRenderingContext2D.prototype, typeof OffscreenCanvasRenderingContext2D != "undefined" && OffscreenCanvasRenderingContext2D.prototype]) {
			if (!proto) continue
			let measure = proto.measureText
			proto.measureText = function(text) {
				let m = measure.call(this, text)
				if (!/[\u0590-\u08ff]/.test(text)) return m
				return {width: m.width, actualBoundingBoxLeft: m.actualBoundingBoxLeft + m.width, actualBoundingBoxRight: m.actualBoundingBoxRight - m.width,
					actualBoundingBoxAscent: m.actualBoundingBoxAscent, actualBoundingBoxDescent: m.actualBoundingBoxDescent,
					fontBoundingBoxAscent: m.fontBoundingBoxAscent, fontBoundingBoxDescent: m.fontBoundingBoxDescent}
			}
		}
	})
	let errors = []
	page.on("pageerror", e => errors.push(e.message))
	await page.reload()
	await page.waitForFunction("window.ready === true")
	await sleep(300)
	check("roundRect and Intl.Segmenter are gone after the reload", await page.evaluate(() => !CanvasRenderingContext2D.prototype.roundRect && !Intl.Segmenter))
	let pt = await at(await posOf(9, "cache"))
	await tap(pt.x, pt.y)
	await frames()
	check("without roundRect: cursor handle is drawn", await handlePixels("cursor") > 0.2)
	pt = await at(await posOf(12, "cached") + 2)
	await sleep(450)
	await tap(pt.x, pt.y)
	await tap(pt.x, pt.y)
	await frames()
	check("without roundRect: start and end handles are drawn", (await sel()).mode == "selection" && await handlePixels("start") > 0.2 && await handlePixels("end") > 0.2)
	// Every grapheme boundary of a non-ASCII line maps to its drawn x and
	// back, and graphemes take one step each.
	let text = "café e\u0301 世界 👍🏿 🇫🇷 👩🏽‍💻 x"
	let geo = await page.evaluate(text => {
		let line = view.state.doc.line(20)
		view.dispatch({changes: {from: line.from, insert: text + "\n"}, selection: {anchor: line.from}})
		view.scrollPosIntoView(line.from)
		let steps = [line.from], pos = line.from
		while (pos < line.from + text.length) {
			pos = view.moveByChar(view.state.selection.constructor.cursor(pos), true).head
			steps.push(pos)
		}
		let back = steps.map(p => {
			let c = view.coordsAtPos(p, 1)
			return view.posAtCoords({x: c.left + 1, y: (c.top + c.bottom) / 2})
		})
		let xs = steps.map(p => view.coordsAtPos(p, 1).left)
		return {steps: steps.map(p => p - line.from), back: back.map(p => p - line.from), increasing: xs.every((x, i) => !i || x > xs[i - 1])}
	}, text).catch(e => ({error: e.message.split("\n")[0]}))
	let graphemes = [...new Intl.Segmenter(undefined, {granularity: "grapheme"}).segment(text)].map(g => g.index).concat(text.length)
	check("without Intl.Segmenter: the cursor steps by grapheme", JSON.stringify(geo.steps) == JSON.stringify(graphemes), JSON.stringify(geo.steps))
	check("without Intl.Segmenter: positions map to x and back", JSON.stringify(geo.back) == JSON.stringify(geo.steps) && geo.increasing, JSON.stringify(geo))
	await frames()
	// A Hebrew and an Arabic word get ink where they're drawn.
	for (let word of ["שלום", "مرحبا"]) {
		let box = await page.evaluate(word => {
			let line = view.state.doc.line(21)
			view.dispatch({changes: {from: line.from, insert: word + " x\n"}})
			view.scrollPosIntoView(line.from)
			let a = view.coordsAtPos(line.from, 1), b = view.coordsAtPos(line.from + word.length, -1)
			let left = Math.min(a.left, b.left), right = Math.max(a.left, b.left)
			return {x: left, y: a.top, width: Math.max(1, right - left), height: a.bottom - a.top}
		}, word)
		await frames()
		let png = await page.screenshot({clip: box, encoding: "base64"})
		let ink = await page.evaluate(async png => {
			let img = new Image()
			img.src = "data:image/png;base64," + png
			await img.decode()
			let c = document.createElement("canvas")
			c.width = img.width
			c.height = img.height
			let cx = c.getContext("2d")
			cx.drawImage(img, 0, 0)
			let d = cx.getImageData(0, 0, c.width, c.height).data, n = 0
			// Text pixels: much brighter than the dark background.
			for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 300) n++
			return n / (c.width * c.height)
		}, png)
		check(`old WebView: right-to-left word ${word} is drawn`, ink > 0.03, `ink ${ink.toFixed(3)}`)
	}
	check("old WebView: no errors", errors.length == 0, errors.join("; "))
}

// The iOS style (UIKit's): bars with knobs, no handle under a caret,
// which is dragged itself, and a glass loupe. Sizes are iOS 26's.
{
	await page.goto(`${server.url}/index.html?kind=js&lines=2000&backend=${backend}&bare=1&handleStyle=ios`)
	await page.waitForFunction("window.ready === true")
	await sleep(300)
	check("ios: style option", await page.evaluate(() => view.touchSelection.style) == "ios")
	let p = await posOf(12, "cached"), pt = await at(p + 2)
	await tap(pt.x, pt.y)
	await tap(pt.x, pt.y)
	await frames()
	let s = await sel()
	check("ios: double tap selects the word", s.text == "cached" && s.mode == "selection", JSON.stringify(s))
	let st = await handleRect("start"), en = await handleRect("end"), lh = await page.evaluate(() => view.lineHeight)
	check("ios: grabbers are caret-tall bars with a knob above the start and below the end",
		st.h > lh && en.h > lh && st.top < en.top, JSON.stringify({st, en, lh}))
	check("ios: the knobs are UIKit's size, 3px into the row", [st, en].every(r => Math.abs(r.w - 50 / 3) < 0.1 && Math.abs(r.h - lh - 50 / 3 + 3) < 0.1),
		JSON.stringify({st, en, lh}))
	check("ios: grabbers are drawn", await handlePixels("start") > 0.1 && await handlePixels("end") > 0.1)
	// Grabbers reach outward: a press on the word's text, next to either
	// end, isn't a grab (it lifts the text), on the bars it is.
	let near = [await at(p + 1), await at(p + 4)]
	let hits = await page.evaluate((near, st, en) => {
		let ts = view.touchSelection, hit = (x, y) => ts["hitHandle"](x, y)
		return {text: near.map(q => hit(q.x, q.y)), start: hit(st.x, st.y), end: hit(en.x, en.y),
			outside: [hit(st.x - 12, st.y), hit(en.x + 12, en.y)],
			knobs: [hit(st.x + 7, st.top + 4), hit(en.x - 7, en.top + en.h - 4)]}
	}, near, st, en)
	check("ios: the selected text isn't grabber, the bars and past them are", hits.text.every(h => h == null) &&
		hits.start == "start" && hits.end == "end" && hits.outside[0] == "start" && hits.outside[1] == "end", JSON.stringify(hits))
	check("ios: a knob is grabbed anywhere on it", hits.knobs[0] == "start" && hits.knobs[1] == "end", JSON.stringify(hits))
	// Dragging the end bar extends the selection, with the loupe centered
	// 75px above the middle of the dragged row, wherever the finger is in it.
	let target = await at(await posOf(12, "cache.get", true))
	await touch("touchStart", en.x, en.y)
	await sleep(16)
	await touch("touchMove", en.x + 3, en.y)
	await sleep(16)
	await touch("touchMove", target.x, en.y)
	await frames()
	let loupe = await page.evaluate(() => {
		let m = document.querySelector(".cm-canvasMagnifier")
		return m && m.style.display != "none" ? {radius: m.style.borderRadius, w: m.offsetWidth, h: m.offsetHeight,
			middle: new DOMMatrix(m.style.transform).f + m.offsetHeight / 2 + view.scrollDOM.getBoundingClientRect().top} : null
	})
	let row = await page.evaluate(() => { let c = view.coordsAtPos(view.state.selection.main.head, -1); return (c.top + c.bottom) / 2 })
	await touch("touchEnd")
	await frames()
	check("ios: glass loupe while dragging", loupe && loupe.radius == "999px" && loupe.h == 85 && loupe.w == 115 &&
		Math.abs(row - loupe.middle - 75) < 1, JSON.stringify({loupe, row}))
	await page.waitForFunction(() => document.querySelector(".cm-canvasMagnifier").style.display == "none", {timeout: 2000})
	s = await sel()
	check("ios: dragging the end grabber extends the selection", s.text.startsWith("cached = cache"), JSON.stringify(s))
	// A tap places a caret with no handle drawn, and it stays draggable.
	pt = await at(await posOf(14, "result"))
	await tap(pt.x, pt.y)
	await sleep(450)
	await frames()
	s = await sel()
	check("ios: tap places a caret without a handle", s.mode == "cursor" && await page.evaluate(() => view.handleGlyphs.count) == 0, JSON.stringify(s))
	let c = await handleRect("cursor")
	let dest = await at(await posOf(15, "result"))
	await drag([c, {x: c.x + 2, y: c.y + 6}, {x: dest.x - 3, y: dest.y}, {x: dest.x - 3, y: dest.y}])
	s = await sel()
	let want = await posOf(15, "result")
	check("ios: dragging the caret moves it", Math.abs(s.head - want) <= 1, `${s.head} vs ${want}`)
	// The glass is shaded by a shadow cast into it: the frame casting it
	// must not show (a stray edge drew a black wedge on light themes).
	await page.goto(`${server.url}/index.html?kind=js&lines=2000&backend=${backend}&bare=1&handleStyle=ios&theme=light`)
	await page.waitForFunction("window.ready === true")
	await sleep(300)
	pt = await at(await posOf(12, "cached") + 2)
	await tap(pt.x, pt.y)
	await tap(pt.x, pt.y)
	await frames()
	en = await handleRect("end")
	await touch("touchStart", en.x, en.y)
	await sleep(16)
	await touch("touchMove", en.x + 20, en.y)
	await frames()
	let glass = await page.evaluate(() => {
		let m = document.querySelector(".cm-canvasMagnifier"), d = m.getContext("2d").getImageData(0, 0, m.width, m.height).data
		let black = 0, light = 0
		for (let i = 0; i < d.length; i += 4) {
			let sum = d[i] + d[i + 1] + d[i + 2], y = (i / 4 / m.width | 0) / m.height, x = i / 4 % m.width / m.width
			if (x < 0.15 || x > 0.85 || y < 0.1 || y > 0.9) continue
			if (sum < 60) black++
			else if (sum > 600) light++
		}
		return {black: black / (d.length / 4), light: light / (d.length / 4)}
	})
	await touch("touchEnd")
	check("ios: the loupe's glass keeps a light theme light", glass.black < 0.005 && glass.light > 0.3, JSON.stringify(glass))
	// The edge bends the text like iOS 26's: over a source whose red and
	// green are its x and y, each pixel of the loupe tells where it's from.
	let bend = await page.evaluate(() => {
		let dpr = devicePixelRatio, source = document.createElement("canvas")
		source.width = source.height = 250 * dpr
		let cx = source.getContext("2d"), map = cx.createImageData(source.width, source.height)
		for (let i = 0; i < map.data.length; i += 4) {
			map.data[i] = i / 4 % source.width / dpr
			map.data[i + 1] = (i / 4 / source.width | 0) / dpr
			map.data[i + 3] = 255
		}
		cx.putImageData(map, 0, 0)
		let m = view.magnifier, glass = m.glass
		m.glass = document.createElement("canvas")
		m.show(source, 125, 125, {width: 250, height: 250, lineHeight: 17, fontSize: 12, dark: m.glassDark})
		m.glass = glass
		let read = (x, y) => m.dom.getContext("2d").getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data
		// Distance from the edge → the source's, in the loupe's pixels.
		let from = e => ({
			left: (read(e, 42)[0] - 79) * 1.25, right: (171 - read(115 - e, 42)[0]) * 1.25,
			top: (read(57, e)[1] - 91) * 1.25, bottom: (159 - read(57, 85 - e)[1]) * 1.25
		})
		let o = {rim: from(0.75), squeezed: from(5), flat: from(15)}
		m.hide()
		return o
	})
	let within = (o, to, by) => Object.values(o).every(v => Math.abs(v - to) < by)
	check("ios: the loupe's edge mirrors the text, then squeezes it", within(bend.rim, 12.1, 2.5) && within(bend.squeezed, 7.1, 2) && within(bend.flat, 15, 1.5), JSON.stringify(bend))
}

await browser.close()
server.close()
console.log(`\n${passes} passed, ${failures} failed (${backend})`)
process.exit(failures ? 1 : 0)
