// Das Sync-Modul bei einem Verbindungsabbruch: Sperre nach 30 Sekunden mit
// hineingereichter Uhr und die beiden Ausgänge des erneuten Beitretens,
// verpasste Änderungen (`resume`) oder voller Stand (`load`).

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {Sync} from "../../js/sync/sync.mjs"

const PROCESS = "p1"
const OWN_EDITOR = {id: "e-own", name: "Ich", color: "#000"}
const ALICE = {id: "e-alice", name: "Alice", color: "#dc2626"}
const OWN = {connection: "c-own", editor: OWN_EDITOR}
const BY_ALICE = {connection: "c-alice", editor: ALICE}

function uuid(number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
}

// Ein Sync-Modul mit einstellbarer Uhr, beigetreten mit dem Stand `items`.
function joined(items = [{id: "a", text: "Milch"}], {revision = 0} = {}) {
  let next = 0
  let item = 0
  const clock = {now: 1_000}
  const sync = new Sync({
    newId: () => `own-${++next}`,
    newItemId: () => uuid(++item),
    now: () => clock.now,
  })

  sync.load({
    process: PROCESS,
    revision,
    connection: OWN.connection,
    connections: [
      {id: OWN.connection, editor: OWN_EDITOR, cursor: null},
      {id: BY_ALICE.connection, editor: ALICE, cursor: null},
    ],
    state: {title: "", items},
  })

  return {sync, clock}
}

// Die Antwort auf ein erneutes Beitreten mit verpassten Änderungen; die
// Seite ist eine neue Verbindung.
function missed(revision, changes, {connections} = {}) {
  return {
    process: PROCESS,
    revision,
    connection: "c-own-2",
    connections: connections ?? [
      {id: "c-own-2", editor: OWN_EDITOR, cursor: null},
      {id: BY_ALICE.connection, editor: ALICE, cursor: null},
    ],
    missed: changes,
  }
}

function text(target, delta) {
  return {type: "text", edits: [{target, delta}]}
}

function texts(sync) {
  return sync.view().items.map((item) => item.text)
}

describe("Sperre", () => {
  test("ohne Verbindung bleiben Eingaben 30 Sekunden möglich, danach ist die Liste gesperrt", () => {
    const {sync, clock} = joined()
    assert.equal(sync.locked(), false)
    assert.equal(sync.lockDelay(), null)

    sync.disconnected()
    assert.equal(sync.locked(), false)
    assert.equal(sync.lockDelay(), 30_000)

    clock.now += 29_999
    assert.equal(sync.locked(), false)
    assert.equal(sync.lockDelay(), 1)
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    assert.deepEqual(texts(sync), ["Milch!"])

    clock.now += 1
    assert.equal(sync.locked(), true)
    assert.equal(sync.lockDelay(), 0)
  })

  test("ein weiterer Abbruch ohne Wiederverbinden setzt die Frist nicht neu", () => {
    const {sync, clock} = joined()

    sync.disconnected()
    clock.now += 20_000
    sync.disconnected()
    clock.now += 10_000

    assert.equal(sync.locked(), true)
  })

  test("steht die Verbindung wieder, ist die Liste nicht mehr gesperrt, nach verpassten Änderungen wie nach vollem Stand", () => {
    const {sync, clock} = joined()
    sync.disconnected()
    clock.now += 40_000

    sync.resume(missed(0, []))
    assert.equal(sync.locked(), false)
    assert.equal(sync.lockDelay(), null)

    sync.disconnected()
    clock.now += 40_000
    sync.load({process: "p2", revision: 0, state: {title: "", items: [{id: "a", text: "Milch"}]}})
    assert.equal(sync.locked(), false)
  })
})

