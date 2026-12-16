// Das Sync-Modul im Browser. Reines JavaScript ohne DOM: Es zeigt eigene
// Änderungen sofort an, reicht sie einzeln ein und arbeitet fremde
// Änderungen dazwischen ein.
//
// Daneben hält es den eigenen Cursor und die Cursor der anderen
// Verbindungen. Die anderen stehen im bestätigten Stand und werden mit jeder
// Änderung umgerechnet, in der Anzeige auch an den wartenden eigenen.
//
// Außerdem hält es die offenen Lösch-Hinweise (`notices`): Löscht ein anderer
// Bearbeiter den Zweig mit dem eigenen Cursor, entsteht einer; Schließen und
// Wiederherstellen nehmen ihn weg. Ein voller Stand (`load`) lässt sie stehen.
//
// Der Aufrufer, der Hook, schuldet dem Modul zweierlei: Was `nextSubmission`
// und `nextCursorReport` liefern, schickt er ab, denn der Aufruf markiert es
// als unterwegs. Und wirft `accepted`, weicht der Stand vom Server ab; dann holt
// er mit einem erneuten Beitritt einen vollen Stand und übergibt ihn an
// `load`.

import {
  applyChange,
  applySplitToDeleted,
  applyTextToDeleted,
  transform,
  transformCursor,
  wellFormed,
} from "./core.mjs"
import {TITLE, firstVisible, fromWire, isDeleted, itemAbove, textOf, toWire} from "./state.mjs"
import {applyDelta, composeDeltas, invertDelta} from "./text.mjs"

export class Sync {
  #newId
  #newItemId
  #process = null
  #revision = 0
  #confirmed = null
  #queue = []
  #inFlight = false
  #display = null
  #cursor = null
  // Ob der eigene Cursor sich seit der letzten Meldung geändert haben kann.
  #cursorUnreported = false
  #connection = null
  // Die Bearbeiter der Verbindungen nach Verbindungs-ID.
  #editors = new Map()
  // Die offenen Lösch-Hinweise `{item, name, text}` in der Reihenfolge ihres
  // Entstehens, höchstens einer je Eintrag. Ein voller Stand verwirft sie
  // nicht.
  #notices = []

  // `newId` erzeugt die Kennung jeder neuen eigenen Änderung, `newItemId`
  // die ID jedes neu angelegten Eintrags, eine UUID in Kleinbuchstaben.
  constructor({
    newId = () => globalThis.crypto.randomUUID(),
    newItemId = () => globalThis.crypto.randomUUID(),
  } = {}) {
    this.#newId = newId
    this.#newItemId = newItemId
  }

  // Übernimmt einen vollen Stand in JSON-Form samt Prozess und Revision,
  // etwa beim Beitreten oder Neuverbinden, mit der eigenen Verbindungs-ID
  // `connection` und allen Verbindungen `connections` (`{id, editor,
  // cursor}`). Verwirft die Warteschlange, auch eine Änderung, die gerade
  // unterwegs ist; eine Antwort auf sie ignoriert `rejected` danach, und
  // eine spätere Annahme zählt `accepted` als fremde Änderung. Die
  // Verbindung ist neu; ein eigener Cursor wird deshalb erneut gemeldet.
  // Die offenen Lösch-Hinweise bleiben stehen.
  load({process, revision, state, connection = null, connections = []}) {
    this.#process = process
    this.#revision = revision
    this.#confirmed = fromWire(state)
    this.#queue = []
    this.#inFlight = false
    this.#connection = connection
    this.#editors = new Map(connections.map(({id, editor}) => [id, editor]))
    this.#cursorUnreported ||= this.#cursor !== null
    this.#refresh()
  }

