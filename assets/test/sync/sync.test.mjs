// Das Sync-Modul an seiner Naht: Eingaben und Nachrichten des Servers
// hinein, angezeigter Stand, eigener Cursor und ausgehende Einreichungen
// heraus.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {Sync} from "../../js/sync/sync.mjs"

const PROCESS = "p1"
const OWN = {connection: "c-own", editor: {id: "e-own", name: "Ich", color: "#000"}}
const OTHER = {connection: "c-other", editor: {id: "e-other", name: "Du", color: "#fff"}}

function sequentialIds() {
  let next = 0
  return () => `own-${++next}`
}

// Neue Eintrags-IDs als UUIDs in Kleinbuchstaben: …0001, …0002 und so fort.
function sequentialItemIds() {
  let next = 0
  return () => uuid(++next)
}

function uuid(number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
}

function loaded(items, {title = "", revision = 0} = {}) {
  const sync = new Sync({newId: sequentialIds(), newItemId: sequentialItemIds()})
  sync.load({process: PROCESS, revision, state: {title, items}})
  return sync
}

function textChange(target, delta) {
  return {type: "text", edits: [{target, delta}]}
}

function texts(sync) {
  return sync.view().items.map((item) => item.text)
}

// Die Texte der sichtbaren Einträge in der Reihenfolge der Anzeige.
function visibleTexts(sync) {
  const walk = (items) => items.filter((item) => !item.deleted).flatMap((item) => [item.text, ...walk(item.children)])
  return walk(sync.view().items)
}

function visibleIds(items) {
  return items.filter((item) => !item.deleted).flatMap((item) => [item.id, ...visibleIds(item.children)])
}

describe("eigene Änderungen", () => {
  test("erscheinen sofort in der Anzeige und gehen auf dem bestätigten Stand hinaus", () => {
    const sync = loaded([{id: "a", text: "Milch"}], {revision: 7})

    sync.edit("a", [{retain: 5}, {insert: "!"}])

    assert.deepEqual(texts(sync), ["Milch!"])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 7,
      change: textChange("a", [{retain: 5}, {insert: "!"}]),
    })
  })

  test("eine fehlerhaft aufgebaute Eingabe wirft und kommt nicht in die Warteschlange", () => {
    const sync = loaded([{id: "a", text: "Milch"}])

    assert.throws(() => sync.edit("a", [{retain: 0}, {insert: "!"}]), TypeError)

    assert.deepEqual(texts(sync), ["Milch"])
    assert.equal(sync.nextSubmission(), null)
  })
})

describe("Einreichen", () => {
  test("immer nur eine Änderung ist unterwegs; die nächste geht erst nach der Annahme hinaus", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}], {revision: 3})

    sync.edit("a", [{retain: 5}, {insert: "!"}])
    sync.edit("b", [{retain: 4}, {insert: "?"}])

    const first = sync.nextSubmission()
    assert.equal(first.id, "own-1")
    assert.equal(sync.nextSubmission(), null)

    sync.accepted({revision: 4, id: first.id, change: first.change, sender: OWN})

    assert.deepEqual(sync.nextSubmission(), {
      id: "own-2",
      process: PROCESS,
      revision: 4,
      change: textChange("b", [{retain: 4}, {insert: "?"}]),
    })
    assert.equal(sync.nextSubmission(), null)
    assert.deepEqual(texts(sync), ["Milch!", "Brot?"])
  })
})

describe("fremde Änderungen", () => {
  test("bei mehreren wartenden Änderungen zeigt die Anzeige alle Eingaben, und die wartenden sind danach auf dem neuen Stand formuliert", () => {
    const sync = loaded([{id: "a", text: "abc"}])

    sync.edit("a", [{retain: 1}, {insert: "X"}])
    const first = sync.nextSubmission()
    sync.edit("a", [{retain: 4}, {insert: "Y"}])
    assert.deepEqual(texts(sync), ["aXbcY"])

    sync.accepted({revision: 1, id: "other-1", change: textChange("a", [{insert: "Z"}]), sender: OTHER})

    assert.deepEqual(texts(sync), ["ZaXbcY"])

    // Der Server zieht die eigene, unterwegs gewesene Änderung an der fremden
    // nach und nimmt sie in dieser Fassung an.
    sync.accepted({revision: 2, id: first.id, change: textChange("a", [{retain: 2}, {insert: "X"}]), sender: OWN})

    assert.deepEqual(texts(sync), ["ZaXbcY"])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-2",
      process: PROCESS,
      revision: 2,
      change: textChange("a", [{retain: 5}, {insert: "Y"}]),
    })
  })

  test("eine fremde Einfügung an derselben Stelle wie eine wartende steht vorn", () => {
    const sync = loaded([{id: "a", text: "ab"}])

    sync.edit("a", [{retain: 1}, {insert: "X"}])

    sync.accepted({revision: 1, id: "other-1", change: textChange("a", [{retain: 1}, {insert: "Z"}]), sender: OTHER})

    assert.deepEqual(texts(sync), ["aZXb"])
    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 2}, {insert: "X"}]))
  })

  test("eine eigene angenommene Änderung, die nicht vorn in der Warteschlange steht, gilt als fremd", () => {
    const sync = loaded([{id: "a", text: "ab"}])

    sync.edit("a", [{retain: 2}, {insert: "X"}])
    const waiting = sync.nextSubmission()

    sync.accepted({revision: 1, id: "own-0", change: textChange("a", [{insert: "Z"}]), sender: OWN})

    assert.deepEqual(texts(sync), ["ZabX"])
    assert.equal(sync.nextSubmission(), null)

    sync.accepted({revision: 2, id: waiting.id, change: textChange("a", [{retain: 3}, {insert: "X"}]), sender: OWN})
    assert.deepEqual(texts(sync), ["ZabX"])
  })

  test("eine wartende Änderung, die die Anzeige überspringt, verschiebt die fremde nicht", () => {
    const sync = loaded([{id: "a", text: "ab"}])

    sync.edit("a", [{retain: 1}, {insert: "\n"}])
    const invalid = sync.nextSubmission()
    sync.edit("a", [{retain: 2}, {insert: "c"}])

    sync.accepted({revision: 1, id: "other-1", change: textChange("a", [{retain: 2}, {insert: "Z"}]), sender: OTHER})

    assert.deepEqual(texts(sync), ["abZc"])

    sync.rejected({id: invalid.id, reason: "line_break"})

    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 3}, {insert: "c"}]))
    assert.deepEqual(texts(sync), ["abZc"])
  })
})

function createChange(item, parent, after) {
  return {type: "create", item, parent, after}
}

function ids(items) {
  return items.map((item) => (item.children.length > 0 ? [item.id, ids(item.children)] : item.id))
}

describe("Anlegen", () => {
  test("ein eigenes Anlegen erscheint sofort und geht mit der neuen ID hinaus; mit `focus` steht der Cursor im neuen Eintrag", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}], {revision: 4})
    sync.select({target: "a", anchor: 5, head: 5})

    const item = sync.create({parent: null, after: "a", focus: true})

    assert.equal(item, uuid(1))
    assert.deepEqual(ids(sync.view().items), ["a", uuid(1), "b"])
    assert.deepEqual(sync.cursor(), {target: uuid(1), anchor: 0, head: 0})
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 4,
      change: createChange(uuid(1), null, "a"),
    })
  })

  test("ohne `focus` bleibt der eigene Cursor, wo er ist", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select({target: "a", anchor: 0, head: 0})

    sync.create({parent: null, after: null})

    assert.deepEqual(ids(sync.view().items), [uuid(1), "a"])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 0, head: 0})
  })

  test("Tippen im neuen Eintrag, solange das Anlegen wartet, geht als eigene Änderung danach hinaus", () => {
    const sync = loaded([{id: "a", text: "Milch"}])

    const item = sync.create({parent: "a", after: null, focus: true})
    sync.edit(item, [{insert: "fettarm"}], {target: item, anchor: 7, head: 7})

    assert.deepEqual(sync.view().items[0].children.map((child) => child.text), ["fettarm"])

    const first = sync.nextSubmission()
    assert.deepEqual(first.change, createChange(item, "a", null))
    sync.accepted({revision: 1, id: first.id, change: first.change, sender: OWN})

    assert.deepEqual(sync.nextSubmission().change, textChange(item, [{insert: "fettarm"}]))
  })

  test("legt ein anderer gleichzeitig hinter demselben Vorgänger an, zeigt die Anzeige danach die Reihenfolge des Servers", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])
    const own = sync.create({parent: null, after: "a"})
    const submission = sync.nextSubmission()
    const foreign = uuid(99)

    sync.accepted({revision: 1, id: "other-1", change: createChange(foreign, null, "a"), sender: OTHER})

    // Die eigene wartende Änderung gilt auf dem neuen Stand und steht
    // deshalb direkt hinter dem Vorgänger, wie gleich beim Server.
    assert.deepEqual(ids(sync.view().items), ["a", own, foreign, "b"])
    assert.deepEqual(submission.change, createChange(own, null, "a"))

    sync.accepted({revision: 2, id: submission.id, change: submission.change, sender: OWN})
    assert.deepEqual(ids(sync.view().items), ["a", own, foreign, "b"])
  })

  test("ein abgelehntes Anlegen verschwindet aus der Anzeige", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.create({parent: null, after: "a"})
    const submission = sync.nextSubmission()

    sync.rejected({id: submission.id, reason: "id_taken"})

    assert.deepEqual(ids(sync.view().items), ["a"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("ein fremdes Anlegen lässt den eigenen Cursor stehen", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select({target: "a", anchor: 3, head: 5})

    sync.accepted({revision: 1, id: "other-1", change: createChange(uuid(7), null, null), sender: OTHER})

    assert.deepEqual(ids(sync.view().items), [uuid(7), "a"])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 3, head: 5})
  })
})

