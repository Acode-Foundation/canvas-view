import {type ChangeSet, EditorSelection, type EditorState, type Text, Text as TextClass, type Transaction} from "@codemirror/state"
import {EditorView, runScopeHandlers} from "@codemirror/view"

/// What the input layer needs from the view.
export interface InputHost {
	/// The element the input element is placed in (coordinates are
	/// relative to it).
	readonly surface: HTMLElement
	readonly state: EditorState
	dispatch(...specs: any[]): void
	/// Client rect of the character at `pos`, for IME candidate windows.
	charRect(pos: number): DOMRect | null
	/// Client rect of the cursor (main selection head).
	cursorRect(): DOMRect | null
	onFocusChange(focused: boolean): void
	/// Composition underline ranges (document positions), or null.
	setComposition(ranges: {from: number, to: number, thick: boolean}[] | null): void
	/// Record the timestamp of input that changes what is drawn.
	noteInput(time: number): void
	/// Bring the state's syntax tree up to the screen before handling
	/// input (commands and input handlers read it).
	flushTreeSync(): void
	/// CodeMirror `eventHandlers` from hosted plugins; true when handled.
	runEventHandlers(type: string, event: Event): boolean
	/// Where the lines around the selection are drawn, for an input
	/// element laid out over them (see `TextareaInput`); null when the
	/// cursor isn't on screen or the lines can't be mirrored.
	inputLayout(): InputLayout | null
}

/// Geometry of the text around the selection, in CSS pixels relative
/// to the surface.
export interface InputLayout {
	/// First and last document line to put in the element (they're
	/// drawn one after another, each starting a row).
	from: number
	to: number
	/// Column 0 of the first line's first row.
	x: number
	y: number
	width: number
	height: number
	/// Wrapped lines wrap at `width`.
	wrap: boolean
	/// The surface's size. The element's box covers all of it (padding
	/// around the text), so every point the keyboard's trackpad reaches
	/// in the editor hits it: a point off it took the selection out of
	/// the element.
	surface: {width: number, height: number}
	font: string
	lineHeight: number
	letterSpacing: number
	tabSize: number
}

export interface TextInput {
	readonly element: HTMLElement
	readonly composing: boolean
	readonly kind: "editcontext" | "textarea"
	/// The element is laid out over the text (and hit-testable), so its
	/// layout must follow scrolling (`layout`).
	readonly mirrors: boolean
	focus(): void
	blur(): void
	hasFocus(): boolean
	update(trs: readonly Transaction[], startState: EditorState): void
	/// The view switched to an unrelated state (`setState`): drop
	/// positions in the old document.
	setState(state: EditorState): void
	/// Where the text is drawn changed (scrolling, resizing, folding).
	layout(): void
	destroy(): void
}

/// Pick the best available input implementation.
/// `mirror`: lay the textarea out over the text (iOS, see
/// `TextareaInput`).
export function createInput(host: InputHost, prefer: "auto" | "editcontext" | "textarea" = "auto", mirror = false): TextInput {
	let hasEC = typeof (window as any).EditContext == "function"
	if (prefer != "textarea" && hasEC) return new EditContextInput(host)
	return new TextareaInput(host, mirror)
}

/// Turn editor input (from either implementation) into a transaction,
/// giving `inputHandler` extensions (close brackets, autocomplete
/// triggers...) the first chance, like CodeMirror does.
function applyInput(host: InputHost, view: unknown, from: number, to: number, insert: string,
	selection: {anchor: number, head: number} | null, composing: boolean) {
	let state = host.state
	if (state.readOnly) return
	let main = state.selection.main, multi = state.selection.ranges.length > 1
	// Virtual keyboards delete without key events. With several cursors,
	// such a deletion runs as the key, so the keymap's command applies
	// it at every cursor (CodeMirror does this on Android).
	if (multi && !composing && !insert && main.empty && from < to) {
		let key = to == main.head && from >= to - 2 ? ["Backspace", 8] as const : from == main.head && to <= from + 2 ? ["Delete", 46] as const : null
		if (key && runScopeHandlers(view as any, new KeyboardEvent("keydown", {key: key[0], code: key[0], keyCode: key[1]} as KeyboardEventInit), "editor")) return
	}
	let defaultTr = () => state.update(makeSpec())
	let makeSpec = () => {
		let userEvent = insert ? (composing ? "input.type.compose" : "input.type")
			: to <= main.head ? "delete.backward" : "delete.forward"
		// Typing over the main selection with several cursors applies to all of them.
		if (multi && from == main.from && to == main.to && !composing)
			return {...state.replaceSelection(insert), userEvent, scrollIntoView: true}
		if (multi && (composing || !insert) && to <= main.to + 10 && to >= main.to - 10)
			return {...repeatAtCursors(state, from, to, insert, selection, composing), userEvent, scrollIntoView: true}
		return {
			changes: {from, to, insert},
			selection: selection ? EditorSelection.single(selection.anchor, selection.head) : undefined,
			userEvent, scrollIntoView: true
		}
	}
	if (insert && !composing && from <= to) {
		let focused = document.activeElement
		try {
			for (let h of state.facet(EditorView.inputHandler)) if (h(view as any, from, to, insert, defaultTr)) return
		} finally {
			// @replit/codemirror-vim ends a virtual keyboard's composition
			// by taking the scroller out of the document and putting it
			// back, which drops focus without a blur event: the keyboard
			// would close and the next key go nowhere.
			if (focused instanceof HTMLElement && document.activeElement != focused && focused.isConnected &&
				(document.activeElement == document.body || document.activeElement == null))
				focused.focus({preventScroll: true})
		}
	}
	host.dispatch(makeSpec())
}

