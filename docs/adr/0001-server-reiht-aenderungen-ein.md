---
status: accepted
---

# Der Server reiht alle Änderungen ein, Text wird per Operational Transformation umgerechnet

Mehrere Bearbeiter ändern dieselbe Liste gleichzeitig, und ihre Cursor sollen dabei an ihrem Text bleiben. Listic muss nur online funktionieren, deshalb legt ein Prozess pro Liste die Reihenfolge aller Änderungen fest und lehnt ab, was auf dem dann gültigen Stand nicht mehr möglich ist. Nur Textänderungen im selben Eintrag werden gegeneinander umgerechnet statt abgelehnt, mit `delta` in Elixir und `quill-delta` im Browser.

## Considered Options

- **Yjs im Browser mit `y_ex` auf dem Server** (verworfen): Fremde Cursor und persönliches Rückgängig wären fertig mitgekommen. Dagegen sprach, dass der Stand als Binärdaten in Postgres läge und nur über Yjs lesbar wäre, dass der Server Änderungen nur weiterleiten und nicht vor dem Anwenden prüfen könnte (Rechte, Zyklen beim Verschieben) und dass ein Cursor beim Teilen eines Eintrags nicht sauber in den neuen Eintrag mitwandern kann.

## Consequences

- Echtes Offline-Arbeiten ist mit diesem Verfahren nicht nachrüstbar, ohne den Sync-Kern zu ersetzen.
- Das Sync-Protokoll, die Anzeige fremder Cursor und das persönliche Rückgängig sind eigener Code und brauchen eigenschaftsbasierte Tests, die prüfen, dass alle Bearbeiter am Ende denselben Stand sehen.
- Der Listen-Prozess hält den Stand im Speicher und schreibt ihn mit wenigen Sekunden Verzögerung nach Postgres. Bei einem Absturz fehlen allen Bearbeitern die letzten Sekunden.
- Die Anwendung ist auf einen einzelnen Server ausgelegt. Mehrere Server brauchen eine clusterweite Registrierung der Listen-Prozesse.
