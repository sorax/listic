// Der Sync-Kern im Browser: Änderungen auf einen Stand anwenden und zwei
// Änderungen aneinander nachziehen, mit demselben Ergebnis wie
// `Listic.Organize.Outline.Sync` auf dem Server. Reines JavaScript ohne DOM.
//
// Eine Änderung hat dieselbe JSON-Form wie im Sync-Kern. Bisher gibt es die
// Arten „Text ändern“:
//
//     {"type": "text",
//      "edits": [{"target": "a", "delta": [{"retain": 5}, {"insert": "!"}]}]}
//
// und „Anlegen“, ein leerer Eintrag direkt hinter dem Vorgänger `after`
// unter dem Elternteil `parent`; ohne Vorgänger (`null`) als erster unter dem
// Elternteil, ohne Elternteil (`null`) auf oberster Ebene. Die neue ID ist
// eine UUID in Kleinbuchstaben:
//
//     {"type": "create", "item": "<neue ID>", "parent": "a", "after": "b"}
//
// und „Verschieben“, der Eintrag `item` samt allem darunter direkt hinter
// den Vorgänger `after` unter das Elternteil `parent`, mit denselben Angaben
// für Elternteil und Vorgänger wie beim Anlegen. Steht der Eintrag schon
// dort, wohin er soll, etwa hinter sich selbst, bleibt er an seinem Platz:
//
//     {"type": "move", "item": "c", "parent": "a", "after": "b"}
//
// und „Abhaken“, abgehakt am Eintrag `item` auf den Wahrheitswert `value`;
// der Haken gilt nur für den Eintrag selbst, nicht für seine Unter-Einträge:
//
//     {"type": "check", "item": "a", "value": true}
//
// und „Löschen“, das nur den Eintrag `item` als gelöscht markiert; die
// Einträge darunter gelten damit als gelöscht und bleiben, wie sie sind.
// Stünde die Liste danach ohne sichtbaren Eintrag da, entsteht ein leerer
// Eintrag mit der Ersatz-ID `replacement`, einer UUID in Kleinbuchstaben, als
// erster auf oberster Ebene; nur dann muss die Ersatz-ID frei sein:
//
//     {"type": "delete", "item": "a", "replacement": "<Ersatz-ID>"}
//
// und „Wiederherstellen“, das die Markierung zurücknimmt, sofern der Eintrag
// selbst gelöscht wurde und keiner über ihm als gelöscht gilt:
//
//     {"type": "restore", "item": "a"}
//
// und „Teilen“, das den Text des Eintrags `item` ab der Stelle `position` zu
// einem neuen Eintrag mit der ID `new_item` macht, einer UUID in
// Kleinbuchstaben. Hat der geteilte Eintrag sichtbare Unter-Einträge, wird
// der neue ihr erster, sonst sein nächstes Geschwister. Der neue ist nicht
// abgehakt; der geteilte behält seinen Haken:
//
//     {"type": "split", "item": "a", "position": 5, "new_item": "<neue ID>"}
//
// und „Verschmelzen“, das den Text des Eintrags `item` an den des Ziels
// `target` anhängt; der Eintrag verschwindet endgültig. Gelöschte Einträge
// unter ihm hängen danach als letzte unter dem Ziel. Die Stelle `position`
// ist die Länge des Ziel-Texts davor. Das gilt nur, wenn der Eintrag keine
// sichtbaren Unter-Einträge hat und das Ziel der sichtbare Eintrag direkt
// über ihm ist; der Titel ist kein Ziel:
//
//     {"type": "merge", "item": "b", "target": "a", "position": 5}
//
// Ablehnungsgründe sind die Namen der Gründe des Sync-Kerns als Text:
// `malformed`, `unknown_item`, `deleted_item`, `length_mismatch`,
// `split_surrogate`, `line_break`, `nul_character`, `id_taken`,
// `not_a_child`, `cycle`, `not_deleted`, `has_children`, `not_above`.

import {
  TITLE,
  anyVisible,
  insertItem,
  isDeleted,
  itemAbove,
  mergeItem,
  moveItem,
  putChecked,
  putDeleted,
  putText,
  selfAndAncestors,
  textOf,
  visibleChildren,
} from "./state.mjs"
import {
  applyDelta,
  isPlainObject,
  joinDeltas,
  splitDelta,
  splitText,
  transformDeltas,
  transformPosition,
  wellFormedDelta,
} from "./text.mjs"

