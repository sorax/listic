// Was Enter, ↑ und ↓ auf der Listen-Seite tun, ohne DOM. Der Hook liest
// die Tasten und reicht das Ergebnis an das Sync-Modul oder setzt den
// Cursor; entschieden wird hier, am angezeigten Stand in JSON-Form. Wie
// überall zählen nur sichtbare, also nicht gelöschte Einträge als
// Unter-Einträge, Geschwister, Vorgänger und Nachbarn.

const TITLE = "title"

// Was Enter am eigenen Cursor tut, oder `null`, wenn es nichts tut:
//
// - `{create: {parent, after, focus}}` legt einen leeren Eintrag an
//   (`Sync#create`). Am Textende direkt darunter auf derselben Ebene, oder
//   als ersten Unter-Eintrag, wenn der Eintrag welche hat; der Cursor steht
//   danach im neuen (`focus`). Am Textanfang eines Eintrags mit Text darüber;
//   der Cursor bleibt beim Text.
// - `{focus: cursor}` setzt den Cursor, ohne Änderung: im Titel, auch mit
//   einer Auswahl, an den Anfang des ersten Eintrags.
//
// Mitten im Text und mit einer Auswahl in einem Eintrag tut Enter nichts.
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

  return null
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