function splitChange(item, position, newItem) {
  return {type: "split", item, position, new_item: newItem}
}

describe("Teilen", () => {
  test("ein eigenes Teilen erscheint sofort und geht mit der neuen ID hinaus; der eigene Cursor steht am Anfang des neuen Eintrags", () => {
    const sync = loaded([{id: "a", text: "Milch und Brot"}, {id: "b", text: "Käse"}], {revision: 4})
    sync.select({target: "a", anchor: 5, head: 5})

    const item = sync.split({item: "a", position: 5})

    assert.equal(item, uuid(1))
    assert.deepEqual(ids(sync.view().items), ["a", uuid(1), "b"])
    assert.deepEqual(texts(sync), ["Milch", " und Brot", "Käse"])
    assert.deepEqual(sync.cursor(), {target: uuid(1), anchor: 0, head: 0})
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 4,
      change: splitChange("a", 5, uuid(1)),
    })
  })

  test("ein fehlerhaft aufgebautes Teilen wirft und kommt nicht in die Warteschlange", () => {
    const sync = loaded([{id: "a", text: "Milch"}])

    assert.throws(() => sync.split({item: "a", position: -1}), TypeError)

    assert.deepEqual(texts(sync), ["Milch"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("ein eigenes Teilen wartet, danach wird im neuen Eintrag getippt, und ein fremdes Teilen desselben Eintrags trifft ein", () => {
    const sync = loaded([{id: "a", text: "Milch und Brot"}])
    sync.select({target: "a", anchor: 9, head: 9})

    const own = sync.split({item: "a", position: 9})
    const submission = sync.nextSubmission()
    sync.edit(own, [{retain: 1}, {insert: "dunkles "}], {target: own, anchor: 9, head: 9})

    // Der andere teilt davor; seine Änderung ist früher eingereiht.
    const foreign = uuid(99)
    sync.accepted({revision: 1, id: "other-1", change: splitChange("a", 5, foreign), sender: OTHER})

    assert.deepEqual(ids(sync.view().items), ["a", foreign, own])
    assert.deepEqual(texts(sync), ["Milch", " und", " dunkles Brot"])
    assert.deepEqual(sync.cursor(), {target: own, anchor: 9, head: 9})

    // Der Server zieht das eigene Teilen ebenso nach; die Anzeige bleibt.
    sync.accepted({revision: 2, id: submission.id, change: splitChange(foreign, 4, own), sender: OWN})
    assert.deepEqual(texts(sync), ["Milch", " und", " dunkles Brot"])

    const typing = sync.nextSubmission()
    assert.deepEqual(typing.change, textChange(own, [{retain: 1}, {insert: "dunkles "}]))
    sync.accepted({revision: 3, id: typing.id, change: typing.change, sender: OWN})

    assert.deepEqual(texts(sync), ["Milch", " und", " dunkles Brot"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("teilt ein anderer davor, während eigenes Tippen im hinteren Teil wartet, zielt es auf den neuen Eintrag, und der Cursor wandert mit", () => {
    const sync = loaded([{id: "a", text: "Milch und Brot"}])
    sync.edit("a", [{retain: 10}, {insert: "dunkles "}], {target: "a", anchor: 18, head: 18})
    const submission = sync.nextSubmission()
    const foreign = uuid(99)

    sync.accepted({revision: 1, id: "other-1", change: splitChange("a", 5, foreign), sender: OTHER})

    assert.deepEqual(texts(sync), ["Milch", " und dunkles Brot"])
    assert.deepEqual(sync.cursor(), {target: foreign, anchor: 13, head: 13})

    const rebased = textChange(foreign, [{retain: 5}, {insert: "dunkles "}])

    sync.accepted({revision: 2, id: submission.id, change: rebased, sender: OWN})
    assert.deepEqual(texts(sync), ["Milch", " und dunkles Brot"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("ein fremdes Teilen versetzt den eigenen Cursor hinter der Stelle in den neuen Eintrag; eine Auswahl über die Stelle fällt auf ihr Ende zusammen", () => {
    const behind = loaded([{id: "a", text: "Milch und Brot"}])
    behind.select({target: "a", anchor: 8, head: 8})
    const across = loaded([{id: "a", text: "Milch und Brot"}])
    across.select({target: "a", anchor: 2, head: 8})
    const at = loaded([{id: "a", text: "Milch und Brot"}])
    at.select({target: "a", anchor: 5, head: 5})

    for (const sync of [behind, across, at]) {
      sync.accepted({revision: 1, id: "other-1", change: splitChange("a", 5, uuid(99)), sender: OTHER})
    }

    assert.deepEqual(behind.cursor(), {target: uuid(99), anchor: 3, head: 3})
    assert.deepEqual(across.cursor(), {target: uuid(99), anchor: 3, head: 3})
    assert.deepEqual(at.cursor(), {target: "a", anchor: 5, head: 5})
  })

  test("löscht jemand den Eintrag, während sein Teilen wartet, und stellt ihn wieder her, bleibt Tippen im neuen Eintrag erhalten, auch wenn älteres Tippen davor abgelehnt wird", () => {
    const sync = loaded([{id: "a", text: "Milch und Brot"}, {id: "b", text: "Käse"}])
    sync.edit("a", [{retain: 10}, {insert: "frisches "}], {target: "a", anchor: 19, head: 19})
    const typing = sync.nextSubmission()
    const item = sync.split({item: "a", position: 5})
    sync.edit(item, [{retain: 18}, {insert: "!"}], {target: item, anchor: 19, head: 19})
    assert.deepEqual(texts(sync), ["Milch", " und frisches Brot!", "Käse"])

    sync.accepted({revision: 1, id: "other-1", change: {type: "delete", item: "a", replacement: uuid(98)}, sender: OTHER})
    sync.rejected({id: typing.id, reason: "deleted_item"})
    sync.accepted({revision: 2, id: "other-2", change: {type: "restore", item: "a"}, sender: OTHER})

    assert.deepEqual(texts(sync), ["Milch", " und Brot!", "Käse"])

    const split = sync.nextSubmission()
    assert.deepEqual(split.change, splitChange("a", 5, item))
    sync.accepted({revision: 3, id: split.id, change: split.change, sender: OWN})
    assert.deepEqual(sync.nextSubmission().change, textChange(item, [{retain: 9}, {insert: "!"}]))
  })

  test("wird Tippen abgelehnt, weil es auch einen Eintrag aus einem abgelehnten Teilen nennt, gilt späteres Teilen ohne dieses Tippen", () => {
    const sync = loaded([{id: "x", text: "abcdef"}, {id: "b", text: "Käse"}])
    const item = sync.split({item: "x", position: 1})
    const split = sync.nextSubmission()
    sync.edit(item, [{insert: "P"}], {target: item, anchor: 1, head: 1})
    sync.edit(item, [{retain: 3}, {insert: "Q"}], {target: item, anchor: 4, head: 4})
    // Enter zwischen „d“ und „ef“.
    const last = sync.split({item, position: 5})

    // Ein anderer teilt dahinter, dann löscht jemand den geteilten Eintrag;
    // das eigene Tippen liegt danach in beiden Teilen.
    const foreign = uuid(99)
    sync.accepted({revision: 1, id: "other-1", change: splitChange("x", 2, foreign), sender: OTHER})
    sync.accepted({revision: 2, id: "other-2", change: {type: "delete", item: "x", replacement: uuid(98)}, sender: OTHER})
    sync.rejected({id: split.id, reason: "deleted_item"})

    const typing = sync.nextSubmission()
    assert.deepEqual(typing.change, {
      type: "text",
      edits: [
        {target: item, delta: [{insert: "P"}]},
        {target: foreign, delta: [{retain: 1}, {insert: "Q"}]},
      ],
    })
    sync.rejected({id: typing.id, reason: "unknown_item"})

    assert.deepEqual(sync.nextSubmission().change, splitChange(foreign, 2, last))
    assert.deepEqual(visibleTexts(sync), ["cd", "ef", "Käse"])
  })

  test("ein abgelehntes Teilen springt zurück, und Tippen im neuen Eintrag verschwindet aus der Anzeige", () => {
    const sync = loaded([{id: "a", text: "Milch und Brot"}])
    const item = sync.split({item: "a", position: 5})
    const submission = sync.nextSubmission()
    sync.edit(item, [{insert: "!"}], {target: item, anchor: 1, head: 1})

    sync.rejected({id: submission.id, reason: "deleted_item"})

    assert.deepEqual(texts(sync), ["Milch und Brot"])
    assert.equal(sync.cursor(), null)
  })
})

function mergeChange(item, target, position) {
  return {type: "merge", item, target, position}
}

describe("Verschmelzen", () => {
  test("ein eigenes Verschmelzen erscheint sofort und geht hinaus; der eigene Cursor steht an der Nahtstelle", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}, {id: "c", text: "Käse"}], {revision: 4})
    sync.select({target: "b", anchor: 0, head: 0})

    sync.merge({item: "b", target: "a", position: 5})

    assert.deepEqual(ids(sync.view().items), ["a", "c"])
    assert.deepEqual(texts(sync), ["Milch und Brot", "Käse"])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 5, head: 5})
    assert.deepEqual(sync.nextSubmission(), {id: "own-1", process: PROCESS, revision: 4, change: mergeChange("b", "a", 5)})
  })

  test("ein fehlerhaft aufgebautes Verschmelzen wirft und kommt nicht in die Warteschlange", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])

    assert.throws(() => sync.merge({item: "b", target: "a", position: -1}), TypeError)

    assert.deepEqual(texts(sync), ["Milch", "Brot"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("Teilen und gleich danach Verschmelzen zeigt den ursprünglichen Eintrag wieder, und beide gehen nacheinander hinaus", () => {
    const sync = loaded([{id: "a", text: "Milch und Brot"}])
    sync.select({target: "a", anchor: 5, head: 5})

    const item = sync.split({item: "a", position: 5})
    sync.merge({item, target: "a", position: 5})

    assert.deepEqual(ids(sync.view().items), ["a"])
    assert.deepEqual(texts(sync), ["Milch und Brot"])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 5, head: 5})

    const split = sync.nextSubmission()
    assert.deepEqual(split.change, splitChange("a", 5, item))
    sync.accepted({revision: 1, id: split.id, change: split.change, sender: OWN})
    assert.deepEqual(sync.nextSubmission().change, mergeChange(item, "a", 5))
  })

  test("ein fremdes Verschmelzen versetzt den eigenen Cursor im verschwundenen Eintrag um die Stelle in das Ziel", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.select({target: "b", anchor: 5, head: 9})

    sync.accepted({revision: 1, id: "other-1", change: mergeChange("b", "a", 5), sender: OTHER})

    assert.deepEqual(texts(sync), ["Milch und Brot"])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 10, head: 14})
  })

  test("verschmilzt ein anderer den Eintrag, während eigenes Tippen darin wartet, steht es im Ziel an der richtigen Stelle, und der Cursor wandert mit", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.edit("b", [{retain: 5}, {insert: "dunkles "}], {target: "b", anchor: 13, head: 13})
    const submission = sync.nextSubmission()

    sync.accepted({revision: 1, id: "other-1", change: mergeChange("b", "a", 5), sender: OTHER})

    assert.deepEqual(texts(sync), ["Milch und dunkles Brot"])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 18, head: 18})

    const rebased = textChange("a", [{retain: 10}, {insert: "dunkles "}])
    sync.accepted({revision: 2, id: submission.id, change: rebased, sender: OWN})
    assert.deepEqual(texts(sync), ["Milch und dunkles Brot"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("ein abgelehntes Verschmelzen springt zurück, und Tippen hinter der Nahtstelle zielt wieder auf den unteren Eintrag", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.merge({item: "b", target: "a", position: 5})
    const merge = sync.nextSubmission()
    sync.edit("a", [{retain: 10}, {insert: "dunkles "}], {target: "a", anchor: 18, head: 18})

    // Ein anderer legt dazwischen an; das Verschmelzen gilt nicht mehr.
    sync.accepted({revision: 1, id: "other-1", change: {type: "create", item: uuid(99), parent: null, after: "a"}, sender: OTHER})
    sync.rejected({id: merge.id, reason: "not_above"})

    assert.deepEqual(texts(sync), ["Milch", "", " und dunkles Brot"])
    assert.deepEqual(sync.nextSubmission().change, textChange("b", [{retain: 5}, {insert: "dunkles "}]))
  })

  test("bekommt der untere Eintrag einen Unter-Eintrag, während das eigene Verschmelzen wartet, bleibt die Anzeige bis zur Ablehnung verschmolzen", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.merge({item: "b", target: "a", position: 5})
    const merge = sync.nextSubmission()
    sync.edit("a", [{retain: 10}, {insert: "dunkles "}], {target: "a", anchor: 18, head: 18})

    const child = {type: "create", item: uuid(99), parent: "b", after: null}
    sync.accepted({revision: 1, id: "other-1", change: child, sender: OTHER})

    assert.deepEqual(visibleTexts(sync), ["Milch und dunkles Brot", ""])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 18, head: 18})

    sync.rejected({id: merge.id, reason: "has_children"})

    assert.deepEqual(visibleTexts(sync), ["Milch", " und dunkles Brot", ""])
    assert.deepEqual(sync.nextSubmission().change, textChange("b", [{retain: 5}, {insert: "dunkles "}]))
  })

  test("verschmilzt ein anderer denselben Eintrag zuerst, bleibt eigenes Tippen hinter der Nahtstelle nach der Ablehnung im Ziel", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.merge({item: "b", target: "a", position: 5})
    const merge = sync.nextSubmission()
    sync.edit("a", [{retain: 10}, {insert: "dunkles "}], {target: "a", anchor: 18, head: 18})

    sync.accepted({revision: 1, id: "other-1", change: mergeChange("b", "a", 5), sender: OTHER})
    sync.rejected({id: merge.id, reason: "unknown_item"})

    assert.deepEqual(texts(sync), ["Milch und dunkles Brot"])
    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 10}, {insert: "dunkles "}]))
  })

  test("verschmilzt ein anderer denselben Eintrag in ein anderes Ziel, landet eigenes Tippen hinter der Nahtstelle im fremden Ziel, und der Cursor wandert mit", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.merge({item: "b", target: "a", position: 5})
    const merge = sync.nextSubmission()
    sync.edit("a", [{retain: 10}, {insert: "dunkles "}], {target: "a", anchor: 18, head: 18})

    // Ein anderer legt Z zwischen A und B an und verschmilzt B in Z.
    const z = uuid(99)
    sync.accepted({revision: 1, id: "other-1", change: {type: "create", item: z, parent: null, after: "a"}, sender: OTHER})
    sync.accepted({revision: 2, id: "other-2", change: mergeChange("b", z, 0), sender: OTHER})

    assert.deepEqual(sync.cursor(), {target: z, anchor: 13, head: 13})

    sync.rejected({id: merge.id, reason: "unknown_item"})

    assert.deepEqual(visibleTexts(sync), ["Milch", " und dunkles Brot"])
    assert.deepEqual(sync.cursor(), {target: z, anchor: 13, head: 13})
    assert.deepEqual(sync.nextSubmission().change, textChange(z, [{retain: 5}, {insert: "dunkles "}]))
  })

  test("gilt das eigene Verschmelzen nach einer fremden Löschung des Ziels nicht mehr, wird Tippen hinter der Nahtstelle trotzdem mit ihm nachgezogen", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    sync.merge({item: "b", target: "a", position: 5})
    const merge = sync.nextSubmission()
    sync.edit("a", [{retain: 10}, {insert: "dunkles "}], {target: "a", anchor: 18, head: 18})

    sync.accepted({revision: 1, id: "other-1", change: {type: "delete", item: "a", replacement: uuid(98)}, sender: OTHER})
    sync.accepted({revision: 2, id: "other-2", change: textChange("b", [{insert: "X"}]), sender: OTHER})
    sync.rejected({id: merge.id, reason: "deleted_item"})

    assert.deepEqual(visibleTexts(sync), ["X und dunkles Brot"])
    assert.deepEqual(sync.nextSubmission().change, textChange("b", [{retain: 6}, {insert: "dunkles "}]))
  })

  // Tippen vor und hinter der Nahtstelle, danach weiteres Tippen dahinter;
  // Abhaken dazwischen hält beide als eigene Änderungen.
  function mergeAndType(sync) {
    sync.merge({item: "b", target: "a", position: 5})
    const merge = sync.nextSubmission()
    sync.edit("a", [{insert: "Y"}, {retain: 10}, {insert: "!"}], {target: "a", anchor: 12, head: 12})
    sync.check({item: "a", value: true})
    sync.edit("a", [{retain: 16}, {insert: "?"}], {target: "a", anchor: 17, head: 17})
    return merge
  }

  test("wird das Ziel gelöscht, nimmt die Ablehnung des Verschmelzens auch Tippen heraus, das danach nicht mehr gilt, und späteres Tippen landet im unteren Eintrag", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    const merge = mergeAndType(sync)

    sync.accepted({revision: 1, id: "other-1", change: {type: "delete", item: "a", replacement: uuid(98)}, sender: OTHER})
    sync.rejected({id: merge.id, reason: "deleted_item"})

    assert.deepEqual(visibleTexts(sync), [" und !Brot?"])
  })

  test("verschmilzt ein anderer den Eintrag in ein anderes Ziel, nachdem das eigene gelöscht wurde, landet auch späteres Tippen im fremden Ziel", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: " und Brot"}])
    const merge = mergeAndType(sync)

    const z = uuid(99)
    sync.accepted({revision: 1, id: "other-1", change: {type: "create", item: z, parent: null, after: "a"}, sender: OTHER})
    sync.accepted({revision: 2, id: "other-2", change: {type: "delete", item: "a", replacement: uuid(98)}, sender: OTHER})
    sync.accepted({revision: 3, id: "other-3", change: mergeChange("b", z, 0), sender: OTHER})
    sync.rejected({id: merge.id, reason: "unknown_item"})

    assert.deepEqual(visibleTexts(sync), [" und !Brot?"])
  })

  test("ein Verschmelzen, das schon beim Einreihen nicht galt, nimmt seine Ablehnung nicht aus späterem Tippen heraus", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])
    // Die Stelle passt nicht zum Text des Ziels.
    sync.merge({item: "b", target: "a", position: 3})
    const merge = sync.nextSubmission()
    sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})

    sync.rejected({id: merge.id, reason: "length_mismatch"})

    assert.deepEqual(texts(sync), ["Milch!", "Brot"])
    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 5}, {insert: "!"}]))
  })
})

