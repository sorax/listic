// Der Hook der Listen-Seite. Er verwaltet seinen Bereich allein
// (`phx-update="ignore"`): Er zeichnet Titel und Baum, liest Eingaben und
// Auswahl, reicht sie an das Sync-Modul und überträgt dessen Anzeige ins
// DOM. Er enthält keine Fachlogik und erzeugt keine Texte; den Platzhalter
// des Titels liefert der Server.
//
// Die Cursor und Auswahlen der anderen Verbindungen zeichnet er als
// Überlagerung über dem Text, farbig und mit Namensschild. Sie stehen nicht
// im bearbeitbaren Text; das Namensschild ist reines CSS und lässt sich
// weder markieren noch kopieren.
//
// Mit der LiveView spricht er über vier Ereignisse: `join` tritt bei und
// bekommt den vollen Stand als Antwort, `submit` reicht die nächste
// Änderung ein, `cursor` meldet den eigenen Cursor, und `stream` bringt den
// Strom des Listen-Prozesses in seiner Reihenfolge. Diese vier führt
// `Connection` (`connection.mjs`).

import {Sync} from "../sync/sync.mjs"
import {Connection} from "./connection.mjs"
import {inputDelta, plainLine} from "./text_input.mjs"

const TITLE = "title"

// Eingaben, die keinen Zeilenumbruch und keine Formatierung erzeugen dürfen.
const BLOCKED_INPUT = /^(insertParagraph|insertLineBreak|format)/

