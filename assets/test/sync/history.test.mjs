// Rückgängig und Wiederholen im Sync-Modul, an seiner Naht: eigene
// Eingaben, Rückgängig, Wiederholen und Nachrichten des Servers hinein,
// angezeigter Stand und ausgehende Einreichungen heraus. Die Uhr wird
// hineingereicht.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {Sync} from "../../js/sync/sync.mjs"

const PROCESS = "p1"
const OWN = {connection: "c-own", editor: {id: "e-own", name: "Ich", color: "#000"}}
const OTHER = {connection: "c-other", editor: {id: "e-other", name: "Du", color: "#fff"}}

function uuid(number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
}

// Ein geladenes Sync-Modul mit einer Uhr, die nur auf Zuruf weiterläuft
// (`clock.advance(ms)`).
function loaded(items, {title = "", revision = 0} = {}) {
  let next = 0
  let nextItem = 0
  const clock = {time: 1_000_000, advance: (ms) => (clock.time += ms)}
  const sync = new Sync({
    newId: () => `own-${++next}`,
    newItemId: () => uuid(++nextItem),
    now: () => clock.time,
  })
  sync.load({process: PROCESS, revision, state: {title, items}})
  return {sync, clock}
}

// Reicht alles Wartende ein und lässt es so annehmen, wie es hinausging.
// Gibt die angenommenen Änderungen zurück.
function drain(sync) {
  const changes = []

  for (let submission = sync.nextSubmission(); submission; submission = sync.nextSubmission()) {
    sync.accepted({revision: submission.revision + 1, id: submission.id, change: submission.change, sender: OWN})
    changes.push(submission.change)
  }

  return changes
}

// Eine fremde Änderung auf der nächsten Revision. Vorher muss alles
// Wartende angenommen sein oder die Revision `revision` genannt werden.
function foreign(sync, revision, change, id = `other-${revision}`) {
  sync.accepted({revision, id, change, sender: OTHER})
}

function textChange(target, delta) {
  return {type: "text", edits: [{target, delta}]}
}

function texts(sync) {
  const walk = (items) => items.filter((item) => !item.deleted).flatMap((item) => [item.text, ...walk(item.children)])
  return walk(sync.view().items)
}

describe("Rückgängig und Wiederholen von Text", () => {
  test("Rückgängig reicht das umgekehrte Delta ein, Wiederholen dessen Umkehrung", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: " und Brot"}])
    drain(sync)

    assert.equal(sync.undo(), true)
    assert.deepEqual(texts(sync), ["Milch"])
    assert.deepEqual(drain(sync), [textChange("a", [{retain: 5}, {delete: 9}])])

    assert.equal(sync.redo(), true)
    assert.deepEqual(texts(sync), ["Milch und Brot"])
    assert.deepEqual(drain(sync), [textChange("a", [{retain: 5}, {insert: " und Brot"}])])
  })
})

describe("Schritte beim Tippen", () => {
  test("Tippen im selben Ziel ohne Pause von mehr als einer Sekunde ist ein Schritt, auch wenn es einzeln hinausgeht", () => {
    const {sync, clock} = loaded([{id: "a", text: ""}])

    sync.edit("a", [{insert: "Ein"}], {target: "a", anchor: 3, head: 3})
    sync.nextSubmission()
    clock.advance(1000)
    sync.edit("a", [{retain: 3}, {insert: " Satz."}], {target: "a", anchor: 9, head: 9})
    clock.advance(1001)
    sync.edit("a", [{retain: 9}, {insert: " Noch"}], {target: "a", anchor: 14, head: 14})
    sync.edit("a", [{retain: 14}, {insert: " einer."}], {target: "a", anchor: 21, head: 21})

    sync.undo()
    assert.deepEqual(texts(sync), ["Ein Satz."])
    sync.undo()
    assert.deepEqual(texts(sync), [""])
    assert.equal(sync.undo(), false)

    sync.redo()
    assert.deepEqual(texts(sync), ["Ein Satz."])
    sync.redo()
    assert.deepEqual(texts(sync), ["Ein Satz. Noch einer."])
    assert.equal(sync.redo(), false)
  })

  test("Tippen gleich nach einem Rückgängig ist ein eigener Schritt und geht getrennt hinaus", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})
    const first = sync.nextSubmission()
    sync.undo()

    sync.edit("a", [{retain: 5}, {insert: "?"}], {target: "a", anchor: 6, head: 6})
    sync.undo()

    assert.deepEqual(texts(sync), ["Milch"])
    sync.redo()
    assert.deepEqual(texts(sync), ["Milch?"])
    assert.equal(sync.redo(), false)
    sync.accepted({revision: 1, id: first.id, change: first.change, sender: OWN})
    assert.deepEqual(
      drain(sync).map(({edits}) => edits[0].delta),
      [
        [{retain: 5}, {delete: 1}],
        [{retain: 5}, {insert: "?"}],
        [{retain: 5}, {delete: 1}],
        [{retain: 5}, {insert: "?"}],
      ],
    )
  })

  test("ein Cursorsprung beginnt einen neuen Schritt", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])

    sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})
    sync.select({target: "a", anchor: 0, head: 0})
    sync.edit("a", [{insert: "?"}], {target: "a", anchor: 1, head: 1})

    sync.undo()
    assert.deepEqual(texts(sync), ["Milch!"])
  })

  test("ein Cursor, der dort bleibt, wo das Tippen ihn hingesetzt hat, ist kein Sprung", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])

    sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})
    sync.select({target: "a", anchor: 6, head: 6})
    sync.edit("a", [{retain: 6}, {insert: "?"}], {target: "a", anchor: 7, head: 7})

    sync.undo()
    assert.deepEqual(texts(sync), ["Milch"])
  })

  test("Tippen in einem anderen Ziel beginnt einen neuen Schritt", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])

    sync.edit("a", [{retain: 5}, {insert: "!"}])
    sync.edit("b", [{retain: 4}, {insert: "!"}])

    sync.undo()
    assert.deepEqual(texts(sync), ["Milch!", "Brot"])
  })
})

