// Das Sync-Modul im Browser. Reines JavaScript ohne DOM: Es zeigt eigene
// Änderungen sofort an, reicht sie einzeln ein und arbeitet fremde
// Änderungen dazwischen ein.

import {applyChange, transform} from "./core.mjs"
import {fromWire, toWire} from "./state.mjs"

export class Sync {
  #newId
  #process = null
  #revision = 0
  #confirmed = null
  #queue = []
  #inFlight = false
  #display = null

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

  edit(target, delta) {
    this.#queue.push({id: this.#newId(), change: {type: "text", edits: [{target, delta}]}})
    this.#refresh()
  }

  accepted({revision, id, change}) {
    this.#confirmed = this.#applyConfirmed(change)
    this.#revision = revision

    if (this.#queue[0]?.id === id) {
      this.#queue.shift()
      this.#inFlight = false
    } else {
      this.#passThroughQueue(change)
    }

    this.#refresh()
  }

  nextSubmission() {
    if (this.#inFlight || this.#queue.length === 0) return null

    this.#inFlight = true
    const [{id, change}] = this.#queue
    return {id, process: this.#process, revision: this.#revision, change}
  }

  // Führt eine fremde Änderung der Reihe nach durch die Warteschlange. Die
  // fremde gilt dabei als früher eingereiht; jede wartende Änderung wird
  // durch ihre Fassung nach der fremden ersetzt. Gibt die Fassung der
  // fremden zurück, die nach allen wartenden gilt.
  #passThroughQueue(foreign) {
    let current = foreign

    for (const entry of this.#queue) {
      const [foreignAfter, entryAfter] = transform(current, entry.change)
      entry.change = entryAfter
      current = foreignAfter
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
    this.#display = this.#queue.reduce((state, {change}) => {
      const result = applyChange(state, change)
      return result.ok ? result.state : state
    }, this.#confirmed)
  }
}