// Prüft, ob eine Änderung richtig aufgebaut ist, ohne sie an einem Stand zu
// messen. Nur richtig aufgebaute Änderungen dürfen in `transform`.
export function wellFormed(change) {
  if (!isPlainObject(change)) return false
  if (change.type === "create") return wellFormedCreate(change)
  if (change.type === "move") return wellFormedMove(change)
  if (change.type === "check") return wellFormedCheck(change)
  if (change.type === "delete") return wellFormedDelete(change)
  if (change.type === "restore") return wellFormedRestore(change)
  if (change.type === "split") return wellFormedSplit(change)
  if (change.type === "merge") return wellFormedMerge(change)

  if (Object.keys(change).length !== 2) return false
  if (change.type !== "text" || !Array.isArray(change.edits) || change.edits.length === 0) {
    return false
  }

  const targets = new Set(change.edits.map((edit) => edit?.target))
  return change.edits.every(wellFormedEdit) && targets.size === change.edits.length
}

// Eine UUID in Kleinbuchstaben, wie sie `crypto.randomUUID()` und die
// Datenbank liefern.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function wellFormedCreate(change) {
  return wellFormedPlacement(change) && UUID.test(change.item)
}

function wellFormedMove(change) {
  return wellFormedPlacement(change)
}

function wellFormedCheck(change) {
  return (
    Object.keys(change).length === 3 &&
    typeof change.item === "string" &&
    typeof change.value === "boolean"
  )
}

function wellFormedDelete(change) {
  return (
    Object.keys(change).length === 3 &&
    typeof change.item === "string" &&
    typeof change.replacement === "string" &&
    UUID.test(change.replacement)
  )
}

function wellFormedRestore(change) {
  return Object.keys(change).length === 2 && typeof change.item === "string"
}

function wellFormedSplit(change) {
  return (
    Object.keys(change).length === 4 &&
    typeof change.item === "string" &&
    Number.isSafeInteger(change.position) &&
    change.position >= 0 &&
    typeof change.new_item === "string" &&
    UUID.test(change.new_item)
  )
}

function wellFormedMerge(change) {
  return (
    Object.keys(change).length === 4 &&
    typeof change.item === "string" &&
    typeof change.target === "string" &&
    Number.isSafeInteger(change.position) &&
    change.position >= 0
  )
}

// Eintrag, Elternteil und Vorgänger, wie Anlegen und Verschieben sie nennen.
function wellFormedPlacement(change) {
  const optionalId = (id) => id === null || typeof id === "string"

  return (
    Object.keys(change).length === 4 &&
    typeof change.item === "string" &&
    "parent" in change &&
    optionalId(change.parent) &&
    "after" in change &&
    optionalId(change.after)
  )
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
  if (change.type === "create") return applyCreate(state, change)
  if (change.type === "move") return applyMove(state, change)
  if (change.type === "check") return applyCheck(state, change)
  if (change.type === "delete") return applyDelete(state, change)
  if (change.type === "restore") return applyRestore(state, change)
  if (change.type === "split") return applySplit(state, change)
  if (change.type === "merge") return applyMerge(state, change)

  return applyText(state, change, checkTarget)
}

// Wendet eine richtig aufgebaute Text-Änderung auch an einem gelöschten
// Eintrag an, dessen Text im Stand bleibt; nur ein unbekanntes Ziel und ein
// unpassendes Delta lehnt sie ab. Das braucht das Sync-Modul für die
// Anzeige: Tippen, das galt, als es eingegeben wurde, bleibt so Teil des
// Stands, auf dem die Eingaben dahinter formuliert sind, auch wenn jemand
// sein Ziel inzwischen gelöscht hat.
export function applyTextToDeleted(state, change) {
  return applyText(state, change, (current, target) => (textOf(current, target) === undefined ? "unknown_item" : null))
}

// Wendet ein richtig aufgebautes Teilen auch an einem gelöschten Eintrag an,
// aus demselben Grund wie `applyTextToDeleted`: Eingaben hinter dem Teilen,
// etwa Tippen im neuen Eintrag, sind auf dem geteilten Stand formuliert. Der
// neue Eintrag wird dabei der erste Unter-Eintrag des geteilten und ist so
// mit ihm verborgen; wo er wirklich hinkommt, entscheidet das Anwenden, sobald
// der Eintrag wieder sichtbar ist. Abgelehnt wird wie beim Teilen, nur nicht,
// weil der Eintrag gelöscht ist.
export function applySplitToDeleted(state, change) {
  if (!state.items.has(change.item)) return {ok: false, error: "unknown_item"}
  return splitAt(state, change, [change.item, null])
}

