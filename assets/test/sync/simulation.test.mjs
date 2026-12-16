// Zufallssimulation: mehrere Sync-Module und ein Server-Modell aus denselben
// zwei Funktionen, anwenden und nachziehen. Eingaben (Tippen und Anlegen),
// Einreichungen, Verarbeitung beim Server und Zustellungen sind zufällig
// verzahnt; der Zufall hat einen festen Startwert und kommt ohne weiteres
// Paket aus. Am
// Ende zeigt jedes Modul denselben Stand wie das Server-Modell, der Nachweis
// aus ADR 0001.
//
// Weil der Server das letzte Wort hat, folgt das Ende fast von selbst. Die
// Simulation prüft deshalb unterwegs zusätzlich, dass keine Eingabe verloren
// geht oder springt: Die Annahme der eigenen Änderung lässt die Anzeige
// unverändert, und abgelehnt wird nur, was auf keinem Stand gilt, und nur
// diese eine Eingabe, ohne gültiges Tippen daneben.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {applyChange, transform} from "../../js/sync/core.mjs"
import {TITLE, fromWire, isDeleted, textOf, toWire} from "../../js/sync/state.mjs"
import {Sync} from "../../js/sync/sync.mjs"

const PROCESS = "sim"
const START = {
  title: "Liste",
  items: [
    {id: "a", text: "Milch"},
    {id: "b", text: "", children: [{id: "c", text: "Brot 😀"}]},
  ],
}
const CLIENTS = 3
const STEPS = 400
const SEEDS = 20
const DRAIN_ROUNDS = 100

// mulberry32: ein kleiner Zufallsgenerator mit festem Startwert.
function random(seed) {
  let state = seed >>> 0

  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  return {
    next,
    int: (max) => Math.floor(next() * max),
    pick: (list) => list[Math.floor(next() * list.length)],
  }
}

// Das Server-Modell: reiht Einreichungen ein, zieht sie an allen seither
// angenommenen Änderungen nach und wendet sie dann an. Angenommene Änderungen
// gehen an alle Verbindungen, Ablehnungen nur an den Absender.
class Server {
  constructor(state, revision) {
    this.state = fromWire(state)
    this.start = revision
    this.history = []
    this.streams = []
  }

  get revision() {
    return this.start + this.history.length
  }

  join() {
    this.streams.push([])
    return this.streams.length - 1
  }

  submit(connection, {id, revision, change}) {
    const later = this.history.slice(revision - this.start)
    const rebased = later.reduce((current, accepted) => transform(accepted, current)[1], change)
    const result = applyChange(this.state, rebased)

    if (!result.ok) {
      this.streams[connection].push({type: "rejected", id, reason: result.error})
      return
    }

    this.state = result.state
    this.history.push(rebased)

    const message = {type: "accepted", revision: this.revision, id, change: rebased, sender: connection}
    for (const stream of this.streams) stream.push(message)
  }
}

class Client {
  constructor(server, index) {
    this.server = server
    this.connection = server.join()
    this.outbox = []
    this.pending = null

    let next = 0
    let nextItem = 0
    this.sync = new Sync({
      newId: () => `c${index}-${++next}`,
      newItemId: () => `00000000-0000-4000-800${index}-${String(++nextItem).padStart(12, "0")}`,
    })
    this.sync.load({process: PROCESS, revision: server.revision, state: toWire(server.state)})
  }

  // Eine Eingabe wie aus dem Hook: ein Delta, das auf dem angezeigten Text
  // gilt, gemessen an Zeichengrenzen. Selten fügt sie einen Zeilenumbruch
  // ein, den der Server ablehnt.
  type(rand) {
    const view = fromWire(this.sync.view())
    const target = rand.pick([TITLE, ...visibleItems(view)])
    const text = textOf(view, target)
    const boundaries = codePointBoundaries(text)

    const from = rand.pick(boundaries)
    const until = rand.pick(boundaries.filter((position) => position >= from))
    const remove = rand.next() < 0.3 ? until - from : 0
    const insert = rand.next() < 0.05 ? "\n" : rand.pick(["", "x", "yz", "ä", "🍞", " und "])

    if (remove === 0 && insert === "") return

    const delta = [
      ...(from > 0 ? [{retain: from}] : []),
      ...(remove > 0 ? [{delete: remove}] : []),
      ...(insert !== "" ? [{insert}] : []),
    ]

    const position = from + insert.length
    this.sync.edit(target, delta, {target, anchor: position, head: position})
  }

