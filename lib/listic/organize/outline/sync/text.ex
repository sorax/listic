defmodule Listic.Organize.Outline.Sync.Text do
  @moduledoc """
  Deltas auf einzeiligem Klartext, gezählt in UTF-16-Einheiten wie in
  JavaScript und in `delta`.
  """

  @typedoc "Ein Delta im Format von `delta` und `quill-delta`, ohne Attribute."
  @type delta :: [map()]

  @doc """
  Ob ein Delta richtig aufgebaut ist: eine Liste aus `insert` mit nicht
  leerem, gültigem Text sowie `retain` und `delete` mit positiver Anzahl,
  jeweils ohne weitere Schlüssel.
  """
  @spec well_formed?(term()) :: boolean()
  def well_formed?(delta) when is_list(delta), do: Enum.all?(delta, &well_formed_op?/1)
  def well_formed?(_delta), do: false

  defp well_formed_op?(%{"insert" => text} = op) when map_size(op) == 1,
    do: is_binary(text) and text != "" and String.valid?(text)

  defp well_formed_op?(%{"retain" => count} = op) when map_size(op) == 1,
    do: is_integer(count) and count > 0

  defp well_formed_op?(%{"delete" => count} = op) when map_size(op) == 1,
    do: is_integer(count) and count > 0

  defp well_formed_op?(_op), do: false

  @doc """
  Wendet ein richtig aufgebautes Delta auf einen Text an.

  Abgelehnt wird, wenn das Delta über das Textende hinausreicht
  (`:length_mismatch`), eine Position ein Zeichen aus zwei UTF-16-Einheiten
  durchschneidet (`:split_surrogate`) oder das Ergebnis einen Zeilenumbruch
  (`:line_break`) oder ein NUL-Zeichen (`:nul_character`) enthält. Ein
  NUL-Zeichen kann Postgres in Text nicht speichern.
  """
  @spec apply_delta(String.t(), delta()) ::
          {:ok, String.t()}
          | {:error, :length_mismatch | :split_surrogate | :line_break | :nul_character}
  def apply_delta(text, delta) do
    with {:ok, units} <- walk(delta, utf16(text), []) do
      result = :unicode.characters_to_binary(units, :utf16, :utf8)

      cond do
        String.contains?(result, ["\n", "\r"]) -> {:error, :line_break}
        String.contains?(result, <<0>>) -> {:error, :nul_character}
        true -> {:ok, result}
      end
    end
  end

  defp walk([], rest, acc), do: {:ok, IO.iodata_to_binary(Enum.reverse([rest | acc]))}

  defp walk([%{"insert" => text} | ops], rest, acc), do: walk(ops, rest, [utf16(text) | acc])

  defp walk([%{"retain" => count} | ops], rest, acc) do
    with {:ok, taken, rest} <- take(rest, count), do: walk(ops, rest, [taken | acc])
  end

  defp walk([%{"delete" => count} | ops], rest, acc) do
    with {:ok, _taken, rest} <- take(rest, count), do: walk(ops, rest, acc)
  end

  defp take(units, count) do
    size = count * 2

    case units do
      <<taken::binary-size(^size), rest::binary>> ->
        if low_surrogate?(rest), do: {:error, :split_surrogate}, else: {:ok, taken, rest}

      _too_short ->
        {:error, :length_mismatch}
    end
  end

  defp low_surrogate?(<<unit::16, _rest::binary>>), do: unit in 0xDC00..0xDFFF
  defp low_surrogate?(_units), do: false

  @doc """
  Trennt einen Text an einer Position in den Teil davor und den ab ihr.

  Abgelehnt wird, wenn die Position hinter dem Textende liegt
  (`:length_mismatch`) oder ein Zeichen aus zwei UTF-16-Einheiten
  durchschneidet (`:split_surrogate`).
  """
  @spec split(String.t(), non_neg_integer()) ::
          {:ok, String.t(), String.t()} | {:error, :length_mismatch | :split_surrogate}
  def split(text, position) do
    size = position * 2

    case utf16(text) do
      <<front::binary-size(^size), back::binary>> ->
        if low_surrogate?(back),
          do: {:error, :split_surrogate},
          else: {:ok, from_utf16(front), from_utf16(back)}

      _too_short ->
        {:error, :length_mismatch}
    end
  end

  @doc "Die Länge eines Texts in UTF-16-Einheiten."
  @spec utf16_length(String.t()) :: non_neg_integer()
  def utf16_length(text), do: div(byte_size(utf16(text)), 2)

  @doc """
  Ob eine Position im Text liegt und kein Zeichen aus zwei UTF-16-Einheiten
  durchschneidet.
  """
  @spec boundary?(String.t(), non_neg_integer()) :: boolean()
  def boundary?(text, position) do
    size = position * 2

    case utf16(text) do
      <<_before::binary-size(^size), rest::binary>> -> not low_surrogate?(rest)
      _too_short -> false
    end
  end

  @doc """
  Rechnet eine Position an einem Delta um. Fügt das Delta genau an der
  Position Text ein, steht sie danach hinter dem eingefügten Text.
  """
  @spec transform_position(non_neg_integer(), delta()) :: non_neg_integer()
  def transform_position(position, delta), do: Delta.transform(position, delta, false)

  @doc """
  Rechnet zwei Deltas am selben Text aneinander um.

  Gibt die frühere so zurück, wie sie nach der späteren aussähe, und die
  spätere so, dass sie nach der früheren gilt. Treffen zwei Einfügungen
  dieselbe Stelle, steht die der früheren vorn.

  Beide Ergebnisse haben die Normalform von `quill-delta`, damit Server und
  Browser dieselben Fassungen sehen: Einfügen steht vor Löschen an derselben
  Stelle, gleichartige Nachbarn sind zusammengefasst, ein `retain` am Ende
  entfällt.
  """
  @spec transform(delta(), delta()) :: {delta(), delta()}
  def transform(earlier, later) do
    {normalize(Delta.transform(later, earlier, false)),
     normalize(Delta.transform(earlier, later, true))}
  end

  @doc """
  Trennt ein Delta an einer Position des Texts, auf dem es gilt, in den Teil
  davor und den dahinter, wie Teilen den Text trennt.

  Der vordere Teil gilt auf dem Text bis zur Position, der hintere auf dem
  Text ab ihr. Eine Einfügung genau an der Position gehört zum vorderen Teil;
  ein `retain` oder `delete` über die Position hinweg wird aufgeteilt. Beide
  Teile haben die Normalform von `quill-delta`, wie bei `transform/2`.
  """
  @spec split_delta(delta(), non_neg_integer()) :: {delta(), delta()}
  def split_delta(delta, position) do
    {front, back, _offset} =
      delta
      |> normalize()
      |> Enum.reduce({[], [], 0}, fn op, acc -> split_op(op, acc, position) end)

    {front |> Enum.reverse() |> normalize(), back |> Enum.reverse() |> normalize()}
  end

  @doc """
  Fügt die Deltas zweier Texte zu einem Delta auf dem verbundenen Text
  zusammen, wie Verschmelzen die Texte verbindet: `front` gilt auf dem
  vorderen Text der Länge `position`, `back` auf dem hinteren. `front` wird
  bis zur Position aufgefüllt, dahinter folgt `back`. Das Ergebnis hat die
  Normalform von `quill-delta`, wie bei `transform/2`.
  """
  @spec join_deltas(delta(), non_neg_integer(), delta()) :: delta()
  def join_deltas(front, position, back) do
    consumed = front |> Enum.map(&(&1["retain"] || &1["delete"] || 0)) |> Enum.sum()
    normalize(front ++ prepend([], "retain", max(position - consumed, 0)) ++ back)
  end

  defp split_op(%{"insert" => _} = op, {front, back, offset}, position) do
    if offset <= position,
      do: {[op | front], back, offset},
      else: {front, [op | back], offset}
  end

  defp split_op(op, {front, back, offset}, position) do
    [{kind, count}] = Map.to_list(op)
    before = count |> min(position - offset) |> max(0)

    {prepend(front, kind, before), prepend(back, kind, count - before), offset + count}
  end

  defp prepend(ops, _kind, 0), do: ops
  defp prepend(ops, kind, count), do: [%{kind => count} | ops]

  # Baut das Delta Op für Op auf wie `push` und `chop` in `quill-delta`.
  # `delta` stellt ein Einfügen nach einem Löschen nicht um.
  defp normalize(delta) do
    delta
    |> Enum.reduce([], &push(&2, &1))
    |> chop()
    |> Enum.reverse()
  end

  defp push([%{"delete" => a} | rest], %{"delete" => b}), do: [%{"delete" => a + b} | rest]

  defp push([%{"delete" => _} = delete | rest], %{"insert" => _} = op),
    do: [delete | push(rest, op)]

  defp push([%{"insert" => a} | rest], %{"insert" => b}), do: [%{"insert" => a <> b} | rest]
  defp push([%{"retain" => a} | rest], %{"retain" => b}), do: [%{"retain" => a + b} | rest]
  defp push(reversed, op), do: [op | reversed]

  defp chop([%{"retain" => _} | rest]), do: rest
  defp chop(reversed), do: reversed

  defp utf16(text), do: :unicode.characters_to_binary(text, :utf8, :utf16)
  defp from_utf16(units), do: :unicode.characters_to_binary(units, :utf16, :utf8)
end
