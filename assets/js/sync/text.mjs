// Deltas auf einzeiligem Klartext, gezählt in UTF-16-Einheiten wie in
// JavaScript und in `delta` (Elixir). Gegenstück zu `Listic.Organize.Outline.Sync.Text`.

import Delta from "quill-delta"

// Ob ein Delta richtig aufgebaut ist: eine Liste aus `insert` mit nicht
// leerem, gültigem Text sowie `retain` und `delete` mit positiver ganzer
// Anzahl, jeweils ohne weitere Schlüssel.
export function wellFormedDelta(delta) {
  return Array.isArray(delta) && delta.every(wellFormedOp)
}

function wellFormedOp(op) {
  if (!isPlainObject(op)) return false

  const keys = Object.keys(op)
  if (keys.length !== 1) return false

  switch (keys[0]) {
    case "insert":
      return typeof op.insert === "string" && op.insert !== "" && op.insert.isWellFormed()
    case "retain":
    case "delete":
      return Number.isSafeInteger(op[keys[0]]) && op[keys[0]] > 0
    default:
      return false
  }
}

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Wendet ein richtig aufgebautes Delta auf einen Text an. Ergibt
// `{ok: true, text}` oder `{ok: false, error}` mit denselben Gründen wie der
// Sync-Kern: `length_mismatch`, `split_surrogate`, `line_break`,
// `nul_character`.
export function applyDelta(text, delta) {
  let rest = text
  let result = ""

  for (const op of delta) {
    if ("insert" in op) {
      result += op.insert
      continue
    }

    const count = "retain" in op ? op.retain : op.delete
    if (count > rest.length) return {ok: false, error: "length_mismatch"}
    if (isLowSurrogate(rest.charCodeAt(count))) return {ok: false, error: "split_surrogate"}

    if ("retain" in op) result += rest.slice(0, count)
    rest = rest.slice(count)
  }

  result += rest

  if (/[\n\r]/.test(result)) return {ok: false, error: "line_break"}
  if (result.includes("\u0000")) return {ok: false, error: "nul_character"}
  return {ok: true, text: result}
}

// Trennt einen Text an einer Position in den Teil davor und den ab ihr.
// Ergibt `{ok: true, front, back}` oder `{ok: false, error}` mit
// `length_mismatch`, wenn die Position hinter dem Textende liegt, und
// `split_surrogate`, wenn sie ein Zeichen aus zwei UTF-16-Einheiten
// durchschneidet.
export function splitText(text, position) {
  if (position > text.length) return {ok: false, error: "length_mismatch"}
  if (isLowSurrogate(text.charCodeAt(position))) return {ok: false, error: "split_surrogate"}
  return {ok: true, front: text.slice(0, position), back: text.slice(position)}
}

function isLowSurrogate(unit) {
  return unit >= 0xdc00 && unit <= 0xdfff
}

// Rechnet eine Position an einem Delta um. Fügt das Delta genau an der
// Position Text ein, steht sie danach hinter dem eingefügten Text.
export function transformPosition(position, delta) {
  return new Delta(delta).transformPosition(position, false)
}

// Rechnet zwei Deltas am selben Text aneinander um. Gibt die frühere so
// zurück, wie sie nach der späteren aussähe, und die spätere so, dass sie
// nach der früheren gilt. Treffen zwei Einfügungen dieselbe Stelle, steht die
// der früheren vorn.
export function transformDeltas(earlier, later) {
  const earlierDelta = new Delta(earlier)
  const laterDelta = new Delta(later)

  return [
    laterDelta.transform(earlierDelta, false).ops,
    earlierDelta.transform(laterDelta, true).ops,
  ]
}

// Trennt ein Delta an einer Position des Texts, auf dem es gilt, in den Teil
// davor und den dahinter, wie Teilen den Text trennt. Der vordere Teil gilt
// auf dem Text bis zur Position, der hintere auf dem Text ab ihr. Eine
// Einfügung genau an der Position gehört zum vorderen Teil; ein `retain` oder
// `delete` über die Position hinweg wird aufgeteilt. Beide Teile haben die
// Normalform von `quill-delta`, wie `Listic.Organize.Outline.Sync.Text.split_delta/2`.
export function splitDelta(delta, position) {
  const front = new Delta()
  const back = new Delta()
  let offset = 0

  for (const op of delta.reduce((normal, op) => normal.push(op), new Delta()).ops) {
    if ("insert" in op) {
      if (offset <= position) front.push(op)
      else back.push(op)
      continue
    }

    const kind = "retain" in op ? "retain" : "delete"
    const count = op[kind]
    const before = Math.max(Math.min(count, position - offset), 0)

    if (before > 0) front.push({[kind]: before})
    if (count > before) back.push({[kind]: count - before})
    offset += count
  }

  return [front.chop().ops, back.chop().ops]
}

// Fügt die Deltas zweier Texte zu einem Delta auf dem verbundenen Text
// zusammen, wie Verschmelzen die Texte verbindet: `front` gilt auf dem
// vorderen Text der Länge `position`, `back` auf dem hinteren. `front` wird
// bis zur Position aufgefüllt, dahinter folgt `back`. Das Ergebnis hat die
// Normalform von `quill-delta`, wie `Listic.Organize.Outline.Sync.Text.join_deltas/3`.
export function joinDeltas(front, position, back) {
  const joined = new Delta()
  let consumed = 0

  for (const op of front) {
    joined.push(op)
    if (!("insert" in op)) consumed += op.retain ?? op.delete
  }

  if (position > consumed) joined.push({retain: position - consumed})
  for (const op of back) joined.push(op)
  return joined.chop().ops
}

// Fasst zwei aufeinanderfolgende Deltas am selben Text zu einem zusammen.
export function composeDeltas(first, second) {
  return new Delta(first).compose(new Delta(second)).ops
}

// Das Delta, das ein richtig aufgebautes Delta am Text `base` zurücknimmt.
export function invertDelta(delta, base) {
  return new Delta(delta).invert(new Delta().insert(base)).ops
}
