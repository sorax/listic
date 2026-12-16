// Das Sync-Modul im Browser. Reines JavaScript ohne DOM: Es zeigt eigene
// Änderungen sofort an, reicht sie einzeln ein und arbeitet fremde
// Änderungen dazwischen ein.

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

  constructor({newId = () => globalThis.crypto.randomUUID()} = {}) {
    this.#newId = newId
  }

  load({process, revision, state}) {
    this.#process = process
    this.#revision = revision
    this.#confirmed = fromWire(state)
    this.#queue = []
    this.#inFlight = false
    this.#refresh()
  }

  view() {
    return toWire(this.#display)
  }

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

  select(cursor) {
    this.#cursor = cursor
    this.#refresh()
  }

  cursor() {
    return this.#cursor
  }

  rejected({id}) {
    if (this.#queue[0]?.id !== id) return

    this.#queue.shift()
    this.#inFlight = false
    this.#refresh()
  }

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
