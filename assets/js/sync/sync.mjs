// Das Sync-Modul im Browser. Reines JavaScript ohne DOM: Es zeigt eigene
// Änderungen sofort an, reicht sie einzeln ein und arbeitet fremde
// Änderungen dazwischen ein.
//
// Der Aufrufer, der Hook, schuldet dem Modul zweierlei: Was `nextSubmission`
// liefert, schickt er ab, denn der Aufruf markiert die Änderung als
// unterwegs. Und wirft `accepted`, weicht der Stand vom Server ab; dann holt
// er mit einem erneuten Beitritt einen vollen Stand und übergibt ihn an
// `load`.

import {applyChange, transform, transformCursor, wellFormed} from "./core.mjs"
import {TITLE, fromWire, isDeleted, textOf, toWire} from "./state.mjs"
import {composeDeltas} from "./text.mjs"

export class Sync {
  #newId
  #process = null
  #revision = 0
  #confirmed = null
  #queue = []
  #inFlight = false
  #display = null
  #cursor = null

  // `newId` erzeugt die Kennung jeder neuen eigenen Änderung.
  constructor({newId = () => globalThis.crypto.randomUUID()} = {}) {
    this.#newId = newId
  }

  // Übernimmt einen vollen Stand in JSON-Form samt Prozess und Revision,
  // etwa beim Beitreten oder Neuverbinden. Verwirft die Warteschlange,
  // auch eine Änderung, die gerade unterwegs ist; eine Antwort auf sie
  // ignoriert `rejected` danach, und eine spätere Annahme zählt `accepted`
  // als fremde Änderung.
  load({process, revision, state}) {
    this.#process = process
    this.#revision = revision
    this.#confirmed = fromWire(state)
    this.#queue = []
    this.#inFlight = false
    this.#refresh()
  }