/// Apply a change made at the main cursor (a composition step, a
/// keyboard's deletion) at the other cursors too, where the replaced
/// text matches at the same offset (CodeMirror's approach for
/// compositions). During a composition, other cursors on the main
/// cursor's line are left alone: changing the text around a
/// composition would abort it.
function repeatAtCursors(state: EditorState, from: number, to: number, insert: string,
	selection: {anchor: number, head: number} | null, composing: boolean) {
	let main = state.selection.main, changes = state.changes({from, to, insert})
	let mainSel = selection && Math.max(selection.anchor, selection.head) <= changes.newLength
		? EditorSelection.range(selection.anchor, selection.head) : null
	let replaced = state.sliceDoc(from, to), offset = main.to - to
	let line = composing ? state.doc.lineAt(main.head) : null
	return state.changeByRange(range => {
		if (range.from == main.from && range.to == main.to) return {changes, range: mainSel ?? range.map(changes)}
		let rTo = range.to - offset, rFrom = rTo - replaced.length
		if (rFrom < 0 || rTo > state.doc.length || state.sliceDoc(rFrom, rTo) != replaced ||
			line && rTo >= line.from && rFrom <= line.to) return {range}
		let rangeChanges = state.changes({from: rFrom, to: rTo, insert}), selOff = range.to - main.to
		return {
			changes: rangeChanges,
			range: mainSel ? EditorSelection.range(Math.max(0, mainSel.anchor + selOff), Math.max(0, mainSel.head + selOff)) : range.map(rangeChanges)
		}
	})
}

/// Run text through `EditorView.clipboardInputFilter` (pasted or
/// dropped text) or `clipboardOutputFilter` (copied, cut or dragged
/// text), in order, like CodeMirror.
export function clipboardFilter(state: EditorState, kind: "input" | "output", text: string) {
	for (let filter of state.facet(kind == "input" ? EditorView.clipboardInputFilter : EditorView.clipboardOutputFilter))
		text = filter(text, state)
	return text
}

/// Shared key and clipboard handling for the input element. Keys run
/// through CodeMirror's keymap engine (the `keymap` facet), so
/// `@codemirror/commands` keymaps work unchanged.
function attachCommon(host: InputHost, view: unknown, el: HTMLElement, isComposing: () => boolean) {
	let {onKeyDown, onCopy, onPaste} = inputHandlers(host, view, isComposing)
	// For key observers (`crosshairCursor`).
	let onKeyUp = (e: KeyboardEvent) => { host.runEventHandlers("keyup", e) }
	let onFocus = () => host.onFocusChange(true)
	let onBlur = () => host.onFocusChange(false)
	el.addEventListener("keydown", onKeyDown)
	el.addEventListener("keyup", onKeyUp)
	el.addEventListener("copy", onCopy)
	el.addEventListener("cut", onCopy)
	el.addEventListener("paste", onPaste)
	el.addEventListener("focus", onFocus)
	el.addEventListener("blur", onBlur)
	return () => {
		el.removeEventListener("keydown", onKeyDown)
		el.removeEventListener("keyup", onKeyUp)
		el.removeEventListener("copy", onCopy)
		el.removeEventListener("cut", onCopy)
		el.removeEventListener("paste", onPaste)
		el.removeEventListener("focus", onFocus)
		el.removeEventListener("blur", onBlur)
	}
}

