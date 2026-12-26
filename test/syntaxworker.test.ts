import {expect, test} from "bun:test"
import {EditorState, type Extension, type Text} from "@codemirror/state"
import {html, htmlLanguage} from "@codemirror/lang-html"
import {javascript, javascriptLanguage, jsxLanguage} from "@codemirror/lang-javascript"
import {ensureSyntaxTree, LanguageSupport, StreamLanguage} from "@codemirror/language"
import {parseMixed} from "@lezer/common"
import {classHighlighter} from "@lezer/highlight"
import {SyntaxDriver} from "../src/view/syntax"
import {type SyntaxWorkerLike, syntaxWorker, syntaxWorkerFacet} from "../src/view/syntaxworker"
import {parserFingerprint} from "../src/core/treecodec"
import {serveSyntax, type SyntaxLanguages} from "../src/worker"

const js = Array.from({length: 1500}, (_, i) =>
	`/** Doc ${i} */\nfunction f${i}(a, b) {\n  const s = \`v\${a + ${i}}\`\n  return [a, b, "x${i}"].map(x => x * 2) // c\n}`).join("\n")

const htmlDoc = `<!doctype html>\n<html>\n<head>\n<style>\nbody { color: red }\n</style>\n</head>\n<body>\n` +
	Array.from({length: 600}, (_, i) => `<div class="r${i}" style="color: blue" onclick="go(${i})"><span>item ${i}</span></div>`).join("\n") +
	`\n<script>\n${js.slice(0, 20000)}\n</script>\n</body>\n</html>\n`

/// A worker running in this thread, at the other end of a channel.
function inProcess(languages: SyntaxLanguages) {
	let channel = new MessageChannel()
	serveSyntax(languages, channel.port2)
	return () => channel.port1 as unknown as SyntaxWorkerLike
}

const languages = [javascriptLanguage, htmlLanguage]

const tick = () => new Promise(resolve => setTimeout(resolve, 2))

function driverFor(state: EditorState) {
	let queue: (() => void)[] = []
	let driver = new SyntaxDriver(state, classHighlighter, () => {}, cb => queue.push(cb))
	let run = () => {
		for (let i = 0; i < 50 && queue.length; i++) queue.shift()!()
	}
	return {driver, run, queue}
}

/// Run the driver's slices and let the worker reply until `done`.
async function settle(d: {driver: SyntaxDriver, run: () => void}, done: () => boolean, ms = 10_000) {
	let end = Date.now() + ms
	while (!done()) {
		if (Date.now() > end) throw new Error("Timed out: " + JSON.stringify(d.driver.progress))
		d.run()
		await tick()
	}
}

function runs(driver: SyntaxDriver, state: EditorState) {
	let out: string[] = []
	driver.runsFor(1, state.doc.lines, (n, runs, exact) => out.push(n + (exact ? "" : "?") + ":" +
		(runs ? Array.from({length: runs.length / 3}, (_, i) => runs[i * 3] + "-" + runs[i * 3 + 1] + driver.classes[runs[i * 3 + 2]]).join(" ") : "-")), false)
	return out
}

/// Runs of a driver that parsed `state`'s document on this thread.
function reference(state: EditorState, lang: Extension) {
	state = EditorState.create({doc: state.doc, extensions: lang})
	let {driver, queue} = driverFor(state)
	driver.setVisible(0, state.doc.length)
	for (let i = 0; i < 100_000 && queue.length; i++) queue.shift()!()
	expect(driver.progress.treeLen).toBe(state.doc.length)
	return runs(driver, state)
}

function stateWith(doc: string | Text, ...extensions: Extension[]) {
	return EditorState.create({doc, extensions})
}