function moveChange(item, parent, after) {
  return {type: "move", item, parent, after}
}

describe("Verschieben", () => {
  test("ein eigenes Verschieben erscheint sofort samt allem darunter und geht hinaus; der eigene Cursor bleibt an derselben Textstelle", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot", children: [{id: "c", text: "Butter"}]}], {revision: 2})
    sync.select({target: "b", anchor: 1, head: 3})

    sync.move({item: "b", parent: "a", after: null})

    assert.deepEqual(ids(sync.view().items), [["a", [["b", ["c"]]]]])
    assert.deepEqual(sync.cursor(), {target: "b", anchor: 1, head: 3})
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 2,
      change: moveChange("b", "a", null),
    })
  })

  test("ein fehlerhaft aufgebautes Verschieben wirft und kommt nicht in die Warteschlange", () => {
    const sync = loaded([{id: "a", text: "Milch"}])

    assert.throws(() => sync.move({item: 1, parent: null, after: null}), TypeError)
    assert.equal(sync.nextSubmission(), null)
  })

  test("verschiebt ein anderer denselben Eintrag früher eingereiht, gilt danach die eigene, später eingereihte Verschiebung", () => {
    const sync = loaded([{id: "a", text: "eins"}, {id: "b", text: "zwei"}, {id: "c", text: "drei"}])
    sync.move({item: "c", parent: "a", after: null})
    const submission = sync.nextSubmission()

    sync.accepted({revision: 1, id: "other-1", change: moveChange("c", "b", null), sender: OTHER})
    assert.deepEqual(ids(sync.view().items), [["a", ["c"]], "b"])

    sync.accepted({revision: 2, id: submission.id, change: submission.change, sender: OWN})
    assert.deepEqual(ids(sync.view().items), [["a", ["c"]], "b"])
  })

  test("verschiebt ein anderer denselben Eintrag später eingereiht, gilt danach seine Verschiebung", () => {
    const sync = loaded([{id: "a", text: "eins"}, {id: "b", text: "zwei"}, {id: "c", text: "drei"}])
    sync.move({item: "c", parent: "a", after: null})
    const submission = sync.nextSubmission()

    sync.accepted({revision: 1, id: submission.id, change: submission.change, sender: OWN})
    sync.accepted({revision: 2, id: "other-1", change: moveChange("c", "b", null), sender: OTHER})

    assert.deepEqual(ids(sync.view().items), ["a", ["b", ["c"]]])
  })

  test("würde das eigene Verschieben nach einem fremden einen Kreis schließen, überspringt die Anzeige es und springt nach der Ablehnung zurück", () => {
    const sync = loaded([{id: "a", text: "eins"}, {id: "b", text: "zwei"}])
    sync.move({item: "a", parent: "b", after: null})
    const submission = sync.nextSubmission()
    assert.deepEqual(ids(sync.view().items), [["b", ["a"]]])

    sync.accepted({revision: 1, id: "other-1", change: moveChange("b", "a", null), sender: OTHER})
    assert.deepEqual(ids(sync.view().items), [["a", ["b"]]])

    sync.rejected({id: submission.id, reason: "cycle"})
    assert.deepEqual(ids(sync.view().items), [["a", ["b"]]])
    assert.equal(sync.nextSubmission(), null)
  })

  test("ein fremdes Verschieben des eigenen Eintrags oder eines darüber lässt den eigenen Cursor in seinem Eintrag", () => {
    const sync = loaded([{id: "a", text: "eins"}, {id: "b", text: "zwei", children: [{id: "c", text: "drei"}]}])
    sync.select({target: "c", anchor: 2, head: 2})

    sync.accepted({revision: 1, id: "other-1", change: moveChange("b", "a", null), sender: OTHER})
    sync.accepted({revision: 2, id: "other-2", change: moveChange("c", null, null), sender: OTHER})

    assert.deepEqual(ids(sync.view().items), ["c", ["a", ["b"]]])
    assert.deepEqual(sync.cursor(), {target: "c", anchor: 2, head: 2})
  })

  test("Tippen im Eintrag, solange sein Verschieben wartet, geht danach als eigene Änderung hinaus", () => {
    const sync = loaded([{id: "a", text: "eins"}, {id: "b", text: "zwei"}])
    sync.move({item: "b", parent: "a", after: null})
    sync.edit("b", [{retain: 4}, {insert: "!"}], {target: "b", anchor: 5, head: 5})

    assert.deepEqual(sync.view().items[0].children.map((child) => child.text), ["zwei!"])
    const first = sync.nextSubmission()
    sync.accepted({revision: 1, id: first.id, change: first.change, sender: OWN})
    assert.deepEqual(sync.nextSubmission().change, textChange("b", [{retain: 4}, {insert: "!"}]))
  })
})