/// The key and clipboard event handlers of the input element, also
/// used by the context menu's stand-in element (`contextmenu.ts`).
export function inputHandlers(host: InputHost, view: unknown, isComposing: () => boolean) {
	let onKeyDown = (e: KeyboardEvent) => {
		host.noteInput(e.timeStamp)
		let composing = isComposing() || e.isComposing || e.keyCode == 229
		if (!composing) host.flushTreeSync()
		// Like CodeMirror, \`keydown\` handlers see every key, those of
		// virtual keyboards and IMEs (229, "Unidentified", "Process")
		// too: @replit/codemirror-vim notes them to read the text that
		// follows as a command in normal mode. Keymaps don't.
		if (host.runEventHandlers("keydown", e)) {
			e.preventDefault()
			return
		}
		if (composing) return
		if (runScopeHandlers(view as any, e, "editor")) {
			e.preventDefault()
			return
		}
		// Minimal defaults when no keymap handles these.
		let state = host.state
		if (e.key == "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
			e.preventDefault()
			let {from, to} = state.selection.main
			applyInput(host, view, from, to, state.lineBreak, null, false)
		} else if (e.key == "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
			e.preventDefault()
			let {from, to} = state.selection.main
			applyInput(host, view, from, to, "\t", null, false)
		}
	}
	let selected = () => {
		let state = host.state
		let ranges = state.selection.ranges.filter(r => !r.empty)
		if (ranges.length) return {text: ranges.map(r => state.sliceDoc(r.from, r.to)).join(state.lineBreak), linewise: false}
		// Copying with an empty selection copies the line (like CodeMirror).
		let line = state.doc.lineAt(state.selection.main.head)
		return {text: line.text + state.lineBreak, linewise: true, from: line.from, to: Math.min(state.doc.length, line.to + 1)}
	}
	let onCopy = (e: ClipboardEvent) => {
		if (host.runEventHandlers(e.type, e)) return
		let sel = selected()
		if (!e.clipboardData) return
		e.preventDefault()
		e.clipboardData.setData("text/plain", clipboardFilter(host.state, "output", sel.text))
		if (e.type == "cut" && !host.state.readOnly) {
			if (sel.linewise) host.dispatch({changes: {from: (sel as any).from, to: (sel as any).to}, userEvent: "delete.cut", scrollIntoView: true})
			else host.dispatch({...host.state.replaceSelection(""), userEvent: "delete.cut", scrollIntoView: true})
		}
	}
	let onPaste = (e: ClipboardEvent) => {
		if (host.runEventHandlers("paste", e)) return
		let text = e.clipboardData?.getData("text/plain")
		if (text == null) return
		e.preventDefault()
		if (host.state.readOnly || !text) return
		// Filters see the clipboard's text as it is, and may empty it
		// (then the selection is deleted), as in CodeMirror.
		text = clipboardFilter(host.state, "input", text)
		text = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text
		host.dispatch({...host.state.replaceSelection(host.state.toText(text)), userEvent: "input.paste", scrollIntoView: true})
	}
	return {onKeyDown, onCopy, onPaste}
}

/// Put the input element at the cursor, kept inside the surface: past
/// its edges (a caret scrolled away, or below an editor the keyboard
/// just shrank) it gives the scroller overflow, and the browser then
/// scrolls the scroller itself to show the focused element (Android
/// does on keyboard open), moving the canvas (canvas-view#5). The IME
/// gets the real cursor rect separately.
function placeInputElement(el: HTMLElement, surface: DOMRect, cursor: DOMRect) {
	let x = Math.max(0, Math.min(surface.width - 1, cursor.left - surface.left))
	let y = Math.max(0, Math.min(surface.height - cursor.height, cursor.top - surface.top))
	el.style.transform = `translate(${x}px, ${y}px)`
}

function styleInputElement(el: HTMLElement) {
	Object.assign(el.style, {
		position: "absolute", left: "0", top: "0", width: "1px", height: "1em",
		opacity: "0", overflow: "hidden", outline: "none", border: "0", padding: "0",
		margin: "0", resize: "none", whiteSpace: "pre", caretColor: "transparent",
		color: "transparent", background: "transparent", zIndex: "-1", pointerEvents: "none"
	} satisfies Partial<CSSStyleDeclaration>)
	// Laid out over the text (iOS), it's what a long press hits: no
	// callout. A long press on its selection may start the platform's
	// text drag (to other apps), handled by the view's drag-and-drop.
	el.style.setProperty("-webkit-touch-callout", "none")
	el.setAttribute("autocorrect", "off")
	el.setAttribute("autocapitalize", "off")
	el.setAttribute("spellcheck", "false")
	el.setAttribute("translate", "no")
	el.setAttribute("role", "textbox")
	el.setAttribute("aria-multiline", "true")
}

/// The EditContext window: the editor keeps only part of the document
/// (around the selection) in the context, like CodeMirror.
const MARGIN = 10000
const MIN_MARGIN = 500

