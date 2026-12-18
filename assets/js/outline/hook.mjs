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
// Enter, ↑ und ↓ liest er und reicht sie an `keys.mjs`, das entscheidet, ob
// ein Eintrag entsteht oder geteilt wird oder wohin der Cursor wechselt. In einem umgebrochenen
// Eintrag wandern ↑ und ↓ erst durch dessen Zeilen; das übernimmt der
// Browser. Ebenso entscheidet `keys.mjs`, wohin Tab, Shift+Tab, Alt+↑ und
// Alt+↓ einen Eintrag verschieben. Tab trägt den Fokus nie aus der Liste.
// Strg/Cmd+Enter hakt den Eintrag des Cursors ab oder entfernt den Haken,
// wie `keys.mjs` es sagt; der Cursor bleibt dabei stehen. Einen abgehakten
// Eintrag zeichnet er durchgestrichen, nur ihn selbst, nicht seine
// Unter-Einträge. Backspace in einem leeren Eintrag und
// Strg/Cmd+Shift+Backspace löschen, wie `keys.mjs` es sagt; wohin der Cursor
// danach rückt, bestimmt das Sync-Modul. Backspace am Anfang eines Eintrags
// mit Text verschmilzt ihn mit dem Eintrag darüber, wie `keys.mjs` es sagt;
// der Cursor steht danach an der Nahtstelle.
//
// Strg/Cmd+Z macht die letzte eigene Änderung rückgängig, Strg/Cmd+Shift+Z
// wiederholt sie; beides führt das Sync-Modul aus. Das Rückgängig und
// Wiederholen des Browsers, auch aus seinem Menü, fängt er ab und löst
// stattdessen das des Sync-Moduls aus, weil es nach fremden Änderungen
// falschen Text herstellen würde. Lässt der Browser es sich nicht abfangen,
// überschreibt er dessen Ergebnis mit der Anzeige.
//
// Ändert sich die Struktur, lässt er die Elemente bestehender Einträge
// stehen und fügt nur hinzu, entfernt oder versetzt, was sich geändert hat.
// So bleiben Fokus, Auswahl und eine laufende zusammengesetzte
// Zeicheneingabe in den übrigen Einträgen erhalten. Versetzt er den Eintrag
// mit dem Fokus, setzt er Fokus und eigenen Cursor danach wieder hinein.
// Verschwindet der Eintrag mit dem Fokus, weil jemand ihn gelöscht oder
// verschmolzen hat, oder
// versetzt ein fremdes Teilen den eigenen Cursor in den neuen Eintrag,
// bekommt das Ziel des eigenen Cursors den Fokus, damit Weitertippen dort
// landet.
//
// Mit der LiveView spricht er über fünf Ereignisse: `join` tritt bei und
// bekommt den vollen Stand oder, nach einem Verbindungsabbruch, die
// verpassten Änderungen als Antwort, `submit` reicht die nächste Änderung
// ein, `cursor` meldet den eigenen Cursor, `notices` meldet die vollständige
// Liste der offenen Lösch-Hinweise, und `stream` bringt den Strom des
// Listen-Prozesses in seiner Reihenfolge, dazu einen vollen Stand, wenn die
// LiveView selbst neu beigetreten ist. Diese fünf führt `Connection`
// (`connection.mjs`).
//
// Die Lösch-Hinweise zeichnet die LiveView. Ihre Knöpfe schicken die
// DOM-Ereignisse `outline:restore` und `outline:dismiss` mit der ID des
// gelöschten Eintrags (`detail.item`) an den Bereich des Hooks; er reicht sie
// an das Sync-Modul, das wiederherstellt oder den Hinweis schließt.
//
// Reißt die Verbindung ab, blendet er „Verbindung unterbrochen“ ein
// (`#connection-lost`) und nimmt weiter Eingaben an, die das Sync-Modul
// sammelt. Sperrt das Sync-Modul die Liste nach 30 Sekunden, macht er seinen
// Bereich unbedienbar (`inert`) und blendet stattdessen die Sperre ein
// (`#connection-locked`). Nach dem Wiederverbinden tritt er mit
// Prozess-Kennung und Revision bei; ging dabei ein voller Stand über eigene
// Eingaben hinweg, blendet er den Hinweis darauf ein (`#inputs-lost`). Die
// Texte stehen in der Vorlage der LiveView; er blendet sie nur ein und aus.

