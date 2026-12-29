// Browser tests for text input with real key events, IME composition
// and clipboard events, running stock CodeMirror keymaps, history and
// closeBrackets against the canvas view. Run after `bun run demo:build`:
//
//   node test/browser/input.mjs [--input=editcontext|textarea] [--backend=webgl2|webgpu]

import {launch, parseArgs, phonePage, serveDemo, sleep} from "../../bench/harness.mjs"

const args = parseArgs()
const input = args.input ?? "editcontext"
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
await page.goto(`${server.url}/index.html?kind=js&lines=300&backend=${backend}&input=${input}&bare=1`)
await page.waitForFunction("window.ready === true")
await sleep(200)
const frames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
const mod = await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta" : "Control")

// Put the cursor at the end of a fresh empty line and focus with a tap.
async function freshLine(text = "") {
	await page.evaluate(text => {
		let line = view.state.doc.line(3)
		view.dispatch({changes: {from: line.from, insert: text + "\n"}, selection: {anchor: line.from + text.length}})
		view.scrollTop = 0
	}, text)
	await frames()
	let c = await page.evaluate(() => {
		let c = view.coordsAtPos(view.state.selection.main.head)
		return {x: c.left + 1, y: (c.top + c.bottom) / 2}
	})
	await cdp.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x: c.x, y: c.y, id: 1}]})
	await sleep(20)
	await cdp.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []})
	await frames()
	await page.evaluate(text => {
		let line = view.state.doc.line(3)
		view.dispatch({selection: {anchor: line.from + text.length}})
	}, text)
}
const line3 = () => page.evaluate(() => view.state.doc.line(3).text)
const lineText = n => page.evaluate(n => view.state.doc.line(n).text, n)
const head = () => page.evaluate(() => {
	let h = view.state.selection.main.head, l = view.state.doc.lineAt(h)
	return {line: l.number, col: h - l.from}
})

check(`input kind is ${input}`, await page.evaluate(() => view.input.kind) == input)

await freshLine()
check("tap focuses the input element", await page.evaluate(() => view.hasFocus))

await page.keyboard.type("let x = 1")
check("typing inserts text", await line3() == "let x = 1", JSON.stringify(await line3()))

await freshLine("call")
await page.keyboard.type("(")
check("closeBrackets adds the closing bracket", await line3() == "call()", JSON.stringify(await line3()))
await page.keyboard.type("a)")
check("typing the closing bracket steps over it", await line3() == "call(a)", JSON.stringify(await line3()))

await freshLine("fn")
await page.keyboard.type("{")
await page.keyboard.press("Enter")
check("Enter between brackets indents", await lineText(4) == "  " && await lineText(5) == "}",
	JSON.stringify([await line3(), await lineText(4), await lineText(5)]))

await freshLine("abcdef")
await page.keyboard.press("Backspace")
await page.keyboard.press("Backspace")
check("Backspace deletes backward", await line3() == "abcd", JSON.stringify(await line3()))
await page.keyboard.press("ArrowLeft")
await page.keyboard.press("ArrowLeft")
check("ArrowLeft moves the cursor", (await head()).col == 2, JSON.stringify(await head()))
await page.keyboard.press("Delete")
check("Delete deletes forward", await line3() == "abd", JSON.stringify(await line3()))
await page.keyboard.press("End")
check("End goes to line end", (await head()).col == 3, JSON.stringify(await head()))
await page.keyboard.press("Home")
check("Home goes to line start", (await head()).col == 0, JSON.stringify(await head()))
await page.keyboard.press("ArrowDown")
check("ArrowDown moves to the next line", (await head()).line == 4, JSON.stringify(await head()))
await page.keyboard.press("ArrowUp")
check("ArrowUp moves back", (await head()).line == 3, JSON.stringify(await head()))

await freshLine("undo")
await page.keyboard.type(" me")
await sleep(600)
await page.keyboard.down(mod)
await page.keyboard.press("z")
await page.keyboard.up(mod)
check("Mod-z undoes typing", await line3() == "undo", JSON.stringify(await line3()))
await page.keyboard.down(mod)
await page.keyboard.down("Shift")
await page.keyboard.press("z")
await page.keyboard.up("Shift")
await page.keyboard.up(mod)
check("Mod-Shift-z redoes", await line3() == "undo me", JSON.stringify(await line3()))

await freshLine("sel")
await page.keyboard.down(mod)
await page.keyboard.press("a")
await page.keyboard.up(mod)
let all = await page.evaluate(() => [view.state.selection.main.from, view.state.selection.main.to, view.state.doc.length])
check("Mod-a selects all", all[0] == 0 && all[1] == all[2], JSON.stringify(all))

// IME composition (e.g. a Japanese keyboard): composing text shows up
// live, gets an underline, and commits.
await freshLine("ime ")
await cdp.send("Input.imeSetComposition", {text: "に", selectionStart: 1, selectionEnd: 1})
await frames()
let mid = await page.evaluate(() => ({text: view.state.doc.line(3).text, composing: view.composing, underline: view.overRects.count}))
check("composition text is inserted live", mid.text == "ime に", JSON.stringify(mid))
await cdp.send("Input.imeSetComposition", {text: "にほ", selectionStart: 2, selectionEnd: 2})
await frames()
check("composition updates in place", await line3() == "ime にほ", JSON.stringify(await line3()))
await cdp.send("Input.insertText", {text: "日本"})
await frames()
check("composition commits", await line3() == "ime 日本", JSON.stringify(await line3()))
let after = await page.evaluate(() => ({composing: view.composing, underline: view.overRects.count}))
check("composition state ends", !after.composing, JSON.stringify(after))