/// Input through the EditContext API (Chrome/Android WebView 121+).
/// The approach — a document window mirrored into the context, a
/// pending change that is reconciled with the resulting transaction,
/// and drift tracking during compositions — follows CodeMirror's
/// EditContextManager (MIT, https://codemirror.net).
class EditContextInput implements TextInput {
	readonly kind = "editcontext" as const
	readonly mirrors = false
	readonly element: HTMLElement
	private context: any
	private from = 0
	private to = 0
	/// `windowFrom`: for a change reaching past the window (typing over a
	/// longer selection), where the window starts once it's applied.
	private pending: {from: number, to: number, insert: Text, windowFrom: number | null} | null = null
	private composition: {contextBase: number, editorBase: number, drifted: boolean} | null = null
	private composingFlag = false
	private detach: () => void
	private handlers: Record<string, (e: any) => void> = {}

	constructor(private host: InputHost) {
		let el = this.element = document.createElement("div")
		el.className = "cv-input"
		el.tabIndex = 0
		styleInputElement(el)
		host.surface.appendChild(el)
		let state = host.state
		this.resetRange(state)
		let context = this.context = new (window as any).EditContext({
			text: state.doc.sliceString(this.from, this.to),
			selectionStart: this.toContext(Math.max(this.from, Math.min(this.to, state.selection.main.anchor))),
			selectionEnd: this.toContext(state.selection.main.head)
		})
		;(el as any).editContext = context

		this.handlers.textupdate = (e: any) => {
			host.noteInput(e.timeStamp)
			if (!this.composingFlag) host.flushTreeSync()
			let state = host.state, main = state.selection.main
			let from = this.toEditor(e.updateRangeStart), to = this.toEditor(e.updateRangeEnd)
			let text: string = e.text
			// The context's length after the update.
			let newLen = this.to - this.from + text.length - (to - from)
			// The window may hold only the head's end of the selection:
			// replacing that replaces all of it. When the anchor is before
			// the window, what the window holds then follows the anchor.
			let windowFrom: number | null = null
			if (from == this.from && main.anchor < this.from) windowFrom = from = main.anchor
			else if (to == this.to && main.anchor > this.to) {
				to = main.anchor
				windowFrom = this.from
			}
			if (this.composingFlag && !this.composition)
				this.composition = {contextBase: e.updateRangeStart, editorBase: from, drifted: false}
			let deletes = to - from > text.length
			let diff = findDiff(state.sliceDoc(from, to), text, (deletes ? main.from : main.to) - from, deletes ? "end" : null)
			let shift = windowFrom == null ? 0 : windowFrom - this.from
			let selection = {anchor: this.toEditor(e.selectionStart, newLen) + shift, head: this.toEditor(e.selectionEnd, newLen) + shift}
			if (!diff) {
				// Empty change: just a selection update.
				let sel = state.selection.main
				if (selection.anchor != sel.anchor || selection.head != sel.head)
					host.dispatch({selection: EditorSelection.single(selection.anchor, selection.head), userEvent: "select"})
				return
			}
			let change = {from: diff.from + from, to: diff.toA + from, insert: TextClass.of(text.slice(diff.from, diff.toB).split("\n")), windowFrom}
			this.pending = change
			applyInput(host, host, change.from, change.to, change.insert.toString(), selection, this.composingFlag)
			// If the transaction didn't consume our change, put the
			// context back in sync with the editor.
			if (this.pending) {
				this.revertPending(host.state)
				this.setSelection(host.state)
			}
		}
		this.handlers.characterboundsupdate = (e: any) => {
			let rects: DOMRect[] = [], prev: DOMRect | null = null
			for (let i = this.toEditor(e.rangeStart), end = this.toEditor(e.rangeEnd); i < end; i++) {
				prev = host.charRect(i) ?? prev ?? new DOMRect()
				rects.push(prev)
			}
			context.updateCharacterBounds(e.rangeStart, rects)
		}
		this.handlers.textformatupdate = (e: any) => {
			let ranges: {from: number, to: number, thick: boolean}[] = []
			for (let f of e.getTextFormats()) {
				if (/none/i.test(f.underlineStyle) || /none/i.test(f.underlineThickness)) continue
				let from = this.toEditor(f.rangeStart), to = this.toEditor(f.rangeEnd)
				if (from < to) ranges.push({from, to, thick: !/thin/i.test(f.underlineThickness)})
			}
			host.setComposition(ranges.length ? ranges : null)
		}
		this.handlers.compositionstart = () => { this.composingFlag = true }
		this.handlers.compositionend = () => {
			this.composingFlag = false
			host.setComposition(null)
			let c = this.composition
			this.composition = null
			if (c?.drifted || !this.rangeIsValid(host.state)) this.reset(host.state)
		}
		for (let type in this.handlers) context.addEventListener(type, this.handlers[type])
		this.detach = attachCommon(host, host, el, () => this.composingFlag)
		this.updateBounds()
	}

	get composing() { return this.composingFlag }

	focus() { this.element.focus({preventScroll: true}) }
	blur() { this.element.blur() }
	hasFocus() { return document.activeElement == this.element }