import {Sync} from "../sync/sync.mjs"
import {Connection} from "./connection.mjs"
import {
  checkAction,
  deleteAction,
  enterAction,
  historyAction,
  historyInputAction,
  mergeAction,
  moveAction,
  neighborTarget,
} from "./keys.mjs"
import {inputDelta, plainLine} from "./text_input.mjs"

const TITLE = "title"

// Eingaben, die keinen Zeilenumbruch und keine Formatierung erzeugen dürfen.
const BLOCKED_INPUT = /^(insertParagraph|insertLineBreak|format)/

// Wie ein abgehakter Eintrag aussieht.
const CHECKED_CLASSES = ["line-through", "text-zinc-500", "decoration-zinc-400"]

export const Outline = {
  mounted() {
    this.sync = new Sync()
    this.connection = new Connection({
      sync: this.sync,
      push: (event, payload, onReply) => this.pushEvent(event, payload, onReply),
      loaded: ({lost}) => {
        this.render()
        this.showStatus()
        if (lost) show("inputs-lost", true)
        this.submit()
      },
    })
    // Die Elemente nach Ziel, die Listenpunkte nach Eintrag und der Text,
    // der zuletzt übereinstimmend im Element und in der Anzeige stand.
    this.elements = new Map()
    this.entries = new Map()
    this.shown = new Map()
    this.structure = null
    // Das Ziel, in dem gerade eine zusammengesetzte Zeicheneingabe läuft.
    this.composing = null
    // Ob gerade Elemente versetzt werden; der Fokus, den sie dabei verlieren,
    // ist keine Auswahl des Bearbeiters.
    this.reconciling = false
    // Ob ein Rückgängig oder Wiederholen des Browsers in diesem Ereignis schon
    // beim `beforeinput` ausgeführt wurde.
    this.historyDone = false
    this.overlay = createOverlay()

    this.handleEvent("stream", (event) => this.receive(event))
    this.listen()
    this.connection.join()
  },

  // Nach einem Verbindungsabbruch ist die LiveView ein neuer Prozess; der
  // Hook tritt erneut bei, mit Prozess-Kennung und Revision, und bekommt die
  // verpassten Änderungen oder den vollen Stand.
  reconnected() {
    this.connection.rejoin()
  },

  disconnected() {
    this.connection.disconnected()
    this.showStatus()
  },

  destroyed() {
    clearTimeout(this.lockTimer)
    document.removeEventListener("selectionchange", this.onSelectionChange)
    window.removeEventListener("resize", this.onResize)
  },

  receive(event) {
    if (!this.connection.joined) return

    this.readSelection()
    if (!this.connection.receive(event)) return

    this.render()
    this.followCursor()
    this.submit()
  },

  // Hat eine fremde Änderung den eigenen Cursor in ein anderes Ziel versetzt,
  // etwa ein Teilen in den neuen Eintrag, folgt ihm der Fokus, damit
  // Weitertippen dort landet. Während einer zusammengesetzten Zeicheneingabe
  // bleibt der Fokus, wo er ist.
  followCursor() {
    const focused = targetOf(document.activeElement)
    const cursor = this.sync.cursor()

    if (focused !== null && cursor && cursor.target !== focused && this.composing === null) {
      this.focusCursor()
    }
  },

  submit() {
    this.connection.submit()
  },

  // Blendet „Verbindung unterbrochen“ oder die Sperre ein, solange die
  // Verbindung fehlt, und sperrt den Bereich, sobald das Sync-Modul die Liste
  // sperrt. Bis dahin sieht er zur Frist erneut nach.
  showStatus() {
    const delay = this.sync.lockDelay()
    const locked = this.sync.locked()

    show("connection-lost", delay !== null && !locked)
    show("connection-locked", locked)
    this.el.inert = locked

    clearTimeout(this.lockTimer)
    if (delay !== null && !locked) this.lockTimer = setTimeout(() => this.showStatus(), delay)
  },

  listen() {
    this.el.addEventListener("beforeinput", (event) => {
      const history = historyInputAction(event.inputType)

      if (!this.connection.editable) {
        // Gesperrt: Der Browser ändert nichts.
        event.preventDefault()
        this.showStatus()
      } else if (history) {
        event.preventDefault()
        if (this.composing === null) this.history(history)
        // Bis die Aufgabe des Ereignisses endet, gilt es als ausgeführt.
        this.historyDone = true
        setTimeout(() => (this.historyDone = false))
      } else if (BLOCKED_INPUT.test(event.inputType)) {
        event.preventDefault()
      }
    })

    this.el.addEventListener("keydown", (event) => {
      // Tasten, die eine zusammengesetzte Zeicheneingabe abschließen, gehören
      // ihr; Safari meldet sie mit dem Code 229.
      if (event.isComposing || event.keyCode === 229) return

      const ready = this.composing === null
      const plain = !(event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
      const command = (event.ctrlKey || event.metaKey) && !(event.shiftKey || event.altKey)
      const onlyAlt = event.altKey && !(event.shiftKey || event.ctrlKey || event.metaKey)
      const branch = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey
      const vertical = event.key === "ArrowUp" || event.key === "ArrowDown"
      const history = historyAction(event)

      // Enter erzeugt nie einen Zeilenumbruch; ohne Zusatztaste legt es an,
      // teilt oder springt, mit Strg oder Cmd hakt es ab.
      if (history) {
        event.preventDefault()
        if (ready) this.history(history)
      } else if (event.key === "Enter") {
        event.preventDefault()
        if (plain && ready) this.enter()
        else if (command && ready) this.check()
      } else if (event.key === "Tab" && !(event.altKey || event.ctrlKey || event.metaKey)) {
        // Tab bleibt in der Liste, auch wo es nichts verschiebt.
        event.preventDefault()
        if (ready) this.move(event.shiftKey ? "outdent" : "indent")
      } else if (onlyAlt && vertical && targetOf(event.target) !== TITLE) {
        // Der Cursor bleibt, wo er ist, auch ohne Nachbarn.
        event.preventDefault()
        if (ready) this.move(event.key === "ArrowUp" ? "up" : "down")
      } else if (plain && ready && vertical) {
        this.arrow(event, event.key === "ArrowUp" ? -1 : 1)
      } else if (event.key === "Backspace" && branch) {
        // Löscht den Zweig an jeder Cursorstelle, nie Text.
        event.preventDefault()
        if (ready) this.remove("branch")
      } else if (event.key === "Backspace" && plain && ready) {
        this.backspace(event)
      }
    })

    this.el.addEventListener("input", (event) => {
      if (event.isComposing || this.composing !== null) return

      // Ein Rückgängig des Browsers, das sich nicht abfangen ließ, gilt nicht;
      // stattdessen führt das Sync-Modul seines aus, wenn es das nicht schon
      // beim `beforeinput` getan hat, und die Anzeige ersetzt den Text.
      const history = historyInputAction(event.inputType)

      if (!history) this.read(targetOf(event.target))
      else if (this.historyDone) this.render()
      else this.history(history)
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
      if (this.connection.editable) this.insertPlain(target, event.clipboardData.getData("text/plain"))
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

    this.el.addEventListener("outline:restore", (event) => this.restore(event.detail.item))
    this.el.addEventListener("outline:dismiss", (event) => this.dismiss(event.detail.item))
  },

  // „Wiederherstellen“ im Lösch-Hinweis: reiht das Wiederherstellen als
  // eigene Änderung ein; das Sync-Modul schließt dabei den Hinweis. Der
  // eigene Cursor bleibt, wo er ist.
  restore(item) {
    if (!this.connection.editable) return

    this.sync.restore({item})
    this.render()
    this.submit()
  },

  // Schließt den Lösch-Hinweis; der Eintrag bleibt gelöscht.
  dismiss(item) {
    this.sync.dismiss({item})
    this.submit()
  },

  // Rückgängig (`"undo"`) oder Wiederholen (`"redo"`) des Sync-Moduls. Gab es
  // einen Schritt, setzt er Fokus und Cursor dorthin, wo das Sync-Modul ihn
  // danach hinsetzt.
  history(kind) {
    if (!this.connection.editable) return

    this.readSelection()
    const done = kind === "undo" ? this.sync.undo() : this.sync.redo()

    this.render()
    if (done) this.focusCursor()
    this.submit()
  },

  // Enter: legt einen Eintrag an, teilt ihn oder springt, wie `enterAction`
  // es sagt, und setzt den Cursor dorthin, wo er danach steht.
  enter() {
    if (!this.connection.editable) return

    this.readSelection()
    const action = enterAction(this.sync.view(), this.sync.cursor())
    if (!action) return

    if (action.create) this.sync.create(action.create)
    if (action.split) this.sync.split(action.split)
    if (action.focus) this.sync.select(action.focus)

    this.render()
    this.focusCursor()
    this.submit()
  },

  // Strg/Cmd+Enter: hakt den Eintrag des Cursors ab oder entfernt den Haken,
  // wie `checkAction` es sagt. Text und Auswahl im Element bleiben, wie sie
  // sind.
  check() {
    if (!this.connection.editable) return

    this.readSelection()
    const action = checkAction(this.sync.view(), this.sync.cursor())
    if (!action) return

    this.sync.check(action)
    this.render()
    this.submit()
  },

  // Tab, Shift+Tab, Alt+↑ und Alt+↓: verschiebt den Eintrag, wie
  // `moveAction` es sagt. Der Eintrag behält den Fokus, und der Cursor steht
  // an derselben Textstelle.
  move(kind) {
    if (!this.connection.editable) return

    this.readSelection()
    const action = moveAction(this.sync.view(), this.sync.cursor(), kind)
    if (!action) return

    this.sync.move(action)
    this.render()
    this.focusCursor()
    this.submit()
  },

  // Backspace: löscht einen leeren Eintrag, wie `deleteAction` es sagt, und
  // verschmilzt am Anfang eines Eintrags mit Text, wie `mergeAction` es
  // sagt. In einem leeren Eintrag und am Textanfang gibt es keinen Text zu
  // löschen; dort tut der Browser nie etwas, auch wenn nichts gelöscht oder
  // verschmolzen wird. Sonst löscht er Text.
  backspace(event) {
    const target = targetOf(event.target)
    if (!this.connection.editable || target === null || target === TITLE) return

    if (this.elements.get(target).textContent === "") {
      event.preventDefault()
      this.remove("backspace")
      return
    }

    this.readSelection()
    const cursor = this.sync.cursor()
    if (cursor?.target !== target || cursor.anchor !== 0 || cursor.head !== 0) return

    event.preventDefault()
    this.merge()
  },

  // Backspace am Textanfang: verschmilzt den Eintrag mit dem darüber, wie
  // `mergeAction` es sagt, und setzt Fokus und Cursor an die Nahtstelle.
  merge() {
    const action = mergeAction(this.sync.view(), this.sync.cursor())
    if (!action) return

    this.sync.merge(action)
    this.render()
    this.focusCursor()
    this.submit()
  },

  // Backspace und Strg/Cmd+Shift+Backspace: löscht den Eintrag, wie
  // `deleteAction` es sagt, und setzt Fokus und Cursor dorthin, wo das
  // Sync-Modul ihn danach hinsetzt.
  remove(kind) {
    if (!this.connection.editable) return

    this.readSelection()
    const action = deleteAction(this.sync.view(), this.sync.cursor(), kind)
    if (!action) return

    this.sync.delete(action)
    this.render()
    this.focusCursor()
    this.submit()
  },

  // ↑ und ↓: Steht der Cursor in der ersten oder letzten Zeile seines Ziels,
  // wechselt er in das Ziel darüber oder darunter, an dieselbe waagerechte
  // Stelle. Sonst und mit einer Auswahl bewegt ihn der Browser, auch durch
  // die Zeilen eines umgebrochenen Eintrags.
  arrow(event, direction) {
    const target = targetOf(event.target)
    if (!this.connection.editable || target === null) return

    const element = this.elements.get(target)
    const cursor = readCursor(element, target)
    if (!cursor || cursor.anchor !== cursor.head || !onEdgeLine(element, cursor.head, direction)) {
      return
    }

    const neighbor = neighborTarget(this.sync.view(), target, direction)
    if (neighbor === null) return

    event.preventDefault()
    const next = this.elements.get(neighbor)
    const x = caretRect(element, cursor.head).left
    const position = positionAtX(next, x, direction) ?? (direction < 0 ? next.textContent.length : 0)

    next.focus()
    placeCursor(next, {anchor: position, head: position})
    this.selectionChanged()
  },

  // Setzt Fokus und Auswahl auf den eigenen Cursor des Sync-Moduls.
  focusCursor() {
    const cursor = this.sync.cursor()
    const element = cursor && this.elements.get(cursor.target)
    if (!element) return

    if (document.activeElement !== element) element.focus()
    placeCursor(element, cursor)
  },

  selectionChanged() {
    if (this.reconciling) return
    if (this.connection.editable && this.readSelection()) this.submit()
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
    if (target === null) return

    // Was trotz Sperre ins Element kam, etwa aus einer zusammengesetzten
    // Zeicheneingabe, ersetzt die Anzeige.
    if (!this.connection.editable) {
      this.render()
      return
    }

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
      this.reconcile(view)
      this.structure = structure
    }

    this.texts = textsOf(view)
    const checked = checkedOf(view)

    for (const [target, element] of this.elements) {
      for (const name of CHECKED_CLASSES) element.classList.toggle(name, checked.has(target))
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
    if (this.structure === null) return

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

  // Bringt Titel und Baum in die Struktur der Anzeige. Elemente bestehender
  // Einträge bleiben stehen; neue kommen hinzu, nicht mehr sichtbare
  // verschwinden, und nur wer seinen Platz wechselt, wird versetzt. Die
  // Texte neuer Elemente trägt `render` ein.
  reconcile(view) {
    const focused = targetOf(document.activeElement)
    this.reconciling = true

    try {
      this.placeAll(view)
    } finally {
      this.reconciling = false
    }

    // Ein versetztes Element verliert Fokus und Auswahl; beides kommt zurück
    // an den eigenen Cursor. Ändert sich zugleich der Text, setzt `render`
    // den Cursor erneut, sobald der Text im Element steht.
    const element = focused === null ? null : this.elements.get(focused)

    if (element && document.activeElement !== element) {
      element.focus()
      const cursor = this.sync.cursor()
      if (cursor?.target === focused) placeCursor(element, cursor)
    } else if (focused !== null && !element) {
      // Der Eintrag mit dem Fokus ist gelöscht oder verschmolzen; der eigene
      // Cursor steht schon im Eintrag darüber, im ersten oder an der
      // Nahtstelle im Ziel.
      this.focusCursor()
    }
  },

  placeAll(view) {
    if (!this.elements.has(TITLE)) {
      const title = this.editable(TITLE, "h1", [
        "text-3xl font-semibold tracking-tight",
        "empty:before:text-zinc-400 empty:before:content-[attr(data-placeholder)]",
      ])
      title.dataset.placeholder = this.el.dataset.titlePlaceholder ?? ""
      this.root = createList(true)
      this.el.replaceChildren(title, this.root, this.overlay)
    }

    const visible = new Set([TITLE])
    this.placeItems(this.root, view.items, visible)

    for (const target of [...this.elements.keys()]) {
      if (visible.has(target)) continue

      this.elements.delete(target)
      this.entries.delete(target)
      this.shown.delete(target)
      // Mit dem Element endet auch eine laufende zusammengesetzte
      // Zeicheneingabe; ihr `compositionend` erreicht den Bereich nicht mehr.
      if (this.composing === target) this.composing = null
    }
  },

  // Bringt die Listenpunkte in `list` in die Reihenfolge der sichtbaren
  // Einträge `items` und trägt deren IDs in `visible` ein. Erst verschwinden
  // die Listenpunkte, die nicht mehr hierher gehören; danach bleibt jeder
  // übrige an seinem Platz, wenn sich davor nichts geändert hat, und nur neue
  // und tatsächlich versetzte werden eingehängt.
  placeItems(list, items, visible) {
    const wanted = items.filter((item) => !item.deleted).map((item) => this.entry(item, visible))
    const kept = new Set(wanted)

    for (const child of [...list.children]) {
      if (!kept.has(child)) child.remove()
    }

    wanted.forEach((entry, index) => {
      if (list.children[index] !== entry) list.insertBefore(entry, list.children[index] ?? null)
    })
  },

  // Der Listenpunkt eines Eintrags samt seinen sichtbaren Unter-Einträgen;
  // neu, wenn es ihn noch nicht gibt.
  entry(item, visible) {
    visible.add(item.id)
    let entry = this.entries.get(item.id)

    if (!entry) {
      entry = document.createElement("li")
      entry.className = [
        "relative pl-5",
        "before:absolute before:left-1 before:top-3 before:size-1.5 before:rounded-full before:bg-zinc-400",
      ].join(" ")
      entry.append(this.editable(item.id, "div", ["min-h-6 py-0.5"]))
      this.entries.set(item.id, entry)
    }

    let sublist = entry.querySelector(":scope > ul")

    if (item.children.some((child) => !child.deleted)) {
      if (!sublist) sublist = entry.appendChild(createList(false))
      this.placeItems(sublist, item.children, visible)
    } else if (sublist) {
      sublist.remove()
    }

    return entry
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

function createList(top) {
  const list = document.createElement("ul")
  list.className = top ? "mt-4 space-y-1" : "mt-1 space-y-1 pl-6"
  return list
}

// Ob eine Stelle in der ersten (`direction` -1) oder letzten (1) Zeile des
// Elements liegt.
function onEdgeLine(element, position, direction) {
  const caret = caretRect(element, position)
  const edge = caretRect(element, direction < 0 ? 0 : element.textContent.length)
  return Math.abs(caret.top - edge.top) < caret.height / 2
}

// Die Stelle in der letzten (`direction` -1) oder ersten (1) Zeile des
// Elements, die waagerecht `x` am nächsten liegt, oder `null`, wenn der
// Browser sie nicht nennt.
function positionAtX(element, x, direction) {
  const line = caretRect(element, direction < 0 ? element.textContent.length : 0)
  const box = element.getBoundingClientRect()
  const left = Math.min(Math.max(x, box.left + 1), box.right - 1)
  const top = line.top + line.height / 2

  let node = null
  let offset = 0

  if (document.caretPositionFromPoint) {
    const position = document.caretPositionFromPoint(left, top)
    if (position) [node, offset] = [position.offsetNode, position.offset]
  } else if (document.caretRangeFromPoint) {
    const range = document.caretRangeFromPoint(left, top)
    if (range) [node, offset] = [range.startContainer, range.startOffset]
  }

  return node && element.contains(node) ? offsetIn(element, node, offset) : null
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

// Die sichtbaren Einträge, die abgehakt sind.
function checkedOf(view) {
  const checked = new Set()

  const visit = (items) => {
    for (const item of items) {
      if (item.deleted) continue
      if (item.checked) checked.add(item.id)
      visit(item.children)
    }
  }

  visit(view.items)
  return checked
}

// Blendet einen der Hinweise zur Verbindung aus der Vorlage der LiveView ein
// oder aus.
function show(id, visible) {
  document.getElementById(id)?.toggleAttribute("hidden", !visible)
}