function ids(sync) {
  const walk = (items) => items.filter((item) => !item.deleted).flatMap((item) => [item.id, ...walk(item.children)])
  return walk(sync.view().items)
}

describe("Rückgängig und Wiederholen von Anlegen, Löschen und Wiederherstellen", () => {
  test("aus Anlegen, Rückgängig, Wiederholen wird ein Anlegen, Löschen, Wiederherstellen mit derselben ID", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    const item = sync.create({parent: null, after: "a"})

    sync.undo()
    assert.deepEqual(ids(sync), ["a"])
    sync.redo()
    assert.deepEqual(ids(sync), ["a", item])

    assert.deepEqual(drain(sync), [
      {type: "create", item, parent: null, after: "a"},
      {type: "delete", item, replacement: uuid(2)},
      {type: "restore", item},
    ])
  })

  test("Rückgängig eines eigenen Löschens bringt den Eintrag samt allem darunter zurück, Wiederholen löscht mit frischer Ersatz-ID", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: "b", text: "Brot", children: [{id: "c", text: "Vollkorn", children: [{id: "d", text: "dunkel"}]}]},
    ])
    sync.delete({item: "b"})

    sync.undo()
    assert.deepEqual(ids(sync), ["a", "b", "c", "d"])
    sync.redo()
    assert.deepEqual(ids(sync), ["a"])

    assert.deepEqual(drain(sync), [
      {type: "delete", item: "b", replacement: uuid(1)},
      {type: "restore", item: "b"},
      {type: "delete", item: "b", replacement: uuid(2)},
    ])
  })

  test("Rückgängig eines Wiederherstellens löscht den Eintrag wieder", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: "b", text: "Brot", deleted: true},
    ])
    sync.restore({item: "b"})

    sync.undo()
    assert.deepEqual(ids(sync), ["a"])

    assert.deepEqual(drain(sync), [
      {type: "restore", item: "b"},
      {type: "delete", item: "b", replacement: uuid(1)},
    ])
  })
})

// Der Baum der Anzeige als verschachtelte Listen aus ID, Text und Haken.
function tree(sync) {
  const walk = (items) =>
    items
      .filter((item) => !item.deleted)
      .map((item) => [item.id, item.text, item.checked, ...(item.children.some((c) => !c.deleted) ? [walk(item.children)] : [])])
  return walk(sync.view().items)
}

describe("Rückgängig und Wiederholen von Verschieben und Abhaken", () => {
  test("Rückgängig verschiebt an den früheren Platz, Wiederholen wieder an den neuen", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: "x", text: "gelöscht", deleted: true},
      {id: "b", text: "Brot"},
      {id: "c", text: "Käse"},
    ])
    sync.move({item: "b", parent: "c", after: null})

    sync.undo()
    assert.deepEqual(ids(sync), ["a", "b", "c"])
    sync.redo()
    assert.deepEqual(tree(sync), [["a", "Milch", false], ["c", "Käse", false, [["b", "Brot", false]]]])

    assert.deepEqual(drain(sync), [
      {type: "move", item: "b", parent: "c", after: null},
      {type: "move", item: "b", parent: null, after: "a"},
      {type: "move", item: "b", parent: "c", after: null},
    ])
  })

  test("Rückgängig setzt den früheren Haken, Wiederholen wieder den neuen", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch", false]])
    sync.redo()
    assert.deepEqual(tree(sync), [["a", "Milch", true]])

    assert.deepEqual(drain(sync), [
      {type: "check", item: "a", value: true},
      {type: "check", item: "a", value: false},
      {type: "check", item: "a", value: true},
    ])
  })
})

// Die ID eines verschmolzenen Eintrags; ein Teilen braucht als neue ID eine
// UUID.
const B = uuid(100)

