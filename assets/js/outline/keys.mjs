// Was Enter, ↑, ↓, Tab, Shift+Tab, Alt+↑, Alt+↓, Strg/Cmd+Enter, Backspace,
// Strg/Cmd+Shift+Backspace, Strg/Cmd+Z und Strg/Cmd+Shift+Z auf der
// Listen-Seite tun, ohne DOM. Der Hook liest die Tasten und reicht das
// Ergebnis an das Sync-Modul oder setzt den Cursor; entschieden wird hier, am
// angezeigten Stand in JSON-Form. Wie überall zählen nur sichtbare, also
// nicht gelöschte Einträge als Unter-Einträge, Geschwister, Vorgänger und
// Nachbarn.

const TITLE = "title"

// Was Enter am eigenen Cursor tut, oder `null`, wenn es nichts tut:
//
// - `{create: {parent, after, focus}}` legt einen leeren Eintrag an
//   (`Sync#create`). Am Textende direkt darunter auf derselben Ebene, oder
//   als ersten Unter-Eintrag, wenn der Eintrag welche hat; der Cursor steht
//   danach im neuen (`focus`). Am Textanfang eines Eintrags mit Text darüber;
//   der Cursor bleibt beim Text.
// - `{split: {item, position}}` teilt den Eintrag mitten im Text an der
//   Cursorstelle (`Sync#split`); der Cursor steht danach am Anfang des neuen
//   Eintrags.
// - `{focus: cursor}` setzt den Cursor, ohne Änderung: im Titel, auch mit
//   einer Auswahl, an den Anfang des ersten Eintrags.
//
// Mit einer Auswahl in einem Eintrag und mitten in einem Zeichen aus zwei
// UTF-16-Einheiten tut Enter nichts.
export function enterAction(view, cursor) {
  if (!cursor) return null

  const entries = visibleEntries(view)

  if (cursor.target === TITLE) {
    const [first] = entries
    return first ? {focus: {target: first.item.id, anchor: 0, head: 0}} : null
  }

  if (cursor.anchor !== cursor.head) return null

  const entry = entries.find(({item}) => item.id === cursor.target)
  if (!entry) return null

  const {item, parent, previous} = entry

  if (cursor.head === item.text.length) {
    return item.children.some(visible)
      ? {create: {parent: item.id, after: null, focus: true}}
      : {create: {parent, after: item.id, focus: true}}
  }

  if (cursor.head === 0) return {create: {parent, after: previous, focus: false}}
  if (isLowSurrogate(item.text.charCodeAt(cursor.head))) return null

  return {split: {item: item.id, position: cursor.head}}
}

function isLowSurrogate(unit) {
  return unit >= 0xdc00 && unit <= 0xdfff
}

// Wohin ein Verschieben den Eintrag des eigenen Cursors setzt, als
// `{item, parent, after}` für `Sync#move`, oder `null`, wenn dort kein Platz
// dafür besteht. Der Cursor bleibt dabei, wo er ist, auch mit einer Auswahl.
//
// - `"indent"` (Tab): als letzten Unter-Eintrag des Vorgängers.
// - `"outdent"` (Shift+Tab): eine Ebene hoch, direkt hinter das bisherige
//   Elternteil; die nachfolgenden Geschwister bleiben beim alten.
// - `"up"` (Alt+↑) und `"down"` (Alt+↓): vor den Nachbarn darüber oder hinter
//   den Nachbarn darunter auf derselben Ebene.
export function moveAction(view, cursor, kind) {
  if (!cursor || cursor.target === TITLE) return null

  const entries = visibleEntries(view)
  const entry = entries.find(({item}) => item.id === cursor.target)
  if (!entry) return null

  const {item, parent, previous} = entry
  const find = (id) => entries.find((other) => other.item.id === id)

  switch (kind) {
    case "indent": {
      if (previous === null) return null
      const last = find(previous).item.children.filter(visible).at(-1)
      return {item: item.id, parent: previous, after: last?.id ?? null}
    }

    case "outdent":
      return parent === null ? null : {item: item.id, parent: find(parent).parent, after: parent}

    case "up":
      return previous === null ? null : {item: item.id, parent, after: find(previous).previous}

    case "down": {
      const next = entries.find((other) => other.parent === parent && other.previous === item.id)
      return next ? {item: item.id, parent, after: next.item.id} : null
    }

    default:
      return null
  }
}

