// Die Gestalt eines Stands: welche Einträge es gibt, wo und in welcher
// Reihenfolge sie hängen, ob sie selbst gelöscht oder abgehakt sind und ihr
// Text. Das Sync-Modul braucht sie, um eine Folge von Änderungen
// nachzuvollziehen und umzukehren, ohne den Stand je Änderung zu kopieren:
// Die Gestalt beginnt bei einem Stand, den sie nie verändert, und hält nur
// fest, worin sie von ihm abweicht. Jede Änderung kostet so nur, was sie an
// Einträgen und deren Geschwistern berührt.
//
// `apply` nimmt eine Änderung auf, wie `applyAnyway` sie anwendet, und lässt
// eine, die so nicht gilt, ohne Wirkung. Cursor kennt die Gestalt nicht.
//
// Eine abgezweigte Gestalt (`fork`) beginnt bei einer anderen Gestalt und
// hält ihre Abweichungen getrennt, bis `commit` sie in diese übernimmt; ohne
// `commit` bleibt die andere, wie sie war.

import {wellFormed} from "./core.mjs"
import {TITLE} from "./state.mjs"
import {applyDelta, splitText} from "./text.mjs"

const NONE = Object.freeze([])

export class Shape {
  // Die Gestalt, bei der eine abgezweigte beginnt, sonst `null`.
  #base = null
  // Der Stand, bei dem eine nicht abgezweigte beginnt, sonst `null`.
  #state = null
  #title
  // Abweichende Einträge `{id, parent, deleted, checked, text}` nach ID;
  // `null` für einen Eintrag, den ein Verschmelzen hat verschwinden lassen.
  // Ein Eintrag wird nie verändert, sondern ersetzt.
  #items = new Map()
  // Abweichende Unter-Einträge je Elternteil in ihrer Reihenfolge; eine
  // Liste gehört allein dieser Gestalt.
  #children = new Map()

  // `base` ist ein Stand oder, für `fork`, eine Gestalt.
  constructor(base) {
    if (base instanceof Shape) this.#base = base
    else this.#state = base
    this.#title = base instanceof Shape ? base.#title : base.title
  }

  // Eine Gestalt, die bei dieser beginnt.
  fork() {
    return new Shape(this)
  }