describe("Rückgängig und Wiederholen von Teilen und Verschmelzen", () => {
  test("Rückgängig eines Teilens verschmilzt, Wiederholen teilt wieder mit derselben ID", () => {
    const {sync} = loaded([{id: "a", text: "Milch und Brot"}])
    const item = sync.split({item: "a", position: 5})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch und Brot", false]])
    sync.redo()
    assert.deepEqual(tree(sync), [["a", "Milch", false], [item, " und Brot", false]])

    assert.deepEqual(drain(sync), [
      {type: "split", item: "a", position: 5, new_item: item},
      {type: "merge", item, target: "a", position: 5},
      {type: "split", item: "a", position: 5, new_item: item},
    ])
  })

  test("Rückgängig eines Verschmelzens teilt an der früheren Stelle mit der früheren ID, Wiederholen verschmilzt wieder", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: B, text: " und Brot"},
    ])
    sync.merge({item: B, target: "a", position: 5})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch", false], [B, " und Brot", false]])
    sync.redo()
    assert.deepEqual(tree(sync), [["a", "Milch und Brot", false]])

    assert.deepEqual(drain(sync), [
      {type: "merge", item: B, target: "a", position: 5},
      {type: "split", item: "a", position: 5, new_item: B},
      {type: "merge", item: B, target: "a", position: 5},
    ])
  })

  test("stand der verschmolzene Eintrag woanders, als das Teilen ihn hinlegt, folgt ein Verschieben an den früheren Platz", () => {
    const {sync} = loaded([{id: "a", text: "Milch", children: [{id: B, text: "Brot"}]}])
    sync.merge({item: B, target: "a", position: 5})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch", false, [[B, "Brot", false]]]])

    assert.deepEqual(drain(sync).slice(1), [
      {type: "split", item: "a", position: 5, new_item: B},
      {type: "move", item: B, parent: "a", after: null},
    ])
  })

  test("auch unter dem Zweig des Geschwisters davor kommt er an seinen früheren Platz zurück", () => {
    const {sync} = loaded([
      {id: "p", text: "Einkauf", children: [{id: "c", text: "Milch"}]},
      {id: B, text: "Brot"},
    ])
    sync.merge({item: B, target: "c", position: 5})

    sync.undo()
    assert.deepEqual(tree(sync), [
      ["p", "Einkauf", false, [["c", "Milch", false]]],
      [B, "Brot", false],
    ])

    assert.deepEqual(drain(sync).slice(1), [
      {type: "split", item: "c", position: 5, new_item: B},
      {type: "move", item: B, parent: null, after: "p"},
    ])
  })

  test("war der verschmolzene Eintrag abgehakt, folgt ein Abhaken", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: B, text: "Brot", checked: true},
    ])
    sync.merge({item: B, target: "a", position: 5})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch", false], [B, "Brot", true]])

    assert.deepEqual(drain(sync).slice(1), [
      {type: "split", item: "a", position: 5, new_item: B},
      {type: "check", item: B, value: true},
    ])

    // Wiederholen nimmt erst den Haken und verschmilzt dann.
    sync.redo()
    assert.deepEqual(tree(sync), [["a", "MilchBrot", false]])
    assert.deepEqual(drain(sync), [
      {type: "check", item: B, value: false},
      {type: "merge", item: B, target: "a", position: 5},
    ])
  })
})