for (let [name, doc, lang] of [["JavaScript", js, javascript()], ["HTML", htmlDoc, html()]] as const) {
	test(`${name} is parsed in the worker, with the same highlighting`, async () => {
		let state = stateWith(doc, lang, syntaxWorker(inProcess(languages)))
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		expect(d.driver.progress.worker).toBe(true)
		expect(runs(d.driver, state)).toEqual(reference(state, lang))
		d.driver.destroy()
	})

	test(`${name} edits while the worker parses end in the same highlighting`, async () => {
		let state = stateWith(doc, lang, syntaxWorker(inProcess(languages)))
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		d.run()
		for (let i = 0; i < 12; i++) {
			let at = Math.floor(state.doc.length * ((i * 0.37) % 1))
			let tr = state.update({changes: i % 3 == 2 ? {from: at, to: Math.min(state.doc.length, at + 5)} : {from: at, insert: i % 2 ? "x" : "\n"}})
			state = tr.state
			d.driver.update(state, tr.changes)
			d.run()
			if (i % 4 == 0) await tick()
		}
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		expect(d.driver.progress.worker).toBe(true)
		let got = runs(d.driver, state), want = reference(state, lang)
		let diff = got.findIndex((l, i) => l != want[i])
		if (diff >= 0) console.log("first diff", diff, got.slice(diff, diff + 3), want.slice(diff, diff + 3))
		expect(got).toEqual(want)
		d.driver.destroy()
	})
}

test("the worker continues from the tree the main thread has", async () => {
	let state = stateWith(htmlDoc, html())
	// Parsed on this thread, kept for the document when the driver goes.
	let first = driverFor(state)
	first.driver.setVisible(0, 1500)
	for (let i = 0; i < 100_000 && first.queue.length; i++) first.queue.shift()!()
	first.driver.destroy()
	let sent: number[] = []
	let create = inProcess(languages)
	let spy = () => {
		let port = create()
		let post = port.postMessage.bind(port)
		port.postMessage = (m: any, transfer) => {
			if (m.t == "open") sent.push(m.seed ? m.seed.data.length : 0)
			post(m, transfer)
		}
		return port
	}
	state = stateWith(state.doc, html(), syntaxWorker(spy))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	d.run()
	expect(d.driver.progress.treeLen).toBe(state.doc.length)
	expect(d.driver.progress.worker).toBe(false)
	// An edit leaves the rest of the document to the worker, which gets
	// the tree to continue from.
	let tr = state.update({changes: {from: 400, insert: "<b>new</b>"}})
	state = tr.state
	d.driver.update(state, tr.changes)
	d.run()
	await tick()
	expect(sent.length).toBe(1)
	expect(sent[0]).toBeGreaterThan(0)
	await settle(d, () => d.driver.progress.treeLen == state.doc.length)
	expect(d.driver.progress.worker).toBe(true)
	expect(runs(d.driver, state)).toEqual(reference(state, html()))
})

/// Parsing falls back to this thread, and finishes there.
async function fallsBack(extension: Extension, doc = js, lang: Extension = javascript()) {
	let warn = console.warn
	let warnings: string[] = []
	console.warn = (m: string) => warnings.push(m)
	try {
		let state = stateWith(doc, lang, extension)
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		await settle(d, () => d.driver.progress.treeLen == state.doc.length && !d.driver.progress.worker)
		expect(runs(d.driver, state)).toEqual(reference(state, lang))
		return warnings
	} finally {
		console.warn = warn
	}
}

test("falls back when the worker can't be created", async () => {
	let warnings = await fallsBack(syntaxWorker(() => { throw new Error("blocked") }))
	expect(warnings.join()).toContain("blocked")
})

test("falls back when the worker never answers", async () => {
	let channel = new MessageChannel()
	let warnings = await fallsBack(syntaxWorker(() => channel.port1 as unknown as SyntaxWorkerLike, {timeout: 100}))
	expect(warnings.join()).toContain("No reply")
})

test("falls back when the worker stops answering while it owes a tree", async () => {
	let channel = new MessageChannel()
	// Answers the handshake, then goes silent.
	channel.port2.onmessage = e => { if (e.data.t == "hello") channel.port2.postMessage({t: "hello", protocol: e.data.protocol}) }
	let warnings = await fallsBack(syntaxWorker(() => channel.port1 as unknown as SyntaxWorkerLike, {timeout: 100}))
	expect(warnings.join()).toContain("No reply")
})

test("falls back when the worker speaks another protocol", async () => {
	let channel = new MessageChannel()
	channel.port2.onmessage = e => { if (e.data.t == "hello") channel.port2.postMessage({t: "hello", protocol: 999}) }
	let warnings = await fallsBack(syntaxWorker(() => channel.port1 as unknown as SyntaxWorkerLike))
	expect(warnings.join()).toContain("protocol")
})

