// Die Verbindung des Hooks zur LiveView, ohne DOM: Beitreten, Einreichen,
// Cursor melden und der Strom des Listen-Prozesses. Sie reicht beides an das Sync-Modul
// und hält dessen Vertrag ein, nach einer Abweichung neu beizutreten. Dazu
// meldet sie der LiveView die offenen Lösch-Hinweise des Sync-Moduls, die
// diese zeichnet.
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
  #joining = false
  // Zählt die Beitritte; eine Antwort auf einen früheren gilt nicht mehr.
  #attempt = 0
  #loadedRevision = 0
  // Die zuletzt gemeldeten Lösch-Hinweise in JSON-Form; `null` nach einem
  // Beitreten, damit die Liste erneut hinausgeht.
  #reportedNotices = null

  // `push(event, payload, onReply)` schickt ein Ereignis an die LiveView,
  // `loaded()` meldet einen übernommenen vollen Stand, und `report(error)`
  // meldet eine Abweichung vom Server.
  constructor({sync, push, loaded, report = (error) => console.error(error)}) {
    this.#sync = sync
    this.#push = push
    this.#loaded = loaded
    this.#report = report
  }

  // Ob ein voller Stand geladen ist und Eingaben und Strom gelten.
  get joined() {
    return this.#joined
  }

  // Tritt bei und übergibt den Stand der Antwort an das Sync-Modul. Läuft
  // schon ein Beitreten, bleibt es bei diesem.
  join() {
    if (this.#joining) return

    this.#joined = false
    this.#joining = true
    const attempt = ++this.#attempt

    this.#push("join", {}, (reply) => {
      if (attempt !== this.#attempt) return

      this.#sync.load(reply)
      this.#loadedRevision = reply.revision
      this.#reportedNotices = null
      this.#joining = false
      this.#joined = true
      this.#loaded()
    })
  }

  // Nach einem Verbindungsabbruch kommt auf ein laufendes Beitreten keine
  // Antwort mehr; das nächste Beitreten startet neu.
  disconnected() {
    this.#joined = false
    this.#joining = false
    this.#attempt++
  }

  // Verarbeitet ein Ereignis aus dem Strom. Gibt `true` zurück, wenn es an
  // das Sync-Modul ging und die Anzeige sich geändert haben kann.
  receive(event) {
    if (!this.#joined) return false

    switch (event.type) {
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