// Several cursors: a composition, and a deletion a virtual keyboard
// sends without key events, apply at every cursor.
await freshLine("aa")
await page.evaluate(() => {
	let l3 = view.state.doc.line(3)
	view.dispatch({changes: {from: l3.to + 1, insert: "bb\n"}})
	let ES = view.state.selection.constructor
	view.dispatch({selection: ES.create([ES.cursor(view.state.doc.line(3).to), ES.cursor(view.state.doc.line(4).to)], 0)})
})
await frames()
await cdp.send("Input.imeSetComposition", {text: "に", selectionStart: 1, selectionEnd: 1})
await frames()
await cdp.send("Input.imeSetComposition", {text: "にほ", selectionStart: 2, selectionEnd: 2})
await frames()
check("composition shows at every cursor", await line3() == "aaにほ" && await lineText(4) == "bbにほ",
	JSON.stringify([await line3(), await lineText(4)]))
await cdp.send("Input.insertText", {text: "日本"})
await frames()
check("composition commits at every cursor", await line3() == "aa日本" && await lineText(4) == "bb日本",
	JSON.stringify([await line3(), await lineText(4)]))
await page.evaluate(input => {
	if (input == "editcontext") {
		let ctx = view.input.context, off = view.state.selection.main.head - view.input.from
		ctx.updateText(off - 1, off, "")
		ctx.updateSelection(off - 1, off - 1)
		ctx.dispatchEvent(new TextUpdateEvent("textupdate", {updateRangeStart: off - 1, updateRangeEnd: off, text: "", selectionStart: off - 1, selectionEnd: off - 1}))
	} else {
		let ta = view.contentDOM, i = ta.selectionStart
		ta.value = ta.value.slice(0, i - 1) + ta.value.slice(i)
		ta.setSelectionRange(i - 1, i - 1)
		ta.dispatchEvent(new InputEvent("input", {inputType: "deleteContentBackward", bubbles: true}))
	}
}, input)
await frames()
check("a keyless deletion applies at every cursor", await line3() == "aa日" && await lineText(4) == "bb日",
	JSON.stringify([await line3(), await lineText(4)]))
await page.keyboard.press("Escape")

// Clipboard events.
await freshLine("paste:")
await page.evaluate(() => {
	let dt = new DataTransfer()
	dt.setData("text/plain", " pasted\r\ntext")
	view.contentDOM.dispatchEvent(new ClipboardEvent("paste", {clipboardData: dt, bubbles: true, cancelable: true}))
})
check("paste inserts (normalizing line breaks)", await line3() == "paste: pasted" && await lineText(4) == "text",
	JSON.stringify([await line3(), await lineText(4)]))
let copied = await page.evaluate(() => {
	let line = view.state.doc.line(3)
	view.dispatch({selection: {anchor: line.from, head: line.from + 5}})
	let dt = new DataTransfer()
	view.contentDOM.dispatchEvent(new ClipboardEvent("copy", {clipboardData: dt, bubbles: true, cancelable: true}))
	return dt.getData("text/plain")
})
check("copy puts the selection on the clipboard", copied == "paste", JSON.stringify(copied))
let cut = await page.evaluate(() => {
	let dt = new DataTransfer()
	view.contentDOM.dispatchEvent(new ClipboardEvent("cut", {clipboardData: dt, bubbles: true, cancelable: true}))
	return [dt.getData("text/plain"), view.state.doc.line(3).text]
})
check("cut copies and deletes", cut[0] == "paste" && cut[1] == ": pasted", JSON.stringify(cut))

// Clipboard filters (EditorView.clipboardInputFilter / clipboardOutputFilter).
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
await freshLine("filters:")
let filtered = await page.evaluate(() => {
	let event = (type, text) => {
		let dt = new DataTransfer()
		if (text != null) dt.setData("text/plain", text)
		view.contentDOM.dispatchEvent(new ClipboardEvent(type, {clipboardData: dt, bubbles: true, cancelable: true}))
		return dt.getData("text/plain")
	}
	event("paste", " ab\r\ncd")
	let pasted = [view.state.doc.line(3).text, view.state.doc.line(4).text]
	let line = view.state.doc.line(3)
	view.dispatch({selection: {anchor: line.from, head: line.from + 7}})
	let copied = event("copy")
	let cut = event("cut")
	let after = view.state.doc.line(3).text
	window.clipFilters = false
	return {pasted, copied, cut, after}
})
check("paste runs the input filters, in order", filtered.pasted[0] == "filters: AB" && filtered.pasted[1] == "CD-up", JSON.stringify(filtered.pasted))
check("copy runs the output filters", filtered.copied == "<filters>", JSON.stringify(filtered.copied))
check("cut runs the output filters and deletes the selection", filtered.cut == "<filters>" && filtered.after == ": AB", JSON.stringify(filtered))

// The cursor blinks while focused and hides on blur.
let blink = await page.evaluate(async () => {
	let seen = new Set()
	for (let i = 0; i < 16; i++) {
		seen.add(view.cursorOn)
		await new Promise(r => setTimeout(r, 100))
	}
	view.contentDOM.blur()
	await new Promise(r => setTimeout(r, 50))
	return {toggled: seen.size == 2, focusedAfterBlur: view.hasFocus}
})
check("cursor blinks while focused", blink.toggled)
check("blur removes focus", !blink.focusedAfterBlur)