// Was Strg/Cmd+Enter am eigenen Cursor tut, als `{item, value}` für
// `Sync#check`, oder `null`, wenn es nichts tut: Es hakt den Eintrag des
// Cursors ab oder entfernt seinen Haken, auch mit einer Auswahl; `value` ist
// der umgekehrte Wert dessen, was die Anzeige zeigt. Im Titel tut es nichts.
export function checkAction(view, cursor) {
  if (!cursor || cursor.target === TITLE) return null

  const entry = visibleEntries(view).find(({item}) => item.id === cursor.target)
  return entry ? {item: entry.item.id, value: !entry.item.checked} : null
}

// Welchen Eintrag eine Löschtaste am eigenen Cursor löscht, als `{item}` für
// `Sync#delete`, oder `null`, wenn sie nichts löscht:
//
// - `"backspace"` (Backspace): einen leeren Eintrag ohne Unter-Einträge,
//   außer er ist der einzige Eintrag der Liste.
// - `"branch"` (Strg/Cmd+Shift+Backspace): den Eintrag samt allem darunter,
//   an jeder Cursorstelle und auch mit einer Auswahl, auch den einzigen; den
//   Ersatz-Eintrag legt das Löschen dann selbst an.
//
// Im Titel löscht keine der beiden etwas.
export function deleteAction(view, cursor, kind) {
  if (!cursor || cursor.target === TITLE) return null

  const entries = visibleEntries(view)
  const entry = entries.find(({item}) => item.id === cursor.target)
  if (!entry) return null

  const {item} = entry
  if (kind === "branch") return {item: item.id}

  const deletable = kind === "backspace" && item.text === "" && !item.children.some(visible)
  return deletable && entries.length > 1 ? {item: item.id} : null
}

// Was Backspace am Anfang eines Eintrags mit Text tut, als
// `{item, target, position}` für `Sync#merge`, oder `null`, wenn es nichts
// tut: Es verschmilzt den Eintrag mit dem sichtbaren Eintrag direkt darüber;
// `position` ist dessen Textlänge in UTF-16-Einheiten. Hat der Eintrag
// sichtbare Unter-Einträge oder gibt es keinen Eintrag darüber, geschieht
// nichts; ebenso an einer anderen Cursorstelle, mit einer Auswahl und im
// Titel. Einen leeren Eintrag löscht Backspace (`deleteAction`).
export function mergeAction(view, cursor) {
  if (!cursor || cursor.target === TITLE || cursor.anchor !== 0 || cursor.head !== 0) return null

  const entries = visibleEntries(view)
  const index = entries.findIndex(({item}) => item.id === cursor.target)
  if (index < 1) return null

  const {item} = entries[index]
  if (item.text === "" || item.children.some(visible)) return null

  const above = entries[index - 1].item
  return {item: item.id, target: above.id, position: above.text.length}
}

// Das Ziel, in das ↑ (`direction` -1) oder ↓ (1) wechselt: der sichtbare
// Eintrag darüber oder darunter, vom ersten Eintrag aus der Titel und vom
// Titel aus der erste Eintrag. `null`, wenn es dort keines gibt.
export function neighborTarget(view, target, direction) {
  const targets = [TITLE, ...visibleEntries(view).map(({item}) => item.id)]
  const index = targets.indexOf(target)
  if (index === -1) return null

  return targets[index + direction] ?? null
}

// Die sichtbaren Einträge in der Reihenfolge der Anzeige, je mit Elternteil
// und sichtbarem Vorgänger unter demselben Elternteil.
function visibleEntries(view) {
  const entries = []

  const visit = (items, parent) => {
    let previous = null

    for (const item of items.filter(visible)) {
      entries.push({item, parent, previous})
      visit(item.children, item.id)
      previous = item.id
    }
  }

  visit(view.items, null)
  return entries
}

function visible(item) {
  return !item.deleted
}

// Ob eine Taste rückgängig macht (`"undo"`, Strg/Cmd+Z) oder wiederholt
// (`"redo"`, Strg/Cmd+Shift+Z), oder `null`. `keys` trägt `key` und die
// Zusatztasten wie ein `KeyboardEvent`.
export function historyAction({key, ctrlKey, metaKey, shiftKey, altKey}) {
  if (key.toLowerCase() !== "z" || !(ctrlKey || metaKey) || altKey) return null
  return shiftKey ? "redo" : "undo"
}

// Ob eine Eingabe das Rückgängig (`"undo"`) oder Wiederholen (`"redo"`) des
// Browsers ist, etwa aus dem Menü, oder `null`; `inputType` wie in einem
// `InputEvent`.
export function historyInputAction(inputType) {
  if (inputType === "historyUndo") return "undo"
  if (inputType === "historyRedo") return "redo"
  return null
}