describe("Verlauf", () => {
  test("eine neue eigene Änderung leert die wiederholbaren Schritte", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    sync.undo()

    sync.edit("a", [{retain: 5}, {insert: "!"}])

    assert.equal(sync.redo(), false)
    assert.deepEqual(tree(sync), [["a", "Milch!", false]])
  })

  test("ohne eigenen Schritt tun Rückgängig und Wiederholen nichts", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])

    assert.equal(sync.undo(), false)
    assert.equal(sync.redo(), false)
    assert.equal(sync.nextSubmission(), null)
  })

  test("nach einem vollen Stand ist der Verlauf leer", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    sync.check({item: "a", value: false})
    sync.undo()

    sync.load({process: PROCESS, revision: 5, state: {title: "", items: [{id: "a", text: "Milch"}]}})

    assert.equal(sync.undo(), false)
    assert.equal(sync.redo(), false)
  })

  test("lehnt der Server eine gewöhnliche eigene Änderung ab, verschwindet ihr Schritt, ältere bleiben", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])
    sync.check({item: "a", value: true})
    drain(sync)
    sync.check({item: "b", value: true})

    const submission = sync.nextSubmission()
    sync.rejected({id: submission.id})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch", false], ["b", "Brot", false]])
    assert.deepEqual(drain(sync), [{type: "check", item: "a", value: false}])
    assert.equal(sync.undo(), false)
  })

  test("lehnt der Server Tippen ab, ist der jüngere Schritt danach ohne dieses Tippen formuliert", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: " und"}], {target: "a", anchor: 9, head: 9})
    const typing = sync.nextSubmission()
    sync.split({item: "a", position: 9})

    sync.rejected({id: typing.id})
    assert.deepEqual(texts(sync), ["Milch", ""])

    sync.undo()
    assert.deepEqual(texts(sync), ["Milch"])
    assert.equal(sync.undo(), false)
  })

  test("lehnt der Server einen Teil eines Tipp-Schritts ab, nimmt Rückgängig den angenommenen Teil zurück und die älteren Schritte gelten weiter", () => {
    const {sync, clock} = loaded([{id: "a", text: ""}])
    sync.edit("a", [{insert: "xyz"}], {target: "a", anchor: 3, head: 3})
    drain(sync)
    clock.advance(1001)

    sync.select({target: "a", anchor: 0, head: 0})
    sync.edit("a", [{insert: "a"}], {target: "a", anchor: 1, head: 1})
    const first = sync.nextSubmission()
    sync.edit("a", [{retain: 1}, {insert: "b"}], {target: "a", anchor: 2, head: 2})
    sync.accepted({revision: 2, id: first.id, change: first.change, sender: OWN})
    sync.rejected({id: sync.nextSubmission().id})
    assert.deepEqual(texts(sync), ["axyz"])

    sync.undo()
    assert.deepEqual(texts(sync), ["xyz"])
    assert.deepEqual(drain(sync), [textChange("a", [{delete: 1}])])
    sync.undo()
    assert.deepEqual(texts(sync), [""])
    assert.equal(sync.undo(), false)
  })

  test("lehnt der Server den ersten Teil eines Tipp-Schritts ab, nimmt Rückgängig den wartenden Teil zurück", () => {
    const {sync, clock} = loaded([{id: "a", text: ""}])
    sync.edit("a", [{insert: "xyz"}], {target: "a", anchor: 3, head: 3})
    drain(sync)
    clock.advance(1001)

    sync.select({target: "a", anchor: 0, head: 0})
    sync.edit("a", [{insert: "a"}], {target: "a", anchor: 1, head: 1})
    const first = sync.nextSubmission()
    sync.edit("a", [{retain: 1}, {insert: "b"}], {target: "a", anchor: 2, head: 2})
    sync.rejected({id: first.id})
    assert.deepEqual(texts(sync), ["bxyz"])

    sync.undo()
    assert.deepEqual(texts(sync), ["xyz"])
    sync.undo()
    assert.deepEqual(texts(sync), [""])
    assert.equal(sync.undo(), false)
  })

  test("lehnt der Server eine Eingabe ab, in die zwei Tipp-Schritte eingegangen sind, verschwinden beide", () => {
    const {sync, clock} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    drain(sync)

    sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})
    clock.advance(1001)
    sync.edit("a", [{retain: 6}, {insert: "?"}], {target: "a", anchor: 7, head: 7})
    sync.rejected({id: sync.nextSubmission().id})

    sync.undo()
    assert.deepEqual(tree(sync), [["a", "Milch", false]])
    assert.deepEqual(drain(sync), [{type: "check", item: "a", value: false}])
    assert.equal(sync.undo(), false)
  })

  test("lehnt der Server ein Verschmelzen ab, zielt ein wiederholbarer Schritt danach wieder auf den unteren Eintrag", () => {
    const [a, b] = [uuid(101), uuid(102)]
    const {sync} = loaded([{id: a, text: "Milch"}, {id: b, text: "Brot"}])
    sync.merge({item: b, target: a, position: 5})
    const merge = sync.nextSubmission()
    sync.edit(a, [{retain: 9}, {insert: "!"}], {target: a, anchor: 10, head: 10})
    sync.undo()

    sync.rejected({id: merge.id})
    assert.deepEqual(texts(sync), ["Milch", "Brot"])

    sync.redo()
    assert.deepEqual(texts(sync), ["Milch", "Brot!"])
  })
})