describe("Wiederverbinden mit verpassten Änderungen", () => {
  test("nennt Prozess-Kennung und letzte Revision des bestätigten Stands", () => {
    const {sync} = joined([{id: "a", text: "Milch"}], {revision: 7})

    assert.deepEqual(sync.since(), {process: PROCESS, revision: 7})
  })

  test("arbeitet die verpassten Änderungen wie den Strom ab und reicht danach die Warteschlange nach", () => {
    const {sync} = joined()
    sync.disconnected()
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    sync.create({parent: null, after: "a"})

    sync.resume(missed(1, [{revision: 1, id: "o1", change: text("a", [{insert: "Hafer"}]), sender: BY_ALICE}]))

    assert.deepEqual(texts(sync), ["HaferMilch!", ""])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 1,
      change: text("a", [{retain: 10}, {insert: "!"}]),
    })
  })

  test("eine Änderung, die beim Abbruch unterwegs war und unter den verpassten steht, gilt als angenommen und geht nicht noch einmal hinaus", () => {
    const {sync} = joined()
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    const lost = sync.nextSubmission()
    sync.disconnected()
    sync.edit("a", [{retain: 6}, {insert: "?"}])

    sync.resume(
      missed(2, [
        {revision: 1, id: "o1", change: text("a", [{insert: "Hafer"}]), sender: BY_ALICE},
        {revision: 2, id: lost.id, change: text("a", [{retain: 10}, {insert: "!"}]), sender: OWN},
      ]),
    )

    assert.deepEqual(texts(sync), ["HaferMilch!?"])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-2",
      process: PROCESS,
      revision: 2,
      change: text("a", [{retain: 11}, {insert: "?"}]),
    })
  })

  test("eine Änderung, die beim Abbruch unterwegs war und nicht unter den verpassten steht, geht nachgezogen noch einmal hinaus", () => {
    const {sync} = joined()
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    const lost = sync.nextSubmission()
    sync.disconnected()

    sync.resume(missed(1, [{revision: 1, id: "o1", change: text("a", [{insert: "Hafer"}]), sender: BY_ALICE}]))

    assert.deepEqual(sync.nextSubmission(), {
      id: lost.id,
      process: PROCESS,
      revision: 1,
      change: text("a", [{retain: 10}, {insert: "!"}]),
    })
  })

  test("der Verlauf bleibt, und Rückgängig nimmt nur die eigene Eingabe zurück", () => {
    const {sync} = joined()
    sync.disconnected()
    sync.edit("a", [{retain: 5}, {insert: "!"}])

    sync.resume(missed(1, [{revision: 1, id: "o1", change: text("a", [{insert: "Hafer"}]), sender: BY_ALICE}]))

    assert.equal(sync.undo(), true)
    assert.deepEqual(texts(sync), ["HaferMilch"])
  })

  test("die Verbindung ist neu: Sie übernimmt die Verbindungen der Antwort samt Cursor und meldet den eigenen Cursor erneut", () => {
    const {sync} = joined()
    sync.select({target: "a", anchor: 2, head: 2})
    sync.nextCursorReport()
    sync.disconnected()

    const cursor = {target: "a", anchor: 1, head: 1}
    sync.resume(
      missed(0, [], {
        connections: [
          {id: "c-own-2", editor: OWN_EDITOR, cursor: {target: "a", anchor: 2, head: 2}},
          {id: "c-bob", editor: {id: "e-bob", name: "Bob", color: "#2563eb"}, cursor},
        ],
      }),
    )

    assert.deepEqual(sync.others(), [
      {connection: "c-bob", editor: {id: "e-bob", name: "Bob", color: "#2563eb"}, cursor},
    ])
    assert.deepEqual(sync.nextCursorReport(), {
      process: PROCESS,
      revision: 0,
      cursor: {target: "a", anchor: 2, head: 2},
    })
  })

  test("passen die verpassten Änderungen nicht zur Revision der Antwort, wirft es; der Aufrufer muss den vollen Stand holen", () => {
    const {sync} = joined()

    assert.throws(() => sync.resume(missed(2, [{revision: 2, id: "o2", change: text("a", [{insert: "x"}]), sender: BY_ALICE}])))
    assert.throws(() => sync.resume(missed(2, [])))
  })
})

describe("Wiederverbinden mit vollem Stand", () => {
  const fresh = {process: "p2", revision: 0, state: {title: "", items: [{id: "a", text: "Brot"}]}}

  test("verwirft Warteschlange und Verlauf und meldet, dass Eingaben fehlen", () => {
    const {sync} = joined()
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    sync.nextSubmission()
    sync.disconnected()
    sync.edit("a", [{retain: 6}, {insert: "?"}])

    assert.equal(sync.load(fresh), true)

    assert.deepEqual(texts(sync), ["Brot"])
    assert.equal(sync.nextSubmission(), null)
    assert.equal(sync.undo(), false)
  })

  test("mit leerer Warteschlange fehlen keine Eingaben, auch wenn es einen Verlauf gab", () => {
    const {sync} = joined()
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    const own = sync.nextSubmission()
    sync.accepted({revision: 1, id: own.id, change: own.change, sender: OWN})
    sync.disconnected()

    assert.equal(sync.load(fresh), false)
    assert.equal(sync.undo(), false)
  })
})

describe("Lösch-Hinweise beim Wiederverbinden", () => {
  const TREE = [
    {id: "x", text: "Milch"},
    {id: "a", text: "Brot", children: [{id: "b", text: "Vollkorn"}]},
  ]

  function deleted(item, revision) {
    return {revision, id: `o${revision}`, change: {type: "delete", item, replacement: uuid(90 + revision)}, sender: BY_ALICE}
  }

  test("eine Löschung im Zweig des eigenen Cursors, die erst mit den verpassten Änderungen kommt, erzeugt einen Hinweis", () => {
    const {sync} = joined(TREE)
    sync.select({target: "b", anchor: 3, head: 3})
    sync.disconnected()

    sync.resume(missed(1, [deleted("a", 1)]))

    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot"}])
    assert.deepEqual(sync.cursor(), {target: "x", anchor: 5, head: 5})
  })

  test("offene Hinweise bleiben nach verpassten Änderungen und nach einem vollen Stand stehen", () => {
    const {sync} = joined(TREE)
    sync.select({target: "a", anchor: 0, head: 0})
    sync.accepted(deleted("a", 1))
    assert.equal(sync.notices().length, 1)

    sync.disconnected()
    sync.resume(missed(1, []))
    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot"}])

    sync.disconnected()
    sync.load({process: "p2", revision: 0, state: {title: "", items: TREE}})
    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot"}])
  })
})
