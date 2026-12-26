import {expect, test} from "bun:test"
import {EditorState, type Extension} from "@codemirror/state"
import {ensureSyntaxTree, foldable, foldService, language, syntaxTree} from "@codemirror/language"
import {html} from "@codemirror/lang-html"
import {javascript} from "@codemirror/lang-javascript"
import {makeFixture} from "../demo/fixtures"
import {foldLineAround} from "../src/view/foldline"

const chain = ["function clean(s) {", "\treturn s", ...Array.from({length: 280}, (_, i) =>
	`\t\t.replace(/<b${i}>/g, ${i % 40 == 9 ? `m => {\n\t\t\tlet a = [\n\t\t\t\tm\n\t\t\t]\n${"\t\t\tuse(a)\n".repeat(14)}\t\t}` : `"v${i}"`})`), "}"].join("\n")

function parsed(doc: string, ...extensions: Extension[]) {
	let state = EditorState.create({doc, extensions})
	ensureSyntaxTree(state, doc.length, 10_000)
	// The next state's language field has the whole tree.
	state = state.update({}).state
	if (state.facet(language)) expect(syntaxTree(state).length).toBe(doc.length)
	return state
}

/// Every line from the cursor's up, asked one by one.
function oneByOne(state: EditorState, head: number, cur: number, vlineStart: (n: number) => number) {
	for (let n = cur, min = Math.max(1, cur - 300); n >= min; n = vlineStart(n - 1)) {
		let line = state.doc.line(n), range = foldable(state, line.from, line.to)
		if (range && range.to >= head) return n
		if (n == 1) break
	}
	return 0
}

function compare(state: EditorState, vlineStart = (n: number) => n, count = 400) {
	let far = 0
	for (let i = 0; i <= count; i++) {
		let head = Math.floor(state.doc.length * i / count), cur = vlineStart(state.doc.lineAt(head).number)
		let want = oneByOne(state, head, cur, vlineStart)
		expect([head, foldLineAround(state, head, cur, vlineStart)]).toEqual([head, want])
		if (want && cur - want > 12) far++
	}
	return far
}

for (let [name, doc, lang] of [
	["a long call chain", chain, javascript()], ["JavaScript", makeFixture("js", 1500), javascript()],
	["nested code", makeFixture("deep", 1200), javascript()], ["HTML", makeFixture("html", 1200), html()]
] as const) test(`the fold line around the cursor in ${name}`, () => {
	compare(parsed(doc, lang))
})

test("the fold line around the cursor when it's far above", () => {
	expect(compare(parsed(chain, javascript()))).toBeGreaterThan(50)
})

test("lines hidden in a fold aren't the fold line", () => {
	let state = parsed(chain, javascript()), doc = state.doc
	// Lines 11 to 16 are joined to line 10, and the function's first two.
	let vlineStart = (n: number) => n >= 11 && n <= 16 ? 10 : n == 2 ? 1 : n
	expect(doc.lines).toBeGreaterThan(300)
	compare(state, vlineStart)
})

test("fold services go before the tree, also far from the cursor", () => {
	// Every 25th line folds 30 lines; every 7th one just the next line,
	// hiding what the tree says about it.
	let service = foldService.of((state, from) => {
		let n = state.doc.lineAt(from).number, size = n % 25 == 0 ? 30 : n % 7 == 0 ? 1 : 0
		return size && n + size <= state.doc.lines ? {from: state.doc.line(n).to, to: state.doc.line(n + size).to} : null
	})
	compare(parsed(chain, javascript(), service))
	compare(parsed(chain, javascript(), foldService.of(() => null)))
	compare(parsed(chain, service))
})

test("a long call chain doesn't resolve the tree for every line", () => {
	let state = parsed(chain, javascript()), tree = syntaxTree(state), calls = 0
	let resolve = tree.resolveStack
	tree.resolveStack = function (...args) { calls++; return resolve.apply(this, args) }
	let head = state.doc.line(290).from + 5
	expect(foldLineAround(state, head, 290, n => n)).toBe(oneByOne(state, head, 290, n => n))
	calls = 0
	foldLineAround(state, head, 290, n => n)
	expect(calls).toBeLessThan(15)
})