describe("fremde Änderungen im Verlauf", () => {
  test("trifft vor dem Rückgängig fremder Text im selben Ziel ein, nimmt Rückgängig nur den eigenen zurück", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: " und Brot"}])
    drain(sync)

    foreign(sync, 2, textChange("a", [{insert: "Frische "}, {retain: 14}, {insert: "!"}]))
    assert.deepEqual(texts(sync), ["Frische Milch und Brot!"])

    sync.undo()
    assert.deepEqual(texts(sync), ["Frische Milch!"])
    sync.redo()
    assert.deepEqual(texts(sync), ["Frische Milch und Brot!"])
  })

  test("eine fremde Änderung geht durch die rückgängig machbaren und die wiederholbaren Schritte, vom jüngsten zum ältesten", () => {
    const {sync, clock} = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "1"}])
    clock.advance(2000)
    sync.edit("a", [{retain: 6}, {insert: "2"}])
    clock.advance(2000)
    sync.edit("a", [{retain: 7}, {insert: "3"}])
    drain(sync)
    sync.undo()
    drain(sync)

    // Die drei Eingaben gingen zusammengefasst als eine Änderung hinaus.
    foreign(sync, 3, textChange("a", [{insert: "> "}]))

    sync.undo()
    sync.undo()
    assert.deepEqual(texts(sync), ["> Milch"])
    sync.redo()
    sync.redo()
    sync.redo()
    assert.deepEqual(texts(sync), ["> Milch123"])
  })

  test("eine fremde Änderung, die eintrifft, während eigene noch warten, geht in der Fassung nach ihnen durch den Verlauf", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    const pending = sync.nextSubmission()
    const item = sync.split({item: "a", position: 2})

    foreign(sync, 1, textChange("a", [{retain: 5}, {insert: " und Brot"}]))
    assert.deepEqual(texts(sync), ["Mi", "lch und Brot!"])

    sync.undo()
    assert.deepEqual(texts(sync), ["Milch und Brot!"])
    sync.undo()
    assert.deepEqual(texts(sync), ["Milch und Brot"])

    sync.accepted({revision: 2, id: pending.id, change: textChange("a", [{retain: 14}, {insert: "!"}]), sender: OWN})
    assert.deepEqual(drain(sync), [
      {type: "split", item: "a", position: 2, new_item: item},
      {type: "merge", item, target: "a", position: 2},
      textChange("a", [{retain: 14}, {delete: 1}]),
    ])
  })
})

describe("eigener Cursor bei Rückgängig und Wiederholen", () => {
  test("bei Text steht er danach an der Stelle der Änderung", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])
    sync.edit("a", [{retain: 2}, {insert: "XY"}], {target: "a", anchor: 4, head: 4})
    sync.select({target: "b", anchor: 0, head: 0})

    sync.undo()
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 2, head: 2})
    sync.redo()
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 4, head: 4})
  })

  test("verschwindet sein Eintrag, steht er wie nach eigenem Löschen am Ende des Eintrags darüber", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    const item = sync.create({parent: null, after: "a", focus: true})
    assert.deepEqual(sync.cursor(), {target: item, anchor: 0, head: 0})

    sync.undo()
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 5, head: 5})
  })

  test("Rückgängig eines Teilens setzt ihn an die Nahtstelle", () => {
    const {sync} = loaded([{id: "a", text: "Milch und Brot"}])
    sync.split({item: "a", position: 5})

    sync.undo()
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 5, head: 5})
  })
})

