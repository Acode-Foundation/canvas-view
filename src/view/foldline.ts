// The line whose fold range is around the cursor: the nearest foldable
// line at or above it whose range reaches it (its fold marker is shown).

import {foldable, foldNodeProp, foldService, syntaxTree} from "@codemirror/language"
import type {EditorState} from "@codemirror/state"

/// Lines above the cursor looked at.
const MAX_LINES = 300
/// Lines asked one by one before walking the tree: in ordinary code the
/// answer is a few lines up, which is cheaper than the walk.
const NEAR_LINES = 10

/// The nearest visual line (its first document line) from `cur`, the one
/// `head` is on, upward whose fold range reaches `head`, or 0.
/// `vlineStart` maps a line to its visual line's first one (folds join
/// lines).
///
/// `foldable` resolves the tree at the line's end and visits every node
/// around it, so asking 300 lines inside a chain of hundreds of calls,
/// each nested in the next, took a third of a typing frame (Acode#3008).
/// A fold range that starts above the cursor's line and reaches it
/// belongs to a node around the cursor: one walk up from there finds all
/// the lines worth asking.
export function foldLineAround(state: EditorState, head: number, cur: number, vlineStart: (n: number) => number): number {
	let doc = state.doc, min = Math.max(1, cur - MAX_LINES)
	let reaches = (n: number) => {
		let line = doc.line(n), range = foldable(state, line.from, line.to)
		return !!range && range.to >= head
	}
	let n = cur
	for (let i = 0; i < NEAR_LINES; i++) {
		if (reaches(n)) return n
		if (n == 1) return 0
		n = vlineStart(n - 1)
		if (n < min) return 0
	}
	let lines = new Set<number>(), minFrom = doc.line(min).from, maxTo = doc.line(n).to
	for (let iter: ReturnType<ReturnType<typeof syntaxTree>["resolveStack"]> | null = syntaxTree(state).resolveStack(head, -1); iter; iter = iter.next) {
		let range = iter.node.type.prop(foldNodeProp)?.(iter.node, state)
		if (range && range.to >= head && range.from >= minFrom && range.from <= maxTo) lines.add(doc.lineAt(range.from).number)
	}
	// Fold services answer per line, and go before the tree.
	let services = state.facet(foldService)
	if (!services.length) {
		for (let k of [...lines].sort((a, b) => b - a)) if (vlineStart(k) == k && reaches(k)) return k
		return 0
	}
	for (; n >= min; n = vlineStart(n - 1)) {
		let line = doc.line(n)
		if ((lines.has(n) || services.some(s => s(state, line.from, line.to))) && reaches(n)) return n
		if (n == 1) break
	}
	return 0
}
