// Der Stand einer Liste im Browser: Titel, Einträge samt der Angabe
// „gelöscht“ und die Cursor der Verbindungen. Gegenstück zu
// `Listic.Organize.Outline.Sync.State`, mit derselben JSON-Form (`toWire`, `fromWire`):
//
//     {
//       "title": "Einkauf",
//       "items": [
//         {"id": "a", "text": "Milch", "checked": false, "deleted": false,
//          "children": [...]}
//       ],
//       "cursors": {"<Verbindungs-ID>": {"target": "a", "anchor": 0, "head": 5}}
//     }
//
// Intern hält der Stand die Einträge flach in einer `Map` nach ID und die
// Reihenfolge der Geschwister je Elternteil (`null` für die oberste Ebene).
// Ein Stand wird nie verändert; wer ihn ändert, baut einen neuen.

// Das Ziel einer Text-Änderung oder eines Cursors, das den Titel meint.
export const TITLE = "title"

// Liest einen Stand aus seiner JSON-Form. Fehlende Felder `checked`,
// `deleted`, `children` und `cursors` bekommen die leeren Werte.
export function fromWire(wire) {
  const items = new Map()
  const children = new Map([[null, []]])

  const visit = (list, parent) => {
    for (const item of list) {
      items.set(item.id, {
        id: item.id,
        text: item.text ?? "",
        checked: item.checked ?? false,
        deleted: item.deleted ?? false,
        parent,
      })

      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(item.id)
      visit(item.children ?? [], item.id)
    }
  }

  visit(wire.items ?? [], null)

  const cursors = {}
  for (const [connection, cursor] of Object.entries(wire.cursors ?? {})) {
    cursors[connection] = {target: cursor.target, anchor: cursor.anchor, head: cursor.head}
  }

  return {title: wire.title, items, children, cursors}
}

// Schreibt einen Stand in seine JSON-Form.
export function toWire(state) {
  const tree = (parent) =>
    (state.children.get(parent) ?? []).map((id) => {
      const item = state.items.get(id)

      return {
        id,
        text: item.text,
        checked: item.checked,
        deleted: item.deleted,
        children: tree(id),
      }
    })

  const cursors = {}
  for (const [connection, cursor] of Object.entries(state.cursors)) {
    cursors[connection] = {target: cursor.target, anchor: cursor.anchor, head: cursor.head}
  }

  return {title: state.title, items: tree(null), cursors}
}

// Der Text des Ziels, oder `undefined`, wenn es kein solches Ziel gibt.
export function textOf(state, target) {
  return target === TITLE ? state.title : state.items.get(target)?.text
}

// Setzt den Text des Ziels, das es geben muss.
export function putText(state, target, text) {
  if (target === TITLE) return {...state, title: text}

  const items = new Map(state.items)
  items.set(target, {...items.get(target), text})
  return {...state, items}
}

// Setzt abgehakt am Eintrag `id`, den es geben muss, auf `value`.
export function putChecked(state, id, value) {
  const items = new Map(state.items)
  items.set(id, {...items.get(id), checked: value})
  return {...state, items}
}

// Setzt die Angabe, ob der Eintrag `id`, den es geben muss, selbst gelöscht
// wurde.
export function putDeleted(state, id, value) {
  const items = new Map(state.items)
  items.set(id, {...items.get(id), deleted: value})
  return {...state, items}
}

// Ob die Liste mindestens einen sichtbaren, also nicht gelöschten Eintrag hat.
export function anyVisible(state) {
  return state.children.get(null).some((id) => !state.items.get(id).deleted)
}

// Fügt einen leeren Eintrag `id` unter `parent` ein (`null` für die oberste
// Ebene): direkt hinter `after`, ohne Vorgänger (`null`) als ersten. Der
// Vorgänger muss ein Unter-Eintrag von `parent` sein.
export function insertItem(state, id, parent, after) {
  const items = new Map(state.items)
  items.set(id, {id, text: "", checked: false, deleted: false, parent})

  const siblings = [...(state.children.get(parent) ?? [])]
  siblings.splice(after === null ? 0 : siblings.indexOf(after) + 1, 0, id)

  const children = new Map(state.children)
  children.set(parent, siblings)
  return {...state, items, children}
}