// Atomic ranges (EditorView.atomicRanges): arrows and deletion step
// over them, as in CodeMirror.
await freshLine("let value = placeholder;")
await page.evaluate(() => {
	window.atoms = []
	let {EditorView, StateEffect, Decoration} = cmApi, mark = Decoration.mark({})
	view.dispatch({effects: StateEffect.appendConfig.of(EditorView.atomicRanges.of(() => Decoration.set(window.atoms.map(([a, b]) => mark.range(a, b)), true)))})
	let l = view.state.doc.line(3)
	window.atoms = [[l.from + 12, l.from + 23]]
	view.dispatch({changes: {from: l.to, insert: "\n" + "x".repeat(24)}, selection: {anchor: l.from + 12}})
	view.focus()
})
await frames()
check("a CanvasView counts as an EditorView (instanceof)", await page.evaluate(() => view instanceof cmApi.EditorView && !(({}) instanceof cmApi.EditorView)))
await page.keyboard.press("ArrowRight")
check("atomic: ArrowRight steps over the range", (await head()).col == 23, JSON.stringify(await head()))
await page.keyboard.press("ArrowLeft")
check("atomic: ArrowLeft steps back over it", (await head()).col == 12, JSON.stringify(await head()))
await page.evaluate(() => { let l = view.state.doc.line(4); view.dispatch({selection: {anchor: l.from + 15}}) })
await page.keyboard.press("ArrowUp")
let up = await head()
check("atomic: ArrowUp into the range lands on its edge", up.line == 3 && up.col == 12, JSON.stringify(up))
await page.evaluate(() => { let l = view.state.doc.line(3); view.dispatch({selection: {anchor: l.from + 23}}) })
await page.keyboard.press("Backspace")
check("atomic: Backspace deletes the whole range", await line3() == "let value = ;", JSON.stringify(await line3()))
await page.evaluate(() => { window.atoms = [] })
await page.keyboard.type("v")
check("atomic: typing after the deletion goes to the cursor", await line3() == "let value = v;", JSON.stringify(await line3()))

// Deleting lines at the end while scrolled to the end follows the text,
// like a DOM scroller the browser clamps: the cursor stays at the
// bottom, no blank band grows under it, and nothing jumps on the next
// scroll (canvas-view#6).
{
	let docLen = await page.evaluate(() => {
		let len = view.state.doc.length
		view.reconfigure({scrollPastEnd: 0})
		let tail = "\na".repeat(30)
		view.dispatch({changes: {from: len, insert: tail}, selection: {anchor: len + tail.length}})
		view.focus()
		view.scrollTop = 1e9
		return len
	})
	await frames()
	let at = () => page.evaluate(() => {
		let c = view.coordsAtPos(view.state.selection.main.head)
		return {top: view.scrollTop, max: view.maxScrollTop, y: c.top - view.scrollDOM.getBoundingClientRect().top}
	})
	let start = await at(), steps = []
	for (let i = 0; i < 20; i++) {
		await page.keyboard.press("Backspace")
		await frames()
		steps.push(await at())
	}
	let last = steps[steps.length - 1]
	check("deleting at the end keeps the view at the end", start.top == start.max && steps.every(s => s.top == s.max), JSON.stringify({start, last}))
	check("deleting at the end keeps the cursor at the bottom", steps.every(s => Math.abs(s.y - start.y) < 1), JSON.stringify(steps.map(s => Math.round(s.y))))
	await page.evaluate(() => { view.scrollTop = view.scrollTop + 1 })
	await frames()
	let after = await at()
	check("no jump on the next scroll", Math.abs(after.y - last.y) < 1, JSON.stringify({last, after}))
	await page.evaluate(len => {
		view.dispatch({changes: {from: len, to: view.state.doc.length}})
		view.reconfigure({scrollPastEnd: 1})
	}, docLen)
}

// Input handlers that dispatch an array of transactions, like the HTML
// and JSX autoCloseTags.
{
	let htmlPage = await phonePage(browser)
	await htmlPage.goto(`${server.url}/index.html?kind=html&lines=20&backend=${backend}&input=${input}&bare=1`)
	await htmlPage.waitForFunction("window.ready === true")
	await htmlPage.evaluate(() => {
		let end = view.state.doc.length
		view.dispatch({changes: {from: end, insert: "\n"}, selection: {anchor: end + 1}})
		view.focus()
	})
	await htmlPage.keyboard.type("<section>")
	let closed = await htmlPage.evaluate(() => {
		let {head} = view.state.selection.main, line = view.state.doc.lineAt(head)
		return {text: line.text, col: head - line.from}
	})
	check("autoCloseTags inserts the closing tag", closed.text == "<section></section>" && closed.col == 9, JSON.stringify(closed))
	await htmlPage.close()
}