function checkChange(item, value) {
  return {type: "check", item, value}
}

// Abgehakt je Eintrag in der Anzeige, als Baum wie `ids`.
function checks(items) {
  return items.map((item) =>
    item.children.length > 0 ? [item.checked, checks(item.children)] : item.checked,
  )
}

describe("Abhaken", () => {
  test("ein eigenes Abhaken erscheint sofort nur am Eintrag selbst und geht hinaus; der eigene Cursor bleibt, wo er war", () => {
    const sync = loaded([{id: "a", text: "Milch", children: [{id: "b", text: "Brot"}]}], {revision: 3})
    sync.select({target: "a", anchor: 1, head: 4})

    sync.check({item: "a", value: true})

    assert.deepEqual(checks(sync.view().items), [[true, [false]]])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 1, head: 4})
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 3,
      change: checkChange("a", true),
    })
  })

  test("ein fehlerhaft aufgebautes Abhaken wirft und kommt nicht in die Warteschlange", () => {
    const sync = loaded([{id: "a", text: "Milch"}])

    assert.throws(() => sync.check({item: "a", value: "ja"}), TypeError)
    assert.equal(sync.nextSubmission(), null)
  })

  test("hakt ein anderer denselben Eintrag früher eingereiht um, gilt danach der eigene, später eingereihte Wert", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    const submission = sync.nextSubmission()

    sync.accepted({revision: 1, id: "other-1", change: checkChange("a", false), sender: OTHER})
    assert.deepEqual(checks(sync.view().items), [true])

    sync.accepted({revision: 2, id: submission.id, change: submission.change, sender: OWN})
    assert.deepEqual(checks(sync.view().items), [true])
  })

  test("hakt ein anderer denselben Eintrag später eingereiht um, gilt danach sein Wert", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    const submission = sync.nextSubmission()

    sync.accepted({revision: 1, id: submission.id, change: submission.change, sender: OWN})
    sync.accepted({revision: 2, id: "other-1", change: checkChange("a", false), sender: OTHER})

    assert.deepEqual(checks(sync.view().items), [false])
  })

  test("ein fremdes Abhaken des eigenen Eintrags lässt den eigenen Cursor stehen", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select({target: "a", anchor: 2, head: 2})

    sync.accepted({revision: 1, id: "other-1", change: checkChange("a", true), sender: OTHER})

    assert.deepEqual(checks(sync.view().items), [true])
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 2, head: 2})
  })

  test("Tippen im Eintrag, solange sein Abhaken wartet, bleibt erhalten und geht danach hinaus", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.check({item: "a", value: true})
    sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})

    assert.deepEqual(sync.view().items.map(({text, checked}) => [text, checked]), [["Milch!", true]])
    const first = sync.nextSubmission()
    sync.accepted({revision: 1, id: first.id, change: first.change, sender: OWN})
    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 5}, {insert: "!"}]))
  })
})