describe("ein Schritt entfällt, der eine fremde Änderung überschreiben würde", () => {
  test("Löschen als Umkehrung entfällt, wenn ein anderer im Eintrag getippt hat; das nächste Rückgängig nimmt den Schritt davor", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    const item = sync.create({parent: null, after: "a"})
    drain(sync)

    foreign(sync, 3, textChange(item, [{insert: "Brot"}]))

    assert.equal(sync.undo(), true)
    assert.deepEqual(tree(sync), [["a", "Milch", false], [item, "Brot", false]])
    assert.deepEqual(drain(sync), [{type: "check", item: "a", value: false}])
    assert.equal(sync.undo(), false)
  })

  // Wiederherstellen von b ergibt Löschen als Umkehrung; die Einträge
  // darunter stehen schon im geladenen Stand.
  function restoredBranch() {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: "b", text: "Brot", deleted: true, children: [{id: "c", text: "Butter"}, {id: "d", text: "Käse"}]},
      {id: "e", text: "Eier"},
    ])
    sync.restore({item: "b"})
    drain(sync)
    return sync
  }

  test("Löschen als Umkehrung entfällt, wenn ein anderer einen Eintrag darunter ändert, dorthin oder daraus verschiebt, dort anlegt oder hinein verschmilzt", () => {
    const changes = [
      {type: "check", item: "c", value: true},
      {type: "delete", item: "c", replacement: uuid(201)},
      {type: "split", item: "c", position: 3, new_item: uuid(202)},
      {type: "move", item: "a", parent: "b", after: null},
      {type: "move", item: "c", parent: null, after: "e"},
      {type: "create", item: uuid(200), parent: "b", after: null},
      {type: "merge", item: "d", target: "c", position: 6},
      {type: "merge", item: "e", target: "d", position: 4},
    ]

    for (const change of changes) {
      const sync = restoredBranch()

      foreign(sync, 2, change)

      assert.equal(sync.undo(), false, JSON.stringify(change))
      assert.equal(ids(sync).includes("b"), true)
    }
  })

  test("Löschen als Umkehrung entfällt auch, wenn der geänderte Eintrag erst auf dem Stand des Schritts darunter hängt", () => {
    const sync = restoredBranch()
    sync.move({item: "c", parent: null, after: "e"})
    drain(sync)

    foreign(sync, 3, {type: "check", item: "c", value: true})

    assert.equal(sync.undo(), true)
    assert.deepEqual(drain(sync), [{type: "move", item: "c", parent: "b", after: null}])
    assert.equal(sync.undo(), false)
    assert.equal(ids(sync).includes("b"), true)
  })

  test("Löschen als Umkehrung entfällt, wenn ein anderer den Eintrag selbst in einen anderen verschmilzt", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: "b", text: "Brot", deleted: true},
    ])
    sync.restore({item: "b"})
    drain(sync)

    foreign(sync, 2, {type: "merge", item: "b", target: "a", position: 5})

    assert.equal(sync.undo(), false)
    assert.deepEqual(texts(sync), ["MilchBrot"])
  })

  test("Löschen als Umkehrung bleibt bei Text ohne Wirkung darunter und bei Änderungen außerhalb des Zweigs", () => {
    const changes = [
      textChange("c", [{retain: 6}]),
      {type: "check", item: "a", value: true},
      {type: "move", item: "e", parent: null, after: null},
    ]

    for (const change of changes) {
      const sync = restoredBranch()

      foreign(sync, 2, change)

      assert.equal(sync.undo(), true, JSON.stringify(change))
      assert.deepEqual(drain(sync), [{type: "delete", item: "b", replacement: uuid(1)}])
    }
  })

  test("Löschen als Umkehrung bleibt, wenn ein anderer einen Eintrag außerhalb geändert hat", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    const item = sync.create({parent: null, after: "a"})
    drain(sync)

    foreign(sync, 2, textChange("a", [{insert: "Frische "}]))

    assert.equal(sync.undo(), true)
    assert.deepEqual(tree(sync), [["a", "Frische Milch", false]])
    assert.deepEqual(drain(sync), [{type: "delete", item, replacement: uuid(2)}])
  })

  test("Verschieben als Umkehrung entfällt, wenn ein anderer denselben Eintrag verschoben hat", () => {
    const {sync} = loaded([
      {id: "a", text: "Milch"},
      {id: "b", text: "Brot"},
      {id: "c", text: "Käse"},
    ])
    sync.move({item: "b", parent: "a", after: null})
    drain(sync)

    foreign(sync, 2, {type: "move", item: "b", parent: "c", after: null})

    assert.equal(sync.undo(), false)
    assert.deepEqual(tree(sync), [["a", "Milch", false], ["c", "Käse", false, [["b", "Brot", false]]]])
  })

  test("Abhaken als Umkehrung entfällt, wenn ein anderer denselben Eintrag umgehakt hat, auch zurück auf denselben Wert", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    drain(sync)

    foreign(sync, 2, {type: "check", item: "a", value: false})
    foreign(sync, 3, {type: "check", item: "a", value: true})

    assert.equal(sync.undo(), false)
    assert.deepEqual(tree(sync), [["a", "Milch", true]])
  })

  test("Verschmelzen als Umkehrung bleibt bei fremdem Text im verschwindenden Eintrag, der Text bleibt im verschmolzenen erhalten", () => {
    const {sync} = loaded([{id: "a", text: "Milch und Brot"}])
    const item = sync.split({item: "a", position: 5})
    drain(sync)

    foreign(sync, 2, textChange(item, [{retain: 9}, {insert: "!"}]))

    assert.equal(sync.undo(), true)
    assert.deepEqual(tree(sync), [["a", "Milch und Brot!", false]])
    assert.deepEqual(drain(sync), [{type: "merge", item, target: "a", position: 5}])
  })

  test("Verschmelzen als Umkehrung entfällt, wenn ein anderer den verschwindenden Eintrag umgehakt oder verschoben hat", () => {
    const changes = [
      (item) => ({type: "check", item, value: true}),
      (item) => ({type: "move", item, parent: null, after: null}),
    ]

    for (const change of changes) {
      const {sync} = loaded([{id: "a", text: "Milch und Brot"}])
      const item = sync.split({item: "a", position: 5})
      drain(sync)

      foreign(sync, 2, change(item))

      assert.equal(sync.undo(), false)
      assert.deepEqual(texts(sync).toSorted(), [" und Brot", "Milch"])
    }
  })

  test("nach einem entfallenen Schritt gilt der Schritt davor auf dem Stand, in dem die Änderung des entfallenen weiter besteht", () => {
    const {sync} = loaded([{id: "a", text: ""}])
    sync.edit("a", [{insert: "Milch und Brot"}], {target: "a", anchor: 14, head: 14})
    const item = sync.split({item: "a", position: 5})
    drain(sync)

    foreign(sync, 3, {type: "check", item, value: true})

    assert.equal(sync.undo(), true)
    assert.deepEqual(tree(sync), [["a", "", false], [item, "", true]])
    assert.deepEqual(drain(sync), [
      {
        type: "text",
        edits: [
          {target: "a", delta: [{delete: 5}]},
          {target: item, delta: [{delete: 9}]},
        ],
      },
    ])
    assert.equal(sync.undo(), false)
  })

  test("nach einem Verschmelzen, das entfällt, weil ein anderer den verschwindenden Eintrag verschoben hat, gilt der Schritt davor auf dem geteilten Stand", () => {
    for (const after of [null, "c"]) {
      const {sync} = loaded([
        {id: "a", text: ""},
        {id: "c", text: "Käse"},
      ])
      sync.edit("a", [{insert: "Milch und Brot"}], {target: "a", anchor: 14, head: 14})
      const item = sync.split({item: "a", position: 5})
      drain(sync)

      foreign(sync, 3, {type: "move", item, parent: null, after})

      assert.equal(sync.undo(), true)
      assert.deepEqual(texts(sync).toSorted(), ["", "", "Käse"])
      assert.deepEqual(drain(sync), [
        {
          type: "text",
          edits: [
            {target: "a", delta: [{delete: 5}]},
            {target: item, delta: [{delete: 9}]},
          ],
        },
      ])
      assert.equal(sync.undo(), false)
    }
  })

  test("Löschen als Umkehrung entfällt, wenn ein anderer einen Eintrag darunter ändert, den ein jüngerer, selbst entfallener Schritt verschwinden ließe", () => {
    const sync = restoredBranch()
    const item = sync.split({item: "c", position: 3})
    drain(sync)

    foreign(sync, 3, {type: "check", item, value: true})

    assert.equal(sync.undo(), false)
    assert.deepEqual(tree(sync), [
      ["a", "Milch", false],
      [
        "b",
        "Brot",
        false,
        [
          ["c", "But", false],
          [item, "ter", true],
          ["d", "Käse", false],
        ],
      ],
      ["e", "Eier", false],
    ])
  })

  test("Löschen als Umkehrung bleibt, wenn ein anderer einen Eintrag außerhalb verschiebt, den ein jüngerer, entfallener Schritt in den Zweig zurückbrächte", () => {
    const sync = restoredBranch()
    sync.move({item: "c", parent: null, after: "e"})
    drain(sync)

    foreign(sync, 3, {type: "move", item: "c", parent: null, after: "a"})

    assert.equal(sync.undo(), true)
    assert.deepEqual(drain(sync), [{type: "delete", item: "b", replacement: uuid(1)}])
    assert.deepEqual(tree(sync), [
      ["a", "Milch", false],
      ["c", "Butter", false],
      ["e", "Eier", false],
    ])
  })

  test("ein jüngerer Schritt, der bleibt, gilt weiter, und der Schritt unter dem entfallenen gilt auf dem geteilten Stand", () => {
    const {sync, clock} = loaded([{id: "a", text: ""}])
    sync.edit("a", [{insert: "Milch und Brot"}], {target: "a", anchor: 14, head: 14})
    const item = sync.split({item: "a", position: 5})
    clock.advance(2000)
    sync.edit("a", [{retain: 5}, {insert: " frisch"}], {target: "a", anchor: 12, head: 12})
    drain(sync)

    foreign(sync, 4, {type: "check", item, value: true})

    assert.equal(sync.undo(), true)
    assert.deepEqual(drain(sync), [textChange("a", [{retain: 5}, {delete: 7}])])
    assert.equal(sync.undo(), true)
    assert.deepEqual(drain(sync), [
      {
        type: "text",
        edits: [
          {target: "a", delta: [{delete: 5}]},
          {target: item, delta: [{delete: 9}]},
        ],
      },
    ])
    assert.deepEqual(tree(sync), [
      ["a", "", false],
      [item, "", true],
    ])
    assert.equal(sync.undo(), false)
  })

  test("die Regeln gelten auch für wiederholbare Schritte", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    sync.undo()
    drain(sync)

    foreign(sync, 3, {type: "check", item: "a", value: true})

    assert.equal(sync.redo(), false)
    assert.deepEqual(tree(sync), [["a", "Milch", true]])
  })
})