	update(trs: readonly Transaction[], startState: EditorState) {
		let state = this.host.state
		let changes: ChangeSet | null = null
		for (let tr of trs) changes = changes ? changes.compose(tr.changes) : tr.changes
		let startSel = startState.selection.main
		let c = this.composition
		if (c && (c.drifted || changes && !changes.touchesRange(startSel.from, startSel.to) &&
			trs.some(tr => !tr.isUserEvent("input.type") && tr.changes.touchesRange(this.from, this.to)))) {
			// An edit elsewhere during a composition: don't touch the
			// context until the composition ends.
			c.drifted = true
			if (changes) c.editorBase = changes.mapPos(c.editorBase)
		} else if (changes && !changes.empty && (!this.applyEdits(changes, state) || !this.rangeIsValid(state) && !this.composingInside(state))) {
			this.pending = null
			this.reset(state)
		} else if (!this.rangeIsValid(state) && !this.composingInside(state)) {
			this.reset(state)
		} else {
			if (this.pending) this.revertPending(state)
			this.setSelection(state)
		}
		this.updateBounds()
	}

	/// Mirror document changes into the context with minimal edits.
	private applyEdits(changes: ChangeSet, state: EditorState) {
		let off = 0, abort = false, pending = this.pending
		changes.iterChanges((fromA, toA, _fromB, _toB, insert) => {
			if (abort) return
			let dLen = insert.length - (toA - fromA)
			if (pending && toA >= pending.to) {
				if (pending.from == fromA && pending.to == toA && pending.insert.eq(insert)) {
					// The context already holds this change.
					if (pending.windowFrom == null) {
						this.to += dLen
					} else {
						this.from = pending.windowFrom + off
						this.to = this.from + this.context.text.length
					}
					pending = this.pending = null
					off += dLen
					return
				}
				if (pending.windowFrom != null) {
					abort = true
					return
				}
				pending = null
				this.revertPending(state)
			}
			fromA += off
			toA += off
			if (toA <= this.from) {
				this.from += dLen
				this.to += dLen
			} else if (fromA < this.to) {
				if (fromA < this.from || toA > this.to || (this.to - this.from) + insert.length > MARGIN * 3) {
					abort = true
					return
				}
				this.context.updateText(this.toContext(fromA), this.toContext(toA), insert.toString())
				this.to += dLen
			}
			off += dLen
		})
		if (pending && !abort) this.revertPending(state)
		return !abort
	}

	private resetRange(state: EditorState) {
		let {head} = state.selection.main
		this.from = Math.max(0, head - MARGIN)
		this.to = Math.min(state.doc.length, head + MARGIN)
	}

	setState(state: EditorState) {
		this.pending = null
		this.composition = null
		this.reset(state)
		this.updateBounds()
	}

	private reset(state: EditorState) {
		this.resetRange(state)
		this.context.updateText(0, this.context.text.length, state.doc.sliceString(this.from, this.to))
		this.setSelection(state)
	}

	private revertPending(state: EditorState) {
		let p = this.pending
		if (!p) return
		this.pending = null
		if (p.windowFrom != null) {
			this.reset(state)
			return
		}
		this.context.updateText(this.toContext(p.from), this.toContext(p.from + p.insert.length), state.doc.sliceString(p.from, p.to))
	}

	private setSelection(state: EditorState) {
		let {main} = state.selection
		let start = this.toContext(Math.max(this.from, Math.min(this.to, main.anchor)))
		let end = this.toContext(main.head)
		if (this.context.selectionStart != start || this.context.selectionEnd != end) this.context.updateSelection(start, end)
	}

	private rangeIsValid(state: EditorState) {
		let {head} = state.selection.main
		return !(this.from > 0 && head - this.from < MIN_MARGIN ||
			this.to < state.doc.length && this.to - head < MIN_MARGIN ||
			this.to - this.from > MARGIN * 3)
	}

	/// A composition with the cursor near the window's edge (it replaced a
	/// selection reaching past the window): moving the window would abort
	/// it, so that waits for its end.
	private composingInside(state: EditorState) {
		let {head} = state.selection.main
		return this.composingFlag && head >= this.from && head <= this.to
	}

	private toEditor(contextPos: number, clipLen = this.to - this.from) {
		contextPos = Math.min(contextPos, clipLen)
		let c = this.composition
		return c && c.drifted ? c.editorBase + (contextPos - c.contextBase) : contextPos + this.from
	}

	private toContext(editorPos: number) {
		let c = this.composition
		return c && c.drifted ? c.contextBase + (editorPos - c.editorBase) : editorPos - this.from
	}

	/// Tell the IME where the editor and the cursor are.
	private updateBounds() {
		let rect = this.host.surface.getBoundingClientRect()
		this.context.updateControlBounds(rect)
		let cursor = this.host.cursorRect()
		if (cursor) {
			this.context.updateSelectionBounds(cursor)
			placeInputElement(this.element, rect, cursor)
		}
	}

