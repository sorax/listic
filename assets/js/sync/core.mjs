// Der Sync-Kern im Browser: Änderungen auf einen Stand anwenden und zwei
// Änderungen aneinander nachziehen, mit demselben Ergebnis wie
// `Listic.Sync` auf dem Server. Reines JavaScript ohne DOM.
//
// Eine Änderung hat dieselbe JSON-Form wie im Sync-Kern. Bisher gibt es die
// Art „Text ändern“:
//
//     {"type": "text",
//      "edits": [{"target": "a", "delta": [{"retain": 5}, {"insert": "!"}]}]}
//
// Ablehnungsgründe sind die Namen der Gründe des Sync-Kerns als Text:
// `malformed`, `unknown_item`, `deleted_item`, `length_mismatch`,
// `split_surrogate`, `line_break`, `nul_character`.

import {TITLE, isDeleted, putText, textOf} from "./state.mjs"
import {applyDelta, isPlainObject, transformDeltas, transformPosition, wellFormedDelta} from "./text.mjs"

// Prüft, ob eine Änderung richtig aufgebaut ist, ohne sie an einem Stand zu
// messen. Nur richtig aufgebaute Änderungen dürfen in `transform`.
export function wellFormed(change) {
  if (!isPlainObject(change) || Object.keys(change).length !== 2) return false
  if (change.type !== "text" || !Array.isArray(change.edits) || change.edits.length === 0) {
    return false
  }

  const targets = new Set(change.edits.map((edit) => edit?.target))
  return change.edits.every(wellFormedEdit) && targets.size === change.edits.length
}

function wellFormedEdit(edit) {
  return (
    isPlainObject(edit) &&
    Object.keys(edit).length === 2 &&
    typeof edit.target === "string" &&
    wellFormedDelta(edit.delta)
  )
}

// Wendet eine Änderung auf einen Stand an und rechnet dabei alle Cursor um.
// Ergibt `{ok: true, state}` oder `{ok: false, error}`; der übergebene Stand
// bleibt unverändert.
export function applyChange(state, change) {
  if (!wellFormed(change)) return {ok: false, error: "malformed"}

  let current = state

  for (const {target, delta} of change.edits) {
    const error = checkTarget(current, target)
    if (error) return {ok: false, error}

    const result = applyDelta(textOf(current, target), delta)
    if (!result.ok) return result

    current = transformCursors(putText(current, target, result.text), target, delta)
  }

  return {ok: true, state: current}
}

function checkTarget(state, target) {
  if (target === TITLE) return null
  if (!state.items.has(target)) return "unknown_item"
  if (isDeleted(state, target)) return "deleted_item"
  return null
}

// Rechnet eine Auswahl an den Paaren einer Text-Änderung um. Eine Auswahl
// ohne Paar an ihrem Ziel bleibt, wie sie ist.
export function transformCursor(cursor, change) {
  const edit = change.edits.find(({target}) => target === cursor.target)
  if (!edit) return cursor

  return {
    target: cursor.target,
    anchor: transformPosition(cursor.anchor, edit.delta),
    head: transformPosition(cursor.head, edit.delta),
  }
}

function transformCursors(state, target, delta) {
  const cursors = {}

  for (const [connection, cursor] of Object.entries(state.cursors)) {
    cursors[connection] =
      cursor.target === target ? transformCursor(cursor, {edits: [{target, delta}]}) : cursor
  }

  return {...state, cursors}
}

// Zieht zwei Änderungen, die auf demselben Stand formuliert sind, aneinander
// nach. `earlier` ist die früher eingereihte. Gibt beide angepassten
// Fassungen zurück: die frühere so, wie sie nach der späteren aussähe, und
// die spätere so, dass sie nach der früheren gilt. Nachziehen lehnt nie ab;
// beide Änderungen müssen richtig aufgebaut sein (`wellFormed`).
export function transform(earlier, later) {
  const earlierDeltas = new Map(earlier.edits.map(({target, delta}) => [target, delta]))
  const laterDeltas = new Map(later.edits.map(({target, delta}) => [target, delta]))

  return [
    transformEdits(earlier, laterDeltas, (own, other) => transformDeltas(own, other)[0]),
    transformEdits(later, earlierDeltas, (own, other) => transformDeltas(other, own)[1]),
  ]
}

// Rechnet jedes Paar von `change` an dem Delta der anderen Änderung am selben
// Ziel um. `fun` bekommt das eigene und das fremde Delta.
function transformEdits(change, otherDeltas, fun) {
  const edits = change.edits.map((edit) =>
    otherDeltas.has(edit.target)
      ? {...edit, delta: fun(edit.delta, otherDeltas.get(edit.target))}
      : edit,
  )

  return {...change, edits}
}