// A long selection (Acode#3376): the textarea holds a stand-in for it,
// not its text, and everything a keyboard does to it applies to the
// whole selection.
{
	let big = await phonePage(browser)
	let bcdp = await big.createCDPSession()
	await big.goto(`${server.url}/index.html?kind=js&lines=3000&backend=${backend}&input=${input}&bare=1`)
	await big.waitForFunction("window.ready === true")
	let settle = () => big.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 20)))))
	// Lines 100 to `last` selected, in a document that's the same each time.
	let original = await big.evaluate(() => view.state.doc.toString())
	let select = async (last = 2000, backward = false) => {
		await big.evaluate((original, last, backward) => {
			if (view.state.doc.toString() != original)
				view.dispatch({changes: {from: 0, to: view.state.doc.length, insert: original}})
			let from = view.state.doc.line(100).from, to = view.state.doc.line(last).to
			window.range = {from, to}
			view.dispatch({selection: backward ? {anchor: to, head: from} : {anchor: from, head: to}})
			view.focus()
		}, original, last, backward)
		await settle()
	}
	/// Whether the document is the original with the selection replaced by
	/// `text` ("$" stands for the selected text), and the cursor's offset from
	/// the selection's start.
	let replaced = async text => {
		await settle()
		return big.evaluate((original, text) => {
			let {from, to} = window.range, doc = view.state.doc.toString(), sel = view.state.selection.main
			let want = original.slice(0, from) + text.split("$").join(original.slice(from, to)) + original.slice(to)
			return {ok: doc == want, length: doc.length - want.length, anchor: sel.anchor - from, head: sel.head - from, size: to - from}
		}, original, text)
	}
	let r

	await select()
	await big.keyboard.type("x")
	r = await replaced("x")
	check("long selection: typing replaces all of it", r.ok && r.head == 1 && r.anchor == 1, JSON.stringify(r))
	await big.keyboard.type("yz")
	r = await replaced("xyz")
	check("long selection: typing goes on after it", r.ok && r.head == 3, JSON.stringify(r))
	await big.keyboard.down(mod)
	await big.keyboard.press("z")
	await big.keyboard.up(mod)
	r = await replaced("$")
	check("long selection: undo brings it back", r.ok, JSON.stringify(r))

	await select(2000, true)
	await big.keyboard.press("Backspace")
	r = await replaced("")
	check("long selection: Backspace deletes it", r.ok && r.head == 0, JSON.stringify(r))
	await select()
	await big.keyboard.type("(")
	r = await replaced("($)")
	check("long selection: closeBrackets wraps it", r.ok && r.anchor == 1 && r.head == 1 + r.size, JSON.stringify(r))
	await select()
	await big.keyboard.press("ArrowLeft")
	r = await replaced("$")
	check("long selection: an arrow collapses it", r.ok && r.anchor == 0 && r.head == 0, JSON.stringify(r))

	await select()
	await bcdp.send("Input.imeSetComposition", {text: "に", selectionStart: 1, selectionEnd: 1})
	r = await replaced("に")
	check("long selection: a composition replaces it", r.ok && r.head == 1, JSON.stringify(r))
	await bcdp.send("Input.imeSetComposition", {text: "にほ", selectionStart: 2, selectionEnd: 2})
	r = await replaced("にほ")
	check("long selection: the composition goes on", r.ok && r.head == 2, JSON.stringify(r))
	await bcdp.send("Input.insertText", {text: "日本"})
	r = await replaced("日本")
	check("long selection: the composition commits", r.ok && r.head == 2 && !await big.evaluate(() => view.composing), JSON.stringify(r))
	await big.keyboard.type("!")
	r = await replaced("日本!")
	check("long selection: typing after the composition", r.ok && r.head == 3, JSON.stringify(r))

	// Selected backward (the window or stand-in is at its other end).
	await select(2000, true)
	await big.keyboard.type("xy")
	r = await replaced("xy")
	check("long backward selection: typing replaces it and goes on", r.ok && r.head == 2, JSON.stringify(r))
	await select(2000, true)
	await bcdp.send("Input.imeSetComposition", {text: "に", selectionStart: 1, selectionEnd: 1})
	await bcdp.send("Input.imeSetComposition", {text: "にほ", selectionStart: 2, selectionEnd: 2})
	await bcdp.send("Input.insertText", {text: "日本"})
	await big.keyboard.type("!")
	r = await replaced("日本!")
	check("long backward selection: a composition replaces it", r.ok && r.head == 3, JSON.stringify(r))
	// Typing the character the selection starts with.
	await select()
	let first = await big.evaluate(() => view.state.sliceDoc(window.range.from, window.range.from + 1))
	await bcdp.send("Input.imeSetComposition", {text: first, selectionStart: 1, selectionEnd: 1})
	await bcdp.send("Input.imeSetComposition", {text: first + "k", selectionStart: 2, selectionEnd: 2})
	await bcdp.send("Input.insertText", {text: first + "k"})
	await big.keyboard.type("!")
	r = await replaced(first + "k!")
	check("long selection: replaced by the character it starts with", r.ok && r.head == 3, JSON.stringify({first, r}))
	await select()
	await big.evaluate(() => view.dispatch({effects: window.cmApi.readOnlyCompartment.reconfigure(window.cmApi.EditorState.readOnly.of(true))}))
	await bcdp.send("Input.insertText", {text: "q"})
	r = await replaced("$")
	check("long selection: read-only keeps all of it", r.ok && r.anchor == 0 && r.head == r.size, JSON.stringify(r))
	await big.evaluate(() => view.dispatch({effects: window.cmApi.readOnlyCompartment.reconfigure(window.cmApi.EditorState.readOnly.of(false))}))
	if (input == "editcontext") {
		await select()
		await big.keyboard.type("(")
		await big.keyboard.type("x")
		let synced = await big.evaluate(() => {
			let i = view.input
			return i.context.text == view.state.doc.sliceString(i.from, i.to) && i.context.selectionEnd == view.state.selection.main.head - i.from
		})
		check("long selection: the context stays in sync", synced)
	}

	await select()
	let clip = await big.evaluate(() => ["copy", "cut"].map(type => {
		let dt = new DataTransfer(), {from, to} = window.range, text = view.state.sliceDoc(from, to)
		view.contentDOM.dispatchEvent(new ClipboardEvent(type, {clipboardData: dt, bubbles: true, cancelable: true}))
		return dt.getData("text/plain") == text
	}))
	r = await replaced("")
	check("long selection: copy and cut take all of it", clip[0] && clip[1] && r.ok, JSON.stringify({clip, r}))

	await select()
	await sleep(100)
	await big.evaluate(() => { view.contentDOM.blur(); view.focus() })
	await sleep(100)
	r = await replaced("$")
	check("long selection: kept while nothing is typed", r.ok && r.anchor == 0 && r.head == r.size, JSON.stringify(r))
	await select(2000, true)
	await sleep(100)
	r = await replaced("$")
	check("long selection: kept backward too", r.ok && r.head == 0 && r.anchor == r.size, JSON.stringify(r))

	if (input == "textarea") {
		let el = () => big.evaluate(() => {
			let el = view.input.element, m = view.state.selection.main
			return {length: el.value.length, selected: el.selectionEnd - el.selectionStart,
				same: el.value.slice(el.selectionStart, el.selectionEnd) == view.state.sliceDoc(m.from, m.to)}
		})
		await select(130)
		let short = await el()
		check("a short selection is in the textarea as it is", short.same && short.selected > 500, JSON.stringify(short))
		// Growing it line by line, as a handle drag does.
		let sets = await big.evaluate(() => {
			let el = view.input.element, proto = HTMLTextAreaElement.prototype, value = Object.getOwnPropertyDescriptor(proto, "value")
			let sets = [], longest = 0, count = () => sets.push(el.value.length)
			Object.defineProperty(el, "value", {configurable: true, get() { return value.get.call(this) },
				set(v) { value.set.call(this, v); longest = Math.max(longest, v.length); count() }})
			let {from} = window.range, step = (a, b) => {
				let n = sets.length
				for (let l = a; l <= b; l++) view.dispatch({selection: {anchor: from, head: view.state.doc.line(l).to}, userEvent: "select.pointer"})
				return sets.length - n
			}
			step(131, 400)
			let late = step(401, 2500)
			delete el.value
			return {longest, late, now: el.value.length}
		})
		check("a growing selection doesn't rewrite the textarea", sets.late == 0 && sets.now == 1 && sets.longest < 8000, JSON.stringify(sets))

		// What virtual keyboards do without key events.
		let edit = f => big.evaluate(f => {
			let el = view.input.element
			new Function("el", f)(el)
			el.dispatchEvent(new InputEvent("input", {bubbles: true}))
		}, f)
		await select()
		await big.evaluate(() => document.execCommand("delete"))
		r = await replaced("")
		check("long selection: deleted by a keyboard without keys", r.ok && r.head == 0, JSON.stringify(r))
		await big.evaluate(() => document.execCommand("delete"))
		r = await big.evaluate(original => ({now: view.state.doc.length, before: original.length - (window.range.to - window.range.from)}), original)
		check("long selection: the text before it can be deleted next", r.now == r.before - 1, JSON.stringify(r))
		await select()
		await edit("let v = el.value; el.value = '\"' + v + '\"'; el.setSelectionRange(v.length + 2, v.length + 2)")
		r = await replaced('"$"')
		check("long selection: quoted by a keyboard", r.ok && r.head == r.size + 2, JSON.stringify(r))
		await select()
		await edit("el.setRangeText('ab', el.value.length, el.value.length, 'end')")
		r = await replaced("$ab")
		check("long selection: text added after it", r.ok && r.head == r.size + 2, JSON.stringify(r))
		await select()
		await edit("el.setRangeText('ab', 0, 0, 'end')")
		r = await replaced("ab$")
		check("long selection: text added before it", r.ok && r.head == 2, JSON.stringify(r))
		for (let [end, name] of [[false, "start"], [true, "end"]]) {
			await select()
			await big.evaluate(end => { let el = view.input.element, at = end ? el.value.length : 0; el.setSelectionRange(at, at) }, end)
			await sleep(100)
			r = await replaced("$")
			let ctx = await el()
			check(`long selection: a keyboard moves the caret to its ${name}`, r.ok && r.anchor == r.head && r.head == (end ? r.size : 0) && ctx.length > 1,
				JSON.stringify({r, ctx}))
		}
		await select()
		await big.evaluate(() => view.dispatch({effects: window.cmApi.readOnlyCompartment.reconfigure(window.cmApi.EditorState.readOnly.of(true))}))
		await edit("el.value = 'q'")
		r = await replaced("$")
		check("long selection: read-only keeps it", r.ok && r.anchor == 0 && r.head == r.size && (await el()).selected == 1, JSON.stringify(r))
	}
	await big.close()
}

