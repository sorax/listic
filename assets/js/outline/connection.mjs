// Die Verbindung des Hooks zur LiveView, ohne DOM: Beitreten, Einreichen,
// Cursor melden und der Strom des Listen-Prozesses. Sie reicht beides an das Sync-Modul
// und hält dessen Vertrag ein, nach einer Abweichung neu beizutreten. Dazu
// meldet sie der LiveView die offenen Lösch-Hinweise des Sync-Moduls, die
// diese zeichnet.
//
// Reißt die Verbindung ab, bleibt die Liste bearbeitbar (`editable`), bis
// das Sync-Modul sie nach 30 Sekunden sperrt; eingereicht wird bis zum
// nächsten Beitreten nichts. Nach dem Wiederverbinden tritt sie mit
// Prozess-Kennung und letzter Revision bei (`rejoin`) und bekommt entweder
// die verpassten Änderungen oder einen vollen Stand. Einen vollen Stand
// bringt auch das Ereignis `load` im Strom, wenn die LiveView selbst neu
// beigetreten ist.
//
// Die LiveView verarbeitet ihr Postfach der Reihe nach. Was vor der Antwort
// auf ein Beitreten aus dem Strom kommt, hat der Listen-Prozess also vor dem
// Beitreten verschickt; sein Stand ist in der Antwort schon enthalten. Das
// gilt auch für angenommene Änderungen bis zur Revision der Antwort, die
// beim Beitreten noch im Postfach der LiveView lagen und erst nach der
// Antwort ankommen. Beides verwirft die Verbindung.

export class Connection {
  #sync
  #push
  #loaded
  #report
  #joined = false
  // Ob schon einmal ein Stand geladen wurde.
  #ready = false
  #joining = false
  // Zählt die Beitritte; eine Antwort auf einen früheren gilt nicht mehr.
  #attempt = 0
  #loadedRevision = 0
  // Die zuletzt gemeldeten Lösch-Hinweise in JSON-Form; `null` nach einem
  // Beitreten, damit die Liste erneut hinausgeht.
  #reportedNotices = null

  // `push(event, payload, onReply)` schickt ein Ereignis an die LiveView,
  // `loaded({lost})` meldet ein gelungenes Beitreten, mit `lost`, wenn ein
  // voller Stand dabei eigene Eingaben verworfen hat, und `report(error)`
  // meldet eine Abweichung vom Server.
  constructor({sync, push, loaded, report = (error) => console.error(error)}) {
    this.#sync = sync
    this.#push = push
    this.#loaded = loaded
    this.#report = report
  }

  // Ob die Verbindung steht und auf ihr ein Stand geladen ist: Erst dann gilt
  // der Strom, und erst dann geht eine Einreichung hinaus. Über Eingaben
  // entscheidet `editable`; sie gelten auch ohne Verbindung.
  get joined() {
    return this.#joined
  }

  // Ob die Liste Eingaben annimmt: sobald ein Stand geladen ist, auch ohne
  // Verbindung, bis das Sync-Modul sie sperrt.
  get editable() {
    return this.#ready && !this.#sync.locked()
  }

  // Tritt bei und übergibt den vollen Stand der Antwort an das Sync-Modul.
  // Läuft schon ein Beitreten, bleibt es bei diesem.
  join() {
    this.#join({})
  }

  // Tritt nach einem Verbindungsabbruch wieder bei und nennt Prozess-Kennung
  // und letzte Revision, um nur die verpassten Änderungen zu bekommen.
  rejoin() {
    this.#join(this.#ready ? this.#sync.since() : {})
  }

  #join(payload) {
    if (this.#joining) return

    this.#joined = false
    this.#joining = true
    const attempt = ++this.#attempt

    this.#push("join", payload, (reply) => {
      if (attempt !== this.#attempt) return

      this.#joining = false
      if (reply.missed) this.#resume(reply)
      else this.#load(reply)
    })
  }

  // Arbeitet die verpassten Änderungen ab; passen sie nicht, holt sie den
  // vollen Stand.
  #resume(reply) {
    try {
      this.#sync.resume(reply)
    } catch (error) {
      this.#report(error)
      this.join()
      return
    }

    this.#settle(reply, false)
  }

  #load(reply) {
    this.#settle(reply, this.#sync.load(reply))
  }

  #settle(reply, lost) {
    this.#loadedRevision = reply.revision
    this.#reportedNotices = null
    this.#joined = true
    this.#ready = true
    this.#loaded({lost})
  }

  // Nach einem Verbindungsabbruch kommt auf ein laufendes Beitreten keine
  // Antwort mehr; das nächste Beitreten startet neu. Das Sync-Modul sammelt
  // Eingaben weiter, bis es die Liste sperrt.
  disconnected() {
    this.#joined = false
    this.#joining = false
    this.#attempt++
    this.#sync.disconnected()
  }

  // Verarbeitet ein Ereignis aus dem Strom. Gibt `true` zurück, wenn es an
  // das Sync-Modul ging und die Anzeige sich geändert haben kann. Einen
  // vollen Stand (`load`) meldet sie wie ein Beitreten über `loaded`.
  receive(event) {
    if (!this.#joined) return false

    switch (event.type) {
      case "load":
        this.#load(event)
        return false

      case "accepted":
        if (event.revision <= this.#loadedRevision) return false

        try {
          this.#sync.accepted(event)
        } catch (error) {
          // Der Stand weicht vom Server ab: neu beitreten.
          this.#report(error)
          this.join()
        }

        return true

      case "rejected":
        this.#sync.rejected(event)
        return true

      case "cursor":
        this.#sync.cursorMoved(event)
        return true

      case "joined":
        this.#sync.joined(event)
        return true

      case "left":
        this.#sync.left(event)
        return true

      default:
        return false
    }
  }

  // Schickt die nächste Einreichung des Sync-Moduls ab, sobald ein Stand
  // geladen ist, und sonst eine fällige Meldung des eigenen Cursors. Haben
  // sich die Lösch-Hinweise seit der letzten Meldung geändert oder ist sie
  // die erste nach einem Beitreten, meldet sie zudem deren vollständige
  // Liste (`notices`).
  submit() {
    if (!this.#joined) return

    this.#reportNotices()

    const submission = this.#sync.nextSubmission()
    if (submission) return this.#push("submit", submission)

    const report = this.#sync.nextCursorReport()
    if (report) this.#push("cursor", report)
  }

  #reportNotices() {
    const notices = this.#sync.notices()
    const wire = JSON.stringify(notices)
    if (wire === this.#reportedNotices) return

    this.#reportedNotices = wire
    this.#push("notices", {notices})
  }
}