function applyText(state, change, check) {
  let current = state

  for (const {target, delta} of change.edits) {
    const error = check(current, target)
    if (error) return {ok: false, error}

    const result = applyDelta(textOf(current, target), delta)
    if (!result.ok) return result

    current = transformCursors(putText(current, target, result.text), target, delta)
  }

  return {ok: true, state: current}
}

// Anlegen lässt alle Cursor unverändert.
function applyCreate(state, {item, parent, after}) {
  if (state.items.has(item)) return {ok: false, error: "id_taken"}

  const error = (parent !== null && checkItem(state, parent)) || (after !== null && checkItem(state, after))
  if (error) return {ok: false, error}

  if (after !== null && state.items.get(after).parent !== parent) {
    return {ok: false, error: "not_a_child"}
  }

  return {ok: true, state: insertItem(state, item, parent, after)}
}

// Verschieben lässt alle Cursor unverändert; sie bleiben in ihrem Eintrag.
// Das neue Elternteil darf weder der Eintrag selbst noch einer darunter sein.
function applyMove(state, {item, parent, after}) {
  const error =
    checkItem(state, item) ||
    (parent !== null && checkItem(state, parent)) ||
    (after !== null && checkItem(state, after))
  if (error) return {ok: false, error}

  if (selfAndAncestors(state, parent).includes(item)) return {ok: false, error: "cycle"}

  if (after !== null && state.items.get(after).parent !== parent) {
    return {ok: false, error: "not_a_child"}
  }

  return {ok: true, state: moveItem(state, item, parent, after)}
}

// Abhaken lässt alle Cursor unverändert.
function applyCheck(state, {item, value}) {
  const error = checkItem(state, item)
  if (error) return {ok: false, error}

  return {ok: true, state: putChecked(state, item, value)}
}

// Löschen leert die Cursor im gelöschten Zweig. Bleibt kein sichtbarer
// Eintrag, entsteht der Ersatz-Eintrag; nur dann zählt, ob die Ersatz-ID frei
// ist.
function applyDelete(state, {item, replacement}) {
  const error = checkItem(state, item)
  if (error) return {ok: false, error}

  const deleted = clearCursorsInBranch(putDeleted(state, item, true), item)

  if (anyVisible(deleted)) return {ok: true, state: deleted}
  if (deleted.items.has(replacement)) return {ok: false, error: "id_taken"}
  return {ok: true, state: insertItem(deleted, replacement, null, null)}
}

// Wiederherstellen lässt alle Cursor unverändert.
function applyRestore(state, {item}) {
  const entry = state.items.get(item)
  if (!entry) return {ok: false, error: "unknown_item"}
  if (!entry.deleted) return {ok: false, error: "not_deleted"}
  if (entry.parent !== null && isDeleted(state, entry.parent)) return {ok: false, error: "deleted_item"}

  return {ok: true, state: putDeleted(state, item, false)}
}

// Verschmelzen versetzt Cursor im verschwundenen Eintrag um die Stelle in das
// Ziel. Der Titel (`"title"`) ist kein Eintrag und deshalb kein Ziel.
function applyMerge(state, change) {
  const {item, target} = change
  const error = checkItem(state, item) || checkItem(state, target)
  if (error) return {ok: false, error}

  if (visibleChildren(state, item)) return {ok: false, error: "has_children"}
  if (itemAbove(state, item) !== target) return {ok: false, error: "not_above"}

  return mergeAt(state, change)
}

// Wendet ein richtig aufgebautes Verschmelzen auch an, wenn der Eintrag
// inzwischen gelöscht ist, Unter-Einträge hat oder nicht mehr direkt unter
// dem Ziel steht, aus demselben Grund wie `applyTextToDeleted`: Eingaben
// hinter dem Verschmelzen, etwa Tippen hinter der Nahtstelle, sind auf dem
// verschmolzenen Stand formuliert. Die Unter-Einträge hängen danach unter
// dem Ziel. Abgelehnt wird nur, wenn es einen der Einträge nicht gibt, das
// Ziel unter dem Eintrag hängt oder die Stelle nicht zur Länge des Ziels
// passt.
export function applyMergeAnyway(state, change) {
  const {item, target} = change
  if (!state.items.has(item) || !state.items.has(target)) return {ok: false, error: "unknown_item"}
  if (selfAndAncestors(state, target).includes(item)) return {ok: false, error: "cycle"}

  return mergeAt(state, change)
}