  // Ein Anlegen wie aus dem Hook: hinter einem sichtbaren Eintrag auf
  // derselben Ebene, als erster unter ihm oder als erster auf oberster
  // Ebene; mal mit dem Cursor im neuen Eintrag, mal ohne.
  create(rand) {
    const view = fromWire(this.sync.view())
    const anchor = rand.pick(visibleItems(view))
    const focus = rand.next() < 0.5
    const place = rand.int(3)

    if (place === 0) this.sync.create({parent: view.items.get(anchor).parent, after: anchor, focus})
    else if (place === 1) this.sync.create({parent: anchor, after: null, focus})
    else this.sync.create({parent: null, after: null, focus})
  }

  send() {
    const submission = this.sync.nextSubmission()
    if (!submission) return false

    assert.equal(this.pending, null, "eine zweite Änderung ging hinaus, bevor die erste beantwortet war")
    this.pending = submission
    this.outbox.push(submission)
    return true
  }

  // Der Server verarbeitet die Einreichungen einer Verbindung in der
  // Reihenfolge, in der sie abgeschickt wurden.
  arrive() {
    const submission = this.outbox.shift()
    if (submission) this.server.submit(this.connection, submission)
  }

  receive() {
    const message = this.server.streams[this.connection].shift()
    if (!message) return

    if (message.type === "rejected") {
      assert.equal(message.id, this.pending.id)
      assert.equal(message.reason, "line_break", "abgelehnt wurde eine Eingabe, die gelten müsste")
      assert.deepEqual(insertedTexts(this.pending.change), ["\n"], "die Ablehnung nahm gültiges Tippen mit")
      this.pending = null
      this.sync.rejected(message)
      return
    }

    if (message.sender !== this.connection) {
      this.sync.accepted(message)
      return
    }

    assert.equal(message.id, this.pending.id)
    this.pending = null

    const before = this.sync.view()
    this.sync.accepted(message)
    assert.deepEqual(this.sync.view(), before, "die Annahme der eigenen Änderung veränderte die Anzeige")
  }
}

function visibleItems(state) {
  return [...state.items.keys()].filter((id) => !isDeleted(state, id))
}

function insertedTexts(change) {
  if (change.type !== "text") return []
  return change.edits.flatMap(({delta}) => delta.filter((op) => "insert" in op).map((op) => op.insert))
}

function codePointBoundaries(text) {
  const boundaries = [0]
  let position = 0

  for (const char of text) {
    position += char.length
    boundaries.push(position)
  }

  return boundaries
}

function assertCursorInText(client) {
  const cursor = client.sync.cursor()
  if (!cursor) return

  const text = textOf(fromWire(client.sync.view()), cursor.target)
  assert.ok(text !== undefined, `Cursor zeigt auf unbekanntes Ziel ${cursor.target}`)
  assert.ok(cursor.anchor <= text.length && cursor.head <= text.length, "Cursor hinter dem Textende")
}

function simulate(seed) {
  const rand = random(seed)
  const server = new Server(START, 10)
  const clients = Array.from({length: CLIENTS}, (_, index) => new Client(server, index))

  for (let step = 0; step < STEPS; step++) {
    const client = rand.pick(clients)
    const action = rand.int(9)

    if (action < 2) client.type(rand)
    else if (action === 2) client.create(rand)
    else if (action < 5) client.send()
    else if (action < 7) client.arrive()
    else client.receive()

    assertCursorInText(client)
  }

  // Ausklingen: Alles Wartende wird eingereicht, verarbeitet und zugestellt,
  // bis eine Runde nichts mehr einzureichen findet.
  let busy = true
  let rounds = 0

  while (busy) {
    assert.ok(++rounds <= DRAIN_ROUNDS, "die Warteschlangen leeren sich nicht")

    for (const client of clients) {
      while (client.outbox.length > 0) client.arrive()
    }

    for (const client of clients) {
      while (server.streams[client.connection].length > 0) client.receive()
    }

    busy = clients.map((client) => client.send()).some(Boolean)
  }

  return {server, clients}
}

describe("Zufallssimulation", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    test(`mit Startwert ${seed} endet jedes Modul im Stand des Server-Modells`, () => {
      const {server, clients} = simulate(seed)

      assert.ok(server.history.length > 0, "der Server hat keine Änderung angenommen")
      assert.ok(
        server.history.some((change) => change.type === "create"),
        "der Server hat kein Anlegen angenommen",
      )
      for (const client of clients) {
        assert.deepEqual(client.sync.view(), toWire(server.state))
      }
    })
  }
})