test("falls back when the worker reports an error", async () => {
	let worker = new EventTarget() as EventTarget & SyntaxWorkerLike
	let terminated = false
	worker.postMessage = () => {
		setTimeout(() => worker.dispatchEvent(Object.assign(new Event("error"), {message: "script failed"})), 5)
	}
	worker.terminate = () => { terminated = true }
	let warnings = await fallsBack(syntaxWorker(() => worker))
	expect(warnings.join()).toContain("script failed")
	expect(terminated).toBe(true)
})

test("falls back when a tree doesn't decode", async () => {
	let channel = new MessageChannel()
	channel.port2.onmessage = e => {
		let m = e.data
		if (m.t == "hello") channel.port2.postMessage({t: "hello", protocol: m.protocol})
		if (m.t == "open") channel.port2.postMessage({t: "tree", id: m.id, version: 0, len: 10,
			tree: {data: new Float64Array([1, 1, 0, 999, 10, 0, 0, 0]), buffer: new Uint16Array(0), sets: ["nope"], released: []}})
	}
	let warnings = await fallsBack(syntaxWorker(() => channel.port1 as unknown as SyntaxWorkerLike))
	expect(warnings.join()).toContain("decode")
})

test("a language the worker doesn't have is parsed here, others still in the worker", async () => {
	let create = inProcess([javascriptLanguage])
	let warnings = await fallsBack(syntaxWorker(create), htmlDoc, html())
	expect(warnings).toEqual([])
	let state = stateWith(js, javascript(), syntaxWorker(create))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	await settle(d, () => d.driver.progress.treeLen == state.doc.length)
	expect(d.driver.progress.worker).toBe(true)
})

test("a language configured differently in the worker is parsed here", async () => {
	let wrapped = new LanguageSupport(javascriptLanguage.configure({wrap: parseMixed(() => null)}))
	await fallsBack(syntaxWorker(inProcess(languages)), js, wrapped)
})

test("languages can be loaded by the worker when asked for", async () => {
	let asked: string[] = []
	let create = inProcess(async name => {
		asked.push(name)
		await tick()
		return name == "javascript" ? javascriptLanguage.parser : null
	})
	let state = stateWith(js, javascript(), syntaxWorker(create))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	// An edit arriving while the parser loads is applied after it.
	d.run()
	let tr = state.update({changes: {from: 100, insert: "let q = 1\n"}})
	state = tr.state
	d.driver.update(state, tr.changes)
	await settle(d, () => d.driver.progress.treeLen == state.doc.length)
	expect(asked).toEqual(["javascript"])
	expect(d.driver.progress.worker).toBe(true)
	expect(runs(d.driver, state)).toEqual(reference(state, javascript()))
})

test("a destroyed driver closes its document in the worker", async () => {
	let closed: number[] = []
	let create = inProcess(languages)
	let spy = () => {
		let port = create()
		let post = port.postMessage.bind(port)
		port.postMessage = (m: any, transfer) => {
			if (m.t == "close") closed.push(m.id)
			post(m, transfer)
		}
		return port
	}
	let state = stateWith(js, javascript(), syntaxWorker(spy))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	d.run()
	expect(d.driver.progress.worker).toBe(true)
	d.driver.destroy()
	await tick()
	expect(closed.length).toBe(1)
})

test("a name can stand for several configurations, and the worker picks the matching one", async () => {
	let create = inProcess(async name => name == "javascript" ? [javascriptLanguage.parser, jsxLanguage.parser] : null)
	let state = stateWith(js, javascript({jsx: true}), syntaxWorker(create))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	await settle(d, () => d.driver.progress.treeLen == state.doc.length)
	expect(d.driver.progress.worker).toBe(true)
	expect(runs(d.driver, state)).toEqual(reference(state, javascript({jsx: true})))
})

test("languages whose trees can't be copied aren't sent to the worker", async () => {
	let opened = 0
	let create = inProcess(languages)
	let spy = () => {
		let port = create()
		let post = port.postMessage.bind(port)
		port.postMessage = (m: any, transfer) => {
			if (m.t == "open") opened++
			post(m, transfer)
		}
		return port
	}
	let shell = StreamLanguage.define({token: stream => { stream.next(); return null }})
	let state = stateWith("echo hi\n".repeat(5000), shell, syntaxWorker(spy))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	await settle(d, () => d.driver.progress.treeLen == state.doc.length)
	await tick()
	expect(opened).toBe(0)
})