// Gründe, aus denen ein Verschmelzen in `applyAnyway` trotzdem gilt.
const ANYWAY = ["has_children", "not_above"]

// Wendet eine Änderung so an, wie das Sync-Modul eine wartende in der Anzeige
// anwendet: Tippen und Teilen gelten auch an einem gelöschten Eintrag,
// Verschmelzen auch, wenn der Eintrag Unter-Einträge hat oder nicht mehr
// direkt unter dem Ziel steht (`applyTextToDeleted`, `applySplitToDeleted`,
// `applyMergeAnyway`).
export function applyAnyway(state, change) {
  const result = applyChange(state, change)
  if (result.ok) return result

  if (result.error === "deleted_item" && change.type === "text") return applyTextToDeleted(state, change)
  if (result.error === "deleted_item" && change.type === "split") return applySplitToDeleted(state, change)
  if (ANYWAY.includes(result.error) && change.type === "merge") return applyMergeAnyway(state, change)
  return result
}

function mergeAt(state, change) {
  const {item, target, position} = change
  if (state.items.get(target).text.length !== position) return {ok: false, error: "length_mismatch"}

  const merged = mergeItem(state, item, target)
  const cursors = {}
  for (const [connection, cursor] of Object.entries(merged.cursors)) {
    cursors[connection] = mergeCursor(cursor, change)
  }

  return {ok: true, state: {...merged, cursors}}
}

function mergeCursor(cursor, {item, target, position}) {
  if (cursor.target !== item) return cursor
  return {target, anchor: cursor.anchor + position, head: cursor.head + position}
}

// Teilen versetzt Cursor hinter der Stelle in den neuen Eintrag.
function applySplit(state, change) {
  const {item} = change
  const error = checkItem(state, item)
  if (error) return {ok: false, error}

  return splitAt(state, change, visibleChildren(state, item) ? [item, null] : [state.items.get(item).parent, item])
}

// Teilt den Eintrag, den es geben muss, und setzt den neuen unter `parent`
// direkt hinter `after`.
function splitAt(state, change, [parent, after]) {
  const {item, position, new_item: newItem} = change
  if (state.items.has(newItem)) return {ok: false, error: "id_taken"}

  const result = splitText(state.items.get(item).text, position)
  if (!result.ok) return result

  const split = putText(putText(insertItem(state, newItem, parent, after), item, result.front), newItem, result.back)

  const cursors = {}
  for (const [connection, cursor] of Object.entries(split.cursors)) {
    cursors[connection] = splitCursor(cursor, change)
  }

  return {ok: true, state: {...split, cursors}}
}

// Positionen hinter der Stelle wandern in den neuen Eintrag; eine genau an
// der Stelle bleibt am Ende des vorderen Teils. Liegen Anfang und Ende danach
// in verschiedenen Einträgen, fällt die Auswahl auf ihr Ende zusammen.
function splitCursor(cursor, {item, position, new_item: newItem}) {
  if (cursor.target !== item) return cursor

  const place = (at) => (at > position ? [newItem, at - position] : [item, at])
  const [anchorTarget, anchor] = place(cursor.anchor)
  const [headTarget, head] = place(cursor.head)

  return anchorTarget === headTarget
    ? {target: headTarget, anchor, head}
    : {target: headTarget, anchor: head, head}
}

function clearCursorsInBranch(state, item) {
  const cursors = {}

  for (const [connection, cursor] of Object.entries(state.cursors)) {
    if (!inBranch(state, cursor, item)) cursors[connection] = cursor
  }

  return {...state, cursors}
}

// Ob ein Cursor in dem Eintrag `item` oder einem Eintrag darunter steht.
function inBranch(state, cursor, item) {
  return (
    cursor.target !== TITLE &&
    state.items.has(cursor.target) &&
    selfAndAncestors(state, cursor.target).includes(item)
  )
}

function checkTarget(state, target) {
  return target === TITLE ? null : checkItem(state, target)
}