export const Outline = {
  mounted() {
    this.sync = new Sync()
    this.connection = new Connection({
      sync: this.sync,
      push: (event, payload, onReply) => this.pushEvent(event, payload, onReply),
      loaded: () => {
        this.render()
        this.submit()
      },
    })
    // Die Elemente nach Ziel und der Text, der zuletzt übereinstimmend im
    // Element und in der Anzeige stand.
    this.elements = new Map()
    this.shown = new Map()
    this.structure = null
    // Das Ziel, in dem gerade eine zusammengesetzte Zeicheneingabe läuft.
    this.composing = null
    this.overlay = createOverlay()

    this.handleEvent("stream", (event) => this.receive(event))
    this.listen()
    this.connection.join()
  },

  // Nach einem Verbindungsabbruch ist die LiveView ein neuer Prozess; der
  // Hook tritt erneut bei und übernimmt den vollen Stand.
  reconnected() {
    this.connection.join()
  },

  disconnected() {
    this.connection.disconnected()
  },

  destroyed() {
    document.removeEventListener("selectionchange", this.onSelectionChange)
    window.removeEventListener("resize", this.onResize)
  },

  receive(event) {
    if (!this.connection.joined) return

    this.readSelection()
    if (!this.connection.receive(event)) return

    this.render()
    this.submit()
  },

  submit() {
    this.connection.submit()
  },

  listen() {
    this.el.addEventListener("beforeinput", (event) => {
      if (BLOCKED_INPUT.test(event.inputType)) event.preventDefault()
    })

    this.el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) event.preventDefault()
    })

    this.el.addEventListener("input", (event) => {
      if (event.isComposing || this.composing !== null) return
      this.read(targetOf(event.target))
    })

    this.el.addEventListener("compositionstart", (event) => {
      this.readSelection()
      this.composing = targetOf(event.target)
    })

    this.el.addEventListener("compositionend", (event) => {
      this.composing = null
      this.read(targetOf(event.target))
    })

    this.el.addEventListener("paste", (event) => {
      const target = targetOf(event.target)
      if (target === null) return

      event.preventDefault()
      this.insertPlain(target, event.clipboardData.getData("text/plain"))
    })

    // Verlässt der Fokus Titel und Einträge, ist der eigene Cursor leer.
    // Wechselt er nur in ein anderes Ziel, meldet die neue Auswahl ihn dort.
    this.el.addEventListener("focusout", (event) => {
      if (targetOf(event.relatedTarget) === null) this.selectionChanged()
    })

    this.onSelectionChange = () => this.selectionChanged()
    document.addEventListener("selectionchange", this.onSelectionChange)

    // Mit der Breite ändern sich die Zeilenumbrüche und damit die Stellen
    // der fremden Cursor.
    this.onResize = () => this.drawCursors()
    window.addEventListener("resize", this.onResize)
  },

  selectionChanged() {
    if (this.connection.joined && this.readSelection()) this.submit()
  },

  // Fügt Text als einzeiligen Klartext an der Auswahl ein.
  insertPlain(target, text) {
    const element = this.elements.get(target)
    const cursor = readCursor(element, target) ?? {anchor: 0, head: 0}
    const current = element.textContent
    const start = Math.min(cursor.anchor, cursor.head)
    const end = Math.max(cursor.anchor, cursor.head)
    const inserted = plainLine(text)

    element.textContent = current.slice(0, start) + inserted + current.slice(end)
    placeCursor(element, {anchor: start + inserted.length, head: start + inserted.length})
    this.read(target)
  },

  // Liest den Text eines Elements nach einer Eingabe und reicht die
  // Änderung an das Sync-Modul.
  read(target) {
    if (!this.connection.joined || target === null) return

    const element = this.elements.get(target)
    const raw = element.textContent
    const input = plainLine(raw)
    let cursor = readCursor(element, target)

    // Was trotzdem als Zeilenumbruch hineinkam, etwa durch Ziehen und
    // Ablegen, wird zu Leerzeichen.
    if (input !== raw) {
      cursor = cursor && {
        target,
        anchor: plainLine(raw.slice(0, cursor.anchor)).length,
        head: plainLine(raw.slice(0, cursor.head)).length,
      }

      element.textContent = input
      if (cursor) placeCursor(element, cursor)
    }

    const shown = this.shown.get(target)
    const view = this.texts.get(target)
    const caret = cursor ? cursor.head : input.length
    const delta = inputDelta({shown, input, view, caret})

    // Weicht der Text im Element von der Anzeige ab, passt die Cursorstelle
    // im Element nicht zur Anzeige; das Sync-Modul rechnet seinen Cursor
    // dann an der Eingabe um.
    if (delta) this.sync.edit(target, delta, shown === view ? (cursor ?? undefined) : undefined)

    this.render()
    this.submit()
  },

  // Übernimmt die Auswahl im DOM als eigenen Cursor und gibt zurück, ob er
  // sich geändert hat. Während einer zusammengesetzten Zeicheneingabe kann
  // der Text im Element hinter der Anzeige zurückliegen; dann rechnet das
  // Sync-Modul den Cursor selbst um.
  readSelection() {
    if (this.composing !== null) return false

    const cursor = this.currentCursor()
    if (sameCursor(cursor, this.sync.cursor())) return false

    this.sync.select(cursor)
    return true
  },

  // Die Auswahl im Titel oder Eintrag mit dem Fokus, oder `null`, wenn
  // keiner den Fokus hat.
  currentCursor() {
    const selection = document.getSelection()
    if (!selection || selection.rangeCount === 0) return null

    const target = targetOf(selection.anchorNode)
    if (target === null || targetOf(selection.focusNode) !== target) return null
    if (targetOf(document.activeElement) !== target) return null

    return readCursor(this.elements.get(target), target)
  },

  // Überträgt die Anzeige des Sync-Moduls ins DOM. Den Text eines Elements
  // mit laufender zusammengesetzter Zeicheneingabe setzt er nicht neu.
  render() {
    const view = this.sync.view()
    const structure = structureOf(view)

    if (structure !== this.structure) {
      this.build(view)
      this.structure = structure
    }

    this.texts = textsOf(view)

    for (const [target, element] of this.elements) {
      if (target === this.composing) continue

      const text = this.texts.get(target)
      this.shown.set(target, text)

      if (element.textContent !== text) {
        element.textContent = text
        const cursor = this.sync.cursor()
        if (document.activeElement === element && cursor?.target === target) {
          placeCursor(element, cursor)
        }
      }
    }

    this.drawCursors()
  },

  // Zeichnet die Cursor und Auswahlen der anderen Verbindungen in die
  // Überlagerung, in der Farbe ihres Bearbeiters: die Auswahl hinterlegt,
  // den Cursor als Strich an ihrem Ende mit dem Namen darüber.
  drawCursors() {
    if (!this.connection.joined) return

    const origin = this.el.getBoundingClientRect()
    const marks = []

    for (const {connection, editor, cursor} of this.sync.others()) {
      const element = this.elements.get(cursor.target)
      if (!element) continue

      const start = Math.min(cursor.anchor, cursor.head)
      const end = Math.max(cursor.anchor, cursor.head)

      if (start !== end) {
        for (const rect of rangeIn(element, start, end).getClientRects()) {
          marks.push(selectionMark(rect, origin, connection, editor))
        }
      }

      marks.push(caretMark(caretRect(element, cursor.head), origin, connection, editor))
    }

    this.overlay.replaceChildren(...marks)
  },

  // Zeichnet Titel und Baum leer neu, etwa nach einem vollen Stand; die
  // Texte trägt `render` ein. Der Fokus bleibt im selben Ziel.
  build(view) {
    const focused = targetOf(document.activeElement)

    this.elements.clear()
    this.shown.clear()
    // Mit dem Element endet auch eine laufende zusammengesetzte
    // Zeicheneingabe; ihr `compositionend` erreicht den Bereich nicht mehr.
    this.composing = null

    const title = this.editable(TITLE, "h1", [
      "text-3xl font-semibold tracking-tight",
      "empty:before:text-zinc-400 empty:before:content-[attr(data-placeholder)]",
    ])
    title.dataset.placeholder = this.el.dataset.titlePlaceholder ?? ""

    this.el.replaceChildren(title, this.list(view.items, true), this.overlay)

    // Den Cursor setzt `render`, sobald der Text im Element steht.
    if (focused !== null) this.elements.get(focused)?.focus()
  },

  list(items, top) {
    const list = document.createElement("ul")
    list.className = top ? "mt-4 space-y-1" : "mt-1 space-y-1 pl-6"

    for (const item of items) {
      if (item.deleted) continue

      const entry = document.createElement("li")
      entry.className = [
        "relative pl-5",
        "before:absolute before:left-1 before:top-3 before:size-1.5 before:rounded-full before:bg-zinc-400",
      ].join(" ")
      entry.append(this.editable(item.id, "div", ["min-h-6 py-0.5"]))

      if (item.children.some((child) => !child.deleted)) {
        entry.append(this.list(item.children, false))
      }

      list.append(entry)
    }

    return list
  },

  editable(target, tag, classes) {
    const element = document.createElement(tag)
    element.dataset.outlineTarget = target
    element.spellcheck = true
    element.className = [
      "rounded px-1 -mx-1 outline-none transition-colors",
      "focus:bg-zinc-100 dark:focus:bg-zinc-800",
      ...classes,
    ].join(" ")

    try {
      element.contentEditable = "plaintext-only"
    } catch {
      element.contentEditable = "true"
    }

    this.elements.set(target, element)
    return element
  },
}

