# Listic

Listic ist ein Werkzeug, in dem mehrere Personen gleichzeitig verschachtelte Listen bearbeiten, ohne sich gegenseitig zu stören.

## Language

**Liste** (im Code `Outline`):
Ein eigenständiger Baum aus Einträgen, der als Ganzes geöffnet und gemeinsam bearbeitet wird.
_Avoid_: Dokument, Baum, Seite

**Titel**:
Der Name einer Liste. Er steht gesondert über den Einträgen, ist selbst kein Eintrag und benennt die Liste auch in der Übersicht aller Listen.
_Avoid_: Name, Überschrift, Wurzel-Eintrag

**Eintrag** (im Code `Item`):
Ein Knoten einer Liste, der aus einer Zeile Text besteht und weitere Einträge unter sich haben kann.
_Avoid_: Element, Node, Knoten, Punkt, Zeile

**Abgehakt**:
Zustand eines Eintrags, den jemand als erledigt markiert hat; der Eintrag bleibt an seinem Platz und wird durchgestrichen dargestellt. Der Zustand gilt nur für den Eintrag selbst, nicht für die Einträge darunter.
_Avoid_: erledigt, fertig, completed

**Bearbeiter** (im Code `Editor`):
Eine Person, die eine Liste gerade geöffnet hat und für die anderen an Name, Farbe und Cursor erkennbar ist.
_Avoid_: User, Nutzer, Teilnehmer, Client

**Verbindung** (im Code `Connection`):
Ein Beitritt eines Bearbeiters zu einer Liste. Jede offene Seite ist eine eigene Verbindung mit eigenem Cursor; ein Bearbeiter mit zwei Fenstern hat zwei. Reißt die Netzverbindung einer Seite ab, endet ihre Verbindung, und das erneute Beitreten beginnt eine neue.
_Avoid_: Teilnehmer, Sitzung, Session, Client

## Änderungen

**Änderung** (im Code `Change`):
Eine einzelne Bearbeitung eines Bearbeiters an einer Liste. Der Server legt die Reihenfolge aller Änderungen fest und lehnt eine Änderung ab, die auf dem dann gültigen Stand nicht mehr möglich ist.
_Avoid_: Operation, Event, Update

**Löschen**:
Eine Änderung, die einen Eintrag samt allen Einträgen darunter aus der Liste nimmt. Gelöschte Einträge bleiben eine Zeit lang wiederherstellbar. Eine Liste behält immer mindestens einen Eintrag; wird der letzte gelöscht, tritt ein leerer an seine Stelle.
_Avoid_: Entfernen, Archivieren

**Wiederherstellen**:
Eine Änderung, die einen gelöschten Eintrag samt allen Einträgen darunter an seinen alten Platz zurückbringt, egal wer ihn gelöscht hat.
_Avoid_: Zurückholen, Undelete

**Rückgängig**:
Nimmt die letzte eigene Änderung eines Bearbeiters zurück; Änderungen anderer bleiben bestehen.
_Avoid_: Undo, Zurücknehmen

**Wiederholen**:
Führt eine zuvor rückgängig gemachte eigene Änderung erneut aus.
_Avoid_: Redo, Wiederherstellen

**Verschieben**:
Eine Änderung, die einem Eintrag einen anderen Platz in der Liste gibt. Der Eintrag bleibt derselbe, samt allen Einträgen darunter und allen Cursorn darin.
_Avoid_: Umsortieren, Umhängen

**Teilen**:
Eine Änderung, die den Text eines Eintrags an einer Stelle trennt; der hintere Teil wird zu einem neuen Eintrag direkt danach, und Cursor im hinteren Teil wandern mit.
_Avoid_: Splitten, Umbrechen

**Verschmelzen**:
Die Umkehrung von Teilen: Der Text eines Eintrags wird an den des vorherigen angehängt, und Cursor darin wandern mit.
_Avoid_: Mergen, Zusammenführen