  // Übernimmt die Abweichungen einer abgezweigten Gestalt in die, bei der sie
  // beginnt. Danach weicht sie von ihr nicht mehr ab.
  commit() {
    const base = this.#base
    for (const [id, item] of this.#items) base.#items.set(id, item)
    for (const [parent, children] of this.#children) base.#children.set(parent, children)
    base.#title = this.#title
    this.#items = new Map()
    this.#children = new Map()
  }

  // Ob es den Eintrag `id` gibt.
  has(id) {
    return this.#item(id) !== undefined
  }

  // Der Eintrag `id` als `{id, parent, deleted, checked, text}` oder
  // `undefined`; ein Eintrag bleibt, wie er ist, auch wenn die Gestalt sich
  // ändert.
  item(id) {
    return this.#item(id)
  }

  // Der Text des Ziels, des Titels oder eines Eintrags, oder `undefined`.
  text(target) {
    return target === TITLE ? this.#title : this.#item(target)?.text
  }

  // Die Unter-Einträge von `parent` (`null` für die oberste Ebene) in ihrer
  // Reihenfolge, auch gelöschte. Nur zum Lesen.
  children(parent) {
    return this.#peekChildren(parent)
  }

  // Der Eintrag `id` und alle Einträge über ihm, vom Eintrag aufwärts, wie
  // `selfAndAncestors` am Stand. Den Eintrag muss es geben.
  selfAndAncestors(id) {
    const ids = []
    for (let current = id; current !== null; current = this.#item(current).parent) ids.push(current)
    return ids
  }

  // Der Platz des Eintrags `id`, den es geben muss, wie Verschieben ihn
  // nennt: Elternteil und sichtbares Geschwister davor oder `null`.
  placeOf(id) {
    const {parent} = this.#item(id)
    const siblings = this.#peekChildren(parent)
    const after = siblings.slice(0, siblings.indexOf(id)).findLast((sibling) => !this.#item(sibling).deleted)
    return {parent, after: after ?? null}
  }

  // Ob der Eintrag `id`, den es geben muss, Unter-Einträge hat, die nicht
  // selbst gelöscht wurden.
  visibleChildren(id) {
    return this.#peekChildren(id).some((child) => !this.#item(child).deleted)
  }

  // Nimmt die Änderung auf, wie `applyAnyway` sie anwendet, und gibt zurück,
  // ob sie gilt; sonst bleibt die Gestalt, wie sie ist.
  apply(change) {
    if (!wellFormed(change)) return false

    switch (change.type) {
      case "text":
        return this.#text(change)
      case "create":
        return this.#create(change)
      case "move":
        return this.#move(change)
      case "check":
        return this.#check(change)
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
      const text = this.text(target)
      if (text === undefined) return false

      const result = applyDelta(text, delta)
      if (!result.ok) return false
      texts.set(target, result.text)
    }

    for (const [target, text] of texts) {
      if (target === TITLE) this.#title = text
      else this.#put(target, {text})
    }
    return true
  }

  #create({item, parent, after}) {
    if (this.has(item) || !this.#placeable(parent, after)) return false
    this.#insert(item, parent, after, "")
    return true
  }

  // Steht der Eintrag hinter sich selbst, bleibt er an seinem Platz.
  #move({item, parent, after}) {
    if (!this.#live(item) || !this.#placeable(parent, after)) return false
    if (parent !== null && this.#within(parent, item)) return false
    if (after === item) return true

    const record = this.#item(item)
    this.#remove(record.parent, item)
    this.#place(parent, after, item)
    this.#put(item, {parent})
    return true
  }

  #check({item, value}) {
    if (!this.#live(item)) return false
    this.#put(item, {checked: value})
    return true
  }

  // Bleibt kein sichtbarer Eintrag, entsteht der Ersatz-Eintrag als erster
  // auf oberster Ebene; ist seine ID vergeben, gilt das Löschen nicht.
  #delete({item, replacement}) {
    if (!this.#live(item)) return false

    const remains = this.#peekChildren(null).some((id) => id !== item && !this.#item(id).deleted)
    if (!remains && this.has(replacement)) return false

    this.#put(item, {deleted: true})
    if (!remains) this.#insert(replacement, null, null, "")
    return true
  }

  #restore({item}) {
    const record = this.#item(item)
    if (!record?.deleted) return false
    if (record.parent !== null && this.#deleted(record.parent)) return false

    this.#put(item, {deleted: false})
    return true
  }

  // Ein gelöschter Eintrag bekommt den neuen als ersten Unter-Eintrag, ein
  // sichtbarer mit sichtbaren Unter-Einträgen ebenso, sonst wird er sein
  // nächstes Geschwister.
  #split({item, position, new_item: newItem}) {
    const record = this.#item(item)
    if (!record || this.has(newItem)) return false

    const result = splitText(record.text, position)
    if (!result.ok) return false

    const under = this.#deleted(item) || this.visibleChildren(item)
    this.#put(item, {text: result.front})
    if (under) this.#insert(newItem, item, null, result.back)
    else this.#insert(newItem, record.parent, item, result.back)
    return true
  }

  // Die Unter-Einträge des verschwindenden Eintrags hängen danach in ihrer
  // Reihenfolge als letzte unter dem Ziel.
  #merge({item, target, position}) {
    if (!this.#live(item) || !this.#live(target)) return false
    if (this.#within(target, item)) return false

    const record = this.#item(item)
    const into = this.#item(target)
    if (into.text.length !== position) return false

    const moved = this.#peekChildren(item)
    this.#remove(record.parent, item)
    if (moved.length > 0) this.#childrenOf(target).push(...moved)
    for (const child of moved) this.#put(child, {parent: target})

    this.#children.set(item, [])
    this.#items.set(item, null)
    this.#put(target, {text: into.text + record.text})
    return true
  }

  // Elternteil und Vorgänger für Anlegen und Verschieben: Beide gibt es
  // sichtbar, und der Vorgänger hängt unter dem Elternteil.
  #placeable(parent, after) {
    if (parent !== null && !this.#live(parent)) return false
    return after === null || (this.#live(after) && this.#item(after).parent === parent)
  }

  #item(id) {
    const own = this.#items.get(id)
    if (own !== undefined) return own ?? undefined
    return this.#base ? this.#base.#item(id) : this.#state.items.get(id)
  }

  #put(id, fields) {
    this.#items.set(id, {...this.#item(id), ...fields})
  }

  #insert(id, parent, after, text) {
    this.#items.set(id, {id, text, checked: false, deleted: false, parent})
    this.#place(parent, after, id)
  }

  // Setzt `id` unter `parent` direkt hinter `after`, ohne Vorgänger als
  // ersten.
  #place(parent, after, id) {
    const siblings = this.#childrenOf(parent)
    siblings.splice(after === null ? 0 : siblings.indexOf(after) + 1, 0, id)
  }

  #remove(parent, id) {
    const siblings = this.#childrenOf(parent)
    siblings.splice(siblings.indexOf(id), 1)
  }

  // Die Unter-Einträge zum Ändern; beim ersten Mal übernommen.
  #childrenOf(parent) {
    if (!this.#children.has(parent)) this.#children.set(parent, [...this.#peekChildren(parent)])
    return this.#children.get(parent)
  }

  // Die Unter-Einträge zum Lesen, ohne sie zu übernehmen.
  #peekChildren(parent) {
    const own = this.#children.get(parent)
    if (own !== undefined) return own
    return this.#base ? this.#base.#peekChildren(parent) : (this.#state.children.get(parent) ?? NONE)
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
}