// Ob der Eintrag `id`, den es geben muss, sichtbare Unter-Einträge hat, also
// solche, die nicht selbst gelöscht wurden.
export function visibleChildren(state, id) {
  return (state.children.get(id) ?? []).some((child) => !state.items.get(child).deleted)
}

// Versetzt den Eintrag `id` samt allem darunter unter `parent` (`null` für
// die oberste Ebene): direkt hinter `after`, ohne Vorgänger (`null`) als
// ersten. Der Vorgänger muss ein Unter-Eintrag von `parent` sein; ist er der
// Eintrag selbst, bleibt dieser an seinem Platz.
export function moveItem(state, id, parent, after) {
  if (after === id) return state

  const item = state.items.get(id)
  const children = new Map(state.children)
  children.set(item.parent, children.get(item.parent).filter((child) => child !== id))

  const siblings = [...(children.get(parent) ?? [])]
  siblings.splice(after === null ? 0 : siblings.indexOf(after) + 1, 0, id)
  children.set(parent, siblings)

  const items = new Map(state.items)
  items.set(id, {...item, parent})
  return {...state, items, children}
}

// Verschmilzt den Eintrag `id` mit dem Eintrag `target`; beide muss es geben.
// Der Text von `id` kommt hinter den von `target`, die Unter-Einträge von
// `id` hängen in ihrer Reihenfolge als letzte unter `target`, und `id`
// verschwindet aus dem Stand. Cursor bleiben, wie sie sind.
export function mergeItem(state, id, target) {
  const {parent, text} = state.items.get(id)
  const moved = state.children.get(id) ?? []

  const items = new Map(state.items)
  items.delete(id)
  for (const child of moved) items.set(child, {...items.get(child), parent: target})
  items.set(target, {...items.get(target), text: items.get(target).text + text})

  const children = new Map(state.children)
  children.delete(id)
  children.set(parent, children.get(parent).filter((sibling) => sibling !== id))
  if (moved.length > 0) children.set(target, [...(children.get(target) ?? []), ...moved])

  return {...state, items, children}
}

// Der Eintrag `id` und alle Einträge über ihm, vom Eintrag aufwärts; für
// `null`, die oberste Ebene, keiner. Der Eintrag muss existieren.
export function selfAndAncestors(state, id) {
  const ids = []
  for (let current = id; current !== null; current = state.items.get(current).parent) ids.push(current)
  return ids
}

// Ob ein Eintrag als gelöscht gilt: Er selbst oder einer der Einträge über
// ihm wurde gelöscht. Der Eintrag muss existieren.
export function isDeleted(state, id) {
  const item = state.items.get(id)
  return item.deleted || (item.parent !== null && isDeleted(state, item.parent))
}

// Der sichtbare Eintrag direkt über dem sichtbaren Eintrag `id` in der
// Reihenfolge der Anzeige: der letzte sichtbare Eintrag im Zweig des
// sichtbaren Geschwisters davor, ohne solches das Elternteil, auf oberster
// Ebene ohne Vorgänger `null`.
export function itemAbove(state, id) {
  const {parent} = state.items.get(id)
  const siblings = state.children.get(parent)
  const previous = siblings
    .slice(0, siblings.indexOf(id))
    .findLast((sibling) => !state.items.get(sibling).deleted)

  return previous === undefined ? parent : lastInBranch(state, previous)
}

// Der erste sichtbare Eintrag der Liste oder `null`.
export function firstVisible(state) {
  return state.children.get(null).find((id) => !state.items.get(id).deleted) ?? null
}

function lastInBranch(state, id) {
  const last = (state.children.get(id) ?? []).findLast((child) => !state.items.get(child).deleted)
  return last === undefined ? id : lastInBranch(state, last)
}