  // Der angezeigte Stand in JSON-Form: der bestätigte Stand mit allen
  // wartenden eigenen Änderungen, die darauf gelten.
  view() {
    return toWire(this.#display)
  }

  // Nimmt eine eigene Eingabe auf: ein Delta am Ziel `target`, formuliert
  // auf dem angezeigten Stand (`view`). `cursor` ist der eigene Cursor
  // nach der Eingabe; fehlt er, wird der bisherige an der Eingabe
  // umgerechnet. Wirft einen `TypeError`, wenn die Änderung fehlerhaft
  // aufgebaut ist (`wellFormed`), und lässt den Stand dann unverändert.
  // Eine Eingabe, die in der Anzeige nicht gilt, wird trotzdem eingereiht
  // und erst vom Server abgelehnt.
  edit(target, delta, cursor) {
    const change = {type: "text", edits: [{target, delta}]}
    if (!wellFormed(change)) throw new TypeError("Text-Änderung ist fehlerhaft aufgebaut")

    if (cursor !== undefined) this.#cursor = cursor
    else if (this.#cursor) this.#cursor = transformCursor(this.#cursor, change)

    const last = this.#queue.at(-1)

    if (this.#canMerge(last, change)) {
      last.change = {
        type: "text",
        edits: [{target, delta: composeDeltas(last.change.edits[0].delta, delta)}],
      }
    } else {
      this.#queue.push({id: this.#newId(), change})
    }

    this.#refresh()
  }

  // Verarbeitet eine angenommene Änderung aus dem Strom, eigene wie
  // fremde. Steht `id` vorn in der Warteschlange, ist es die eigene, die
  // unterwegs war; jede andere gilt als fremd und wird durch die
  // Warteschlange nachgezogen. Wirft, wenn `revision` nicht genau auf die
  // bisherige folgt oder die Änderung auf dem bestätigten Stand nicht gilt;
  // der Stand bleibt dann unverändert, und der Aufrufer muss neu beitreten.
  accepted({revision, id, change}) {
    if (revision !== this.#revision + 1) {
      throw new Error(`Revision ${revision} folgt nicht auf ${this.#revision}`)
    }

    this.#confirmed = this.#applyConfirmed(change)
    this.#revision = revision

    if (this.#queue[0]?.id === id) {
      this.#queue.shift()
      this.#inFlight = false
    } else {
      const after = this.#passThroughQueue(change)
      if (this.#cursor) this.#cursor = transformCursor(this.#cursor, after)
    }

    this.#refresh()
  }

  // Setzt den eigenen Cursor `{target, anchor, head}`, gemessen am
  // angezeigten Stand, oder leert ihn mit `null`.
  select(cursor) {
    this.#cursor = cursor
    this.#refresh()
  }

  // Der eigene Cursor im angezeigten Stand oder `null`.
  cursor() {
    return this.#cursor
  }

  // Verarbeitet die Ablehnung der Änderung, die unterwegs war: Sie
  // verschwindet aus Warteschlange und Anzeige, und die nächste kann
  // hinaus. Eine Ablehnung mit einer anderen Kennung, etwa für eine
  // Einreichung, die ein voller Stand verworfen hat, wird ignoriert.
  rejected({id}) {
    if (this.#queue[0]?.id !== id) return

    this.#queue.shift()
    this.#inFlight = false
    this.#refresh()
  }

  // Gibt die nächste Einreichung `{id, process, revision, change}` zurück,
  // formuliert auf dem bestätigten Stand, oder `null`, solange eine
  // Änderung unterwegs ist oder nichts wartet. Kein reines Nachsehen: Der
  // Aufruf markiert die Änderung als unterwegs, und der Aufrufer muss sie
  // abschicken. Erst `accepted` oder `rejected` mit ihrer Kennung oder ein
  // voller Stand (`load`) gibt die nächste frei.
  nextSubmission() {
    if (this.#inFlight || this.#queue.length === 0) return null

    this.#inFlight = true
    const [{id, change}] = this.#queue
    return {id, process: this.#process, revision: this.#revision, change}
  }

  // Eine neue Text-Änderung wird mit der letzten wartenden zusammengefasst,
  // wenn diese noch nicht unterwegs ist, nur dasselbe Ziel ändert und beide
  // in der Anzeige gelten. Sonst könnte eine ungültige Eingabe gültiges
  // Tippen in ihre Ablehnung mitnehmen.
  #canMerge(last, change) {
    if (!last || (this.#inFlight && last === this.#queue[0])) return false

    const [{target}] = change.edits
    return (
      last.applies &&
      last.change.type === "text" &&
      last.change.edits.length === 1 &&
      last.change.edits[0].target === target &&
      applyChange(this.#display, change).ok
    )
  }

  // Führt eine fremde Änderung der Reihe nach durch die Warteschlange. Die
  // fremde gilt dabei als früher eingereiht; jede wartende Änderung wird
  // durch ihre Fassung nach der fremden ersetzt. Gibt die Fassung der
  // fremden zurück, die nach allen wartenden gilt.
  //
  // Eine wartende Änderung, die die Anzeige überspringt, hinterlässt den
  // Stand unverändert; die Änderungen hinter ihr sind ohne sie formuliert.
  // Die fremde geht deshalb unverändert an ihr vorbei.
  #passThroughQueue(foreign) {
    let current = foreign

    for (const entry of this.#queue) {
      const [foreignAfter, entryAfter] = transform(current, entry.change)
      entry.change = entryAfter
      if (entry.applies) current = foreignAfter
    }

    return current
  }

  // Der Server hat die Änderung auf genau diesem Stand angenommen; gilt sie
  // hier nicht, weicht der bestätigte Stand von seinem ab.
  #applyConfirmed(change) {
    const result = applyChange(this.#confirmed, change)
    if (!result.ok) throw new Error(`Angenommene Änderung gilt nicht: ${result.error}`)
    return result.state
  }

  #refresh() {
    this.#display = this.#queue.reduce((state, entry) => {
      const result = applyChange(state, entry.change)
      entry.applies = result.ok
      return result.ok ? result.state : state
    }, this.#confirmed)

    this.#cursor = fitCursor(this.#display, this.#cursor)
  }
}

// Hält den eigenen Cursor im angezeigten Stand: Gibt es sein Ziel dort nicht
// oder gilt es als gelöscht, ist er leer; Positionen hinter dem Textende
// rücken ans Ende. Das betrifft den Fall, dass eine eigene Änderung
// zurückspringt oder ein voller Stand die Warteschlange verwirft.
function fitCursor(state, cursor) {
  if (!cursor) return null

  const text = textOf(state, cursor.target)
  if (text === undefined || (cursor.target !== TITLE && isDeleted(state, cursor.target))) {
    return null
  }

  const fit = (position) => Math.min(position, text.length)
  return {target: cursor.target, anchor: fit(cursor.anchor), head: fit(cursor.head)}
}
