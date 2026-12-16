// Die Verbindung des Hooks zur LiveView an ihrer Naht: simulierte
// `pushEvent`-Aufrufe samt Antworten und Ereignisse aus dem Strom hinein,
// der Stand des Sync-Moduls und ausgehende Ereignisse heraus.

import {describe, test} from "node:test"
import assert from "node:assert/strict"

import {Connection} from "../../js/outline/connection.mjs"
import {Sync} from "../../js/sync/sync.mjs"

const PROCESS = "p1"
const OTHER = {connection: "c-other", editor: {id: "e-other", name: "Du", color: "#fff"}}

// Eine LiveView zum Nachspielen: hält ausgehende Ereignisse fest und
// beantwortet ein Beitreten erst auf Zuruf.
function setup() {
  const pushed = []
  const errors = []
  let loads = 0

  let next = 0
  const sync = new Sync({newId: () => `own-${++next}`})

  const connection = new Connection({
    sync,
    push: (event, payload, onReply) => pushed.push({event, payload, onReply}),
    loaded: () => loads++,
    report: (error) => errors.push(error),
  })

  const joins = () => pushed.filter((push) => push.event === "join")
  const submits = () => pushed.filter((push) => push.event === "submit").map((push) => push.payload)
  const cursors = () => pushed.filter((push) => push.event === "cursor").map((push) => push.payload)
  const notices = () => pushed.filter((push) => push.event === "notices").map((push) => push.payload)

  return {
    sync,
    connection,
    errors,
    joins,
    submits,
    cursors,
    notices,
    loads: () => loads,
    // Beantwortet das `index`-te Beitreten mit dem Stand `text` des Eintrags
    // `a` und der Revision `revision`.
    reply: (index, {revision, text}) =>
      joins()[index].onReply({
        connection: "c-own",
        process: PROCESS,
        revision,
        connections: [
          {id: "c-own", editor: {id: "e-own", name: "Ich", color: "#000"}, cursor: null},
          {id: OTHER.connection, editor: OTHER.editor, cursor: null},
        ],
        state: {title: "", items: [item(text)]},
      }),
  }
}

function item(text) {
  return {id: "a", text, checked: false, deleted: false, children: []}
}

function accepted(revision, delta, id = `o-${revision}`) {
  return {
    type: "accepted",
    revision,
    id,
    change: {type: "text", edits: [{target: "a", delta}]},
    sender: OTHER,
  }
}

function text(sync) {
  return sync.view().items[0].text
}

describe("Beitreten", () => {
  test("übernimmt den Stand der Antwort", () => {
    const page = setup()

    page.connection.join()
    assert.equal(page.joins().length, 1)
    assert.equal(page.connection.joined, false)

    page.reply(0, {revision: 3, text: "Milch"})

    assert.equal(page.connection.joined, true)
    assert.equal(text(page.sync), "Milch")
    assert.equal(page.loads(), 1)
  })

  test("reicht Änderungen erst nach der Antwort ein", () => {
    const page = setup()

    page.connection.join()
    page.connection.submit()
    assert.deepEqual(page.submits(), [])

    page.reply(0, {revision: 3, text: "Milch"})
    page.sync.edit("a", [{retain: 5}, {insert: "!"}])
    page.connection.submit()

    assert.deepEqual(page.submits(), [
      {
        id: "own-1",
        process: PROCESS,
        revision: 3,
        change: {type: "text", edits: [{target: "a", delta: [{retain: 5}, {insert: "!"}]}]},
      },
    ])
  })

  test("ignoriert die Antwort eines Beitritts, der vor einem Verbindungsabbruch begann", () => {
    const page = setup()

    page.connection.join()
    page.connection.disconnected()
    page.connection.join()
    assert.equal(page.joins().length, 2)

    page.reply(0, {revision: 1, text: "alt"})
    assert.equal(page.connection.joined, false)

    page.reply(1, {revision: 2, text: "neu"})
    assert.equal(page.connection.joined, true)
    assert.equal(text(page.sync), "neu")
    assert.equal(page.loads(), 1)
  })
})

