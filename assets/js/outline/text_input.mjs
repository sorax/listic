// Eingaben in ein bearbeitbares Element als Text-Änderung. Der Hook kennt
// den Text vor und nach einer Eingabe; daraus entsteht das Delta, das er an
// das Sync-Modul reicht. Positionen zählen in UTF-16-Einheiten.

import Delta from "quill-delta"

import {transformDeltas} from "../sync/text.mjs"

// Hält einen Text auf einer Zeile: Zeilenumbrüche werden zu Leerzeichen.
// Alles andere, was der Sync-Kern nicht annimmt, etwa NUL-Zeichen, lehnt
// der Server ab, und die Anzeige springt sichtbar zurück.
export function plainLine(text) {
  return text.replace(/\r\n|\r|\n/g, " ")
}

// Das Delta einer Eingabe, formuliert auf dem angezeigten Text `view`, oder
// `null`, wenn die Eingabe nichts geändert hat.
//
// `shown` ist der Text, der vor der Eingabe im Element stand, `input` der
// danach und `caret` die Cursorstelle danach. Ist die Stelle der Änderung
// mehrdeutig, etwa beim Tippen eines Buchstabens neben einem gleichen,
// liegt sie am Cursor.
//
// Meist ist `shown` der angezeigte Text. Während einer zusammengesetzten
// Zeicheneingabe setzt der Hook den Text nicht von außen neu; kam in der
// Zeit fremder Text hinzu, weicht `shown` von `view` ab. Dann wird die
// Eingabe an dem Unterschied umgerechnet; fremder Text an derselben Stelle
// steht vorn, weil er früher eingereiht ist.
export function inputDelta({shown, input, view, caret}) {
  const own = textDelta(shown, input, caret)
  if (own === null || shown === view) return own

  const foreign = new Delta().insert(shown).diff(new Delta().insert(view)).ops
  return transformDeltas(foreign, own)[1]
}

function textDelta(before, after, caret) {
  if (before === after) return null

  const shorter = Math.min(before.length, after.length)

  // Hinten gemeinsamer Text, höchstens bis zum Cursor.
  let suffix = 0
  const suffixLimit = Math.min(shorter, after.length - Math.min(caret, after.length))
  while (suffix < suffixLimit && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++
  if (suffix > 0 && isLowSurrogate(before.charCodeAt(before.length - suffix))) suffix--

  let prefix = 0
  while (prefix < shorter - suffix && before[prefix] === after[prefix]) prefix++
  if (prefix > 0 && isHighSurrogate(before.charCodeAt(prefix - 1))) prefix--

  const deleted = before.length - suffix - prefix
  const inserted = after.slice(prefix, after.length - suffix)

  return [
    ...(prefix > 0 ? [{retain: prefix}] : []),
    ...(deleted > 0 ? [{delete: deleted}] : []),
    ...(inserted !== "" ? [{insert: inserted}] : []),
  ]
}

function isHighSurrogate(unit) {
  return unit >= 0xd800 && unit <= 0xdbff
}

function isLowSurrogate(unit) {
  return unit >= 0xdc00 && unit <= 0xdfff
}
