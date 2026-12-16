// Eingaben in ein bearbeitbares Element als Text-Änderung: Text vor und
// nach der Eingabe hinein, Delta heraus.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {inputDelta, plainLine} from "../../js/outline/text_input.mjs"

describe("plainLine", () => {
  test("macht aus Zeilenumbrüchen Leerzeichen", () => {
    assert.equal(plainLine("Milch\nBrot\r\nButter\rKäse"), "Milch Brot Butter Käse")
  })

  test("lässt einzeiligen Text unverändert", () => {
    assert.equal(plainLine("Äpfel 🍎"), "Äpfel 🍎")
  })

  test("lässt NUL-Zeichen stehen; eine Änderung mit ihnen lehnt der Server ab", () => {
    assert.equal(plainLine("a\u0000b"), "a\u0000b")
  })
})

describe("inputDelta", () => {
  test("ergibt null, wenn sich der Text nicht geändert hat", () => {
    assert.equal(inputDelta({shown: "Milch", input: "Milch", view: "Milch", caret: 2}), null)
  })

  test("erkennt eine Einfügung", () => {
    assert.deepEqual(inputDelta({shown: "Milh", input: "Milch", view: "Milh", caret: 4}), [
      {retain: 3},
      {insert: "c"},
    ])
  })

  test("erkennt eine Einfügung am Anfang", () => {
    assert.deepEqual(inputDelta({shown: "", input: "M", view: "", caret: 1}), [{insert: "M"}])
  })

  test("erkennt das Ersetzen einer Auswahl", () => {
    assert.deepEqual(
      inputDelta({shown: "Milch Brot", input: "Milch Käse", view: "Milch Brot", caret: 10}),
      [{retain: 6}, {delete: 4}, {insert: "Käse"}],
    )
  })

  test("legt eine mehrdeutige Einfügung an die Stelle des Cursors", () => {
    assert.deepEqual(inputDelta({shown: "aa", input: "aaa", view: "aa", caret: 1}), [
      {insert: "a"},
    ])
    assert.deepEqual(inputDelta({shown: "aa", input: "aaa", view: "aa", caret: 2}), [
      {retain: 1},
      {insert: "a"},
    ])
  })

  test("legt ein mehrdeutiges Löschen an die Stelle des Cursors", () => {
    assert.deepEqual(inputDelta({shown: "aa", input: "a", view: "aa", caret: 0}), [{delete: 1}])
    assert.deepEqual(inputDelta({shown: "aa", input: "a", view: "aa", caret: 1}), [
      {retain: 1},
      {delete: 1},
    ])
  })

  test("durchschneidet kein Zeichen aus zwei UTF-16-Einheiten", () => {
    // 😀 und 😃 teilen die erste Einheit.
    assert.deepEqual(inputDelta({shown: "a😀", input: "a😃", view: "a😀", caret: 3}), [
      {retain: 1},
      {delete: 2},
      {insert: "😃"},
    ])
    // 😀 und U+1F200 teilen die zweite Einheit; der Cursor steht vorn, damit
    // der gemeinsame Rest hinten so weit wie möglich reicht.
    assert.deepEqual(inputDelta({shown: "😀b", input: "\u{1F200}b", view: "😀b", caret: 0}), [
      {delete: 2},
      {insert: "\u{1F200}"},
    ])
  })

  test("formuliert eine Eingabe auf einem veralteten Text auf dem angezeigten Stand", () => {
    // Während einer zusammengesetzten Zeicheneingabe kam vorn fremder Text
    // hinzu, der noch nicht im Element steht.
    assert.deepEqual(inputDelta({shown: "ab", input: "abé", view: "Xab", caret: 3}), [
      {retain: 3},
      {insert: "é"},
    ])
  })

  test("erhält beim Formulieren auf dem angezeigten Stand fremden Text an derselben Stelle vorn", () => {
    assert.deepEqual(inputDelta({shown: "ab", input: "abé", view: "abX", caret: 3}), [
      {retain: 3},
      {insert: "é"},
    ])
  })
})