// Der Eintrag existiert und gilt nicht als gelöscht; der Titel ist kein
// Eintrag.
function checkItem(state, id) {
  if (!state.items.has(id)) return "unknown_item"
  if (isDeleted(state, id)) return "deleted_item"
  return null
}

// Rechnet eine Auswahl an einer richtig aufgebauten Änderung um; `state`
// ist der Stand, auf den die Änderung angewendet wird. Teilen versetzt
// Positionen hinter der Stelle in den neuen Eintrag, Verschmelzen Positionen
// im verschwundenen Eintrag um die Stelle in das Ziel. Löschen leert eine
// Auswahl im gelöschten Zweig (`null`). Eine Auswahl ohne Paar an ihrem Ziel
// bleibt, wie sie ist; Anlegen, Verschieben, Abhaken und Wiederherstellen
// lassen sie unverändert.
export function transformCursor(cursor, change, state) {
  if (change.type === "delete") return inBranch(state, cursor, change.item) ? null : cursor
  if (change.type === "split") return splitCursor(cursor, change)
  if (change.type === "merge") return mergeCursor(cursor, change)
  if (change.type !== "text") return cursor

  const edit = change.edits.find(({target}) => target === cursor.target)
  if (!edit) return cursor

  return {
    target: cursor.target,
    anchor: transformPosition(cursor.anchor, edit.delta),
    head: transformPosition(cursor.head, edit.delta),
  }
}

function transformCursors(state, target, delta) {
  const change = {type: "text", edits: [{target, delta}]}
  const cursors = {}

  for (const [connection, cursor] of Object.entries(state.cursors)) {
    cursors[connection] = cursor.target === target ? transformCursor(cursor, change, state) : cursor
  }

  return {...state, cursors}
}

// Zieht zwei Änderungen, die auf demselben Stand formuliert sind, aneinander
// nach. `earlier` ist die früher eingereihte. Gibt beide angepassten
// Fassungen zurück: die frühere so, wie sie nach der späteren aussähe, und
// die spätere so, dass sie nach der früheren gilt. Nachziehen lehnt nie ab;
// beide Änderungen müssen richtig aufgebaut sein (`wellFormed`).
//
// Text an X und Teilen von X: Die Text-Änderung wird an der Stelle
// aufgetrennt, die Stelle wird wie ein Cursor umgerechnet, unabhängig davon,
// welche früher eingereiht ist. Teilen von X an Teilen von X: Das mit der
// größeren Stelle zielt auf den neuen Eintrag des anderen, seine Stelle sinkt
// um dessen Stelle; bei gleicher Stelle gilt das für das früher eingereihte.
// Das andere bleibt unverändert.
//
// Text an B und Verschmelzen von B in A: Die Text-Änderung zielt auf A,
// versetzt um die Stelle; die Stelle wird an Text an A wie ein Cursor
// umgerechnet, unabhängig davon, welche früher eingereiht ist. Teilen von B
// an Verschmelzen von B in A: Das Teilen zielt auf A, versetzt um die Stelle
// des Verschmelzens. Verschmelzen von B in A an Teilen von A: Das
// Verschmelzen zielt auf den neuen Eintrag, seine Stelle sinkt um die Stelle
// des Teilens. Verschmelzen von B in A an Verschmelzen von A in Z: Das
// Verschmelzen zielt auf Z, versetzt um die Stelle des anderen.
//
// Strukturänderungen und Abhaken nennen IDs; ob sie gelten, entscheidet das
// Anwenden auf dem aktuellen Stand. Jedes übrige Paar bleibt unverändert.
// Haken zwei denselben Eintrag um, gilt so der Wert der später eingereihten.
export function transform(earlier, later) {
  if (earlier.type === "text" && later.type === "split") return [splitEdits(earlier, later), shiftSplit(later, earlier)]
  if (earlier.type === "split" && later.type === "text") return [shiftSplit(earlier, later), splitEdits(later, earlier)]

  if (earlier.type === "text" && later.type === "merge") return [mergeEdits(earlier, later), shiftMerge(later, earlier)]
  if (earlier.type === "merge" && later.type === "text") return [shiftMerge(earlier, later), mergeEdits(later, earlier)]
  if (earlier.type === "split" && later.type === "merge") {
    return [splitAtMerge(earlier, later), mergeAtSplit(later, earlier)]
  }
  if (earlier.type === "merge" && later.type === "split") {
    return [mergeAtSplit(earlier, later), splitAtMerge(later, earlier)]
  }
  if (earlier.type === "merge" && later.type === "merge") {
    return [mergeAtMerge(earlier, later), mergeAtMerge(later, earlier)]
  }

  if (earlier.type === "split" && later.type === "split") {
    if (earlier.item !== later.item) return [earlier, later]
    return earlier.position >= later.position
      ? [splitBehind(earlier, later), later]
      : [earlier, splitBehind(later, earlier)]
  }

  if (earlier.type !== "text" || later.type !== "text") return [earlier, later]

  const earlierDeltas = new Map(earlier.edits.map(({target, delta}) => [target, delta]))
  const laterDeltas = new Map(later.edits.map(({target, delta}) => [target, delta]))

  return [
    transformEdits(earlier, laterDeltas, (own, other) => transformDeltas(own, other)[0]),
    transformEdits(later, earlierDeltas, (own, other) => transformDeltas(other, own)[1]),
  ]
}

