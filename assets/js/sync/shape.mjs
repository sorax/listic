// Die Gestalt eines Stands: welche Einträge es gibt, wo sie hängen, ob sie
// selbst gelöscht sind und ihr Text. Das Sync-Modul braucht sie, um eine
// Folge von Änderungen nachzuvollziehen, ohne den Stand je Änderung zu
// kopieren: Die Gestalt beginnt bei einem Stand, den sie nie verändert, und
// hält nur fest, worin sie von ihm abweicht. Jede Änderung kostet so nur,
// was sie an Einträgen berührt.
//
// `apply` nimmt eine Änderung auf, wie `applyAnyway` sie anwendet, und lässt
// eine, die so nicht gilt, ohne Wirkung. Haken und Cursor kennt die Gestalt
// nicht; sie ändern nicht, welche Einträge es gibt und wo sie hängen.

import {wellFormed} from "./core.mjs"
import {TITLE} from "./state.mjs"
import {applyDelta, splitText} from "./text.mjs"

export class Shape {
  #state
  #title
  // Abweichende Einträge `{parent, deleted, text}` nach ID; `null` für einen
  // Eintrag, den ein Verschmelzen hat verschwinden lassen.
  #items = new Map()
  // Abweichende Unter-Einträge je Elternteil als Menge; die Reihenfolge
  // zählt für die Gestalt nicht.
  #children = new Map()

  constructor(state) {
    this.#state = state
    this.#title = state.title
  }

  // Ob es den Eintrag `id` gibt.
  has(id) {
    return this.#item(id) !== undefined
  }

  // Der Eintrag `id` und alle Einträge über ihm, vom Eintrag aufwärts, wie
  // `selfAndAncestors` am Stand. Den Eintrag muss es geben.
  selfAndAncestors(id) {
    const ids = []
    for (let current = id; current !== null; current = this.#item(current).parent) ids.push(current)
    return ids
  }

  apply(change) {
    if (!wellFormed(change)) return

    switch (change.type) {
      case "text":
        return this.#text(change)
      case "create":
        return this.#create(change)
      case "move":
        return this.#move(change)
      case "delete":
        return this.#delete(change)
      case "restore":
        return this.#restore(change)
      case "split":
        return this.#split(change)
      case "merge":
        return this.#merge(change)
    }
  }

  // Alle Paare gelten, auch an gelöschten Einträgen, oder keines.
  #text({edits}) {
    const texts = new Map()

    for (const {target, delta} of edits) {
      const text = target === TITLE ? this.#title : this.#item(target)?.text
      if (text === undefined) return

      const result = applyDelta(text, delta)
      if (!result.ok) return
      texts.set(target, result.text)
    }

    for (const [target, text] of texts) {
      if (target === TITLE) this.#title = text
      else this.#put(target, {text})
    }
  }

  #create({item, parent, after}) {
    if (this.has(item) || !this.#placeable(parent, after)) return
    this.#insert(item, parent, "")
  }

  #move({item, parent, after}) {
    if (!this.#live(item) || !this.#placeable(parent, after)) return
    if (parent !== null && this.#within(parent, item)) return
    if (after === item) return

    const record = this.#item(item)
    this.#childrenOf(record.parent).delete(item)
    this.#childrenOf(parent).add(item)
    this.#put(item, {parent})
  }

  // Bleibt kein sichtbarer Eintrag, entsteht der Ersatz-Eintrag; ist seine ID
  // vergeben, gilt das Löschen nicht.
  #delete({item, replacement}) {
    if (!this.#live(item)) return

    this.#put(item, {deleted: true})
    if (this.#anyVisible()) return

    if (this.has(replacement)) this.#put(item, {deleted: false})
    else this.#insert(replacement, null, "")
  }

  #restore({item}) {
    const record = this.#item(item)
    if (!record?.deleted) return
    if (record.parent !== null && this.#deleted(record.parent)) return

    this.#put(item, {deleted: false})
  }

  // Ein gelöschter Eintrag bekommt den neuen als ersten Unter-Eintrag, ein
  // sichtbarer mit sichtbaren Unter-Einträgen ebenso, sonst wird er sein
  // nächstes Geschwister.
  #split({item, position, new_item: newItem}) {
    const record = this.#item(item)
    if (!record || this.has(newItem)) return

    const result = splitText(record.text, position)
    if (!result.ok) return

    const under = this.#deleted(item) || this.#visibleChildren(item)
    this.#put(item, {text: result.front})
    this.#insert(newItem, under ? item : record.parent, result.back)
  }

  // Die Unter-Einträge des verschwindenden Eintrags hängen danach unter dem
  // Ziel.
  #merge({item, target, position}) {
    if (!this.#live(item) || !this.#live(target)) return
    if (this.#within(target, item)) return

    const record = this.#item(item)
    const into = this.#item(target)
    if (into.text.length !== position) return

    this.#childrenOf(record.parent).delete(item)
    for (const child of this.#childrenOf(item)) {
      this.#put(child, {parent: target})
      this.#childrenOf(target).add(child)
    }

    this.#children.set(item, new Set())
    this.#items.set(item, null)
    this.#put(target, {text: into.text + record.text})
  }

  // Elternteil und Vorgänger für Anlegen und Verschieben: Beide gibt es
  // sichtbar, und der Vorgänger hängt unter dem Elternteil.
  #placeable(parent, after) {
    if (parent !== null && !this.#live(parent)) return false
    return after === null || (this.#live(after) && this.#item(after).parent === parent)
  }

  #item(id) {
    const own = this.#items.get(id)
    if (own === undefined) return this.#state.items.get(id)
    return own ?? undefined
  }

  #put(id, fields) {
    this.#items.set(id, {...this.#item(id), ...fields})
  }

  #insert(id, parent, text) {
    this.#items.set(id, {parent, deleted: false, text})
    this.#childrenOf(parent).add(id)
  }

  // Die Unter-Einträge zum Ändern; beim ersten Mal aus dem Stand übernommen.
  #childrenOf(parent) {
    if (!this.#children.has(parent)) this.#children.set(parent, new Set(this.#state.children.get(parent) ?? []))
    return this.#children.get(parent)
  }

  // Die Unter-Einträge zum Lesen, ohne sie zu übernehmen.
  #peekChildren(parent) {
    return this.#children.get(parent) ?? this.#state.children.get(parent) ?? []
  }

  // Den Eintrag gibt es, und er gilt nicht als gelöscht.
  #live(id) {
    return this.has(id) && !this.#deleted(id)
  }

  // Ob der Eintrag, den es geben muss, oder einer über ihm gelöscht wurde.
  #deleted(id) {
    for (let current = id; current !== null; ) {
      const record = this.#item(current)
      if (record.deleted) return true
      current = record.parent
    }
    return false
  }

  // Ob der Eintrag `id`, den es geben muss, `item` selbst ist oder unter ihm
  // hängt.
  #within(id, item) {
    for (let current = id; current !== null; current = this.#item(current).parent) {
      if (current === item) return true
    }
    return false
  }

  #visibleChildren(id) {
    for (const child of this.#peekChildren(id)) if (!this.#item(child).deleted) return true
    return false
  }

  #anyVisible() {
    return this.#visibleChildren(null)
  }
}