// Das Ziel des bearbeitbaren Elements, in dem `node` liegt, oder `null`.
function targetOf(node) {
  const element = node instanceof Element ? node : node?.parentElement
  return element?.closest("[data-outline-target]")?.dataset.outlineTarget ?? null
}

// Die Auswahl im Element als `{target, anchor, head}` in UTF-16-Einheiten,
// oder `null`, wenn sie nicht im Element liegt.
function readCursor(element, target) {
  const selection = document.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  if (!element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) {
    return null
  }

  return {
    target,
    anchor: offsetIn(element, selection.anchorNode, selection.anchorOffset),
    head: offsetIn(element, selection.focusNode, selection.focusOffset),
  }
}

function offsetIn(element, node, offset) {
  const range = document.createRange()
  range.selectNodeContents(element)
  range.setEnd(node, offset)
  return range.toString().length
}

function placeCursor(element, {anchor, head}) {
  const [anchorNode, anchorOffset] = pointAt(element, anchor)
  const [focusNode, focusOffset] = pointAt(element, head)
  document.getSelection().setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset)
}

function pointAt(element, position) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  let rest = position

  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (rest <= node.length) return [node, rest]
    rest -= node.length
  }

  return [element, element.childNodes.length]
}

function rangeIn(element, start, end) {
  const range = document.createRange()
  range.setStart(...pointAt(element, start))
  range.setEnd(...pointAt(element, end))
  return range
}