// Trennt das Paar am geteilten Eintrag an der Stelle: Was davor liegt,
// bleibt beim Eintrag, was dahinter liegt, zielt auf den neuen. Ein Teil ohne
// Wirkung wird kein Paar, damit die Text-Änderung keinen Eintrag nennt, den
// sie nicht ändert; wird dieser gelöscht, gilt sie so weiter. Bleibt kein Teil
// mit Wirkung, bleibt das Paar am Eintrag. Trägt die Text-Änderung schon ein
// Paar für den neuen Eintrag, ist auf dem gemeinsamen Stand eine der beiden
// ungültig: Entweder gibt es den Eintrag dort, oder seine ID ist frei. Die
// Text-Änderung bleibt dann unverändert, damit je Ziel höchstens ein Paar
// steht.
function splitEdits(text, {item, position, new_item: newItem}) {
  if (text.edits.some(({target}) => target === newItem)) return text

  const edits = text.edits.flatMap((edit) => {
    if (edit.target !== item) return [edit]

    const [front, back] = splitDelta(edit.delta, position)
    if (back.length === 0) return [{...edit, delta: front}]
    if (front.length === 0) return [{target: newItem, delta: back}]
    return [{...edit, delta: front}, {target: newItem, delta: back}]
  })

  return {...text, edits}
}

function shiftSplit(split, text) {
  const edit = text.edits.find(({target}) => target === split.item)
  return edit ? {...split, position: transformPosition(split.position, edit.delta)} : split
}

// Das Teilen `split` zielt auf den neuen Eintrag von `other`, das an einer
// Stelle davor teilt.
function splitBehind(split, other) {
  return {...split, item: other.new_item, position: split.position - other.position}
}

// Das Paar am verschmolzenen Eintrag zielt auf das Ziel, versetzt um die
// Stelle. Trägt die Text-Änderung schon ein Paar für das Ziel, werden beide zu
// einem Delta an dessen Platz: das für das Ziel, aufgefüllt bis zur Stelle,
// dahinter das für den verschmolzenen Eintrag.
function mergeEdits(text, {item, target, position}) {
  const back = text.edits.find((edit) => edit.target === item)
  if (!back) return text

  const joined = text.edits.some((edit) => edit.target === target)
  const edits = text.edits.flatMap((edit) => {
    if (edit.target === target) return [{target, delta: joinDeltas(edit.delta, position, back.delta)}]
    if (edit.target === item) return joined ? [] : [{target, delta: joinDeltas([], position, back.delta)}]
    return [edit]
  })

  return {...text, edits}
}

function shiftMerge(merge, text) {
  const edit = text.edits.find(({target}) => target === merge.target)
  return edit ? {...merge, position: transformPosition(merge.position, edit.delta)} : merge
}

function splitAtMerge(split, merge) {
  if (split.item !== merge.item) return split
  return {...split, item: merge.target, position: split.position + merge.position}
}

// Eine Stelle unter 0 entsteht nur an Änderungen, von denen eine auf dem
// gemeinsamen Stand nicht gilt; sie bleibt bei 0, damit die Fassung richtig
// aufgebaut bleibt.
function mergeAtSplit(merge, split) {
  if (merge.target !== split.item) return merge
  return {...merge, target: split.new_item, position: Math.max(merge.position - split.position, 0)}
}

function mergeAtMerge(merge, other) {
  if (merge.target !== other.item) return merge
  return {...merge, target: other.target, position: merge.position + other.position}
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