describe("teilweise angenommene Schritte", () => {
  test("lehnt der Server eine Änderung mitten in einem Schritt ab, gehen die übrigen nicht hinaus, und der Gegenschritt enthält nur das Angenommene", () => {
    const {sync} = loaded([{id: "a", text: "Milch", children: [{id: B, text: "Brot", checked: true}]}])
    sync.merge({item: B, target: "a", position: 5})
    drain(sync)

    sync.undo()
    const split = sync.nextSubmission()
    assert.deepEqual(split.change, {type: "split", item: "a", position: 5, new_item: B})
    sync.accepted({revision: 2, id: split.id, change: split.change, sender: OWN})
    const move = sync.nextSubmission()
    assert.equal(move.change.type, "move")
    sync.rejected({id: move.id})

    assert.equal(sync.nextSubmission(), null)
    assert.deepEqual(tree(sync), [["a", "Milch", false], [B, "Brot", false]])

    assert.equal(sync.redo(), true)
    assert.deepEqual(drain(sync), [{type: "merge", item: B, target: "a", position: 5}])
    assert.deepEqual(tree(sync), [["a", "MilchBrot", false]])
  })

  test("wurde von einem Rückgängig nichts angenommen, entfällt der Gegenschritt, auch wenn die ursprüngliche Änderung abgelehnt wurde", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    drain(sync)
    sync.create({parent: null, after: "a"})
    const create = sync.nextSubmission()
    sync.undo()

    sync.rejected({id: create.id})
    sync.rejected({id: sync.nextSubmission().id})

    assert.equal(sync.redo(), false)
    assert.equal(sync.undo(), true)
    assert.deepEqual(drain(sync), [{type: "check", item: "a", value: false}])
  })

  test("wird ein Rückgängig von Tippen abgelehnt, bleibt der ältere wiederholbare Schritt auf dem Stand ohne das Abgelehnte formuliert", () => {
    const {sync, clock} = loaded([{id: "a", text: ""}, {id: "b", text: "Brot"}])
    sync.edit("a", [{insert: "X"}], {target: "a", anchor: 1, head: 1})
    drain(sync)
    clock.advance(2000)
    sync.edit("a", [{retain: 1}, {insert: "Y"}], {target: "a", anchor: 2, head: 2})
    drain(sync)

    sync.undo()
    drain(sync)
    sync.undo()
    const undo = sync.nextSubmission()
    foreign(sync, 4, {type: "delete", item: "a", replacement: uuid(300)})
    sync.rejected({id: undo.id})
    foreign(sync, 5, {type: "restore", item: "a"})

    assert.equal(sync.redo(), true)
    assert.deepEqual(drain(sync), [textChange("a", [{retain: 1}, {insert: "Y"}])])
    assert.deepEqual(texts(sync), ["XY", "Brot"])
  })

  test("wurde von einem Wiederholen nichts angenommen, entfällt der Schritt, und das nächste Rückgängig nimmt den Schritt davor", () => {
    const {sync} = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])
    sync.check({item: "b", value: true})
    sync.check({item: "a", value: true})
    sync.undo()
    drain(sync)

    sync.redo()
    const redo = sync.nextSubmission()
    foreign(sync, 4, {type: "delete", item: "a", replacement: uuid(300)})
    sync.rejected({id: redo.id})

    assert.equal(sync.redo(), false)
    assert.equal(sync.undo(), true)
    assert.deepEqual(drain(sync), [{type: "check", item: "b", value: false}])
  })
})

