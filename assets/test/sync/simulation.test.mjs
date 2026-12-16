// Zufallssimulation: mehrere Sync-Module und ein Server-Modell aus denselben
// zwei Funktionen, anwenden und nachziehen. Eingaben (Tippen, Anlegen,
// Teilen, Verschmelzen, Verschieben, auch ungültiges, Abhaken, Löschen und
// Wiederherstellen, auch ungültiges, Rückgängig und Wiederholen),
// Einreichungen, Verarbeitung beim
// Server und Zustellungen sind zufällig verzahnt; der Zufall hat einen
// festen Startwert und kommt ohne weiteres Paket aus. Am Ende zeigt jedes
// Modul denselben Stand wie das Server-Modell, der Nachweis aus ADR 0001.
//
// Weil der Server das letzte Wort hat, folgt das Ende fast von selbst. Die
// Simulation prüft deshalb unterwegs zusätzlich, dass keine Eingabe verloren
// geht oder springt: Die Annahme der eigenen Änderung lässt die Anzeige
// unverändert. Abgelehnt wird Tippen nur, wenn es auf keinem Stand gilt, und
// nur diese eine Eingabe, ohne gültiges Tippen daneben, oder wenn es in
// einem eigenen Eintrag steht, dessen Anlegen oder Teilen abgelehnt wurde;
// dasselbe gilt für Abhaken. Anlegen und Verschieben dürfen scheitern, wenn
// eine andere Verschiebung ihren Platz verändert hat oder sie einen Kreis
// schließen würden. Jede Änderung darf scheitern, wenn ein Eintrag, den sie
// nennt, beim Server gerade als gelöscht gilt, oder wenn er ein
// Ersatz-Eintrag des eigenen Löschens ist, den der Server nicht angelegt
// hat, oder wenn ein Verschmelzen ihn hat verschwinden lassen;
// Wiederherstellen auch, wenn der Eintrag dort nicht selbst gelöscht ist,
// und Verschmelzen auch, wenn der Eintrag dort Unter-Einträge oder einen
// anderen Eintrag über sich hat oder ein anderes Verschmelzen die Länge des
// Ziels verändert hat. Eine Änderung aus Rückgängig oder Wiederholen darf
// aus jedem Grund scheitern, nur nicht, weil sie fehlerhaft aufgebaut ist;
// danach geht keine weitere Änderung desselben Schritts hinaus. Nach jeder
// angenommenen Änderung hat der Server mindestens einen sichtbaren Eintrag.
//
// Bekannte Grenze: Lehnt der Server ein eigenes Verschmelzen ab, dürfen die
// eigenen Änderungen, die zu dem Zeitpunkt warteten, an einer Stelle
// scheitern, die nicht zum Text passt (`length_mismatch`,
// `split_surrogate`). Das Sync-Modul nimmt ein abgelehntes Verschmelzen
// zwar mit seiner Umkehrung heraus, greifen aber mehrere abgelehnte
// ineinander, passt die Stelle nicht immer.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {applyChange, transform} from "../../js/sync/core.mjs"
import {
  TITLE,
  anyVisible,
  fromWire,
  isDeleted,
  itemAbove,
  textOf,
  toWire,
  visibleChildren,
} from "../../js/sync/state.mjs"
import {Sync} from "../../js/sync/sync.mjs"

const PROCESS = "sim"
// Die IDs sind UUIDs wie in der Datenbank; nur dann lässt sich ein
// Verschmelzen mit einem Teilen mit der früheren ID rückgängig machen.
const START = {
  title: "Liste",
  items: [
    {id: "00000000-0000-4000-8000-00000000000a", text: "Milch"},
    {
      id: "00000000-0000-4000-8000-00000000000b",
      text: "",
      children: [{id: "00000000-0000-4000-8000-00000000000c", text: "Brot 😀"}],
    },
  ],
}
const CLIENTS = 3
const STEPS = 400
const SEEDS = 20
const DRAIN_ROUNDS = 200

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
    // Die Einträge, die ein angenommenes Verschmelzen hat verschwinden lassen.
    this.merged = new Set()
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

    // Den Stand beim Ablehnen trägt die Nachricht nur für die Prüfung mit.
    if (!result.ok) {
      this.streams[connection].push({type: "rejected", id, reason: result.error, serverState: this.state})
      return
    }

    assert.ok(anyVisible(result.state), "nach einer angenommenen Änderung ist kein Eintrag sichtbar")
    this.state = result.state
    this.history.push(rebased)
    if (rebased.type === "merge") this.merged.add(rebased.item)

    const message = {type: "accepted", revision: this.revision, id, change: rebased, sender: sender(connection)}
    for (const stream of this.streams) stream.push(message)
  }
}

// Der Absender, wie ihn der Strom nennt: Verbindung und Bearbeiter.
function sender(connection) {
  return {
    connection: `c${connection}`,
    editor: {id: `e${connection}`, name: `Bearbeiter ${connection}`, color: "#000"},
  }
}