describe("Ablehnung", () => {
  test("die Anzeige zeigt die abgelehnte Änderung nicht mehr, und die übrigen wartenden werden weiter eingereicht", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}], {revision: 5})

    sync.edit("a", [{retain: 5}, {insert: "!"}])
    const rejected = sync.nextSubmission()
    sync.edit("b", [{retain: 4}, {insert: "?"}])
    assert.deepEqual(texts(sync), ["Milch!", "Brot?"])

    sync.rejected({id: rejected.id, reason: "deleted_item"})

    assert.deepEqual(texts(sync), ["Milch", "Brot?"])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-2",
      process: PROCESS,
      revision: 5,
      change: textChange("b", [{retain: 4}, {insert: "?"}]),
    })
  })
  test("eine Ablehnung einer Einreichung, die ein voller Stand verworfen hat, lässt die neue Warteschlange unberührt", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    const discarded = sync.nextSubmission()

    sync.load({process: PROCESS, revision: 3, state: {title: "", items: [{id: "a", text: "Brot"}]}})
    sync.edit("a", [{retain: 4}, {insert: "?"}])

    sync.rejected({id: discarded.id, reason: "deleted_item"})

    assert.deepEqual(texts(sync), ["Brot?"])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-2",
      process: PROCESS,
      revision: 3,
      change: textChange("a", [{retain: 4}, {insert: "?"}]),
    })
  })
})

describe("Zusammenfassen", () => {
  test("zusammenhängendes Tippen, das noch nicht unterwegs ist, wird zu einer Änderung", () => {
    const sync = loaded([{id: "a", text: "Milch"}])

    sync.edit("a", [{retain: 5}, {insert: " "}])
    const first = sync.nextSubmission()
    sync.edit("a", [{retain: 6}, {insert: "u"}])
    sync.edit("a", [{retain: 7}, {insert: "n"}])
    sync.edit("a", [{retain: 8}, {insert: "x"}])
    sync.edit("a", [{retain: 8}, {delete: 1}, {insert: "d"}])

    assert.deepEqual(texts(sync), ["Milch und"])

    sync.accepted({revision: 1, id: first.id, change: first.change, sender: OWN})

    const second = sync.nextSubmission()
    assert.deepEqual(second.change, textChange("a", [{retain: 6}, {insert: "und"}]))

    sync.accepted({revision: 2, id: second.id, change: second.change, sender: OWN})
    assert.equal(sync.nextSubmission(), null)
  })

  test("eine Eingabe, die in der Anzeige nicht gilt, nimmt späteres Tippen nicht in ihre Ablehnung mit", () => {
    const sync = loaded([{id: "a", text: "ab"}])

    sync.edit("a", [{retain: 1}, {insert: "\n"}])
    sync.edit("a", [{retain: 2}, {insert: "c"}])

    assert.deepEqual(texts(sync), ["abc"])

    const invalid = sync.nextSubmission()
    assert.deepEqual(invalid.change, textChange("a", [{retain: 1}, {insert: "\n"}]))
    sync.rejected({id: invalid.id, reason: "line_break"})

    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 2}, {insert: "c"}]))
    assert.deepEqual(texts(sync), ["abc"])
  })

  test("eine ungültige Eingabe nach gültigem Tippen am selben Ziel nimmt das Tippen nicht in ihre Ablehnung mit", () => {
    const sync = loaded([{id: "a", text: "ab"}])

    sync.edit("a", [{retain: 2}, {insert: "c"}])
    sync.edit("a", [{retain: 3}, {insert: "\n"}])

    assert.deepEqual(texts(sync), ["abc"])

    const valid = sync.nextSubmission()
    assert.deepEqual(valid.change, textChange("a", [{retain: 2}, {insert: "c"}]))
    sync.accepted({revision: 1, id: valid.id, change: valid.change, sender: OWN})

    const invalid = sync.nextSubmission()
    assert.deepEqual(invalid.change, textChange("a", [{retain: 3}, {insert: "\n"}]))
    sync.rejected({id: invalid.id, reason: "line_break"})

    assert.deepEqual(texts(sync), ["abc"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("Tippen an einem anderen Ziel beginnt eine neue Änderung", () => {
    const sync = loaded([{id: "a", text: ""}], {title: "Liste"})

    sync.edit("a", [{insert: "x"}])
    sync.edit("title", [{retain: 5}, {insert: "!"}])
    sync.edit("title", [{retain: 6}, {insert: "!"}])

    const first = sync.nextSubmission()
    assert.deepEqual(first.change, textChange("a", [{insert: "x"}]))
    sync.accepted({revision: 1, id: first.id, change: first.change, sender: OWN})

    assert.deepEqual(sync.nextSubmission().change, textChange("title", [{retain: 5}, {insert: "!!"}]))
  })
})

describe("eigener Cursor", () => {
  const at = (target, position) => ({target, anchor: position, head: position})

  test("steht nach einer eigenen Änderung dort, wo die Eingabe ihn hinsetzt", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 5))

    sync.edit("a", [{retain: 5}, {insert: "!"}], at("a", 6))

    assert.deepEqual(sync.cursor(), at("a", 6))
  })

  test("rutscht mit, wenn eine fremde Änderung davor Text einfügt oder löscht", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select({target: "a", anchor: 3, head: 5})

    sync.accepted({revision: 1, id: "o1", change: textChange("a", [{insert: "Kuh"}]), sender: OTHER})
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 6, head: 8})

    sync.accepted({revision: 2, id: "o2", change: textChange("a", [{delete: 4}]), sender: OTHER})
    assert.deepEqual(sync.cursor(), {target: "a", anchor: 2, head: 4})
  })

  test("eine fremde Einfügung genau an seiner Stelle schiebt ihn dahinter", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 2))

    sync.accepted({revision: 1, id: "o1", change: textChange("a", [{retain: 2}, {insert: "xy"}]), sender: OTHER})

    assert.deepEqual(sync.cursor(), at("a", 4))
  })

  test("bleibt bei fremden Änderungen an anderen Zielen stehen", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])
    sync.select(at("a", 2))

    sync.accepted({revision: 1, id: "o1", change: textChange("b", [{insert: "xy"}]), sender: OTHER})

    assert.deepEqual(sync.cursor(), at("a", 2))
  })

  test("wird an der fremden Änderung in der Fassung nach den wartenden umgerechnet", () => {
    const sync = loaded([{id: "a", text: "abc"}])
    sync.edit("a", [{retain: 1}, {insert: "X"}], at("a", 2))

    sync.accepted({revision: 1, id: "o1", change: textChange("a", [{retain: 1}, {insert: "Z"}]), sender: OTHER})

    assert.deepEqual(texts(sync), ["aZXbc"])
    assert.deepEqual(sync.cursor(), at("a", 3))
  })

  test("rutscht bei einer eigenen Änderung ohne mitgegebenen Cursor mit", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 5))

    sync.edit("a", [{retain: 2}, {insert: "xy"}])

    assert.deepEqual(sync.cursor(), at("a", 7))
  })

  test("ist leer, wenn ein voller Stand sein Ziel nicht mehr enthält oder als gelöscht führt", () => {
    const sync = loaded([{id: "a", text: "Milch"}, {id: "b", text: "Brot"}])

    sync.select(at("a", 2))
    sync.load({process: PROCESS, revision: 1, state: {title: "", items: [{id: "b", text: "Brot"}]}})
    assert.equal(sync.cursor(), null)

    sync.select(at("b", 2))
    sync.load({process: PROCESS, revision: 2, state: {title: "", items: [{id: "b", text: "Brot", deleted: true}]}})
    assert.equal(sync.cursor(), null)
  })

  test("bleibt nach einer Ablehnung im Text, der danach noch angezeigt wird", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "!!!"}], at("a", 8))

    sync.rejected({id: sync.nextSubmission().id, reason: "deleted_item"})

    assert.deepEqual(sync.cursor(), at("a", 5))
  })
})

