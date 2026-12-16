// Was Enter, ↑ und ↓ tun: angezeigter Stand und eigener Cursor hinein,
// die Aktion für das Sync-Modul oder das Ziel des Wechsels heraus.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {enterAction, neighborTarget} from "../../js/outline/keys.mjs"

function item(id, text, children = [], deleted = false) {
  return {id, text, checked: false, deleted, children}
}

function view(items, title = "Liste") {
  return {title, items, cursors: {}}
}

function at(target, position) {
  return {target, anchor: position, head: position}
}

const flat = view([item("a", "Milch"), item("b", "Brot")])

describe("enterAction", () => {
  test("am Textende legt sie einen Eintrag direkt darunter auf derselben Ebene an, mit dem Cursor darin", () => {
    assert.deepEqual(enterAction(flat, at("a", 5)), {create: {parent: null, after: "a", focus: true}})
  })

  test("am Textende eines Unter-Eintrags bleibt der neue unter demselben Elternteil", () => {
    const nested = view([item("a", "oben", [item("b", "unten")])])

    assert.deepEqual(enterAction(nested, at("b", 5)), {create: {parent: "a", after: "b", focus: true}})
  })

  test("am Textende eines Eintrags mit Unter-Einträgen wird der neue ihr erster", () => {
    const nested = view([item("a", "oben", [item("b", "unten")])])

    assert.deepEqual(enterAction(nested, at("a", 4)), {create: {parent: "a", after: null, focus: true}})
  })

  test("hat ein Eintrag nur gelöschte Unter-Einträge, kommt der neue darunter auf dieselbe Ebene", () => {
    const nested = view([item("a", "oben", [item("x", "weg", [], true)])])

    assert.deepEqual(enterAction(nested, at("a", 4)), {create: {parent: null, after: "a", focus: true}})
  })

  test("in einem leeren Eintrag gilt der Cursor als am Textende", () => {
    const empty = view([item("a", "")])

    assert.deepEqual(enterAction(empty, at("a", 0)), {create: {parent: null, after: "a", focus: true}})
  })

  test("am Textanfang eines Eintrags mit Text legt sie einen leeren Eintrag darüber an; der Cursor bleibt", () => {
    assert.deepEqual(enterAction(flat, at("b", 0)), {create: {parent: null, after: "a", focus: false}})
  })

  test("am Textanfang des ersten Eintrags unter seinem Elternteil wird der neue erster", () => {
    const nested = view([item("a", "oben", [item("b", "unten")])])

    assert.deepEqual(enterAction(flat, at("a", 0)), {create: {parent: null, after: null, focus: false}})
    assert.deepEqual(enterAction(nested, at("b", 0)), {create: {parent: "a", after: null, focus: false}})
  })

  test("am Textanfang zählt nur ein sichtbarer Eintrag davor als Vorgänger", () => {
    const withDeleted = view([item("a", "Milch"), item("x", "weg", [], true), item("b", "Brot")])
    const firstVisible = view([item("x", "weg", [], true), item("b", "Brot")])

    assert.deepEqual(enterAction(withDeleted, at("b", 0)), {create: {parent: null, after: "a", focus: false}})
    assert.deepEqual(enterAction(firstVisible, at("b", 0)), {create: {parent: null, after: null, focus: false}})
  })

  test("im Titel springt der Cursor an den Anfang des ersten sichtbaren Eintrags, ohne Änderung", () => {
    const withDeleted = view([item("x", "weg", [], true), item("b", "Brot")])

    assert.deepEqual(enterAction(flat, at("title", 3)), {focus: at("a", 0)})
    assert.deepEqual(enterAction(withDeleted, at("title", 0)), {focus: at("b", 0)})
  })

  test("auch mit einer Auswahl im Titel springt der Cursor an den Anfang des ersten Eintrags", () => {
    assert.deepEqual(enterAction(flat, {target: "title", anchor: 0, head: 5}), {focus: at("a", 0)})
  })

  test("mitten im Text geschieht nichts", () => {
    assert.equal(enterAction(flat, at("a", 2)), null)
  })

  test("mit einer Auswahl in einem Eintrag geschieht nichts", () => {
    assert.equal(enterAction(flat, {target: "a", anchor: 0, head: 5}), null)
  })

  test("ohne Cursor geschieht nichts", () => {
    assert.equal(enterAction(flat, null), null)
  })

  test("zählt Positionen in UTF-16-Einheiten", () => {
    const emoji = view([item("a", "Brot 🍞")])

    assert.deepEqual(enterAction(emoji, at("a", 7)), {create: {parent: null, after: "a", focus: true}})
    assert.equal(enterAction(emoji, at("a", 6)), null)
  })
})

describe("neighborTarget", () => {
  const tree = view([
    item("a", "eins", [item("b", "zwei", [item("c", "drei")]), item("x", "weg", [item("y", "darunter")], true)]),
    item("d", "vier"),
  ])

  test("↓ geht in den sichtbaren Eintrag darunter, auch hinein in Unter-Einträge und wieder hinaus", () => {
    assert.equal(neighborTarget(tree, "a", 1), "b")
    assert.equal(neighborTarget(tree, "b", 1), "c")
    assert.equal(neighborTarget(tree, "c", 1), "d")
  })

  test("↑ geht in den sichtbaren Eintrag darüber, auch in den letzten Unter-Eintrag des Vorgängers", () => {
    assert.equal(neighborTarget(tree, "d", -1), "c")
    assert.equal(neighborTarget(tree, "c", -1), "b")
  })

  test("vom ersten Eintrag geht ↑ in den Titel, vom Titel ↓ in den ersten Eintrag", () => {
    assert.equal(neighborTarget(tree, "a", -1), "title")
    assert.equal(neighborTarget(tree, "title", 1), "a")
  })

  test("über dem Titel und unter dem letzten Eintrag gibt es kein Ziel", () => {
    assert.equal(neighborTarget(tree, "title", -1), null)
    assert.equal(neighborTarget(tree, "d", 1), null)
  })

  test("ein unbekanntes Ziel hat keine Nachbarn", () => {
    assert.equal(neighborTarget(tree, "y", 1), null)
  })
})