	layout() {}

	destroy() {
		for (let type in this.handlers) this.context.removeEventListener(type, this.handlers[type])
		this.detach()
		;(this.element as any).editContext = null
		this.element.remove()
	}
}

/// Selections longer than this (in characters) aren't put in the
/// textarea. Chromium lays all of its text out again on each change, so
/// with the whole selection in it every step of a selection drag cost
/// more as the selection grew (Acode#3376).
const MAX_SELECTED = 2000
/// What the textarea holds, selected, instead of such a selection: a
/// character no keyboard types, and the same in upper and lower case
/// (keyboards can change the case of the selected text). Not empty, so
/// that it can be copied, cut, deleted and typed over.
const STAND_IN = "\ufffc"

/// Fallback for WebViews without EditContext: a hidden textarea that
/// holds the lines around the selection (or `STAND_IN` for a long one).
/// Its content is diffed on every `input` event (including during IME
/// compositions, so composed text shows immediately) and resynced after
/// outside changes.
///
/// With `mirror` (iOS), while the cursor is on screen, the textarea
/// holds the visible lines around it, laid out over the drawn text
/// (font, line height, cell advance, tab size, wrap width), invisible
/// but hit-testable. iOS's keyboard trackpad (holding the space bar,
/// a second finger to select) moves the caret by hit-testing points in
/// the focused element: in a 1px textarea every point was its start.
/// Taps on it reach the view like taps on the canvas.
class TextareaInput implements TextInput {
	readonly kind = "textarea" as const
	readonly element: HTMLTextAreaElement
	private from = 0
	private value = ""
	/// The selection `STAND_IN` is in the textarea for, if it is.
	private standIn: {from: number, to: number} | null = null
	private composingFlag = false
	private detach: () => void
	private applying = false
	/// The style key of the current layout ("" when not mirroring).
	private layoutKey = ""

	constructor(private host: InputHost, readonly mirrors = false) {
		let el = this.element = document.createElement("textarea")
		el.className = "cv-input"
		styleInputElement(el)
		host.surface.appendChild(el)
		el.addEventListener("input", this.onInput)
		el.addEventListener("compositionstart", this.onCompositionStart)
		el.addEventListener("compositionend", this.onCompositionEnd)
		document.addEventListener("selectionchange", this.onSelectionChange)
		if (mirrors) {
			el.addEventListener("focus", this.onFocusChange)
			el.addEventListener("blur", this.onFocusChange)
		}
		this.detach = attachCommon(host, host, el, () => this.composingFlag)
		this.sync(host.state)
	}

	get composing() { return this.composingFlag }

	focus() { this.element.focus({preventScroll: true}) }
	blur() { this.element.blur() }
	hasFocus() { return document.activeElement == this.element }

	/// Fill the textarea with a few lines around the selection (or, when
	/// mirroring, the visible lines around it).
	private sync(state: EditorState) {
		let doc = state.doc, main = state.selection.main
		// Only a focused element takes the trackpad's points; an unfocused
		// one stays out of the way.
		let layout = this.mirrors && this.hasFocus() ? this.host.inputLayout() : null
		let from: number, to: number
		this.standIn = !layout && main.to - main.from > MAX_SELECTED ? {from: main.from, to: main.to} : null
		if (this.standIn) {
			from = main.from
			to = main.to
		} else if (layout) {
			from = doc.line(layout.from).from
			to = doc.line(layout.to).to
		} else {
			let first = doc.lineAt(main.from), last = doc.lineAt(main.to)
			from = doc.line(Math.max(1, first.number - 3)).from
			to = doc.line(Math.min(doc.lines, last.number + 3)).to
			if (to - from > 8000) {
				from = Math.max(first.from, main.from - 4000)
				to = Math.min(last.to, main.to + 4000)
			}
		}
		this.from = from
		this.value = this.standIn ? STAND_IN : doc.sliceString(from, to)
		let el = this.element
		if (el.value != this.value) el.value = this.value
		// Unchanged selections aren't set again: iOS's keyboard trackpad
		// is moving it.
		let dir: "backward" | "forward" = main.head < main.anchor ? "backward" : "forward"
		let start = this.toElement(main.from), end = this.toElement(main.to)
		if (el.selectionStart != start || el.selectionEnd != end ||
			el.selectionDirection != "none" && el.selectionDirection != dir)
			el.setSelectionRange(start, end, dir)
		if (layout) this.mirror(layout)
		else this.position()
	}

	/// The document position of an offset in the textarea, and back (for
	/// the ends of the selection). A stand-in's ends are the selection's.
	private toDoc(offset: number) {
		let s = this.standIn
		return s ? (offset > 0 ? s.to : s.from) : this.from + offset
	}