describe("voller Stand", () => {
  test("wird übernommen und verwirft die Warteschlange", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "!"}])
    sync.nextSubmission()
    sync.edit("a", [{retain: 6}, {insert: "?"}])

    sync.load({process: "p2", revision: 12, state: {title: "Neu", items: [{id: "a", text: "Brot"}]}})

    assert.deepEqual(sync.view().title, "Neu")
    assert.deepEqual(texts(sync), ["Brot"])
    assert.equal(sync.nextSubmission(), null)

    sync.edit("a", [{retain: 4}, {insert: "!"}])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-3",
      process: "p2",
      revision: 12,
      change: textChange("a", [{retain: 4}, {insert: "!"}]),
    })
  })
})

describe("Strom", () => {
  test("angenommene Änderungen gelten nur strikt in der Reihenfolge der Revisionen", () => {
    const sync = loaded([{id: "a", text: "Milch"}], {revision: 4})

    assert.throws(() =>
      sync.accepted({revision: 6, id: "o1", change: textChange("a", [{insert: "x"}]), sender: OTHER}),
    )
    assert.throws(() =>
      sync.accepted({revision: 4, id: "o1", change: textChange("a", [{insert: "x"}]), sender: OTHER}),
    )
    assert.deepEqual(texts(sync), ["Milch"])
  })

  test("eine angenommene Änderung, die auf dem bestätigten Stand nicht gilt, wirft und lässt den Stand unverändert", () => {
    const sync = loaded([{id: "a", text: "Milch"}], {revision: 4})

    assert.throws(
      () => sync.accepted({revision: 5, id: "o1", change: textChange("a", [{delete: 9}]), sender: OTHER}),
      /Angenommene Änderung gilt nicht/,
    )
    assert.deepEqual(texts(sync), ["Milch"])

    sync.accepted({revision: 5, id: "o2", change: textChange("a", [{insert: "x"}]), sender: OTHER})
    assert.deepEqual(texts(sync), ["xMilch"])
  })
})

describe("eigenen Cursor melden", () => {
  const at = (target, position) => ({target, anchor: position, head: position})

  test("meldet die eigene Auswahl mit Prozess-Kennung und Revision, wenn nichts wartet", () => {
    const sync = loaded([{id: "a", text: "Milch"}], {revision: 4})

    sync.select({target: "a", anchor: 1, head: 3})

    assert.deepEqual(sync.nextCursorReport(), {
      process: PROCESS,
      revision: 4,
      cursor: {target: "a", anchor: 1, head: 3},
    })
    assert.equal(sync.nextCursorReport(), null)
  })

  test("meldet einen leeren Cursor, wenn die Auswahl kein Ziel mehr hat", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 2))
    sync.nextCursorReport()

    sync.select(null)

    assert.deepEqual(sync.nextCursorReport(), {process: PROCESS, revision: 0, cursor: null})
  })

  test("meldet eine unveränderte Auswahl nicht noch einmal", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 2))
    sync.nextCursorReport()

    sync.select(at("a", 2))

    assert.equal(sync.nextCursorReport(), null)
  })

  test("meldet nichts, solange eine eigene Änderung auf Antwort wartet, und danach nur die jüngste Auswahl", () => {
    const sync = loaded([{id: "a", text: "Milch"}], {revision: 2})
    sync.edit("a", [{retain: 5}, {insert: "!"}], at("a", 6))
    const submission = sync.nextSubmission()

    sync.select(at("a", 1))
    assert.equal(sync.nextCursorReport(), null)
    sync.select({target: "a", anchor: 0, head: 6})
    assert.equal(sync.nextCursorReport(), null)

    sync.accepted({revision: 3, id: submission.id, change: submission.change, sender: OWN})

    assert.deepEqual(sync.nextCursorReport(), {
      process: PROCESS,
      revision: 3,
      cursor: {target: "a", anchor: 0, head: 6},
    })
    assert.equal(sync.nextCursorReport(), null)
  })

  test("meldet den Cursor nach eigenem Tippen, sobald die Änderung angenommen ist", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 5))
    sync.nextCursorReport()

    sync.edit("a", [{retain: 5}, {insert: "!"}], at("a", 6))
    assert.equal(sync.nextCursorReport(), null)
    const submission = sync.nextSubmission()
    sync.accepted({revision: 1, id: submission.id, change: submission.change, sender: OWN})

    assert.deepEqual(sync.nextCursorReport(), {process: PROCESS, revision: 1, cursor: at("a", 6)})
  })

  test("meldet nach einer Ablehnung den Cursor im Text, der danach angezeigt wird", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.edit("a", [{retain: 5}, {insert: "!!!"}], at("a", 8))

    sync.rejected({id: sync.nextSubmission().id, reason: "deleted_item"})

    assert.deepEqual(sync.nextCursorReport(), {process: PROCESS, revision: 0, cursor: at("a", 5)})
  })

  test("meldet den Cursor nach einem vollen Stand erneut, weil die Verbindung neu ist", () => {
    const sync = loaded([{id: "a", text: "Milch"}])
    sync.select(at("a", 2))
    sync.nextCursorReport()

    sync.load({process: "p2", revision: 9, state: {title: "", items: [{id: "a", text: "Milch"}]}})

    assert.deepEqual(sync.nextCursorReport(), {process: "p2", revision: 9, cursor: at("a", 2)})
  })
})

describe("fremde Cursor", () => {
  const ALICE = {id: "e-alice", name: "Alice", color: "#dc2626"}
  const BOB = {id: "e-bob", name: "Bob", color: "#2563eb"}

  function joined(items, {revision = 0, cursors = {}} = {}) {
    const sync = new Sync({newId: sequentialIds()})
    sync.load({
      process: PROCESS,
      revision,
      connection: "c-own",
      connections: [
        {id: "c-own", editor: OWN.editor, cursor: null},
        {id: "c-alice", editor: ALICE, cursor: cursors["c-alice"] ?? null},
        {id: "c-bob", editor: BOB, cursor: cursors["c-bob"] ?? null},
      ],
      state: {title: "", items, cursors},
    })
    return sync
  }

  test("nennt die Cursor der anderen Verbindungen aus dem Beitreten, samt Bearbeiter, ohne den eigenen", () => {
    const sync = joined([{id: "a", text: "Milch"}], {
      cursors: {"c-alice": {target: "a", anchor: 1, head: 3}, "c-own": {target: "a", anchor: 0, head: 0}},
    })

    assert.deepEqual(sync.others(), [
      {connection: "c-alice", editor: ALICE, cursor: {target: "a", anchor: 1, head: 3}},
    ])
  })

  test("übernimmt gemeldete Cursor aus dem Strom und leert sie mit einem leeren", () => {
    const sync = joined([{id: "a", text: "Milch"}])

    sync.cursorMoved({connection: "c-bob", cursor: {target: "title", anchor: 0, head: 0}, revision: 0})
    assert.deepEqual(sync.others(), [
      {connection: "c-bob", editor: BOB, cursor: {target: "title", anchor: 0, head: 0}},
    ])

    sync.cursorMoved({connection: "c-bob", cursor: null, revision: 0})
    assert.deepEqual(sync.others(), [])
  })

  test("rechnet fremde Cursor bei fremden Änderungen mit um", () => {
    const sync = joined([{id: "a", text: "Milch"}], {cursors: {"c-alice": {target: "a", anchor: 2, head: 2}}})

    sync.accepted({revision: 1, id: "o1", change: textChange("a", [{insert: "Kuh"}]), sender: OTHER})

    assert.deepEqual(sync.others()[0].cursor, {target: "a", anchor: 5, head: 5})
  })

  test("ein fremder Cursor bleibt an seinem Text, wenn man selbst davor tippt, auch solange die Änderung wartet", () => {
    const sync = joined([{id: "a", text: "Milch"}], {cursors: {"c-alice": {target: "a", anchor: 2, head: 2}}})

    sync.edit("a", [{insert: "Kuh"}], {target: "a", anchor: 3, head: 3})
    assert.deepEqual(sync.others()[0].cursor, {target: "a", anchor: 5, head: 5})

    const submission = sync.nextSubmission()
    sync.accepted({revision: 1, id: submission.id, change: submission.change, sender: OWN})
    assert.deepEqual(sync.others()[0].cursor, {target: "a", anchor: 5, head: 5})
  })

  test("ein Cursor, der vor dem geladenen Stand gemessen wurde, gilt nicht; der Stand enthält ihn schon nachgezogen", () => {
    const sync = joined([{id: "a", text: "KuhMilch"}], {
      revision: 3,
      cursors: {"c-alice": {target: "a", anchor: 5, head: 5}},
    })

    sync.cursorMoved({connection: "c-alice", cursor: {target: "a", anchor: 2, head: 2}, revision: 2})

    assert.deepEqual(sync.others()[0].cursor, {target: "a", anchor: 5, head: 5})
  })

  test("eine Verbindung, die kommt, erscheint mit ihrem Cursor; eine, die geht, verschwindet samt Cursor", () => {
    const sync = joined([{id: "a", text: "Milch"}], {cursors: {"c-alice": {target: "a", anchor: 2, head: 2}}})
    const CAROL = {id: "e-carol", name: "Carol", color: "#16a34a"}

    sync.joined({connection: {id: "c-carol", editor: CAROL, cursor: null}})
    sync.cursorMoved({connection: "c-carol", cursor: {target: "a", anchor: 0, head: 5}, revision: 0})
    sync.left({id: "c-alice"})

    assert.deepEqual(sync.others(), [
      {connection: "c-carol", editor: CAROL, cursor: {target: "a", anchor: 0, head: 5}},
    ])
  })

  test("ein zweites Fenster desselben Bearbeiters hat seinen eigenen Cursor", () => {
    const sync = joined([{id: "a", text: "Milch"}], {cursors: {"c-alice": {target: "a", anchor: 2, head: 2}}})

    sync.joined({connection: {id: "c-alice-2", editor: ALICE, cursor: null}})
    sync.cursorMoved({connection: "c-alice-2", cursor: {target: "title", anchor: 0, head: 0}, revision: 0})

    assert.deepEqual(
      sync.others().map(({connection, cursor}) => [connection, cursor.target]),
      [
        ["c-alice", "a"],
        ["c-alice-2", "title"],
      ],
    )
  })
})

