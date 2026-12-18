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
// Und es führt den Verlauf der eigenen Schritte für Rückgängig (`undo`) und
// Wiederholen (`redo`). Jede eigene Änderung wird ein Schritt aus ihrer
// Umkehrung; zusammenhängendes Tippen im selben Ziel ohne Pause von mehr als
// einer Sekunde und ohne Cursorsprung bleibt ein Schritt. Rückgängig und
// Wiederholen reichen die Änderungen eines Schritts als gewöhnliche neue ein,
// und deren Umkehrung wird der Gegenschritt; lehnt der Server eine davon ab,
// gehen die übrigen nicht mehr hinaus, und der Gegenschritt enthält nur das
// Angenommene. Fremde Änderungen werden durch beide Stapel nachgezogen, und
// ein Schritt, der eine fremde Änderung überschreiben würde, entfällt; ein
// voller Stand leert den Verlauf.
//
// Reißt die Verbindung ab (`disconnected`), nimmt es weiter Eingaben in die
// Warteschlange auf; nach 30 Sekunden ohne Verbindung gilt die Liste als
// gesperrt (`locked`), bis ein Beitreten gelingt. Danach nennt es zum
// Beitreten Prozess-Kennung und letzte Revision (`since`) und arbeitet die
// verpassten Änderungen der Antwort wie den Strom ab (`resume`), oder es
// übernimmt einen vollen Stand (`load`).
//
// Der Aufrufer, der Hook, schuldet dem Modul zweierlei: Was `nextSubmission`
// und `nextCursorReport` liefern, schickt er ab, denn der Aufruf markiert es
// als unterwegs. Und wirft `accepted`, weicht der Stand vom Server ab; dann holt
// er mit einem erneuten Beitritt einen vollen Stand und übergibt ihn an
// `load`.

import {
  applyAnyway,
  applyChange,
  transform,
  transformCursor,
  wellFormed,
} from "./core.mjs"
import {TITLE, firstVisible, fromWire, isDeleted, itemAbove, textOf, toWire} from "./state.mjs"
import {Shape} from "./shape.mjs"
import {applyDelta, composeDeltas, invertDelta, splitText} from "./text.mjs"

// Die längste Pause in Millisekunden, nach der Tippen noch zum selben
// Schritt gehört.
const TYPING_PAUSE = 1000