	private toElement(pos: number) {
		let s = this.standIn
		return s ? (pos > s.from ? 1 : 0) : pos - this.from
	}

	private position() {
		if (this.layoutKey) {
			this.layoutKey = ""
			Object.assign(this.element.style, {
				width: "1px", height: "1em", padding: "0", boxSizing: "", font: "", lineHeight: "", letterSpacing: "", tabSize: "",
				whiteSpace: "pre", zIndex: "-1", pointerEvents: "none", clipPath: ""
			} satisfies Partial<CSSStyleDeclaration>)
		}
		let rect = this.host.surface.getBoundingClientRect(), cursor = this.host.cursorRect()
		if (cursor) placeInputElement(this.element, rect, cursor)
	}

	private mirror(l: InputLayout) {
		let {width: w, height: h} = l.surface
		let left = Math.min(0, l.x), top = Math.min(0, l.y)
		let pad = [l.y - top, Math.max(0, w - l.x - l.width), Math.max(0, h - l.y - l.height), l.x - left]
		let right = l.x + l.width + pad[1], bottom = l.y + l.height + pad[2]
		// Clipped to the surface (the text may start above or left of it).
		let clip = [-top, Math.max(0, right - w), Math.max(0, bottom - h), -left]
		let key = [left, top, l.width, l.height, pad, l.wrap, l.font, l.lineHeight, l.letterSpacing, l.tabSize, clip].join()
		if (key == this.layoutKey) return
		this.layoutKey = key
		Object.assign(this.element.style, {
			transform: `translate(${left}px, ${top}px)`,
			boxSizing: "content-box", width: l.width + "px", height: l.height + "px",
			padding: pad.map(v => v + "px").join(" "),
			font: l.font, lineHeight: l.lineHeight + "px", letterSpacing: l.letterSpacing + "px", tabSize: String(l.tabSize),
			whiteSpace: l.wrap ? "pre-wrap" : "pre",
			// Over the canvas, under block widgets (z-index 1).
			zIndex: "0", pointerEvents: "auto",
			clipPath: `inset(${clip.map(v => v + "px").join(" ")})`
		} satisfies Partial<CSSStyleDeclaration>)
	}

	layout() {
		if (!this.mirrors || this.composingFlag || !this.hasFocus()) return
		this.sync(this.host.state)
	}

	private onFocusChange = () => { if (!this.composingFlag) this.sync(this.host.state) }

	private onInput = (e: Event) => {
		this.host.noteInput(e.timeStamp)
		if (!this.composingFlag) this.host.flushTreeSync()
		let el = this.element, next = el.value, prev = this.value
		if (next == prev) return
		// Prefer a change at the cursor when the diff is ambiguous (typing
		// ")" before ")" must be an insertion before it).
		let state = this.host.state, main = state.selection.main, base = this.from
		let deletes = next.length < prev.length
		let diff = findDiff(prev, next, this.toElement(deletes ? main.from : main.to), deletes ? "end" : null)
		this.value = next
		if (!diff) return
		let from = this.toDoc(diff.from), to = this.toDoc(diff.toA), insert = next.slice(diff.from, diff.toB)
		let standIn = this.standIn, kept = standIn ? next.indexOf(STAND_IN) : -1
		// Text put around the stand-in (a keyboard quoting the selection)
		// goes around the text it stands for.
		if (standIn && insert.includes(STAND_IN))
			insert = insert.split(STAND_IN).join(state.sliceDoc(standIn.from, standIn.to))
		let selected = (offset: number) =>
			base + offset + (standIn && kept >= 0 && offset > kept ? standIn.to - standIn.from - 1 : 0)
		// From here on the textarea holds what replaced the selection, if
		// anything did: ordinary text at `base` (a composition goes on in it).
		this.standIn = null
		this.applying = true
		applyInput(this.host, this.host, from, to, insert,
			{anchor: selected(el.selectionStart), head: selected(el.selectionEnd)}, this.composingFlag)
		this.applying = false
		// If the editor changed something else (filters, handlers), resync.
		// After a stand-in, also to bring in the text around the cursor.
		if (kept >= 0 || !this.composingFlag &&
			(standIn || this.host.state.doc.sliceString(this.from, this.from + this.value.length) != this.value))
			this.sync(this.host.state)
	}

	private onCompositionStart = () => { this.composingFlag = true }
	private onCompositionEnd = () => {
		this.composingFlag = false
		this.host.setComposition(null)
		this.sync(this.host.state)
	}