describe("Löschen und Wiederherstellen", () => {
  const TREE = [
    {id: "x", text: "Milch"},
    {id: "a", text: "Brot", children: [{id: "b", text: "Vollkorn"}]},
    {id: "c", text: ""},
  ]

  test("eigenes Löschen nimmt den Eintrag aus der Anzeige und setzt den Cursor ans Ende des sichtbaren Eintrags darüber", () => {
    const sync = loaded(TREE, {revision: 2})
    sync.select({target: "c", anchor: 0, head: 0})

    sync.delete({item: "c"})

    assert.deepEqual(visibleIds(sync.view().items), ["x", "a", "b"])
    assert.deepEqual(sync.cursor(), {target: "b", anchor: 8, head: 8})
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 2,
      change: {type: "delete", item: "c", replacement: uuid(1)},
    })
  })

  test("gibt es keinen Eintrag darüber, steht der Cursor nach dem Löschen am Anfang des ersten Eintrags", () => {
    const sync = loaded(TREE)
    sync.select({target: "x", anchor: 2, head: 5})

    sync.delete({item: "x"})

    assert.deepEqual(sync.cursor(), {target: "a", anchor: 0, head: 0})
  })

  test("das Löschen eines Eintrags mit Unter-Einträgen nimmt den ganzen Zweig aus der Anzeige", () => {
    const sync = loaded(TREE)
    sync.select({target: "a", anchor: 1, head: 1})

    sync.delete({item: "a"})

    assert.deepEqual(visibleIds(sync.view().items), ["x", "c"])
    assert.deepEqual(sync.cursor(), {target: "x", anchor: 5, head: 5})
  })

  test("wird der letzte sichtbare Eintrag gelöscht, steht der Cursor im Ersatz-Eintrag", () => {
    const sync = loaded([{id: "a", text: "Brot", children: [{id: "b", text: "Vollkorn"}]}])
    sync.select({target: "b", anchor: 0, head: 0})

    sync.delete({item: "a"})

    assert.deepEqual(visibleIds(sync.view().items), [uuid(1)])
    assert.deepEqual(sync.cursor(), {target: uuid(1), anchor: 0, head: 0})
  })

  test("löscht jemand anderes den Zweig mit dem eigenen Cursor, steht dieser am Ende des sichtbaren Eintrags darüber und wird gemeldet", () => {
    const sync = loaded(TREE, {revision: 4})
    sync.select({target: "b", anchor: 3, head: 3})
    sync.nextCursorReport()

    sync.accepted({revision: 5, id: "o1", change: {type: "delete", item: "a", replacement: uuid(9)}, sender: OTHER})

    assert.deepEqual(visibleIds(sync.view().items), ["x", "c"])
    assert.deepEqual(sync.cursor(), {target: "x", anchor: 5, head: 5})
    assert.deepEqual(sync.nextCursorReport(), {process: PROCESS, revision: 5, cursor: {target: "x", anchor: 5, head: 5}})
  })

  test("löscht jemand anderes den ersten Eintrag mit dem eigenen Cursor, steht dieser am Anfang des nun ersten Eintrags", () => {
    const sync = loaded(TREE)
    sync.select({target: "x", anchor: 3, head: 3})

    sync.accepted({revision: 1, id: "o1", change: {type: "delete", item: "x", replacement: uuid(9)}, sender: OTHER})

    assert.deepEqual(sync.cursor(), {target: "a", anchor: 0, head: 0})
  })

  test("löscht jemand anderes einen anderen Zweig, bleibt der eigene Cursor stehen", () => {
    const sync = loaded(TREE)
    sync.select({target: "x", anchor: 3, head: 3})

    sync.accepted({revision: 1, id: "o1", change: {type: "delete", item: "a", replacement: uuid(9)}, sender: OTHER})

    assert.deepEqual(sync.cursor(), {target: "x", anchor: 3, head: 3})
  })

  test("löscht jemand anderes den Zweig, in dem man gerade tippt, wandert der Cursor nach oben und das Tippen springt zurück", () => {
    const sync = loaded(TREE)
    sync.edit("b", [{retain: 8}, {insert: "!"}], {target: "b", anchor: 9, head: 9})
    sync.nextSubmission()

    sync.accepted({revision: 1, id: "o1", change: {type: "delete", item: "a", replacement: uuid(9)}, sender: OTHER})
    assert.deepEqual(sync.cursor(), {target: "x", anchor: 5, head: 5})

    sync.rejected({id: "own-1"})
    assert.deepEqual(visibleIds(sync.view().items), ["x", "c"])
    assert.deepEqual(sync.cursor(), {target: "x", anchor: 5, head: 5})
  })

  test("wird eigenes Tippen abgelehnt, weil jemand den Eintrag gelöscht hat, gilt späteres Tippen nach dem Wiederherstellen ohne das abgelehnte", () => {
    const sync = loaded([
      {id: "x", text: "Milch"},
      {id: "a", text: "Brot"},
    ])
    sync.edit("a", [{retain: 4}, {insert: "!"}], {target: "a", anchor: 5, head: 5})
    const first = sync.nextSubmission()
    sync.edit("a", [{retain: 5}, {insert: "?"}], {target: "a", anchor: 6, head: 6})

    sync.accepted({revision: 1, id: "o1", change: {type: "delete", item: "a", replacement: uuid(9)}, sender: OTHER})
    sync.rejected({id: first.id})
    sync.accepted({revision: 2, id: "o2", change: {type: "restore", item: "a"}, sender: OTHER})

    assert.deepEqual(texts(sync), ["Milch", "Brot?"])
    assert.deepEqual(sync.nextSubmission().change, textChange("a", [{retain: 4}, {insert: "?"}]))
  })

  test("stellt man einen fremd gelöschten Eintrag selbst wieder her, gilt Tippen darin nach der Ablehnung früheren Tippens an der richtigen Stelle", () => {
    const sync = loaded([
      {id: "x", text: "Milch"},
      {id: "a", text: "Brot"},
    ])
    sync.edit("a", [{insert: "Neu "}], {target: "a", anchor: 4, head: 4})
    const first = sync.nextSubmission()

    sync.accepted({revision: 1, id: "o1", change: {type: "delete", item: "a", replacement: uuid(9)}, sender: OTHER})
    sync.restore({item: "a"})
    const end = texts(sync)[1].length
    sync.edit("a", [{retain: end}, {insert: "?"}], {target: "a", anchor: end + 1, head: end + 1})
    sync.rejected({id: first.id})

    assert.deepEqual(texts(sync), ["Milch", "Brot?"])
  })

  test("Wiederherstellen bringt den Eintrag samt allem darunter zurück und lässt den Cursor stehen", () => {
    const sync = loaded([
      {id: "x", text: "Milch"},
      {id: "a", text: "Brot", deleted: true, children: [{id: "b", text: "Vollkorn"}]},
    ])
    sync.select({target: "x", anchor: 1, head: 1})

    sync.restore({item: "a"})

    assert.deepEqual(visibleIds(sync.view().items), ["x", "a", "b"])
    assert.deepEqual(sync.cursor(), {target: "x", anchor: 1, head: 1})
    assert.deepEqual(sync.nextSubmission().change, {type: "restore", item: "a"})
  })

  test("Cursor anderer Verbindungen im gelöschten Zweig verschwinden, die übrigen bleiben", () => {
    const sync = new Sync({newId: sequentialIds(), newItemId: sequentialItemIds()})
    const ALICE = {id: "e-alice", name: "Alice", color: "#dc2626"}
    const BOB = {id: "e-bob", name: "Bob", color: "#2563eb"}
    const cursors = {"c-alice": {target: "b", anchor: 1, head: 1}, "c-bob": {target: "x", anchor: 0, head: 0}}

    sync.load({
      process: PROCESS,
      revision: 0,
      connection: "c-own",
      connections: [
        {id: "c-alice", editor: ALICE, cursor: cursors["c-alice"]},
        {id: "c-bob", editor: BOB, cursor: cursors["c-bob"]},
      ],
      state: {title: "", items: TREE, cursors},
    })

    sync.select({target: "a", anchor: 0, head: 0})
    sync.delete({item: "a"})

    assert.deepEqual(sync.others(), [{connection: "c-bob", editor: BOB, cursor: {target: "x", anchor: 0, head: 0}}])
  })
})

