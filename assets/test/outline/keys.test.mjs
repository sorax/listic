// Was Enter, ↑, ↓, Tab, Shift+Tab, Alt+↑, Alt+↓, Strg/Cmd+Enter, Backspace und
// Strg/Cmd+Shift+Backspace tun:
// angezeigter Stand
// und eigener Cursor hinein, die Aktion für das Sync-Modul oder das Ziel des
// Wechsels heraus.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {
  checkAction,
  deleteAction,
  enterAction,
  historyAction,
  historyInputAction,
  mergeAction,
  moveAction,
  neighborTarget,
} from "../../js/outline/keys.mjs"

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

  test("mitten im Text teilt sie den Eintrag an der Cursorstelle", () => {
    const nested = view([item("a", "oben", [item("b", "unten")])])

    assert.deepEqual(enterAction(flat, at("a", 2)), {split: {item: "a", position: 2}})
    assert.deepEqual(enterAction(nested, at("a", 2)), {split: {item: "a", position: 2}})
    assert.deepEqual(enterAction(nested, at("b", 3)), {split: {item: "b", position: 3}})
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
    assert.deepEqual(enterAction(emoji, at("a", 5)), {split: {item: "a", position: 5}})
  })

  test("mitten in einem Zeichen aus zwei UTF-16-Einheiten geschieht nichts", () => {
    const emoji = view([item("a", "Brot 🍞")])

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

describe("moveAction", () => {
  const tree = view([
    item("a", "eins", [item("b", "zwei"), item("x", "weg", [], true), item("c", "drei", [item("d", "vier")])]),
    item("e", "fünf"),
    item("f", "sechs"),
  ])

  describe("Tab", () => {
    test("macht den Eintrag zum letzten sichtbaren Unter-Eintrag seines Vorgängers", () => {
      assert.deepEqual(moveAction(tree, at("e", 2), "indent"), {item: "e", parent: "a", after: "c"})
    })

    test("unter einen Vorgänger ohne sichtbare Unter-Einträge wird der Eintrag dessen erster", () => {
      assert.deepEqual(moveAction(tree, at("f", 0), "indent"), {item: "f", parent: "e", after: null})
      assert.deepEqual(moveAction(tree, at("c", 0), "indent"), {item: "c", parent: "b", after: null})
    })

    test("ein gelöschter Eintrag davor zählt nicht als Vorgänger", () => {
      const withDeleted = view([item("x", "weg", [], true), item("a", "eins")])

      assert.equal(moveAction(withDeleted, at("a", 0), "indent"), null)
    })

    test("ohne Vorgänger auf derselben Ebene geschieht nichts", () => {
      assert.equal(moveAction(tree, at("a", 0), "indent"), null)
      assert.equal(moveAction(tree, at("b", 0), "indent"), null)
    })
  })

  describe("Shift+Tab", () => {
    test("holt den Eintrag eine Ebene hoch, direkt hinter sein bisheriges Elternteil", () => {
      assert.deepEqual(moveAction(tree, at("b", 1), "outdent"), {item: "b", parent: null, after: "a"})
      assert.deepEqual(moveAction(tree, at("d", 1), "outdent"), {item: "d", parent: "a", after: "c"})
    })

    test("auf oberster Ebene geschieht nichts", () => {
      assert.equal(moveAction(tree, at("e", 0), "outdent"), null)
    })
  })

  describe("Alt+↑ und Alt+↓", () => {
    test("Alt+↑ setzt den Eintrag vor seinen sichtbaren Nachbarn darüber", () => {
      assert.deepEqual(moveAction(tree, at("f", 0), "up"), {item: "f", parent: null, after: "a"})
      assert.deepEqual(moveAction(tree, at("e", 0), "up"), {item: "e", parent: null, after: null})
    })

    test("Alt+↑ überspringt gelöschte Einträge", () => {
      assert.deepEqual(moveAction(tree, at("c", 0), "up"), {item: "c", parent: "a", after: null})
    })

    test("Alt+↓ setzt den Eintrag hinter seinen sichtbaren Nachbarn darunter", () => {
      assert.deepEqual(moveAction(tree, at("b", 0), "down"), {item: "b", parent: "a", after: "c"})
      assert.deepEqual(moveAction(tree, at("a", 0), "down"), {item: "a", parent: null, after: "e"})
    })

    test("ohne Nachbarn auf derselben Ebene geschieht nichts", () => {
      assert.equal(moveAction(tree, at("b", 0), "up"), null)
      assert.equal(moveAction(tree, at("c", 0), "down"), null)
      assert.equal(moveAction(tree, at("d", 0), "up"), null)
      assert.equal(moveAction(tree, at("f", 0), "down"), null)
    })
  })

  test("auch mit einer Auswahl im Eintrag wird verschoben", () => {
    assert.deepEqual(moveAction(tree, {target: "e", anchor: 0, head: 4}, "indent"), {item: "e", parent: "a", after: "c"})
  })

  test("im Titel, ohne Cursor und in einem unbekannten Eintrag geschieht nichts", () => {
    for (const kind of ["indent", "outdent", "up", "down"]) {
      assert.equal(moveAction(tree, at("title", 0), kind), null)
      assert.equal(moveAction(tree, null, kind), null)
      assert.equal(moveAction(tree, at("x", 0), kind), null)
    }
  })
})

describe("checkAction", () => {
  test("hakt den Eintrag des Cursors ab, auch mit einer Auswahl", () => {
    assert.deepEqual(checkAction(flat, at("b", 2)), {item: "b", value: true})
    assert.deepEqual(checkAction(flat, {target: "a", anchor: 1, head: 4}), {item: "a", value: true})
  })

  test("entfernt den Haken eines abgehakten Eintrags", () => {
    const checked = view([{...item("a", "Milch"), checked: true}])

    assert.deepEqual(checkAction(checked, at("a", 0)), {item: "a", value: false})
  })

  test("nimmt den Stand des Eintrags selbst, nicht den seines Elternteils", () => {
    const nested = view([{...item("a", "oben", [item("b", "unten")]), checked: true}])

    assert.deepEqual(checkAction(nested, at("b", 0)), {item: "b", value: true})
  })

  test("im Titel, ohne Cursor und in einem Eintrag, den die Anzeige nicht zeigt, tut sie nichts", () => {
    const deleted = view([item("a", "Milch", [], true), item("b", "Brot")])

    assert.equal(checkAction(flat, at("title", 0)), null)
    assert.equal(checkAction(flat, null), null)
    assert.equal(checkAction(deleted, at("a", 0)), null)
    assert.equal(checkAction(flat, at("q", 0)), null)
  })
})

describe("deleteAction", () => {
  const tree = view([item("a", "oben", [item("b", ""), item("x", "weg", [], true)]), item("c", "")])

  test("Backspace in einem leeren Eintrag ohne Unter-Einträge löscht ihn", () => {
    assert.deepEqual(deleteAction(tree, at("c", 0), "backspace"), {item: "c"})
    assert.deepEqual(deleteAction(tree, at("b", 0), "backspace"), {item: "b"})
  })

  test("Backspace in einem leeren Eintrag, der nur gelöschte Unter-Einträge hat, löscht ihn", () => {
    const empty = view([item("a", "", [item("x", "weg", [], true)]), item("c", "drei")])

    assert.deepEqual(deleteAction(empty, at("a", 0), "backspace"), {item: "a"})
  })

  test("Backspace löscht nichts in einem Eintrag mit Text oder mit sichtbaren Unter-Einträgen", () => {
    const withChildren = view([item("a", "", [item("b", "unten")]), item("c", "drei")])

    assert.equal(deleteAction(tree, at("a", 0), "backspace"), null)
    assert.equal(deleteAction(withChildren, at("a", 0), "backspace"), null)
  })

  test("Backspace im einzigen, leeren Eintrag der Liste löst nichts aus, auch neben gelöschten", () => {
    const single = view([item("x", "weg", [], true), item("a", "")])

    assert.equal(deleteAction(single, at("a", 0), "backspace"), null)
  })

  test("Strg/Cmd+Shift+Backspace löscht den Eintrag samt allem darunter, an jeder Cursorstelle und mit Auswahl", () => {
    assert.deepEqual(deleteAction(tree, at("a", 2), "branch"), {item: "a"})
    assert.deepEqual(deleteAction(tree, {target: "a", anchor: 1, head: 3}, "branch"), {item: "a"})
  })

  test("Strg/Cmd+Shift+Backspace löscht auch den einzigen Eintrag; den Ersatz-Eintrag legt das Löschen selbst an", () => {
    const single = view([item("a", "Milch", [item("b", "Brot")])])

    assert.deepEqual(deleteAction(single, at("a", 5), "branch"), {item: "a"})
  })

  test("im Titel und ohne Cursor löscht keine der beiden Tasten etwas", () => {
    for (const kind of ["backspace", "branch"]) {
      assert.equal(deleteAction(tree, at("title", 0), kind), null)
      assert.equal(deleteAction(tree, null, kind), null)
    }
  })
})

describe("mergeAction", () => {
  test("Backspace am Anfang eines Eintrags mit Text verschmilzt ihn mit dem Eintrag darüber; die Stelle ist dessen Textlänge", () => {
    assert.deepEqual(mergeAction(flat, at("b", 0)), {item: "b", target: "a", position: 5})
  })

  test("der Eintrag darüber ist der letzte sichtbare im Zweig des Vorgängers, ohne Vorgänger das Elternteil", () => {
    const tree = view([
      item("a", "oben", [item("b", "mitte", [item("x", "weg", [], true)]), item("y", "weg", [], true)]),
      item("c", "unten"),
    ])

    assert.deepEqual(mergeAction(tree, at("c", 0)), {item: "c", target: "b", position: 5})
    assert.deepEqual(mergeAction(tree, at("b", 0)), {item: "b", target: "a", position: 4})
  })

  test("zählt die Stelle in UTF-16-Einheiten", () => {
    const emoji = view([item("a", "Brot 😀"), item("b", "Käse")])

    assert.deepEqual(mergeAction(emoji, at("b", 0)), {item: "b", target: "a", position: 7})
  })

  test("ein Eintrag mit sichtbaren Unter-Einträgen verschmilzt nicht, einer mit nur gelöschten schon", () => {
    const withChildren = view([item("a", "oben"), item("b", "mitte", [item("c", "unten")])])
    const withDeleted = view([item("a", "oben"), item("b", "mitte", [item("c", "weg", [], true)])])

    assert.equal(mergeAction(withChildren, at("b", 0)), null)
    assert.deepEqual(mergeAction(withDeleted, at("b", 0)), {item: "b", target: "a", position: 4})
  })

  test("am Anfang des ersten Eintrags geschieht nichts, auch hinter gelöschten", () => {
    const first = view([item("x", "weg", [], true), item("a", "Milch"), item("b", "Brot")])

    assert.equal(mergeAction(first, at("a", 0)), null)
  })

  test("ein leerer Eintrag, eine andere Cursorstelle, eine Auswahl, der Titel und kein Cursor verschmelzen nicht", () => {
    const empty = view([item("a", "Milch"), item("b", "")])

    assert.equal(mergeAction(empty, at("b", 0)), null)
    assert.equal(mergeAction(flat, at("b", 2)), null)
    assert.equal(mergeAction(flat, {target: "b", anchor: 0, head: 2}), null)
    assert.equal(mergeAction(flat, at("title", 0)), null)
    assert.equal(mergeAction(flat, null), null)
  })
})

describe("Rückgängig und Wiederholen", () => {
  const keys = (key, modifiers = {}) => ({key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...modifiers})

  test("Strg+Z und Cmd+Z machen rückgängig, mit Shift wiederholen sie", () => {
    assert.equal(historyAction(keys("z", {ctrlKey: true})), "undo")
    assert.equal(historyAction(keys("z", {metaKey: true})), "undo")
    assert.equal(historyAction(keys("Z", {ctrlKey: true, shiftKey: true})), "redo")
    assert.equal(historyAction(keys("z", {metaKey: true, shiftKey: true})), "redo")
  })

  test("Z ohne Strg oder Cmd, mit Alt und andere Tasten tun nichts", () => {
    assert.equal(historyAction(keys("z")), null)
    assert.equal(historyAction(keys("Z", {shiftKey: true})), null)
    assert.equal(historyAction(keys("z", {ctrlKey: true, altKey: true})), null)
    assert.equal(historyAction(keys("y", {ctrlKey: true})), null)
  })

  test("das Rückgängig und Wiederholen des Browsers, etwa aus dem Menü, wird zu dem des Sync-Moduls", () => {
    assert.equal(historyInputAction("historyUndo"), "undo")
    assert.equal(historyInputAction("historyRedo"), "redo")
    assert.equal(historyInputAction("insertText"), null)
  })
})