describe("Strom", () => {
  test("wendet angenommene Änderungen auf den geladenen Stand an", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 3, text: "Milch"})

    assert.equal(page.connection.receive(accepted(4, [{insert: "Hafer"}])), true)

    assert.equal(text(page.sync), "HaferMilch")
  })

  test("reicht Ablehnungen an das Sync-Modul", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 3, text: "Milch"})
    page.sync.edit("a", [{retain: 5}, {insert: "!"}])
    page.connection.submit()

    page.connection.receive({type: "rejected", id: "own-1", reason: "line_break"})

    assert.equal(text(page.sync), "Milch")
  })

  test("verwirft Ereignisse, die vor der Antwort kommen; der Stand der Antwort enthält sie", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 0, text: ""})
    page.connection.receive(accepted(2, [{insert: "x"}]))
    assert.equal(page.joins().length, 2)

    // Vor der Antwort auf das neue Beitreten kommen noch Ereignisse aus der
    // Zeit davor.
    assert.equal(page.connection.receive(accepted(1, [{insert: "M"}])), false)
    assert.equal(page.connection.receive(accepted(2, [{retain: 1}, {insert: "ilch"}])), false)
    page.reply(1, {revision: 2, text: "Milch"})

    assert.equal(text(page.sync), "Milch")
    assert.equal(page.joins().length, 2)
  })

  test("verwirft angenommene Änderungen bis zur geladenen Revision und tritt deshalb nicht neu bei", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 2, text: "Milch"})

    // Hat die LiveView beim Beitreten noch Ereignisse aus der Zeit davor im
    // Postfach, kommen sie nach der Antwort.
    assert.equal(page.connection.receive(accepted(1, [{insert: "M"}])), false)
    assert.equal(page.connection.receive(accepted(2, [{retain: 1}, {insert: "ilch"}])), false)
    page.connection.receive(accepted(3, [{retain: 5}, {insert: "!"}]))

    assert.equal(text(page.sync), "Milch!")
    assert.equal(page.joins().length, 1)
    assert.deepEqual(page.errors, [])
  })

  test("tritt bei abweichendem Stand genau einmal neu bei, auch wenn weitere Änderungen kommen", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 0, text: ""})
    page.sync.edit("a", [{insert: "eigen"}])

    page.connection.receive(accepted(2, [{insert: "x"}]))
    page.connection.receive(accepted(3, [{insert: "y"}]))
    page.connection.receive(accepted(4, [{insert: "z"}]))

    assert.equal(page.joins().length, 2)
    assert.equal(page.errors.length, 1)
    assert.equal(page.connection.joined, false)

    page.reply(1, {revision: 4, text: "zyx"})
    page.connection.receive(accepted(4, [{insert: "z"}]))
    page.connection.receive(accepted(5, [{insert: "w"}]))

    assert.equal(text(page.sync), "wzyx")
    assert.equal(page.joins().length, 2)
  })
})

describe("Cursor", () => {
  test("meldet den eigenen Cursor, aber nicht, solange eine Änderung wartet", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 3, text: "Milch"})
    page.sync.select({target: "a", anchor: 0, head: 0})
    page.connection.submit()
    assert.deepEqual(page.cursors(), [{process: PROCESS, revision: 3, cursor: {target: "a", anchor: 0, head: 0}}])

    page.sync.edit("a", [{retain: 5}, {insert: "!"}], {target: "a", anchor: 6, head: 6})
    page.connection.submit()
    assert.equal(page.cursors().length, 1)

    page.connection.receive({...accepted(4, [{retain: 5}, {insert: "!"}], "own-1"), sender: {}})
    page.connection.submit()

    assert.deepEqual(page.cursors().at(-1), {
      process: PROCESS,
      revision: 4,
      cursor: {target: "a", anchor: 6, head: 6},
    })
    assert.equal(page.cursors().length, 2)
  })

  test("reicht fremde Cursor, Kommen und Gehen an das Sync-Modul", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 3, text: "Milch"})
    const carol = {id: "e-carol", name: "Carol", color: "#16a34a"}

    const cursor = {target: "a", anchor: 1, head: 1}
    assert.equal(
      page.connection.receive({type: "cursor", connection: OTHER.connection, cursor, revision: 3}),
      true,
    )
    assert.equal(
      page.connection.receive({type: "joined", connection: {id: "c-carol", editor: carol, cursor: null}}),
      true,
    )
    page.connection.receive({type: "cursor", connection: "c-carol", cursor, revision: 3})
    assert.equal(page.connection.receive({type: "left", id: OTHER.connection}), true)

    assert.deepEqual(page.sync.others(), [{connection: "c-carol", editor: carol, cursor}])
  })
})

describe("Lösch-Hinweise", () => {
  const deleteA = {
    type: "accepted",
    revision: 4,
    id: "o-4",
    change: {type: "delete", item: "a", replacement: "00000000-0000-4000-8000-000000000009"},
    sender: OTHER,
  }

  test("meldet die vollständige Liste nach jedem Beitreten, auch leer, und nicht davor", () => {
    const page = setup()
    page.connection.join()
    page.connection.submit()
    assert.deepEqual(page.notices(), [])

    page.reply(0, {revision: 3, text: "Milch"})
    page.connection.submit()
    assert.deepEqual(page.notices(), [{notices: []}])

    page.connection.disconnected()
    page.connection.join()
    page.reply(1, {revision: 3, text: "Milch"})
    page.connection.submit()
    assert.deepEqual(page.notices(), [{notices: []}, {notices: []}])
  })

  test("meldet die Liste nach jeder Veränderung und sonst nicht", () => {
    const page = setup()
    page.connection.join()
    page.reply(0, {revision: 3, text: "Milch"})
    page.sync.select({target: "a", anchor: 2, head: 2})
    page.connection.submit()

    page.connection.receive(deleteA)
    page.connection.submit()
    page.connection.submit()

    assert.deepEqual(page.notices().slice(1), [{notices: [{item: "a", name: "Du", text: "Milch"}]}])

    page.sync.dismiss({item: "a"})
    page.connection.submit()

    assert.deepEqual(page.notices().slice(1), [
      {notices: [{item: "a", name: "Du", text: "Milch"}]},
      {notices: []},
    ])
  })
})