describe("Lösch-Hinweis", () => {
  const ALICE = {id: "e-alice", name: "Alice", color: "#dc2626"}
  const TREE = [
    {id: "x", text: "Milch"},
    {id: "a", text: "Brot", children: [{id: "b", text: "Vollkorn"}]},
    {id: "c", text: "Käse"},
  ]

  function joined(items = TREE) {
    const sync = new Sync({newId: sequentialIds(), newItemId: sequentialItemIds()})
    sync.load({
      process: PROCESS,
      revision: 0,
      connection: OWN.connection,
      connections: [
        {id: OWN.connection, editor: OWN.editor, cursor: null},
        {id: "c-alice", editor: ALICE, cursor: null},
      ],
      state: {title: "", items},
    })
    return sync
  }

  function deletedBy(sender, item, revision = 1) {
    return {revision, id: `o${revision}`, change: {type: "delete", item, replacement: uuid(90 + revision)}, sender}
  }

  const BY_ALICE = {connection: "c-alice", editor: ALICE}

  test("löscht jemand anderes den Eintrag mit dem eigenen Cursor, entsteht ein Hinweis mit seinem Namen und dem Text des Eintrags", () => {
    const sync = joined()
    sync.select({target: "a", anchor: 2, head: 2})

    sync.accepted(deletedBy(BY_ALICE, "a"))

    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot"}])
  })

  test("zeigt die Anzeige den gelöschten Eintrag dank eines wartenden eigenen Wiederherstellens weiter, bleibt der Cursor stehen, und es entsteht kein Hinweis, auch wenn er erst jetzt darunter steht", () => {
    const sync = joined()
    // B unter A heraus hinter A verschieben, dann A löschen und wiederherstellen.
    sync.move({item: "b", parent: null, after: "a"})
    sync.delete({item: "a"})
    sync.restore({item: "a"})
    sync.select({target: "b", anchor: 2, head: 2})
    sync.nextSubmission()

    // Mit A gelöscht scheitert das Verschieben, und B bleibt unter A.
    sync.accepted(deletedBy(BY_ALICE, "a"))

    assert.deepEqual(visibleIds(sync.view().items), ["x", "a", "b", "c"])
    assert.equal(sync.view().items[1].children[0].id, "b")
    assert.deepEqual(sync.cursor(), {target: "b", anchor: 2, head: 2})
    assert.deepEqual(sync.notices(), [])
  })

  test("steht der eigene Cursor in einem Eintrag darunter, nennt der Hinweis den gelöschten Eintrag", () => {
    const sync = joined()
    sync.select({target: "b", anchor: 0, head: 0})

    sync.accepted(deletedBy(BY_ALICE, "a"))

    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot"}])
  })

  test("steht der eigene Cursor außerhalb des gelöschten Zweigs oder gibt es keinen, entsteht kein Hinweis", () => {
    const outside = joined()
    outside.select({target: "x", anchor: 0, head: 0})
    outside.accepted(deletedBy(BY_ALICE, "a"))
    assert.deepEqual(outside.notices(), [])

    const without = joined()
    without.accepted(deletedBy(BY_ALICE, "a"))
    assert.deepEqual(without.notices(), [])
  })

  test("löscht jemand anderes einen Eintrag, während das eigene Teilen ohne Unter-Einträge wartet, rückt der Cursor aus dem neuen Eintrag nach oben, und es entsteht ein Hinweis", () => {
    const sync = joined()
    sync.select({target: "c", anchor: 2, head: 2})
    sync.split({item: "c", position: 2})

    sync.accepted(deletedBy(BY_ALICE, "c"))

    assert.deepEqual(sync.cursor(), {target: "b", anchor: 8, head: 8})
    assert.deepEqual(sync.notices(), [{item: "c", name: "Alice", text: "Kä"}])
  })

  test("der Löschende selbst bekommt keinen Hinweis, auch nicht in einem zweiten Fenster", () => {
    const own = joined()
    own.select({target: "a", anchor: 0, head: 0})
    own.delete({item: "a"})
    const submission = own.nextSubmission()
    own.accepted({revision: 1, id: submission.id, change: submission.change, sender: OWN})
    assert.deepEqual(own.notices(), [])

    const secondWindow = joined()
    secondWindow.select({target: "a", anchor: 0, head: 0})
    secondWindow.accepted(deletedBy({connection: "c-own-2", editor: OWN.editor}, "a"))
    assert.deepEqual(secondWindow.notices(), [])
  })

  test("der Hinweis zeigt den Text, den die Anzeige vor dem Löschen zeigte, samt eigenem wartendem Tippen", () => {
    const sync = joined()
    sync.edit("a", [{retain: 4}, {insert: "!"}], {target: "a", anchor: 5, head: 5})

    sync.accepted(deletedBy(BY_ALICE, "a"))

    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot!"}])
  })

  test("mehrere Hinweise stehen nebeneinander; Schließen nimmt nur den genannten weg und reicht nichts ein", () => {
    const sync = joined()
    sync.select({target: "b", anchor: 0, head: 0})
    sync.accepted(deletedBy(BY_ALICE, "a", 1))
    sync.select({target: "c", anchor: 0, head: 0})
    sync.accepted(deletedBy(BY_ALICE, "c", 2))

    assert.deepEqual(sync.notices(), [
      {item: "a", name: "Alice", text: "Brot"},
      {item: "c", name: "Alice", text: "Käse"},
    ])

    sync.dismiss({item: "a"})

    assert.deepEqual(sync.notices(), [{item: "c", name: "Alice", text: "Käse"}])
    assert.deepEqual(visibleIds(sync.view().items), ["x"])
    assert.equal(sync.nextSubmission(), null)
  })

  test("Wiederherstellen schließt den Hinweis und reiht das Wiederherstellen als eigene Änderung ein", () => {
    const sync = joined()
    sync.select({target: "b", anchor: 0, head: 0})
    sync.accepted(deletedBy(BY_ALICE, "a"))

    sync.restore({item: "a"})

    assert.deepEqual(sync.notices(), [])
    assert.deepEqual(visibleIds(sync.view().items), ["x", "a", "b", "c"])
    assert.deepEqual(sync.nextSubmission(), {
      id: "own-1",
      process: PROCESS,
      revision: 1,
      change: {type: "restore", item: "a"},
    })
  })

  test("lehnt der Server das Wiederherstellen ab, springt die Anzeige zurück, und der Hinweis bleibt geschlossen", () => {
    const sync = joined()
    sync.select({target: "a", anchor: 0, head: 0})
    sync.accepted(deletedBy(BY_ALICE, "a"))
    sync.restore({item: "a"})
    const submission = sync.nextSubmission()

    sync.rejected({id: submission.id})

    assert.deepEqual(visibleIds(sync.view().items), ["x", "c"])
    assert.deepEqual(sync.notices(), [])
  })

  test("die Hinweise bleiben, bis man sie schließt, auch über weitere Änderungen und einen vollen Stand hinweg", () => {
    const sync = joined()
    sync.select({target: "a", anchor: 0, head: 0})
    sync.accepted(deletedBy(BY_ALICE, "a"))

    sync.accepted({revision: 2, id: "o2", change: textChange("x", [{insert: "H"}]), sender: BY_ALICE})
    sync.load({process: PROCESS, revision: 2, connection: OWN.connection, state: {title: "", items: TREE}})

    assert.deepEqual(sync.notices(), [{item: "a", name: "Alice", text: "Brot"}])
  })

  test("wird derselbe Eintrag erneut gelöscht, ersetzt der neue Hinweis den alten", () => {
    const BOB = {connection: "c-bob", editor: {id: "e-bob", name: "Bob", color: "#2563eb"}}
    const sync = joined()
    sync.select({target: "a", anchor: 0, head: 0})
    sync.accepted(deletedBy(BY_ALICE, "a", 1))
    sync.accepted({revision: 2, id: "o2", change: {type: "restore", item: "a"}, sender: BY_ALICE})
    sync.select({target: "a", anchor: 0, head: 0})

    sync.accepted(deletedBy(BOB, "a", 3))

    assert.deepEqual(sync.notices(), [{item: "a", name: "Bob", text: "Brot"}])
  })
})