	private onSelectionChange = () => {
		if (!this.hasFocus() || this.composingFlag || this.applying) return
		if (this.mirrors && this.selectionLeft()) return
		let el = this.element, state = this.host.state, main = state.selection.main
		let start = this.toDoc(el.selectionStart), end = this.toDoc(el.selectionEnd)
		// iOS reports no direction ("none"): a range keeping the main
		// selection's anchor at its end was extended backward (the
		// keyboard trackpad's second finger).
		let backward = el.selectionDirection == "backward" ||
			el.selectionDirection == "none" && start < end && end == main.anchor && start != main.anchor
		let anchor = backward ? end : start, head = backward ? start : end
		// Mirrored (iOS), a selection moved by the keyboard's trackpad:
		// touch selection shows its grabbers for it, like the native one.
		if (anchor != main.anchor || head != main.head)
			this.host.dispatch({selection: EditorSelection.single(Math.min(anchor, state.doc.length), Math.min(head, state.doc.length)),
				userEvent: this.mirrors ? "select.trackpad" : "select"})
	}

	/// iOS's keyboard trackpad doesn't keep its point in the focused
	/// element: past the editor's edge, the document selection goes to
	/// the page around it. Like a native text field scrolling under the
	/// floating cursor, the cursor then moves a line that way (and is
	/// scrolled into view), and the element gets its selection back.
	private selectionLeft() {
		let el = this.element, sel = document.getSelection(), node = sel?.anchorNode
		if (!sel || !node || node == el || el.contains(node) ||
			node == el.parentNode && (node.childNodes[sel.anchorOffset] == el || node.childNodes[sel.anchorOffset - 1] == el)) return false
		let state = this.host.state, main = state.selection.main, line = state.doc.lineAt(main.head)
		// The element covers the editor, so the point left past its top or
		// bottom: the one nearer the cursor. Neither where the selection
		// went (it lands in whatever text is drawn over the editor, a fixed
		// header) nor its document order says which. Out past a side (an
		// editor narrower than the page), the selection is only taken back.
		let box = this.host.surface.getBoundingClientRect(), cursor = this.host.cursorRect()
		let r = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null
		let side = r && (r.width || r.height) && r.bottom > box.top && r.top < box.bottom &&
			(r.left < box.left && r.right <= box.left || r.right > box.right && r.left >= box.right)
		let vv = window.visualViewport, bottom = vv ? Math.min(box.bottom, vv.offsetTop + vv.height) : box.bottom
		let dir = side || !cursor ? 0 : cursor.top + cursor.height / 2 < (box.top + bottom) / 2 ? -1 : 1
		let n = line.number + dir
		if (dir && n >= 1 && n <= state.doc.lines) {
			let next = state.doc.line(n), head = next.from + Math.min(next.length, main.head - line.from)
			this.host.dispatch({selection: main.empty ? EditorSelection.cursor(head) : EditorSelection.range(main.anchor, head),
				scrollIntoView: true, userEvent: "select.trackpad"})
		}
		// Back into the element (also when nothing moved).
		let {from, to} = this.host.state.selection.main
		if (this.hasFocus()) el.setSelectionRange(this.toElement(from), this.toElement(to))
		return true
	}

	update(trs: readonly Transaction[]) {
		if (this.applying || this.composingFlag) return
		if (trs.some(tr => tr.docChanged || tr.selection)) this.sync(this.host.state)
	}

	setState(state: EditorState) { this.sync(state) }

	destroy() {
		let el = this.element
		el.removeEventListener("input", this.onInput)
		el.removeEventListener("compositionstart", this.onCompositionStart)
		el.removeEventListener("compositionend", this.onCompositionEnd)
		document.removeEventListener("selectionchange", this.onSelectionChange)
		el.removeEventListener("focus", this.onFocusChange)
		el.removeEventListener("blur", this.onFocusChange)
		this.detach()
		el.remove()
	}
}

/// Find the minimal change between `a` and `b`, preferring a change
/// touching `preferredPos` (the cursor). Returns null when equal.
/// From CodeMirror's view package (MIT, https://codemirror.net).
function findDiff(a: string, b: string, preferredPos: number, preferredSide: string | null): {from: number, toA: number, toB: number} | null {
	let minLen = Math.min(a.length, b.length)
	let from = 0
	while (from < minLen && a.charCodeAt(from) == b.charCodeAt(from)) from++
	if (from == minLen && a.length == b.length) return null
	let toA = a.length, toB = b.length
	while (toA > 0 && toB > 0 && a.charCodeAt(toA - 1) == b.charCodeAt(toB - 1)) {
		toA--
		toB--
	}
	if (preferredSide == "end") {
		let adjust = Math.max(0, from - Math.min(toA, toB))
		preferredPos -= toA + adjust - from
	}
	if (toA < from && a.length < b.length) {
		let move = preferredPos <= from && preferredPos >= toA ? from - preferredPos : 0
		from -= move
		toB = from + (toB - toA)
		toA = from
	} else if (toB < from) {
		let move = preferredPos <= from && preferredPos >= toB ? from - preferredPos : 0
		from -= move
		toA = from + (toA - toB)
		toB = from
	}
	return {from, toA, toB}
}
