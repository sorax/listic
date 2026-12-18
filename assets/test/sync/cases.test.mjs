// Läuft die gemeinsame Fallsammlung `test/fixtures/sync_cases.json` durch,
// dieselbe Datei, die `Listic.Organize.Outline.SyncCasesTest` in ExUnit liest.
//
// - `apply`: `state`, `change` und entweder `expected` (der Stand danach)
//   oder `rejected` (der Grund der Ablehnung).
// - `transform`: `state`, die Änderungen `a` und `b`, `first` (die früher
//   eingereihte) und `expected` mit beiden angepassten Fassungen. Zusätzlich
//   müssen beide Wege vom Stand aus zum selben Stand führen. Ein Fall ohne
//   `state` prüft nur die Fassungen, für Änderungen, von denen auf jedem
//   Stand eine nicht gilt.

import {describe, test} from "node:test"
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"

import {applyChange, transform} from "../../js/sync/core.mjs"
import {fromWire, toWire} from "../../js/sync/state.mjs"

const path = new URL("../../../test/fixtures/sync_cases.json", import.meta.url)
const cases = JSON.parse(readFileSync(path, "utf8"))

describe("Anwenden", () => {
  for (const example of cases.apply) {
    test(example.name, () => {
      const result = applyChange(fromWire(example.state), example.change)

      if ("expected" in example) {
        assert.ok(result.ok, `abgelehnt: ${result.error}`)
        assert.deepEqual(toWire(result.state), toWire(fromWire(example.expected)))
      } else {
        assert.equal(result.ok, false)
        assert.equal(result.error, example.rejected)
      }
    })
  }
})

describe("Nachziehen", () => {
  for (const example of cases.transform) {
    test(example.name, () => {
      const second = example.first === "a" ? "b" : "a"
      const earlier = example[example.first]
      const later = example[second]

      const [earlierAfter, laterAfter] = transform(earlier, later)

      assert.deepEqual(earlierAfter, example.expected[example.first])
      assert.deepEqual(laterAfter, example.expected[second])
      if (!("state" in example)) return

      const state = fromWire(example.state)
      const viaEarlier = applyAll(state, [earlier, laterAfter])
      const viaLater = applyAll(state, [later, earlierAfter])
      assert.deepEqual(toWire(viaEarlier), toWire(viaLater))
    })
  }
})

function applyAll(state, changes) {
  return changes.reduce((current, change) => {
    const result = applyChange(current, change)
    assert.ok(result.ok, `abgelehnt: ${result.error}`)
    return result.state
  }, state)
}