// iOS: the textarea is laid out over the drawn text while focused, so the
// keyboard trackpad (holding the space bar) hit-tests real positions.
if (input == "textarea") {
	check("not mirrored off iOS", await page.evaluate(() => view.input.mirrors) == false)
	let ios = await browser.newPage()
	await ios.emulate({
		viewport: {width: 412, height: 860, deviceScaleFactor: 3, isMobile: true, hasTouch: true},
		userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
	})
	let icdp = await ios.createCDPSession()
	await ios.goto(`${server.url}/index.html?kind=js&lines=300&backend=${backend}&input=textarea&bare=1`)
	await ios.waitForFunction("window.ready === true")
	await sleep(200)
	let iframes = () => ios.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 20)))))
	check("ios: mirrors", await ios.evaluate(() => view.input.mirrors && view.input.kind == "textarea"))
	check("ios: unfocused textarea stays out of the way", await ios.evaluate(() => view.input.element.style.pointerEvents) == "none")
	await ios.evaluate(() => { view.scrollTop = 20 * view.defaultLineHeight })
	await iframes()
	let at = await ios.evaluate(() => {
		let pos = view.state.doc.line(30).from + 6, c = view.coordsAtPos(pos)
		return {x: c.left + 2, y: (c.top + c.bottom) / 2, pos}
	})
	await icdp.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{x: at.x, y: at.y, id: 1}]})
	await sleep(20)
	await icdp.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []})
	await iframes()
	await sleep(50)
	let st = await ios.evaluate(at => {
		let el = view.input.element, hit = document.elementFromPoint(at.x, at.y)
		return {focus: document.activeElement == el, head: view.state.selection.main.head, hit: hit == el, pe: el.style.pointerEvents,
			first: view.state.doc.lineAt(view.input.from ?? 0).number, value: el.value.length}
	}, at)
	check("ios: a tap focuses and places the cursor", st.focus && st.head == at.pos, JSON.stringify(st))
	check("ios: focused, the textarea is over the text", st.hit && st.pe == "auto", JSON.stringify(st))
	// Its text sits where the canvas draws it: measure a copy of it.
	let off = await ios.evaluate(() => {
		let el = view.input.element, cs = getComputedStyle(el), box = el.getBoundingClientRect()
		let div = document.createElement("div")
		for (let p of ["font", "lineHeight", "letterSpacing", "tabSize", "whiteSpace", "paddingTop", "paddingLeft", "paddingRight", "paddingBottom", "boxSizing", "width", "height"])
			div.style[p] = cs[p]
		Object.assign(div.style, {position: "fixed", left: box.left + "px", top: box.top + "px", margin: "0", border: "0", visibility: "hidden"})
		div.textContent = el.value
		document.body.appendChild(div)
		let base = view.input.element.value, from = view.state.doc.toString().indexOf(base), worst = 0, n = 0
		for (let line = 22; line <= 34; line += 3) {
			let l = view.state.doc.line(line)
			for (let col of [0, 4, 9, 15]) {
				if (col > l.length) continue
				let r = document.createRange(), t = div.firstChild, o = l.from + col - from
				r.setStart(t, o); r.setEnd(t, Math.min(o + 1, t.length))
				let a = r.getClientRects()[0], c = view.coordsAtPos(l.from + col, 1)
				if (!a || !c) continue
				// x exactly; y as the middle of the row (a glyph box isn't the row's)
				worst = Math.max(worst, Math.abs(a.left - c.left), Math.abs((a.top + a.bottom) / 2 - (c.top + c.bottom) / 2))
				n++
			}
		}
		div.remove()
		return {worst, n}
	})
	check("ios: textarea text aligned with the drawn text", off.n > 10 && off.worst < 1.5, JSON.stringify(off))
	// The trackpad moves the textarea's selection.
	let sel = (a, b, dir) => ios.evaluate((a, b, dir) => {
		let el = view.input.element, base = view.state.doc.toString().indexOf(el.value)
		el.setSelectionRange(a - base, b - base, dir)
		document.dispatchEvent(new Event("selectionchange"))
		let m = view.state.selection.main
		return {anchor: m.anchor, head: m.head}
	}, a, b, dir)
	let p32 = await ios.evaluate(() => view.state.doc.line(32).from + 8)
	let r1 = await sel(p32, p32, "none")
	check("ios: trackpad moves the cursor", r1.anchor == p32 && r1.head == p32, JSON.stringify(r1))
	let r2 = await sel(p32 - 20, p32, "none")
	check("ios: second finger selects backward from the cursor", r2.anchor == p32 && r2.head == p32 - 20, JSON.stringify(r2))
	let r3 = await sel(p32, p32 + 7, "none")
	check("ios: and forward", r3.anchor == p32 && r3.head == p32 + 7, JSON.stringify(r3))
	let drawn = () => ios.evaluate(async () => {
		await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
		return {mode: view.touchSelection.mode, handles: view.handleGlyphs.count, cursors: view.cursorRects.count}
	})
	let d1 = await drawn()
	// Two shapes each: the grabber and its shadow.
	check("ios: a trackpad selection gets grabbers at both ends and no cursor", d1.mode == "selection" && d1.handles == 4 && d1.cursors == 0, JSON.stringify(d1))
	await sel(p32 + 3, p32 + 3, "none")
	let d2 = await drawn()
	check("ios: a trackpad caret gets no grabbers", d2.mode == "none" && d2.handles == 0 && d2.cursors > 0, JSON.stringify(d2))
	await sel(p32, p32 + 7, "none")
	await ios.evaluate(() => view.dispatch({selection: {anchor: view.state.selection.main.anchor, head: view.state.selection.main.head + 1}, userEvent: "select"}))
	let d3 = await drawn()
	check("ios: a keyboard selection change drops them", d3.mode == "none" && d3.cursors > 0, JSON.stringify(d3))
	// Past the editor's edge the document selection leaves the textarea:
	// the cursor steps a line that way and the textarea gets it back.
	let bottom = await ios.evaluate(() => {
		let rows = Math.floor(view.scrollDOM.clientHeight / view.defaultLineHeight)
		let n = view.lineBlockAtHeight(view.scrollTop + (rows - 2) * view.defaultLineHeight).from
		let pos = view.state.doc.lineAt(n).from + 2
		view.dispatch({selection: {anchor: pos}})
		return {pos, line: view.state.doc.lineAt(pos).number}
	})
	await iframes()
	let left = await ios.evaluate(() => {
		let out = document.createElement("div")
		out.textContent = "outside"
		document.body.appendChild(out)
		getSelection().collapse(out.firstChild, 0)
		document.dispatchEvent(new Event("selectionchange"))
		out.remove()
		let el = view.input.element, h = view.state.selection.main.head, l = view.state.doc.lineAt(h)
		return {line: l.number, col: h - l.from, len: l.length, focus: document.activeElement == el,
			back: view.state.doc.toString().indexOf(el.value) + el.selectionStart == h}
	})
	check("ios: leaving past the bottom steps a line down", left.line == bottom.line + 1 && left.col == Math.min(2, left.len) && left.focus && left.back, JSON.stringify({left, bottom}))
	// iOS lifts a drag from a long press on a draggable element: the
	// surface is draggable while there's a selection, and a drag only
	// takes text selected before the finger went down, pressed on.
	let word = await ios.evaluate(async () => {
		let n = 30
		while (!/\w/.test(view.state.doc.line(n).text)) n++
		let l = view.state.doc.line(n), m = /\w+/.exec(l.text), from = l.from + m.index, to = from + m[0].length
		view.dispatch({selection: {anchor: from, head: to}})
		await new Promise(r => setTimeout(r, 20))
		let c = view.coordsAtPos(from + 1)
		return {n, from, word: m[0], before: l.text, x: c.left + 1, y: (c.top + c.bottom) / 2, draggable: view.scrollDOM.draggable}
	})
	check("ios: the surface is draggable while there's a selection", word.draggable, JSON.stringify(word))
	let iosDrag = (x, y, target) => ios.evaluate((x, y, target, n) => {
		let dt = new DataTransfer()
		let fire = (type, el, x, y) => {
			let e = new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y})
			el.dispatchEvent(e)
			return e.defaultPrevented
		}
		let refused = fire("dragstart", view.scrollDOM, x, y)
		if (refused) return {refused}
		let data = dt.getData("text/plain"), line = view.state.doc.line(target), t = view.coordsAtPos(line.to)
		let tx = t.left + 4, ty = (t.top + t.bottom) / 2, el = document.elementFromPoint(tx, ty)
		let entered = fire("dragenter", el, tx, ty)
		fire("dragover", el, tx, ty)
		fire("drop", el, tx, ty)
		fire("dragend", view.scrollDOM, 0, 0)
		return {refused, data, entered, src: view.state.doc.line(n).text, dst: view.state.doc.line(target).text, target: line.text}
	}, x, y, target, word.n)
	let touch = async (type, x, y) => icdp.send("Input.dispatchTouchEvent", {type, touchPoints: type == "touchCancel" ? [] : [{x, y, id: 2}]})
	// iOS lifts no drag while a text field has focus, and only from a
	// mousedown it may send: a press held on the selection lets go of
	// focus, the long press claims the gesture, and WebKit's synthetic
	// mousedown isn't cancelled. Lifted without a drag, focus comes back.
	let mousedown = () => ios.evaluate(() => {
		let e = new MouseEvent("mousedown", {bubbles: true, cancelable: true})
		view.canvas.dispatchEvent(e)
		return e.defaultPrevented
	})
	await ios.evaluate(() => view.focus())
	let plainDown = await mousedown()
	await touch("touchStart", word.x, word.y)
	await new Promise(r => setTimeout(r, 330))
	let held = await ios.evaluate(() => ({focus: view.hasFocus, lifting: view.touchSelection.lifting}))
	await new Promise(r => setTimeout(r, 270))
	let lift = await ios.evaluate(() => ({focus: view.hasFocus, lifting: view.touchSelection.lifting}))
	let liftDown = await mousedown()
	await touch("touchEnd", word.x, word.y)
	await new Promise(r => setTimeout(r, 30))
	let after = await ios.evaluate(() => {
		let m = view.state.selection.main
		return {focus: view.hasFocus, from: m.from, to: m.to, lifting: view.touchSelection.lifting}
	})
	check("ios: a press held on the selection lets go of focus", !held.focus && !held.lifting, JSON.stringify(held))
	check("ios: the long press on the selection claims a lift", lift.lifting && !lift.focus, JSON.stringify(lift))
	check("ios: the drag's mousedown isn't cancelled while lifting", plainDown && !liftDown, JSON.stringify({plainDown, liftDown}))
	check("ios: lifted without a drag, focus and the selection come back", after.focus && !after.lifting &&
		after.from == word.from && after.to == word.from + word.word.length, JSON.stringify({after, word}))
	// WebKit's touch ids start anywhere in the int32 range: in Safari they
	// can be negative, and a press with one never lifted or selected.
	let negative = await ios.evaluate(async word => {
		let wait = ms => new Promise(r => setTimeout(r, ms))
		let fire = (type, x, y, pointerId) => document.elementFromPoint(x, y).dispatchEvent(new PointerEvent(type,
			{bubbles: true, cancelable: true, pointerType: "touch", pointerId, clientX: x, clientY: y}))
		let res = {}
		view.focus()
		fire("pointerdown", word.x, word.y, -1399470894)
		await wait(330)
		res.held = !view.hasFocus
		// A second finger doesn't take the gesture over.
		fire("pointerdown", word.x, word.y + 60, -1399470893)
		await wait(270)
		res.lifting = view.touchSelection.lifting
		fire("pointerup", word.x, word.y, -1399470894)
		res.focus = view.hasFocus
		let m = view.state.selection.main
		res.kept = m.from == word.from && m.to == word.from + word.word.length
		// Off a selection, the long press selects the word (-1 is an id too).
		view.dispatch({selection: {anchor: 0}})
		fire("pointerdown", word.x, word.y, -1)
		await wait(500)
		m = view.state.selection.main
		res.selected = view.state.sliceDoc(m.from, m.to)
		fire("pointerup", word.x, word.y, -1)
		view.dispatch({selection: {anchor: word.from, head: word.from + word.word.length}})
		return res
	}, word)
	check("ios: a press with a negative pointer id lifts the selection", negative.held && negative.lifting && negative.focus && negative.kept, JSON.stringify(negative))
	check("ios: a long press with a negative pointer id selects the word", negative.selected == word.word, JSON.stringify({negative, word}))
	// A finger held on a phone drifts: past the usual 8px slop, a press on
	// the selection still lifts instead of scrolling; elsewhere it scrolls.
	let drift = async (x, y) => {
		let top = await ios.evaluate(() => (view.focus(), view.scrollDOM.scrollTop))
		await touch("touchStart", x, y)
		for (let i = 1; i <= 4; i++) {
			await new Promise(r => setTimeout(r, 40))
			await touch("touchMove", x + (i % 2 ? 5 : -2), y + 4 * i)
		}
		await new Promise(r => setTimeout(r, 560))
		let r = await ios.evaluate(top => ({lifting: view.touchSelection.lifting, focus: view.hasFocus, scrolled: view.scrollDOM.scrollTop != top}), top)
		await touch("touchEnd", x + 2, y + 16)
		await new Promise(r => setTimeout(r, 30))
		await ios.evaluate(top => view.scrollDOM.scrollTop = top, top)
		return r
	}
	let drifted = await drift(word.x, word.y)
	check("ios: a press on the selection that drifts 16px still lifts", drifted.lifting && !drifted.focus && !drifted.scrolled, JSON.stringify(drifted))
	let lh = await ios.evaluate(() => view.defaultLineHeight)
	let driftedOff = await drift(word.x, word.y + 4 * lh)
	check("ios: the same drift off the selection scrolls", !driftedOff.lifting && driftedOff.scrolled, JSON.stringify(driftedOff))
	await ios.evaluate(w => view.dispatch({selection: {anchor: w.from, head: w.from + w.word.length}}), word)
	// Pressed elsewhere: the press would select a word, so no drag.
	await touch("touchStart", word.x, word.y + 3 * (await ios.evaluate(() => view.defaultLineHeight)))
	let offSel = await iosDrag(word.x, word.y + 3 * (await ios.evaluate(() => view.defaultLineHeight)), 36)
	await touch("touchCancel")
	check("ios: a press off the selection doesn't drag", offSel.refused, JSON.stringify(offSel))
	await ios.evaluate(() => view.dispatch({selection: {anchor: view.state.selection.main.anchor, head: view.state.selection.main.head}}))
	await touch("touchStart", word.x, word.y)
	let moved = await iosDrag(word.x, word.y, 36)
	await touch("touchCancel")
	check("ios: a long press on the selection drags its text out", !moved.refused && moved.data == word.word, JSON.stringify({moved, word}))
	check("ios: dropped in the editor, it moves", moved.entered && moved.dst == moved.target + word.word && moved.src == word.before.replace(word.word, ""), JSON.stringify({moved, word}))
	await ios.evaluate(() => view.input.element.blur())
	await iframes()
	check("ios: blurred, the textarea leaves the text", await ios.evaluate(() => view.input.element.style.pointerEvents) == "none")
	// Text dragged from another app onto the (unfocused) canvas.
	let dropped = await ios.evaluate(() => {
		let dt = new DataTransfer()
		dt.setData("text/plain", "fromNotes")
		let l = view.state.doc.line(28), c = view.coordsAtPos(l.from), x = c.left + 1, y = (c.top + c.bottom) / 2
		let target = document.elementFromPoint(x, y), prevented = {}
		for (let type of ["dragenter", "dragover", "drop"]) {
			let e = new DragEvent(type, {bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y})
			target.dispatchEvent(e)
			prevented[type] = e.defaultPrevented
		}
		return {target: target.tagName, prevented, line: view.state.doc.line(28).text}
	})
	check("ios: text from another app is accepted on dragenter and dropped in", dropped.target == "CANVAS" &&
		dropped.prevented.dragenter && dropped.prevented.dragover && dropped.prevented.drop && dropped.line.startsWith("fromNotes"), JSON.stringify(dropped))
	await ios.close()
}

// Typing latency: key event to GPU submit, at 4x CPU throttling.
await freshLine()
await page.evaluate(() => { view.stats.length = 0; view.recordStats = true })
await cdp.send("Emulation.setCPUThrottlingRate", {rate: 4})
for (let ch of "const latency = measure(typing) // check") {
	await page.keyboard.type(ch)
	await sleep(40)
}
await cdp.send("Emulation.setCPUThrottlingRate", {rate: 1})
let lat = await page.evaluate(() => view.stats.filter(s => s.latency >= 0).map(s => s.latency).sort((a, b) => a - b))
let p = q => lat[Math.min(lat.length - 1, Math.floor(lat.length * q))]
console.log(`     typing latency at 4x CPU (key event → GPU submit): p50 ${p(0.5)?.toFixed(1)}ms, p95 ${p(0.95)?.toFixed(1)}ms, n=${lat.length}`)
check("typing latency recorded", lat.length > 20, `n=${lat.length}`)

await browser.close()
server.close()
console.log(`\n${passes} passed, ${failures} failed (${input}, ${backend})`)
process.exit(failures ? 1 : 0)