// Wie lange in Millisekunden nach einem Verbindungsabbruch Eingaben möglich
// bleiben.
const LOCK_AFTER = 30_000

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
  // Der Verlauf: die rückgängig machbaren und die wiederholbaren Schritte,
  // der jüngste zuletzt. Ein Schritt `{changes, owners}` hält die Änderungen,
  // die Rückgängig oder Wiederholen der Reihe nach einreicht, und je Änderung
  // die Kennung der eigenen Änderung, deren Umkehrung sie ist, auch einer aus
  // Rückgängig oder Wiederholen. Ein Tipp-Schritt, dessen Tippen in mehreren
  // Einreichungen hinausgeht, hält je Einreichung eine Änderung. Der jüngste
  // Schritt ist auf dem angezeigten Stand formuliert, jeder ältere auf dem
  // Stand, den der nächstjüngere hinterlässt.
  #undoable = []
  #redoable = []
  // Das Tippen, das den jüngsten Schritt bildet, `{step, target, at}`, oder
  // `null`; weiteres Tippen im selben Ziel ohne Pause und ohne Cursorsprung
  // gehört noch zu ihm.
  #typing = null
  // Seit wann die Verbindung abgerissen ist, oder `null`, solange sie steht.
  #offlineSince = null
  #now

  // `newId` erzeugt die Kennung jeder neuen eigenen Änderung, `newItemId`
  // die ID jedes neu angelegten Eintrags, eine UUID in Kleinbuchstaben, und
  // `now` die Uhrzeit in Millisekunden.
  constructor({
    newId = () => globalThis.crypto.randomUUID(),
    newItemId = () => globalThis.crypto.randomUUID(),
    now = () => Date.now(),
  } = {}) {
    this.#newId = newId
    this.#newItemId = newItemId
    this.#now = now
  }

  // Übernimmt einen vollen Stand in JSON-Form samt Prozess und Revision,
  // etwa beim Beitreten oder Neuverbinden, mit der eigenen Verbindungs-ID
  // `connection` und allen Verbindungen `connections` (`{id, editor,
  // cursor}`). Verwirft die Warteschlange, auch eine Änderung, die gerade
  // unterwegs ist; eine Antwort auf sie ignoriert `rejected` danach, und
  // eine spätere Annahme zählt `accepted` als fremde Änderung. Die
  // Verbindung ist neu; ein eigener Cursor wird deshalb erneut gemeldet.
  // Die offenen Lösch-Hinweise bleiben stehen. Die Verbindung steht danach
  // wieder. Gibt zurück, ob dabei eigene Eingaben verloren gehen, weil die
  // Warteschlange nicht leer war.
  load({process, revision, state, connection = null, connections = []}) {
    const lost = this.#queue.length > 0
    this.#offlineSince = null
    this.#process = process
    this.#revision = revision
    this.#confirmed = fromWire(state)
    this.#queue = []
    this.#inFlight = false
    this.#connection = connection
    this.#editors = new Map(connections.map(({id, editor}) => [id, editor]))
    this.#undoable = []
    this.#redoable = []
    this.#typing = null
    this.#cursorUnreported ||= this.#cursor !== null
    this.#refresh()
    return lost
  }

  // Prozess-Kennung und Revision des bestätigten Stands, wie ein erneutes
  // Beitreten sie nennt, um nur die verpassten Änderungen zu bekommen.
  since() {
    return {process: this.#process, revision: this.#revision}
  }

  // Übernimmt die Antwort auf ein erneutes Beitreten mit den verpassten
  // Änderungen `missed`, jede in der Form, die `accepted` nimmt. Es arbeitet
  // sie wie den Strom ab; die Änderung, die beim Abbruch unterwegs war,
  // gilt so als angenommen, wenn sie darunter steht, und geht sonst noch
  // einmal hinaus. Danach steht die Verbindung wieder: Sie ist neu, mit der
  // Verbindungs-ID `connection` und allen Verbindungen `connections` (`{id,
  // editor, cursor}`) auf der Revision `revision`; ein eigener Cursor wird
  // deshalb erneut gemeldet. Warteschlange, Verlauf und offene
  // Lösch-Hinweise bleiben.
  //
  // Wirft wie `accepted`, wenn die verpassten Änderungen nicht lückenlos an
  // den bestätigten Stand anschließen, auf ihm nicht gelten oder nicht bis
  // `revision` reichen; dann muss der Aufrufer einen vollen Stand holen.
  resume({revision, missed, connection = null, connections = []}) {
    for (const event of missed) this.accepted(event)

    if (this.#revision !== revision) {
      throw new Error(`Die verpassten Änderungen enden bei Revision ${this.#revision}, nicht bei ${revision}`)
    }

    this.#offlineSince = null
    this.#inFlight = false
    this.#connection = connection
    this.#editors = new Map(connections.map(({id, editor}) => [id, editor]))
    this.#confirmed = connections.reduce(
      (state, {id, cursor}) => (id === connection ? state : withCursor(state, id, cursor)),
      {...this.#confirmed, cursors: {}},
    )
    this.#cursorUnreported ||= this.#cursor !== null
    this.#refresh()
  }

  // Die Verbindung ist abgerissen. Eingaben kommen weiter in die
  // Warteschlange, bis die Liste nach 30 Sekunden gesperrt ist. Ein weiterer
  // Abbruch, bevor die Verbindung wieder steht, verlängert die Frist nicht.
  disconnected() {
    this.#offlineSince ??= this.#now()
  }

  // Ob die Liste gesperrt ist, weil die Verbindung seit 30 Sekunden fehlt.
  locked() {
    return this.lockDelay() === 0
  }

  // Die Millisekunden bis zur Sperre, `0`, wenn die Liste gesperrt ist, oder
  // `null`, solange die Verbindung steht.
  lockDelay() {
    if (this.#offlineSince === null) return null
    return Math.max(0, LOCK_AFTER - (this.#now() - this.#offlineSince))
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
      this.#record(change, last.id, target)
      last.change = {
        type: "text",
        edits: [{target, delta: composeDeltas(last.change.edits[0].delta, delta)}],
      }
    } else {
      const id = this.#newId()
      this.#record(change, id, target)
      this.#queue.push({id, change})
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

    this.#enqueue(change)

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

    this.#enqueue(change)
    this.#cursor = {target: newItem, anchor: 0, head: 0}
    this.#cursorUnreported = true

    this.#refresh()
    return newItem
  }

  // Verschmilzt den Eintrag `item` mit dem Ziel `target`, dem sichtbaren
  // Eintrag direkt darüber, dessen Text `position` lang ist; alles gemessen am
  // angezeigten Stand. Der Text von `item` kommt hinter den des Ziels, und
  // `item` verschwindet. Der eigene Cursor steht danach an der Nahtstelle.
  // Wirft einen `TypeError`, wenn die Änderung fehlerhaft aufgebaut ist. Wie
  // bei `edit` entscheidet allein der Server, ob das Verschmelzen gilt.
  merge({item, target, position}) {
    const change = {type: "merge", item, target, position}
    if (!wellFormed(change)) throw new TypeError("Verschmelzen ist fehlerhaft aufgebaut")

    this.#enqueue(change)
    this.#cursor = {target, anchor: position, head: position}
    this.#cursorUnreported = true

    this.#refresh()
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

    this.#enqueue(change)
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

    this.#enqueue(change)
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
    this.#enqueue(change)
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

    this.#enqueue(change)
    this.dismiss({item})
    this.#refresh()
  }

  // Rückgängig: reicht die Änderungen des jüngsten rückgängig machbaren
  // Schritts als gewöhnliche neue Änderungen ein; ihre Umkehrung wird ein
  // wiederholbarer Schritt. Gibt zurück, ob es einen Schritt gab.
  undo() {
    return this.#replay(this.#undoable, this.#redoable)
  }

  // Wiederholen: reicht die Änderungen des jüngsten wiederholbaren Schritts
  // ein, also die Umkehrung des Rückgängig, nicht die ursprüngliche
  // Änderung; ihre Umkehrung wird wieder rückgängig machbar. Gibt zurück, ob
  // es einen Schritt gab.
  redo() {
    return this.#replay(this.#redoable, this.#undoable)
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
  // Die fremde Änderung geht danach in der Fassung, die nach allen wartenden
  // gilt, getrennt durch die rückgängig machbaren und die wiederholbaren
  // Schritte, jeweils vom jüngsten zum ältesten. Ein Schritt, der sie
  // überschreiben würde, entfällt (`#passThroughHistory`).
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
    // darunter (`#refresh`). Zeigt die neue Anzeige den Eintrag nicht als
    // gelöscht, etwa wegen eines wartenden eigenen Wiederherstellens, bleibt
    // der Cursor, wo er ist.
    const before = this.#display
    let deleted = null

    if (this.#queue[0]?.id === id) {
      this.#queue.shift()
      this.#inFlight = false
      this.#refresh()
    } else {
      const {foreign: after, detour} = this.#passThroughQueue(change)

      if (this.#cursor) {
        this.#cursor = transformCursor(this.#cursor, after, before)
        if (this.#cursor === null) deleted = after.item
        for (const step of detour) this.#cursor &&= transformCursor(this.#cursor, step, before)
      }

      const cursor = this.#cursor
      this.#refresh()
      this.#passThroughHistory([after, ...detour], before)
      if (
        cursor !== null &&
        transformCursor(cursor, after, this.#display) === null &&
        isDeleted(this.#display, after.item)
      ) {
        deleted = after.item
      }
    }

    if (deleted !== null) {
      // Hatte ein wartendes eigenes Verschmelzen den gelöschten Eintrag in
      // der Anzeige verschwinden lassen und gilt es nun nicht mehr, zeigt
      // erst die neue Anzeige ihn wieder, als gelöscht.
      const shown = before.items.has(deleted) ? before : this.#display
      this.#placeAfterDelete(shown, deleted)
      if (!this.#ownEditor(sender)) this.#notify(deleted, sender.editor.name, textOf(shown, deleted))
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

    this.#typing = null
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
  //
  // Ihre Umkehrung verschwindet aus dem Verlauf (`#forget`), und ein
  // Schritt, der nur aus ihr bestand, mit ihr. Von einem Tipp-Schritt, dessen
  // übriges Tippen angenommen ist oder noch wartet, bleibt dieses Tippen.
  //
  // Gehört sie zu einem Rückgängig oder Wiederholen, gehen die übrigen
  // Änderungen dieses Schritts nicht mehr hinaus und verschwinden ebenso.
  // Was davor angenommen wurde, bleibt bestehen und bildet allein den
  // Gegenschritt; wurde nichts angenommen, entfällt er.
  rejected({id}) {
    if (this.#queue[0]?.id !== id) return

    const entry = this.#queue.shift()
    this.#inFlight = false
    this.#forget(entry.id, this.#withdraw(entry))

    while (entry.replay && this.#queue[0]?.replay === entry.replay) {
      const rest = this.#queue.shift()
      this.#forget(rest.id, this.#withdraw(rest))
    }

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

  // Reicht die Änderungen des jüngsten Schritts aus `from` ein und legt
  // ihre Umkehrung als Schritt auf `to`, je Änderung mit der Kennung ihrer
  // Einreichung; die Einreichungen tragen den Schritt als gemeinsame Marke
  // `replay` (`rejected`). Aufeinanderfolgende Text-Änderungen, etwa die
  // eines Tipp-Schritts, gehen als eine hinaus. Der eigene Cursor
  // steht danach bei Text an der Stelle der Änderung; sonst wird er an den
  // Änderungen umgerechnet und rückt, wenn sein Eintrag verschwindet, wie
  // nach eigenem Löschen nach oben.
  #replay(from, to) {
    const step = from.pop()
    if (!step) return false

    this.#typing = null
    const counter = {changes: [], owners: []}

    for (const change of composeTextRuns(step.changes)) {
      const id = this.#newId()
      const before = this.#display
      const inverse = inverseOf(change, before, this.#newItemId)
      if (inverse) {
        counter.changes.unshift(...inverse)
        counter.owners.unshift(...inverse.map(() => id))
      }

      const cursor = this.#cursor
      if (change.type === "text") this.#cursor = endOfText(change)
      else if (cursor) this.#cursor = transformCursor(cursor, change, before)

      this.#queue.push({id, change, replay: step})
      this.#refresh()
      if (cursor && this.#cursor === null && change.type === "delete") this.#placeAfterDelete(before, change.item)
    }

    if (counter.changes.length > 0) to.push(counter)
    this.#cursorUnreported = true
    return true
  }

  // Führt eine fremde Änderung samt Umweg (`changes`), formuliert auf dem
  // bisher angezeigten Stand `before`, getrennt durch die rückgängig
  // machbaren und die wiederholbaren Schritte, jeweils vom jüngsten zum
  // ältesten. Ein Schritt, der die fremde Änderung überschreiben würde
  // (`overwrites`), entfällt; die älteren werden dabei nachgezogen, als wäre
  // er rückgängig gemacht und gleich wiederholt worden (`passThroughSteps`).
  #passThroughHistory(changes, before) {
    const newItemId = this.#newItemId
    const undoable = passThroughSteps(changes, this.#undoable, {shape: new Shape(before), newItemId})
    const redoable = passThroughSteps(changes, this.#redoable, {shape: new Shape(before), newItemId})
    this.#undoable = this.#undoable.filter((step) => !undoable.has(step))
    this.#redoable = this.#redoable.filter((step) => !redoable.has(step))
    if (this.#typing && !this.#undoable.includes(this.#typing.step)) this.#typing = null
  }

  // Reiht eine neue eigene Änderung, die kein Tippen ist, als eigene
  // Einreichung ein und hält sie im Verlauf fest (`#record`).
  #enqueue(change) {
    const id = this.#newId()
    this.#record(change, id)
    this.#queue.push({id, change})
  }

  // Hält eine neue eigene Änderung, formuliert auf dem angezeigten Stand, im
  // Verlauf fest und leert die wiederholbaren Schritte. `owner` ist die
  // Kennung der wartenden Änderung, in die sie eingeht. In der Regel wird
  // ihre Umkehrung ein neuer rückgängig machbarer Schritt. Ist sie Tippen am
  // Ziel `typing` und setzt das Tippen des jüngsten Schritts fort, kommt ihre
  // Umkehrung stattdessen in diesen Schritt: zusammengefasst mit seiner
  // jüngsten Änderung, wenn diese zur selben Einreichung gehört, sonst als
  // neue jüngste Änderung. Gilt sie in der Anzeige nicht, entsteht nichts.
  #record(change, owner, typing = null) {
    this.#redoable = []

    const inverse = inverseOf(change, this.#display, this.#newItemId)
    const now = this.#now()
    let step = null

    if (inverse && typing !== null && this.#continuesTyping(typing, now)) {
      step = this.#typing.step
      if (step.owners[0] === owner) {
        step.changes[0] = composeText(inverse[0], step.changes[0])
      } else {
        step.changes.unshift(inverse[0])
        step.owners.unshift(owner)
      }
    } else if (inverse) {
      step = {changes: inverse, owners: inverse.map(() => owner)}
      this.#undoable.push(step)
    }

    this.#typing = typing !== null && step ? {step, target: typing, at: now} : null
  }

  #continuesTyping(target, now) {
    const typing = this.#typing
    return (
      typing !== null &&
      typing.target === target &&
      now - typing.at <= TYPING_PAUSE &&
      this.#undoable.at(-1) === typing.step
    )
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
  // wenn diese noch nicht unterwegs ist, nur dasselbe Ziel ändert, kein
  // Rückgängig oder Wiederholen ist und beide in der Anzeige gelten. Sonst
  // könnte eine ungültige Eingabe gültiges Tippen in ihre Ablehnung
  // mitnehmen.
  #canMerge(last, change) {
    if (!last || last.replay || (this.#inFlight && last === this.#queue[0])) return false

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
  // Eine wartende Änderung, die schon beim Einreihen nicht galt, etwa
  // Tippen mit Zeilenumbruch, hinterlässt den Stand unverändert; die
  // Änderungen hinter ihr sind ohne sie formuliert. Die fremde geht deshalb
  // unverändert an ihr vorbei. Eine, die beim Einreihen galt, zählt weiter
  // mit, auch wenn die Anzeige sie inzwischen überspringt: Die Änderungen
  // hinter ihr sind mit ihr formuliert.
  //
  // Verschmilzt die fremde Änderung denselben Eintrag wie ein wartendes
  // eigenes Verschmelzen, merkt sich dieses das für seine Ablehnung
  // (`#withdraw`). Verschmilzt sie ihn in ein anderes Ziel, gilt das eigene
  // nicht mehr, und der Text des Eintrags steht im fremden Ziel. Die
  // wartenden Änderungen dahinter sind aber mit dem Text im eigenen Ziel
  // formuliert. Sie werden deshalb zusätzlich an einem Umweg nachgezogen:
  // einem Teilen des eigenen Ziels an der Nahtstelle, das den Eintrag
  // wieder herauslöst, und dem fremden Verschmelzen. Gibt neben der Fassung
  // der fremden die Änderungen dieses Umwegs zurück, nach allen wartenden.
  #passThroughQueue(foreign) {
    let current = foreign
    let detour = []

    for (const entry of this.#queue) {
      const [foreignAfter, entryAfter] = transform(current, entry.change)
      entry.change = detour.reduce((change, step, index) => {
        const [stepAfter, changeAfter] = transform(step, change)
        if (entry.counts) detour[index] = stepAfter
        return changeAfter
      }, entryAfter)

      if (mergesSame(entry.change, current)) entry.mergedAway = true
      if (overtaken(entry.change, current)) {
        const {item, target, position} = entry.change
        detour = [
          ...detour,
          {type: "split", item: target, position, new_item: item},
          {type: "merge", item, target: current.target, position: current.position},
        ]
      }

      if (entry.counts) current = foreignAfter
    }

    return {foreign: current, detour}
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
  //
  // Ebenso nimmt es ein abgelehntes eigenes Verschmelzen mit seiner Umkehrung
  // heraus, einem Teilen des Ziels an der Stelle mit der ID des
  // verschmolzenen Eintrags: Tippen hinter der Nahtstelle zielt danach wieder
  // auf den unteren Eintrag. Hat schon ein anderer denselben Eintrag
  // verschmolzen, steht sein Text schon im Ziel, und alles bleibt, wie es
  // ist; ebenso, wenn das Verschmelzen schon beim Einreihen nicht galt.
  //
  // Ein abgelehntes eigenes Teilen wird nicht zurückgenommen: Tippen im
  // neuen Eintrag verschwindet mit ihm. Steht hinter ihm noch eine Änderung
  // am geteilten Eintrag, die mit dem kürzeren Text rechnet, etwa ein
  // Verschmelzen des neuen Eintrags zurück, kann der Server sie ablehnen.
  //
  // Gibt die Umkehrung in der Fassung nach allen wartenden Änderungen zurück,
  // also auf dem bisher angezeigten Stand, oder `null`.
  #withdraw(rejected) {
    let inverse = this.#inverse(rejected)
    if (inverse === null) return null

    // Wie in `#passThroughQueue` geht die Umkehrung an einer wartenden
    // Änderung, die schon beim Einreihen nicht galt, unverändert vorbei.
    for (const entry of this.#queue) {
      const [inverseAfter, entryAfter] = transform(inverse, entry.change)
      entry.change = entryAfter
      if (entry.counts) inverse = inverseAfter
    }

    return inverse
  }

  // Nimmt die Änderungen, die die zurückgezogene eigene Änderung mit der
  // Kennung `owner` umkehren, aus beiden Stapeln; ein Schritt ohne Änderungen
  // entfällt. Weil sie zuletzt in ihre Einreichung einging, folgen sie im
  // Verlauf aufeinander. Die Änderungen vor ihnen im Stapel, auch im selben
  // Schritt, und der ganze andere Stapel werden an der Umkehrung `inverse`
  // der Änderung nachgezogen, wie an einer fremden Änderung; `inverse` ist
  // auf dem bisher angezeigten Stand formuliert. Die Änderungen nach ihnen
  // sind auf dem Stand formuliert, den sie hinterlassen, also schon ohne die
  // zurückgezogene. Steht keine solche Änderung mehr im Verlauf, etwa weil
  // ihr Schritt schon rückgängig gemacht ist oder entfallen ist, werden beide
  // Stapel ganz nachgezogen.
  #forget(owner, inverse) {
    const owned = (step) => step.owners.includes(owner)

    if (inverse !== null) {
      passThroughSteps([inverse], this.#undoable, {until: owner})
      passThroughSteps([inverse], this.#redoable, {until: owner})
    }

    if (this.#typing && owned(this.#typing.step)) this.#typing = null

    const without = (steps) =>
      steps
        .map((step) => {
          if (!owned(step)) return step
          const kept = step.owners.map((other) => other !== owner)
          return {
            changes: step.changes.filter((_, index) => kept[index]),
            owners: step.owners.filter((_, index) => kept[index]),
          }
        })
        .filter((step) => step.changes.length > 0)

    this.#undoable = without(this.#undoable)
    this.#redoable = without(this.#redoable)
  }

  // Die Umkehrung einer abgelehnten eigenen Änderung auf dem bestätigten
  // Stand, wie `#withdraw` sie braucht, oder `null`, wenn es nichts
  // zurückzunehmen gibt.
  #inverse({change, counts, mergedAway}) {
    if (change.type === "merge") {
      const {item, target, position} = change
      return counts && !mergedAway ? {type: "split", item: target, position, new_item: item} : null
    }

    if (change.type !== "text") return null

    const edits = []

    for (const {target, delta} of change.edits) {
      const text = textOf(this.#confirmed, target)
      if (text === undefined) continue
      if (!applyDelta(text, delta).ok) return null
      edits.push({target, delta: invertDelta(delta, text)})
    }

    return edits.length === 0 ? null : {type: "text", edits}
  }

  // Der Server hat die Änderung auf genau diesem Stand angenommen; gilt sie
  // hier nicht, weicht der bestätigte Stand von seinem ab.
  #applyConfirmed(change) {
    const result = applyChange(this.#confirmed, change)
    if (!result.ok) throw new Error(`Angenommene Änderung gilt nicht: ${result.error}`)
    return result.state
  }

  // Tippen an einem Eintrag, den jemand inzwischen gelöscht hat, ändert in
  // der Anzeige dessen verborgenen Text, und Teilen teilt ihn verborgen. Ein
  // Verschmelzen gilt in der Anzeige auch dann, wenn der Eintrag inzwischen
  // Unter-Einträge hat oder ein anderer zwischen ihn und das Ziel gekommen
  // ist; bis zur Ablehnung bleibt Tippen hinter der Nahtstelle so, wo es war.
  // So bleibt jede wartende Änderung auf dem Stand formuliert, den die
  // Anzeige vor ihr zeigt, auch wenn der Eintrag danach wiederhergestellt
  // oder das Tippen abgelehnt wird. Ob eine Änderung beim Einreihen galt,
  // hält `counts` fest (`#passThroughQueue`).
  #refresh() {
    this.#display = this.#queue.reduce((state, entry) => {
      const result = applyAnyway(state, entry.change)
      entry.applies = result.ok
      entry.counts ??= result.ok
      return result.ok ? result.state : state
    }, this.#confirmed)

    this.#cursor = fitCursor(this.#display, this.#cursor)
  }
}

// Die Umkehrung einer Änderung, die auf `state` gilt: die Änderungen, die sie
// auf dem Stand danach zurücknehmen, oder `null`, wenn sie dort nicht gilt.
// Jedes Löschen bekommt eine frische Ersatz-ID von `newItemId`.
//
// Die Umkehrung eines Verschmelzens ist ein Teilen an der früheren Stelle
// mit der früheren ID des verschwundenen Eintrags. Legt das Teilen ihn
// woanders hin, als er stand, folgt ein Verschieben an den früheren Platz;
// war er abgehakt, folgt ein Abhaken.
// Eine Umkehrung, die nicht richtig aufgebaut wäre, etwa ein Teilen mit einer
// ID, die keine UUID ist, gibt es nicht.
function inverseOf(change, state, newItemId) {
  const result = applyChange(state, change)
  if (!result.ok) return null

  const inverse = inverseChanges(change, state, result.state, newItemId)
  return inverse.every(wellFormed) ? inverse : null
}

function inverseChanges(change, state, after, newItemId) {
  switch (change.type) {
    case "text": {
      const edits = change.edits.map(({target, delta}) => ({target, delta: invertDelta(delta, textOf(state, target))}))
      return [{type: "text", edits}]
    }
    case "create":
    case "restore":
      return [{type: "delete", item: change.item, replacement: newItemId()}]
    case "delete":
      return [{type: "restore", item: change.item}]
    case "check":
      return [{type: "check", item: change.item, value: state.items.get(change.item).checked}]
    case "move":
      return [{type: "move", item: change.item, ...placeOf(state, change.item)}]
    case "split":
      return [{type: "merge", item: change.new_item, target: change.item, position: change.position}]
    case "merge":
      return unmerge(change, state, after)
  }
}

function unmerge({item, target, position}, before, after) {
  const split = {type: "split", item: target, position, new_item: item}
  const changes = [split]
  const place = placeOf(before, item)
  const resplit = applyChange(after, split)

  if (resplit.ok && !samePlace(placeOf(resplit.state, item), place)) {
    changes.push({type: "move", item, ...place})
  }

  if (before.items.get(item).checked) changes.push({type: "check", item, value: true})
  return changes
}

// Der Platz eines sichtbaren Eintrags, wie Verschieben ihn nennt: Elternteil
// und sichtbares Geschwister davor oder `null`.
function placeOf(state, id) {
  const {parent} = state.items.get(id)
  const siblings = state.children.get(parent)
  const after = siblings.slice(0, siblings.indexOf(id)).findLast((sibling) => !state.items.get(sibling).deleted)

  return {parent, after: after ?? null}
}

function samePlace(one, other) {
  return one.parent === other.parent && one.after === other.after
}

// Zieht die Schritte `steps`, den jüngsten zuletzt, an den Änderungen
// `changes` nach, die der Reihe nach auf dem Stand gelten, auf dem der
// jüngste Schritt formuliert ist; sie gelten dabei als früher eingereiht.
// Sie gehen vom jüngsten Schritt zum ältesten und innerhalb eines Schritts in
// der Reihenfolge des Einreichens, mit `until` nur bis vor die erste
// Änderung, die zu dieser Kennung gehört.
//
// Ist `shape` die Gestalt des Stands, auf dem der jüngste Schritt vor dem
// Nachziehen formuliert ist, entfällt jeder Schritt, der die erste der
// Änderungen überschreiben würde (`overwrites`); zurück kommen die
// entfallenen Schritte, sonst keine. Die Gestalt nimmt dazu jeden Schritt
// auf, der bleibt, so dass sie stets den Stand zeigt, auf dem der nächste
// formuliert ist; ein Stand je Änderung kostete dagegen eine Kopie aller
// Einträge, und das bei jeder fremden Änderung für den ganzen Verlauf.
//
// Die ursprüngliche Änderung eines entfallenen Schritts bleibt bestehen; die
// älteren Schritte sind aber so formuliert, als wäre sie zurückgenommen. Sie
// werden deshalb zuerst an der Umkehrung der entfallenen Umkehrung
// nachgezogen, als wäre der Schritt vor der fremden Änderung rückgängig
// gemacht und gleich wiederholt worden, und erst danach an den Änderungen.
// Die Gestalt und die Änderungen bleiben dafür auf dem Stand vor dem
// entfallenen Schritt, in dem seine ursprüngliche Änderung weiter besteht;
// an ihm wird auch geprüft, ob ein älterer Schritt entfällt. Jedes Löschen
// in der Umkehrung bekommt eine frische Ersatz-ID von `newItemId`.
function passThroughSteps(changes, steps, {until, shape, newItemId} = {}) {
  const dropped = new Set()
  let current = changes
  // Die Umkehrungen der Umkehrungen entfallener Schritte, formuliert auf dem
  // Stand, auf dem der nächste Schritt formuliert ist.
  let redo = []

  for (const step of steps.toReversed()) {
    const ahead = current
    const fork = shape?.fork()
    const inverses = []
    let overwriting = false

    for (const [index, change] of step.changes.entries()) {
      if (until !== undefined && step.owners[index] === until) return dropped

      const [redoAfter, own] = passThrough(redo, change)
      redo = redoAfter

      if (fork) {
        overwriting ||= overwrites(own, current[0], fork)
        inverses.push(applyInverted(fork, own))
      }

      const [currentAfter, ownAfter] = passThrough(current, own)
      current = currentAfter
      step.changes[index] = ownAfter
    }

    if (overwriting) {
      dropped.add(step)
      current = ahead
      const made = inverses.map((inverse) => inverse(newItemId))
      redo = [...redo, ...made.toReversed().flat()]
    } else {
      fork?.commit()
    }
  }

  return dropped
}

// Zieht die Änderung `change` an den Änderungen `changes` nach, die der Reihe
// nach auf demselben Stand wie sie gelten. Gibt die Änderungen in der Fassung
// nach ihr und sie in der Fassung nach den Änderungen zurück.
function passThrough(changes, change) {
  let after = change
  const others = changes.map((other) => {
    const [otherAfter, changeAfter] = transform(other, after)
    after = changeAfter
    return otherAfter
  })
  return [others, after]
}

// Wendet eine Änderung wie `applyAnyway` auf die Gestalt an und gibt eine
// Funktion zurück, die aus einer Quelle frischer Ersatz-IDs ihre Umkehrung
// bildet wie `inverseChanges`: die Änderungen, die sie auf dem Stand danach
// zurücknehmen. Die Umkehrung steht fest, sobald die Änderung angewendet ist;
// nur die Ersatz-ID eines Löschens entsteht erst beim Aufruf. Gilt die
// Änderung nicht oder wäre die Umkehrung nicht richtig aufgebaut, ist die
// Umkehrung leer.
function applyInverted(shape, change) {
  const texts = change.type === "text" ? change.edits.map(({target}) => shape.text(target)) : null
  const before = typeof change.item === "string" ? shape.item(change.item) : undefined
  const place = before && (change.type === "move" || change.type === "merge") ? shape.placeOf(change.item) : null

  if (!shape.apply(change)) return () => []

  const valid = (changes) => (changes.every(wellFormed) ? changes : [])
  let inverse

  switch (change.type) {
    case "text": {
      const edits = change.edits.map(({target, delta}, index) => ({target, delta: invertDelta(delta, texts[index])}))
      inverse = [{type: "text", edits}]
      break
    }
    case "create":
    case "restore":
      return (newItemId) => valid([{type: "delete", item: change.item, replacement: newItemId()}])
    case "delete":
      inverse = [{type: "restore", item: change.item}]
      break
    case "check":
      inverse = [{type: "check", item: change.item, value: before.checked}]
      break
    case "move":
      inverse = [{type: "move", item: change.item, ...place}]
      break
    case "split":
      inverse = [{type: "merge", item: change.new_item, target: change.item, position: change.position}]
      break
    case "merge":
      inverse = unmergeOn(change, shape, place, before.checked)
      break
  }

  const changes = valid(inverse)
  return () => changes
}

// Die Umkehrung eines Verschmelzens wie `unmerge`, auf der Gestalt danach:
// Teilen an der früheren Stelle mit der früheren ID; legt das Teilen den
// Eintrag woanders hin als an seinen früheren Platz `place`, folgt ein
// Verschieben dorthin, und war er abgehakt, ein Abhaken.
function unmergeOn({item, target, position}, shape, place, checked) {
  const split = {type: "split", item: target, position, new_item: item}
  const changes = [split]

  if (splitText(shape.text(target), position).ok) {
    const resplit = shape.visibleChildren(target)
      ? {parent: target, after: null}
      : {parent: shape.item(target).parent, after: target}
    if (!samePlace(resplit, place)) changes.push({type: "move", item, ...place})
  }

  if (checked) changes.push({type: "check", item, value: true})
  return changes
}

// Ob die eigene Änderung `own` aus einem Schritt die fremde Änderung
// `foreign` überschreiben würde; beide sind auf dem Stand mit der Gestalt
// `shape` formuliert:
//
// - Löschen, wenn die fremde den Eintrag oder einen darunter ändert, dorthin
//   verschiebt oder dort anlegt.
// - Verschieben, wenn die fremde denselben Eintrag verschiebt.
// - Abhaken, wenn die fremde denselben Eintrag umhakt.
// - Verschmelzen, wenn die fremde den Eintrag, der dabei verschwindet,
//   umhakt oder verschiebt. Fremder Text darin bleibt beim Verschmelzen
//   erhalten.
function overwrites(own, foreign, shape) {
  switch (own.type) {
    case "delete":
      return touchesBranch(foreign, own.item, shape)
    case "move":
      return foreign.type === "move" && foreign.item === own.item
    case "check":
      return foreign.type === "check" && foreign.item === own.item
    case "merge":
      return (foreign.type === "move" || foreign.type === "check") && foreign.item === own.item
    default:
      return false
  }
}

// Ob eine Änderung den Eintrag `item` oder einen Eintrag darunter in der
// Gestalt `shape` ändert, einen Eintrag dorthin verschiebt oder dort anlegt.
// Text ohne Wirkung zählt nicht.
function touchesBranch(change, item, shape) {
  const inBranch = (id) => id !== null && id !== TITLE && shape.has(id) && shape.selfAndAncestors(id).includes(item)

  switch (change.type) {
    case "text":
      return change.edits.some(({target, delta}) => inBranch(target) && delta.some((op) => !("retain" in op)))
    case "create":
      return inBranch(change.parent)
    case "move":
      return inBranch(change.item) || inBranch(change.parent)
    case "merge":
      return inBranch(change.item) || inBranch(change.target)
    default:
      return inBranch(change.item)
  }
}

// Der Cursor an der Stelle, an der eine Text-Änderung in ihrem letzten Ziel
// endet: hinter dem zuletzt eingefügten oder an dem zuletzt gelöschten Text.
function endOfText({edits}) {
  const {target, delta} = edits.at(-1)
  let offset = 0
  let end = 0

  for (const op of delta) {
    if ("retain" in op) offset += op.retain
    if ("insert" in op) offset += op.insert.length
    if (!("retain" in op)) end = offset
  }

  return {target, anchor: end, head: end}
}

// Fasst zwei Text-Änderungen zu einer zusammen: erst `first`, dann `second`,
// je Ziel ein Paar.
function composeText(first, second) {
  const firsts = new Map(first.edits.map(({target, delta}) => [target, delta]))
  const edits = second.edits.map(({target, delta}) =>
    firsts.has(target) ? {target, delta: composeDeltas(firsts.get(target), delta)} : {target, delta},
  )
  const seconds = new Set(second.edits.map(({target}) => target))

  return {type: "text", edits: [...first.edits.filter(({target}) => !seconds.has(target)), ...edits]}
}

// Fasst aufeinanderfolgende Text-Änderungen einer Folge zu einer zusammen.
function composeTextRuns(changes) {
  return changes.reduce((runs, change) => {
    const last = runs.at(-1)
    if (last?.type === "text" && change.type === "text") return [...runs.slice(0, -1), composeText(last, change)]
    return [...runs, change]
  }, [])
}

// Ob das wartende eigene Verschmelzen `own` von der fremden Änderung
// `foreign` überholt wird: Sie verschmilzt denselben Eintrag in ein anderes
// Ziel.
function overtaken(own, foreign) {
  return mergesSame(own, foreign) && own.target !== foreign.target
}

// Ob zwei Änderungen beide denselben Eintrag verschmelzen.
function mergesSame(one, other) {
  return one.type === "merge" && other.type === "merge" && one.item === other.item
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