/// `create`, noting how far the trees the worker sends reach, and
/// "parsed" for those it doesn't.
function noting(create: () => SyntaxWorkerLike, seen: (number | string)[]) {
	return () => {
		let port = create(), listen = port.addEventListener.bind(port)
		port.addEventListener = (type, listener) => listen(type, e => {
			if (type == "message" && e.data.t == "tree") seen.push(e.data.len)
			if (type == "message" && e.data.t == "parsed") seen.push("parsed")
			listener(e)
		})
		return port
	}
}

for (let [name, doc, lang] of [["JavaScript", js, javascript()], ["HTML", htmlDoc, html()]] as const) {
	test(`${name}: trees the main thread has already aren't sent`, async () => {
		let seen: (number | string)[] = []
		let state = stateWith(doc, lang, syntaxWorker(noting(inProcess(languages), seen), {timeout: 1000}))
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		await settle(d, () => d.driver.progress.treeLen == doc.length)
		// The state has the whole tree (the view shares it), so CodeMirror
		// reparses all of it in each transaction.
		ensureSyntaxTree(state, doc.length, 10_000)
		seen.length = 0
		for (let i = 0; i < 8; i++) {
			let tr = state.update({changes: {from: 900 + i, insert: "x"}})
			state = tr.state
			d.driver.update(state, tr.changes)
			expect(d.driver.progress.treeLen).toBe(state.doc.length)
			await tick()
		}
		await settle(d, () => seen.length > 0)
		expect(seen).toEqual(["parsed"])
		// Nothing is owed: the watchdog doesn't give up on the worker.
		await new Promise(resolve => setTimeout(resolve, 1300))
		expect(d.driver.progress.worker).toBe(true)
		expect(runs(d.driver, state)).toEqual(reference(state, lang))
		// A state parsed only near the start (a transaction out of time)
		// leaves the rest to the worker, which kept up with the edits.
		let tr = state.update({changes: {from: 950, insert: "y"}})
		state = stateWith(tr.state.doc, lang, syntaxWorkerFacet.of(state.facet(syntaxWorkerFacet)!))
		d.driver.update(state, tr.changes)
		expect(d.driver.progress.treeLen).toBeLessThan(state.doc.length)
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		expect(seen).toContain(state.doc.length)
		expect(d.driver.progress.worker).toBe(true)
		expect(runs(d.driver, state)).toEqual(reference(state, lang))
		d.driver.destroy()
	}, 20_000)

	test(`${name}: text past the screen waits while the user types, without looking like a hang`, async () => {
		let seen: (number | string)[] = []
		let state = stateWith(doc, lang, syntaxWorker(noting(inProcess(languages), seen), {timeout: 1000}))
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		await settle(d, () => d.driver.progress.treeLen == doc.length)
		seen.length = 0
		// Longer than the watchdog's patience.
		for (let i = 0; i < 30; i++) {
			let tr = state.update({changes: {from: 900 + i, insert: "x"}})
			state = tr.state
			d.driver.update(state, tr.changes)
			expect(d.driver.progress.treeLen).toBeLessThan(state.doc.length)
			d.run()
			await new Promise(resolve => setTimeout(resolve, 60))
		}
		expect(d.driver.progress.worker).toBe(true)
		expect(seen.filter(len => typeof len == "number" && len > doc.length)).toEqual([])
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		expect(seen).toContain(state.doc.length)
		expect(runs(d.driver, state)).toEqual(reference(state, lang))
		d.driver.destroy()
	}, 20_000)
}