describe("Aufwand einer fremden Änderung im Verlauf", () => {
  // Gemessen wird die Rechenzeit je fremder Änderung bei 300 Einträgen und
  // 1000 Schritten: Anlegen mit Enter, jedes fünfte Mal mit Tab unter den
  // Eintrag davor eingerückt. Durch den Verlauf braucht eine fremde Änderung
  // damit lokal rund eineinhalb Millisekunden, in der CI bis zu zehn; eine
  // Kopie des Stands je Änderung im Verlauf kostete schon lokal rund 50.
  function longHistory() {
    const items = Array.from({length: 300}, (_, index) => ({id: uuid(100_000 + index), text: `Eintrag ${index}`}))
    const {sync} = loaded(items)
    const created = []
    let previous = uuid(100_299)

    for (let index = 0; index < 1000; index++) {
      const item = sync.create({parent: null, after: previous})
      created.push(item)
      drain(sync)
      if (index % 5 === 4) {
        sync.move({item, parent: previous, after: null})
        drain(sync)
      } else {
        previous = item
      }
    }

    return {sync, created}
  }

  // Der Median der Rechenzeit in Millisekunden je fremder Änderung aus
  // `change(index)` über 21 fremde Änderungen ab Revision 1201. Rechenzeit
  // statt Uhrzeit, weil `node --test` die Testdateien parallel ausführt.
  function medianTime(sync, change) {
    const times = []
    for (let index = 0; index < 21; index++) {
      const start = process.cpuUsage()
      foreign(sync, 1201 + index, change(index))
      const {user, system} = process.cpuUsage(start)
      times.push((user + system) / 1000)
    }

    return times.toSorted((one, other) => one - other)[10]
  }

  test("eine fremde Änderung kopiert nicht den Stand je Änderung im Verlauf", () => {
    const {sync} = longHistory()

    const median = medianTime(sync, (index) => textChange(uuid(100_000 + (index % 5)), [{insert: "x"}]))
    assert.ok(median < 25, `Median ${median.toFixed(1)} ms je fremder Änderung`)
  })

  // Jedes fremde Abhaken lässt hier das Löschen als Umkehrung eines frühen
  // eigenen Anlegens entfallen.
  test("eine fremde Änderung, die einen alten Schritt entfallen lässt, kopiert nicht den Stand je Änderung im Verlauf", () => {
    const {sync, created} = longHistory()

    const median = medianTime(sync, (index) => ({type: "check", item: created[index], value: true}))
    assert.equal(sync.undo(), true)
    assert.equal(drain(sync).at(-1).item, created.at(-1))
    assert.ok(median < 25, `Median ${median.toFixed(1)} ms je fremder Änderung`)
  })
})