  // Der angezeigte Stand in JSON-Form: der bestätigte Stand mit allen
  // wartenden eigenen Änderungen, die darauf gelten.
  view() {
    return toWire(this.#display)
  }

  // Nimmt eine eigene Eingabe auf: ein Delta am Ziel `target`, formuliert
  // auf dem angezeigten Stand (`view`). `cursor` ist der eigene Cursor
  // nach der Eingabe; fehlt er, wird der bisherige an der Eingabe
  // umgerechnet. Wirft einen `TypeError`, wenn die Änderung fehlerhaft
  // aufgebaut ist (`wellFormed`), und lässt den Stand dann unverändert.
  // Eine Eingabe, die in der Anzeige nicht gilt, wird trotzdem eingereiht
  // und erst vom Server abgelehnt.
  edit(target, delta, cursor) {
    const change = {type: "text", edits: [{target, delta}]}
    if (!wellFormed(change)) throw new TypeError("Text-Änderung ist fehlerhaft aufgebaut")

    if (cursor !== undefined) this.#cursor = cursor
    else if (this.#cursor) this.#cursor = transformCursor(this.#cursor, change, this.#display)
    this.#cursorUnreported = true

    const last = this.#queue.at(-1)

    if (this.#canMerge(last, change)) {
      last.change = {
        type: "text",
        edits: [{target, delta: composeDeltas(last.change.edits[0].delta, delta)}],
      }
    } else {
      this.#queue.push({id: this.#newId(), change})
    }

    this.#refresh()
  }

  // Legt einen leeren Eintrag unter `parent` an (`null` für die oberste
  // Ebene), direkt hinter dem Vorgänger `after`, ohne Vorgänger als ersten;
  // beides gemessen am angezeigten Stand. Mit `focus` steht der eigene
  // Cursor danach am Anfang des neuen Eintrags, sonst bleibt er, wo er ist.
  // Gibt die ID des neuen Eintrags zurück. Wie bei `edit` entscheidet allein
  // der Server, ob das Anlegen gilt.
  create({parent, after, focus = false}) {
    const item = this.#newItemId()
    const change = {type: "create", item, parent, after}
    if (!wellFormed(change)) throw new TypeError("Anlegen ist fehlerhaft aufgebaut")

    this.#queue.push({id: this.#newId(), change})

    if (focus) {
      this.#cursor = {target: item, anchor: 0, head: 0}
      this.#cursorUnreported = true
    }

    this.#refresh()
    return item
  }

  // Teilt den Eintrag `item` an der Stelle `position`, gemessen am
  // angezeigten Stand: Der Text ab der Stelle wird zu einem neuen Eintrag,
  // dem ersten Unter-Eintrag, wenn der geteilte welche hat, sonst seinem
  // nächsten Geschwister. Der eigene Cursor steht danach am Anfang des neuen
  // Eintrags. Gibt die ID des neuen Eintrags zurück. Wirft einen `TypeError`,
  // wenn die Änderung fehlerhaft aufgebaut ist. Wie bei `edit` entscheidet
  // allein der Server, ob das Teilen gilt.
  split({item, position}) {
    const newItem = this.#newItemId()
    const change = {type: "split", item, position, new_item: newItem}
    if (!wellFormed(change)) throw new TypeError("Teilen ist fehlerhaft aufgebaut")

    this.#queue.push({id: this.#newId(), change})
    this.#cursor = {target: newItem, anchor: 0, head: 0}
    this.#cursorUnreported = true

    this.#refresh()
    return newItem
  }

  // Verschiebt den Eintrag `item` samt allem darunter unter `parent` (`null`
  // für die oberste Ebene), direkt hinter den Vorgänger `after`, ohne
  // Vorgänger als ersten; alles gemessen am angezeigten Stand. Der eigene
  // Cursor bleibt, wo er ist, auch im verschobenen Eintrag. Wirft einen
  // `TypeError`, wenn die Änderung fehlerhaft aufgebaut ist. Wie bei `edit`
  // entscheidet allein der Server, ob das Verschieben gilt.
  move({item, parent, after}) {
    const change = {type: "move", item, parent, after}
    if (!wellFormed(change)) throw new TypeError("Verschieben ist fehlerhaft aufgebaut")

    this.#queue.push({id: this.#newId(), change})
    this.#refresh()
  }

  // Setzt abgehakt am Eintrag `item` auf `value`; der Hook schickt den
  // umgekehrten Wert dessen, was die Anzeige zeigt. Der eigene Cursor bleibt,
  // wo er ist. Wirft einen `TypeError`, wenn die Änderung fehlerhaft
  // aufgebaut ist. Wie bei `edit` entscheidet allein der Server, ob das
  // Abhaken gilt.
  check({item, value}) {
    const change = {type: "check", item, value}
    if (!wellFormed(change)) throw new TypeError("Abhaken ist fehlerhaft aufgebaut")

    this.#queue.push({id: this.#newId(), change})
    this.#refresh()
  }

  // Löscht den Eintrag `item` samt allem darunter, gemessen am angezeigten
  // Stand. Bliebe kein sichtbarer Eintrag, entsteht ein leerer Ersatz-Eintrag
  // mit frischer ID. Der eigene Cursor steht danach am Ende des sichtbaren
  // Eintrags über dem gelöschten, ohne solchen am Anfang des ersten Eintrags.
  // Wirft einen `TypeError`, wenn die Änderung fehlerhaft aufgebaut ist. Wie
  // bei `edit` entscheidet allein der Server, ob das Löschen gilt.
  delete({item}) {
    const change = {type: "delete", item, replacement: this.#newItemId()}
    if (!wellFormed(change)) throw new TypeError("Löschen ist fehlerhaft aufgebaut")

    const before = this.#display
    this.#queue.push({id: this.#newId(), change})
    this.#refresh()
    this.#placeAfterDelete(before, item)
  }

  // Stellt den gelöschten Eintrag `item` samt allem darunter an seinem
  // alten Platz wieder her und schließt den Lösch-Hinweis zu ihm. Der eigene
  // Cursor bleibt, wo er ist. Wirft einen `TypeError`, wenn die Änderung
  // fehlerhaft aufgebaut ist. Wie bei `edit` entscheidet allein der Server,
  // ob das Wiederherstellen gilt; lehnt er ab, bleibt der Hinweis geschlossen.
  restore({item}) {
    const change = {type: "restore", item}
    if (!wellFormed(change)) throw new TypeError("Wiederherstellen ist fehlerhaft aufgebaut")

    this.#queue.push({id: this.#newId(), change})
    this.dismiss({item})
    this.#refresh()
  }

  // Schließt den Lösch-Hinweis zum Eintrag `item`, falls es einen gibt. Der
  // Eintrag bleibt gelöscht.
  dismiss({item}) {
    this.#notices = this.#notices.filter((notice) => notice.item !== item)
  }

  // Verarbeitet eine angenommene Änderung aus dem Strom, eigene wie
  // fremde. Steht `id` vorn in der Warteschlange, ist es die eigene, die
  // unterwegs war; jede andere gilt als fremd und wird durch die
  // Warteschlange nachgezogen. Wirft, wenn `revision` nicht genau auf die
  // bisherige folgt oder die Änderung auf dem bestätigten Stand nicht gilt;
  // der Stand bleibt dann unverändert, und der Aufrufer muss neu beitreten.
  //
  // Löscht eine fremde Änderung den Zweig mit dem eigenen Cursor, entsteht
  // ein Lösch-Hinweis mit dem Namen des Absenders `sender` (`{connection,
  // editor}`), außer der Absender ist der eigene Bearbeiter, etwa in einem
  // anderen Fenster.
  accepted({revision, id, change, sender}) {
    if (revision !== this.#revision + 1) {
      throw new Error(`Revision ${revision} folgt nicht auf ${this.#revision}`)
    }

    this.#confirmed = this.#applyConfirmed(change)
    this.#revision = revision

    // Löscht die fremde Änderung den Zweig mit dem eigenen Cursor, rückt
    // dieser wie nach eigenem Löschen nach oben. Dazu zählt ein Cursor in
    // einem Eintrag, den erst ein wartendes eigenes Teilen anlegt: Am
    // gelöschten Eintrag teilt die Anzeige verborgen und hängt den neuen
    // darunter (`#refresh`).
    const before = this.#display
    let deleted = null

    if (this.#queue[0]?.id === id) {
      this.#queue.shift()
      this.#inFlight = false
      this.#refresh()
    } else {
      const after = this.#passThroughQueue(change)

      if (this.#cursor) {
        this.#cursor = transformCursor(this.#cursor, after, before)
        if (this.#cursor === null) deleted = after.item
      }

      const cursor = this.#cursor
      this.#refresh()
      if (cursor !== null && transformCursor(cursor, after, this.#display) === null) deleted = after.item
    }

    if (deleted !== null) {
      this.#placeAfterDelete(before, deleted)
      if (!this.#ownEditor(sender)) this.#notify(deleted, sender.editor.name, textOf(before, deleted))
    }
  }

  // Die offenen Lösch-Hinweise `{item, name, text}`: der gelöschte Eintrag,
  // der Name des Löschenden und der Text, den der Eintrag zuletzt in der
  // Anzeige hatte.
  notices() {
    return this.#notices.map((notice) => ({...notice}))
  }

  // Setzt den eigenen Cursor `{target, anchor, head}`, gemessen am
  // angezeigten Stand, oder leert ihn mit `null`.
  select(cursor) {
    if (sameCursor(cursor, this.#cursor)) return

    this.#cursor = cursor
    this.#cursorUnreported = true
    this.#refresh()
  }

  // Der eigene Cursor im angezeigten Stand oder `null`.
  cursor() {
    return this.#cursor
  }

  // Verarbeitet die Ablehnung der Änderung, die unterwegs war: Sie
  // verschwindet aus Warteschlange und Anzeige, und die nächste kann
  // hinaus. Eine Ablehnung mit einer anderen Kennung, etwa für eine
  // Einreichung, die ein voller Stand verworfen hat, wird ignoriert.
  rejected({id}) {
    if (this.#queue[0]?.id !== id) return

    const {change} = this.#queue.shift()
    this.#inFlight = false
    this.#withdraw(change)
    this.#refresh()
  }

  // Gibt die Meldung des eigenen Cursors `{process, revision, cursor}`
  // zurück, gemessen auf dem bestätigten Stand, oder `null`, wenn er sich
  // seit der letzten Meldung nicht geändert hat oder eine eigene Änderung
  // wartet; dann ist der angezeigte Stand keiner, den der Server hatte. So
  // ersetzt die jüngste Auswahl eine noch nicht gemeldete. Kein reines
  // Nachsehen: Der Aufrufer muss die Meldung abschicken.
  nextCursorReport() {
    if (!this.#cursorUnreported || this.#queue.length > 0) return null

    this.#cursorUnreported = false
    return {process: this.#process, revision: this.#revision, cursor: this.#cursor}
  }

  // Übernimmt den Cursor einer anderen Verbindung aus dem Strom, auf die
  // Revision `revision` nachgezogen; `null` leert ihn. Ein Cursor aus der
  // Zeit vor dem geladenen Stand gilt nicht mehr, der Stand enthält ihn
  // schon nachgezogen.
  cursorMoved({connection, cursor, revision}) {
    if (revision !== this.#revision || connection === this.#connection) return

    this.#confirmed = withCursor(this.#confirmed, connection, cursor)
    this.#refresh()
  }

  // Eine andere Verbindung `{id, editor, cursor}` ist gekommen.
  joined({connection}) {
    if (connection.id === this.#connection) return

    this.#editors.set(connection.id, connection.editor)
    // Ohne Cursor bleibt ein schon bekannter stehen: Ereignisse aus der Zeit
    // vor dem geladenen Stand können noch nach ihm ankommen.
    if (connection.cursor) {
      this.#confirmed = withCursor(this.#confirmed, connection.id, connection.cursor)
      this.#refresh()
    }
  }

  // Eine andere Verbindung ist gegangen; mit ihr geht ihr Cursor.
  left({id}) {
    this.#editors.delete(id)
    this.#confirmed = withCursor(this.#confirmed, id, null)
    this.#refresh()
  }

  // Die Cursor der anderen Verbindungen im angezeigten Stand, als
  // `{connection, editor, cursor}`. Jede Verbindung hat ihren eigenen; ein
  // Cursor, dessen Ziel die Anzeige nicht zeigt, fehlt.
  others() {
    const others = []

    for (const [connection, cursor] of Object.entries(this.#display.cursors)) {
      const editor = this.#editors.get(connection)
      if (connection === this.#connection || !editor) continue

      const fitted = fitCursor(this.#display, cursor)
      if (fitted) others.push({connection, editor, cursor: fitted})
    }

    return others
  }

  // Gibt die nächste Einreichung `{id, process, revision, change}` zurück,
  // formuliert auf dem bestätigten Stand, oder `null`, solange eine
  // Änderung unterwegs ist oder nichts wartet. Kein reines Nachsehen: Der
  // Aufruf markiert die Änderung als unterwegs, und der Aufrufer muss sie
  // abschicken. Erst `accepted` oder `rejected` mit ihrer Kennung oder ein
  // voller Stand (`load`) gibt die nächste frei.
  nextSubmission() {
    if (this.#inFlight || this.#queue.length === 0) return null

    this.#inFlight = true
    const [{id, change}] = this.#queue
    return {id, process: this.#process, revision: this.#revision, change}
  }

  // Ob der Absender einer Änderung der eigene Bearbeiter ist, in dieser oder
  // einer anderen Verbindung.
  #ownEditor(sender) {
    const own = this.#editors.get(this.#connection)
    return sender.connection === this.#connection || (own !== undefined && sender.editor.id === own.id)
  }

  // Legt einen Lösch-Hinweis an; ein älterer zum selben Eintrag weicht ihm.
  #notify(item, name, text) {
    this.#notices = [...this.#notices.filter((notice) => notice.item !== item), {item, name, text}]
  }

  // Setzt den eigenen Cursor nach dem Löschen des Eintrags `item`, der im
  // angezeigten Stand `before` noch sichtbar war: ans Ende des sichtbaren
  // Eintrags darüber oder, wenn es keinen gibt oder er nicht mehr angezeigt
  // wird, an den Anfang des ersten Eintrags.
  #placeAfterDelete(before, item) {
    const above = itemAbove(before, item)
    const text = above === null ? undefined : textOf(this.#display, above)
    const first = firstVisible(this.#display)

    if (text !== undefined && !isDeleted(this.#display, above)) {
      this.#cursor = {target: above, anchor: text.length, head: text.length}
    } else {
      this.#cursor = first === null ? null : {target: first, anchor: 0, head: 0}
    }

    this.#cursorUnreported = true
  }

  // Eine neue Text-Änderung wird mit der letzten wartenden zusammengefasst,
  // wenn diese noch nicht unterwegs ist, nur dasselbe Ziel ändert und beide
  // in der Anzeige gelten. Sonst könnte eine ungültige Eingabe gültiges
  // Tippen in ihre Ablehnung mitnehmen.
  #canMerge(last, change) {
    if (!last || (this.#inFlight && last === this.#queue[0])) return false

    const [{target}] = change.edits
    return (
      last.applies &&
      last.change.type === "text" &&
      last.change.edits.length === 1 &&
      last.change.edits[0].target === target &&
      applyChange(this.#display, change).ok
    )
  }

  // Führt eine fremde Änderung der Reihe nach durch die Warteschlange. Die
  // fremde gilt dabei als früher eingereiht; jede wartende Änderung wird
  // durch ihre Fassung nach der fremden ersetzt. Gibt die Fassung der
  // fremden zurück, die nach allen wartenden gilt.
  //
  // Eine wartende Änderung, die die Anzeige überspringt, hinterlässt den
  // Stand unverändert; die Änderungen hinter ihr sind ohne sie formuliert.
  // Die fremde geht deshalb unverändert an ihr vorbei.
  #passThroughQueue(foreign) {
    let current = foreign

    for (const entry of this.#queue) {
      const [foreignAfter, entryAfter] = transform(current, entry.change)
      entry.change = entryAfter
      if (entry.applies) current = foreignAfter
    }

    return current
  }

  // Nimmt eine abgelehnte eigene Text-Änderung aus der Formulierung der
  // übrigen wartenden: Jede wartende ist auf dem Stand formuliert, den die
  // Änderungen vor ihr hinterlassen, also womöglich mit der abgelehnten. Sie
  // werden deshalb der Reihe nach an deren Umkehrung nachgezogen. Das
  // betrifft Tippen, das galt, als es eingegeben wurde, und erst abgelehnt
  // wird, weil jemand sein Ziel inzwischen gelöscht hat; wird das Ziel danach
  // wiederhergestellt, gilt das spätere Tippen ohne das abgelehnte. Text, der
  // zu der Änderung nicht passt, etwa eine abgelehnte Eingabe mit
  // Zeilenumbruch, galt nie; dann bleibt alles, wie es ist.
  //
  // Ein Paar an einem Eintrag, den der bestätigte Stand nicht kennt, etwa
  // aus einem abgelehnten eigenen Teilen, entfällt mit seinem Eintrag; die
  // übrigen Paare werden trotzdem zurückgenommen.
  #withdraw(change) {
    if (change.type !== "text") return

    const edits = []

    for (const {target, delta} of change.edits) {
      const text = textOf(this.#confirmed, target)
      if (text === undefined) continue
      if (!applyDelta(text, delta).ok) return
      edits.push({target, delta: invertDelta(delta, text)})
    }

    if (edits.length === 0) return

    let inverse = {type: "text", edits}

    // Wie in `#passThroughQueue` geht die Umkehrung an einer wartenden
    // Änderung, die die Anzeige überspringt, unverändert vorbei.
    for (const entry of this.#queue) {
      const [inverseAfter, entryAfter] = transform(inverse, entry.change)
      entry.change = entryAfter
      if (entry.applies) inverse = inverseAfter
    }
  }

  // Der Server hat die Änderung auf genau diesem Stand angenommen; gilt sie
  // hier nicht, weicht der bestätigte Stand von seinem ab.
  #applyConfirmed(change) {
    const result = applyChange(this.#confirmed, change)
    if (!result.ok) throw new Error(`Angenommene Änderung gilt nicht: ${result.error}`)
    return result.state
  }

  // Tippen an einem Eintrag, den jemand inzwischen gelöscht hat, ändert in
  // der Anzeige dessen verborgenen Text, und Teilen teilt ihn verborgen. So
  // bleibt jede wartende Änderung auf dem Stand formuliert, den die Anzeige
  // vor ihr zeigt, auch wenn der Eintrag danach wiederhergestellt oder das
  // Tippen abgelehnt wird.
  #refresh() {
    this.#display = this.#queue.reduce((state, entry) => {
      let result = applyChange(state, entry.change)
      if (!result.ok && result.error === "deleted_item" && entry.change.type === "text") {
        result = applyTextToDeleted(state, entry.change)
      } else if (!result.ok && result.error === "deleted_item" && entry.change.type === "split") {
        result = applySplitToDeleted(state, entry.change)
      }

      entry.applies = result.ok
      return result.ok ? result.state : state
    }, this.#confirmed)

    this.#cursor = fitCursor(this.#display, this.#cursor)
  }
}

function withCursor(state, connection, cursor) {
  const cursors = {...state.cursors}
  if (cursor) cursors[connection] = {target: cursor.target, anchor: cursor.anchor, head: cursor.head}
  else delete cursors[connection]
  return {...state, cursors}
}

function sameCursor(a, b) {
  if (a === null || b === null) return a === b
  return a.target === b.target && a.anchor === b.anchor && a.head === b.head
}

// Hält einen Cursor im angezeigten Stand: Gibt es sein Ziel dort nicht
// oder gilt es als gelöscht, ist er leer; Positionen hinter dem Textende
// rücken ans Ende. Das betrifft den Fall, dass eine eigene Änderung
// zurückspringt oder ein voller Stand die Warteschlange verwirft.
function fitCursor(state, cursor) {
  if (!cursor) return null

  const text = textOf(state, cursor.target)
  if (text === undefined || (cursor.target !== TITLE && isDeleted(state, cursor.target))) {
    return null
  }

  const fit = (position) => Math.min(position, text.length)
  return {target: cursor.target, anchor: fit(cursor.anchor), head: fit(cursor.head)}
}