// Lezer splits a chain of hundreds of calls at places that depend on
// where the parse started, so a later stage can't reuse an earlier one.
// Following a scrolling screen in short stages must not parse the text
// before it over and over (Acode#3008). The worker's slices are run by
// hand here, so it can't get ahead of the screen on a fast machine.
test("a scrolling screen doesn't make the worker parse a long call chain over and over", async () => {
	let line = ".replace(/Acode/g, 'A code')".repeat(24), doc = Array.from({length: 300}, () => line).join("\n")
	let parser = javascriptLanguage.parser.configure({wrap: parseMixed(() => null)})
	let steps = 0, full = 1, start = parser.startParse
	for (let parse = parser.startParse(doc); !parse.advance();) full++
	parser.startParse = function (...args) {
		let parse = start.apply(this, args), advance = parse.advance
		parse.advance = function () { steps++; return advance.call(this) }
		return parse
	}
	let slices: (() => void)[] = [], send!: (event: {data: unknown}) => void, len = 0
	let Channel = globalThis.MessageChannel
	globalThis.MessageChannel = class {
		port1 = {onmessage: () => {}}
		port2 = {postMessage: () => slices.push(() => this.port1.onmessage())}
	} as any
	let now = performance.now, t = 0
	performance.now = () => (t += 5)
	try {
		serveSyntax([{name: "javascript", parser}], {
			postMessage: m => { if ((m as any).t == "tree") len = (m as any).len },
			addEventListener: (_type, listener) => { send = listener as any }
		})
		send({data: {t: "open", id: 1, lang: "javascript", fp: parserFingerprint(parser), text: doc, version: 0,
					 visible: 2000, seed: null, seedLen: 0}})
		await tick()
		for (let to = 2000; to < doc.length; to += 2500) {
			send({data: {t: "visible", id: 1, to}})
			while (len < to) slices.shift()!()
		}
	} finally {
		globalThis.MessageChannel = Channel
		performance.now = now
	}
	expect(steps).toBeGreaterThan(full / 2)
	expect(steps).toBeLessThan(full * 6)
}, 30_000)

test("deleting the end of a document doesn't look like a hang", async () => {
	let warn = console.warn, warnings: string[] = []
	console.warn = (m: string) => warnings.push(m)
	try {
		let state = stateWith(js, javascript(), syntaxWorker(inProcess(languages), {timeout: 500}))
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		let tr = state.update({changes: {from: state.doc.length - 1, to: state.doc.length}})
		d.driver.update(tr.state, tr.changes)
		await new Promise(resolve => setTimeout(resolve, 1500))
		expect(warnings).toEqual([])
		expect(d.driver.progress.worker).toBe(true)
		d.driver.destroy()
	} finally {
		console.warn = warn
	}
})

test("a pause in typing doesn't look like a hang, however short the timeout", async () => {
	let warn = console.warn, warnings: string[] = []
	console.warn = (m: string) => warnings.push(m)
	try {
		let state = stateWith(js, javascript(), syntaxWorker(inProcess(languages), {timeout: 200}))
		let d = driverFor(state)
		d.driver.setVisible(0, 1500)
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		// The worker last spoke just under `BUSY_EVERY` before the edit.
		await new Promise(resolve => setTimeout(resolve, 350))
		let tr = state.update({changes: {from: 900, insert: "x"}})
		state = tr.state
		d.driver.update(state, tr.changes)
		await settle(d, () => d.driver.progress.treeLen == state.doc.length)
		expect(warnings).toEqual([])
		expect(d.driver.progress.worker).toBe(true)
		d.driver.destroy()
	} finally {
		console.warn = warn
	}
})

test("the worker is never silent for much longer than it says while it owes a tree", async () => {
	let last = 0, gap = 0, create = inProcess(languages)
	let timing = () => {
		let port = create(), listen = port.addEventListener.bind(port)
		port.addEventListener = (type, listener) => listen(type, e => {
			if (type == "message") {
				if (last) gap = Math.max(gap, performance.now() - last)
				last = performance.now()
			}
			listener(e)
		})
		return port
	}
	let state = stateWith(js, javascript(), syntaxWorker(timing))
	let d = driverFor(state)
	d.driver.setVisible(0, 1500)
	await settle(d, () => d.driver.progress.treeLen == state.doc.length)
	gap = 0
	// Shortly before the worker would have to speak again.
	await new Promise(resolve => setTimeout(resolve, last + 340 - performance.now()))
	let tr = state.update({changes: {from: 900, insert: "x"}})
	d.driver.update(tr.state, tr.changes)
	await new Promise(resolve => setTimeout(resolve, 700))
	expect(gap).toBeGreaterThan(0)
	expect(gap).toBeLessThan(540)
	d.driver.destroy()
})