class Client {
  constructor(server, index) {
    this.server = server
    this.connection = server.join()
    this.outbox = []
    this.pending = null
    // Die eigenen neuen Einträge, deren Anlegen der Server abgelehnt hat,
    // und die Ersatz-IDs der eigenen Löschen.
    this.lost = new Set()
    this.replacements = new Set()
    // Bis zu welcher eigenen Kennung Änderungen warteten, als der Server
    // zuletzt ein eigenes Verschmelzen abgelehnt hat (bekannte Grenze, siehe
    // oben).
    this.shaken = 0
    // Die Kennungen der Änderungen, die Rückgängig und Wiederholen
    // eingereicht haben.
    this.replayed = new Set()
    this.replayedAccepted = 0
    // Je Kennung aus Rückgängig oder Wiederholen alle Kennungen desselben
    // Schritts, und die Kennungen, die nach einer Ablehnung in ihrem Schritt
    // nicht mehr hinausgehen dürfen.
    this.steps = new Map()
    this.cut = new Set()

    let next = 0
    this.issued = () => next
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

  // Ein Teilen wie aus dem Hook: ein sichtbarer Eintrag an einer
  // Zeichengrenze, auch am Anfang oder Ende seines Texts.
  split(rand) {
    const view = fromWire(this.sync.view())
    const item = rand.pick(visibleItems(view))
    this.sync.split({item, position: rand.pick(codePointBoundaries(textOf(view, item)))})
  }

  // Ein Verschmelzen wie aus dem Hook: ein sichtbarer Eintrag ohne sichtbare
  // Unter-Einträge mit dem sichtbaren Eintrag direkt darüber.
  merge(rand) {
    const view = fromWire(this.sync.view())
    const candidates = visibleItems(view).filter(
      (id) => !visibleChildren(view, id) && itemAbove(view, id) !== null,
    )
    if (candidates.length === 0) return

    const item = rand.pick(candidates)
    const target = itemAbove(view, item)
    this.sync.merge({item, target, position: textOf(view, target).length})
  }

  // Ein Verschieben: ein sichtbarer Eintrag unter ein zufälliges Elternteil,
  // hinter einen sichtbaren Unter-Eintrag davon oder als ersten. Das kann
  // einen Kreis schließen; selten kommt der Vorgänger auch von einem anderen
  // Elternteil.
  move(rand) {
    const view = fromWire(this.sync.view())
    const items = visibleItems(view)
    const item = rand.pick(items)
    const parent = rand.pick([null, ...items])
    const candidates =
      rand.next() < 0.1 ? items : (view.children.get(parent) ?? []).filter((id) => !isDeleted(view, id))

    this.sync.move({item, parent, after: rand.pick([null, ...candidates])})
  }

  // Ein Abhaken wie aus dem Hook: ein sichtbarer Eintrag bekommt den
  // umgekehrten Wert dessen, was die Anzeige zeigt.
  check(rand) {
    const view = fromWire(this.sync.view())
    const item = rand.pick(visibleItems(view))
    this.sync.check({item, value: !view.items.get(item).checked})
  }

  // Ein Löschen wie aus dem Hook: ein sichtbarer Eintrag samt allem darunter.
  remove(rand) {
    const view = fromWire(this.sync.view())
    this.sync.delete({item: rand.pick(visibleItems(view))})
  }

  // Ein Wiederherstellen: meist ein selbst gelöschter Eintrag, auch einer
  // unter einem gelöschten, selten ein beliebiger.
  restore(rand) {
    const view = fromWire(this.sync.view())
    const deleted = [...view.items.keys()].filter((id) => view.items.get(id).deleted)
    const candidates = deleted.length > 0 && rand.next() < 0.9 ? deleted : [...view.items.keys()]
    this.sync.restore({item: rand.pick(candidates)})
  }

  // Rückgängig oder Wiederholen, wie aus dem Hook.
  replay(rand) {
    const first = this.issued()
    if (rand.next() < 0.6) this.sync.undo()
    else this.sync.redo()
    const step = []
    for (let id = first + 1; id <= this.issued(); id++) step.push(id)
    for (const id of step) {
      this.replayed.add(id)
      this.steps.set(id, step)
    }
  }

  send() {
    const submission = this.sync.nextSubmission()
    if (!submission) return false

    assert.equal(this.pending, null, "eine zweite Änderung ging hinaus, bevor die erste beantwortet war")
    assert.ok(
      !this.cut.has(serial(submission.id)),
      "nach einer Ablehnung ging eine weitere Änderung desselben Schritts hinaus",
    )
    this.pending = submission
    this.outbox.push(submission)
    if (submission.change.type === "delete") this.replacements.add(submission.change.replacement)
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
      this.assertRejectable(this.pending, message.reason, message.serverState)
      if (this.pending.change.type === "create") this.lost.add(this.pending.change.item)
      if (this.pending.change.type === "split") this.lost.add(this.pending.change.new_item)
      if (this.pending.change.type === "merge") this.shaken = this.issued()
      const rejected = serial(this.pending.id)
      for (const id of this.steps.get(rejected) ?? []) if (id > rejected) this.cut.add(id)
      this.pending = null
      this.sync.rejected(message)
      return
    }

    if (message.sender.connection !== sender(this.connection).connection) {
      this.sync.accepted(message)
      return
    }

    assert.equal(message.id, this.pending.id)
    if (this.replayed.has(serial(message.id))) this.replayedAccepted++
    this.pending = null

    const before = this.sync.view()
    this.sync.accepted(message)
    assert.deepEqual(this.sync.view(), before, "die Annahme der eigenen Änderung veränderte die Anzeige")
  }