// Die Stelle eines Cursors als Rechteck der Zeile. In einem leeren Element
// hat eine leere Auswahl kein Rechteck; dann steht der Cursor am Anfang
// seines Inhalts.
function caretRect(element, position) {
  const rect = rangeIn(element, position, position).getClientRects()[0]
  if (rect && rect.height > 0) return rect

  const box = element.getBoundingClientRect()
  const style = getComputedStyle(element)
  const top = box.top + parseFloat(style.paddingTop)
  const bottom = box.bottom - parseFloat(style.paddingBottom)
  return {left: box.left + parseFloat(style.paddingLeft), top, height: bottom - top}
}

function createOverlay() {
  const overlay = document.createElement("div")
  overlay.id = "outline-cursors"
  overlay.className = "pointer-events-none absolute inset-0 select-none"
  overlay.setAttribute("aria-hidden", "true")
  return overlay
}

function selectionMark(rect, origin, connection, editor) {
  const mark = document.createElement("div")
  mark.dataset.connection = connection
  mark.className = "absolute rounded-sm opacity-25"
  place(mark, rect, origin, rect.width)
  mark.style.backgroundColor = editor.color
  return mark
}

// Der Strich trägt den Namen als CSS-Inhalt eines Pseudo-Elements; so steht
// er nicht als Text im Dokument.
function caretMark(rect, origin, connection, editor) {
  const mark = document.createElement("div")
  mark.dataset.connection = connection
  mark.dataset.name = editor.name
  mark.className = [
    "absolute -ml-px w-0.5 rounded-full",
    "before:absolute before:bottom-full before:left-0 before:mb-px",
    "before:whitespace-nowrap before:rounded-sm before:rounded-bl-none before:bg-inherit",
    "before:px-1 before:text-[10px] before:font-medium before:leading-4 before:text-white",
    "before:content-[attr(data-name)]",
  ].join(" ")
  place(mark, rect, origin)
  mark.style.backgroundColor = editor.color
  return mark
}

function place(mark, rect, origin, width) {
  mark.style.left = `${rect.left - origin.left}px`
  mark.style.top = `${rect.top - origin.top}px`
  mark.style.height = `${rect.height}px`
  if (width !== undefined) mark.style.width = `${width}px`
}

function sameCursor(a, b) {
  if (a === null || b === null) return a === b
  return a.target === b.target && a.anchor === b.anchor && a.head === b.head
}

// Die sichtbaren Ziele in ihrer Verschachtelung; ändert sie sich, zeichnet
// der Hook den Baum neu.
function structureOf(view) {
  const tree = (items) =>
    items.filter((item) => !item.deleted).map((item) => [item.id, tree(item.children)])

  return JSON.stringify(tree(view.items))
}

function textsOf(view) {
  const texts = new Map([[TITLE, view.title]])

  const visit = (items) => {
    for (const item of items) {
      if (item.deleted) continue
      texts.set(item.id, item.text)
      visit(item.children)
    }
  }

  visit(view.items)
  return texts
}
