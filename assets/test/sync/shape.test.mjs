// Die Gestalt eines Stands gegen den Stand selbst: Zufällige Folgen von
// Änderungen, auch ungültigen, gehen einmal in die Gestalt und einmal über
// `applyAnyway` in den Stand. Danach nennt die Gestalt für jeden Eintrag
// dasselbe wie der Stand: ob es ihn gibt und welche Einträge über ihm hängen.
// Der Zufall hat einen festen Startwert.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {TITLE, fromWire, selfAndAncestors} from "../../js/sync/state.mjs"
import {applyAnyway} from "../../js/sync/core.mjs"
import {Shape} from "../../js/sync/shape.mjs"

const SEEDS = 200
const CHANGES = 120

// mulberry32, wie in der Zufallssimulation.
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

function uuid(number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`
}

const START = {
  title: "Liste",
  items: [
    {id: uuid(1), text: "Milch"},
    {
      id: uuid(2),
      text: "",
      children: [
        {id: uuid(3), text: "Brot 😀"},
        {id: uuid(4), text: "Käse", deleted: true, children: [{id: uuid(5), text: "Gouda"}]},
      ],
    },
    {id: uuid(6), text: "Eier", deleted: true},
    {id: uuid(7), text: "Butter", children: [{id: uuid(8), text: "gesalzen"}]},
  ],
}

// Eine zufällige Änderung über den IDs `ids`, oft gültig, oft nicht.
function randomChange(rand, state, ids, fresh) {
  const any = () => (rand.next() < 0.9 ? rand.pick(ids) : fresh())
  const optional = () => (rand.next() < 0.3 ? null : any())
  const length = (id) => (id === TITLE ? state.title.length : (state.items.get(id)?.text.length ?? 0))
  const position = (id) => (rand.next() < 0.7 ? length(id) : rand.int(length(id) + 2))

  switch (rand.int(8)) {
    case 0: {
      const target = rand.next() < 0.1 ? TITLE : any()
      const keep = rand.int(length(target) + 1)
      const delta = [
        ...(keep > 0 ? [{retain: keep}] : []),
        rand.next() < 0.6 ? {insert: rand.pick(["x", "😀", "ab"])} : {delete: 1 + rand.int(2)},
      ]
      return {type: "text", edits: [{target, delta}]}
    }
    case 1:
      return {type: "create", item: rand.next() < 0.8 ? fresh() : any(), parent: optional(), after: optional()}
    case 2:
      return {type: "move", item: any(), parent: optional(), after: optional()}
    case 3:
      return {type: "check", item: any(), value: rand.next() < 0.5}
    case 4:
      return {type: "delete", item: any(), replacement: rand.next() < 0.7 ? fresh() : any()}
    case 5:
      return {type: "restore", item: any()}
    case 6: {
      const item = any()
      return {type: "split", item, position: position(item), new_item: rand.next() < 0.7 ? fresh() : any()}
    }
    default: {
      const target = rand.next() < 0.05 ? TITLE : any()
      return {type: "merge", item: any(), target, position: position(target)}
    }
  }
}

function mentioned(change) {
  if (change.type === "text") return change.edits.map(({target}) => target)
  return [change.item, change.parent, change.after, change.target, change.new_item, change.replacement].filter(
    (id) => typeof id === "string",
  )
}

// Wendet die Änderungen nacheinander auf die Gestalt und über `applyAnyway`
// auf den Stand an und prüft nach jeder, dass beide für jeden bisher
// genannten Eintrag dasselbe sagen. `changes` bekommt den Stand vor der
// Änderung und die bisher genannten IDs und gibt die nächste Änderung oder
// `null` zurück.
function follow(start, changes) {
  let state = fromWire(start)
  const shape = new Shape(state)
  const ids = [...state.items.keys()]
  const seen = new Set(ids)

  for (let change = changes(state, ids); change !== null; change = changes(state, ids)) {
    const result = applyAnyway(state, change)
    if (result.ok) state = result.state
    shape.apply(change)

    for (const id of mentioned(change)) {
      if (!seen.has(id) && id !== TITLE) {
        seen.add(id)
        ids.push(id)
      }
    }

    for (const id of seen) {
      const label = `${JSON.stringify(change)} an ${id}`
      assert.equal(shape.has(id), state.items.has(id), label)
      if (state.items.has(id)) assert.deepEqual(shape.selfAndAncestors(id), selfAndAncestors(state, id), label)
    }
  }

  return state
}

// Die Änderungen der Liste der Reihe nach.
function listed(changes) {
  const rest = [...changes]
  return () => rest.shift() ?? null
}

describe("Gestalt eines Stands", () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    test(`mit Startwert ${seed} nennt die Gestalt dieselben Einträge an denselben Stellen wie der Stand`, () => {
      const rand = random(seed)
      let count = 0
      let next = 100
      const fresh = () => uuid(next++)

      follow(START, (state, ids) => (count++ < CHANGES ? randomChange(rand, state, ids, fresh) : null))
    })
  }

  test("Löschen des letzten sichtbaren Eintrags gilt nicht, wenn die Ersatz-ID vergeben ist", () => {
    const b = uuid(2)
    const state = follow(
      {title: "", items: [{id: "a", text: "Milch"}, {id: b, text: "Brot", deleted: true}]},
      listed([
        {type: "delete", item: "a", replacement: b},
        {type: "create", item: uuid(1), parent: "a", after: null},
      ]),
    )

    assert.deepEqual(selfAndAncestors(state, uuid(1)), [uuid(1), "a"])
  })

  test("ein verschmolzener Eintrag kehrt durch Teilen mit seiner ID ohne Unter-Einträge zurück", () => {
    const b = uuid(2)
    const state = follow(
      {
        title: "",
        items: [
          {id: "a", text: "Milch"},
          {id: b, text: "Brot", children: [{id: "c", text: "Vollkorn"}]},
        ],
      },
      listed([
        {type: "merge", item: b, target: "a", position: 5},
        {type: "split", item: "a", position: 5, new_item: b},
        {type: "split", item: b, position: 4, new_item: uuid(3)},
      ]),
    )

    assert.deepEqual(selfAndAncestors(state, uuid(3)), [uuid(3), "a"])
  })
})