  assertRejectable({id, change}, reason, state) {
    if (POSITION_REASONS.includes(reason) && serial(id) <= this.shaken) {
      return
    }

    if (this.replayed.has(serial(id))) {
      assert.notEqual(reason, "malformed", "Rückgängig oder Wiederholen reichte eine fehlerhaft aufgebaute Änderung ein")
      return
    }

    const named = namedItems(change)
    const lost = named.some(
      (id) =>
        !state.items.has(id) &&
        (this.lost.has(id) || this.replacements.has(id) || this.server.merged.has(id)),
    )

    if (change.type === "text" && reason === "line_break") {
      assert.deepEqual(insertedTexts(change), ["\n"], "die Ablehnung nahm gültiges Tippen mit")
    } else if (reason === "unknown_item") {
      assert.ok(lost, "abgelehnt wurde eine Änderung an einem Eintrag, den es geben müsste")
    } else if (reason === "deleted_item") {
      assert.ok(
        named.some((id) => (state.items.has(id) ? isDeleted(state, id) : this.server.merged.has(id))),
        "abgelehnt als gelöscht wurde eine Änderung, deren Einträge alle sichtbar sind",
      )
    } else if (reason === "not_deleted") {
      assert.equal(change.type, "restore")
      assert.equal(state.items.get(change.item).deleted, false)
    } else {
      assert.notEqual(change.type, "text", `abgelehnt wurde Tippen, das gelten müsste: ${reason}`)
      const allowed =
        change.type === "merge" ? ["not_above", "has_children", "length_mismatch"] : ["cycle", "not_a_child"]
      assert.ok(allowed.includes(reason), `unerwarteter Grund ${reason}`)
    }
  }
}

const POSITION_REASONS = ["length_mismatch", "split_surrogate"]

// Die laufende Nummer einer eigenen Kennung `c<Verbindung>-<Nummer>`.
function serial(id) {
  return Number(id.split("-").at(-1))
}

// Die Einträge, die eine Änderung nennt.
function namedItems(change) {
  if (change.type === "text") return change.edits.map(({target}) => target)
  if (change.type === "merge") return [change.item, change.target]
  if (["check", "delete", "restore", "split"].includes(change.type)) return [change.item]
  return [change.item, change.parent, change.after].filter((id) => id !== null)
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

// Der Baum ist gültig: Jeder Eintrag steht genau einmal unter seinem
// Elternteil, und über keinem Eintrag schließt sich ein Kreis.
function assertTree(state) {
  const placed = [...state.children.entries()].flatMap(([parent, ids]) => {
    for (const id of ids) assert.equal(state.items.get(id).parent, parent)
    return ids
  })

  assert.deepEqual([...placed].sort(), [...state.items.keys()].sort(), "ein Eintrag steht nicht genau einmal im Baum")

  for (const id of state.items.keys()) {
    const seen = new Set()
    for (let current = id; current !== null; current = state.items.get(current).parent) {
      assert.ok(!seen.has(current), `über ${id} schließt sich ein Kreis`)
      seen.add(current)
    }
  }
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
    const action = rand.int(17)

    if (action < 2) client.type(rand)
    else if (action === 2) client.create(rand)
    else if (action === 3) client.move(rand)
    else if (action === 4) client.check(rand)
    else if (action === 5) client.remove(rand)
    else if (action === 6) client.restore(rand)
    else if (action === 7) client.split(rand)
    else if (action === 14) client.merge(rand)
    else if (action > 14) client.replay(rand)
    else if (action < 10) client.send()
    else if (action < 12) client.arrive()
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
      assert.ok(
        server.history.some((change) => change.type === "move"),
        "der Server hat kein Verschieben angenommen",
      )
      for (const [type, name] of [
        ["split", "Teilen"],
        ["merge", "Verschmelzen"],
        ["check", "Abhaken"],
        ["delete", "Löschen"],
        ["restore", "Wiederherstellen"],
      ]) {
        assert.ok(
          server.history.some((change) => change.type === type),
          `der Server hat kein ${name} angenommen`,
        )
      }
      assert.ok(
        clients.some((client) => client.replayedAccepted > 0),
        "der Server hat keine Änderung aus Rückgängig oder Wiederholen angenommen",
      )
      assertTree(server.state)
      for (const client of clients) {
        assert.deepEqual(client.sync.view(), toWire(server.state))
      }
    })
  }
})
