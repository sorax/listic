defmodule Listic.Sync do
  @moduledoc """
  Der Sync-Kern: Änderungen auf einen Stand anwenden und zwei Änderungen
  aneinander nachziehen.

  Reines Elixir ohne Ash, ohne Prozess und ohne Datenbank (ADR 0001). Den
  Stand beschreibt `Listic.Sync.State`.

  ## Datenform der Änderungen

  Eine Änderung ist eine JSON-Form mit dem Schlüssel `type`. Bisher gibt es
  die Art „Text ändern“:

      {"type": "text",
       "edits": [{"target": "a", "delta": [{"retain": 5}, {"insert": "!"}]}]}

  `edits` enthält ein oder mehrere Paare aus Ziel (`"title"` oder die ID eines
  Eintrags) und Delta, je Ziel höchstens eines. Ein Delta hat das Format von
  `delta` und `quill-delta`, ohne Attribute; Positionen zählen in
  UTF-16-Einheiten.

  Kennung, Prozess-Kennung und Revision gehören nicht zur Änderung selbst,
  sondern zu ihrem Einreichen beim Listen-Prozess.
  """

  alias Listic.Sync.State
  alias Listic.Sync.Text

  @typedoc "Eine Änderung in ihrer JSON-Form."
  @type change :: map()

  @typedoc """
  Grund einer Ablehnung:

  - `:malformed`: Die Änderung ist fehlerhaft aufgebaut.
  - `:unknown_item`: Ein genannter Eintrag existiert nicht.
  - `:deleted_item`: Ein genannter Eintrag gilt als gelöscht.
  - `:length_mismatch`: Ein Delta reicht über das Textende hinaus.
  - `:split_surrogate`: Eine Position durchschneidet ein Zeichen aus zwei UTF-16-Einheiten.
  - `:line_break`: Ein Text enthielte danach einen Zeilenumbruch.
  - `:nul_character`: Ein Text enthielte danach ein NUL-Zeichen, das Postgres
    nicht speichern kann.
  """
  @type reason ::
          :malformed
          | :unknown_item
          | :deleted_item
          | :length_mismatch
          | :split_surrogate
          | :line_break
          | :nul_character

  @doc """
  Prüft, ob eine Änderung richtig aufgebaut ist, ohne sie an einem Stand zu
  messen. Nur richtig aufgebaute Änderungen dürfen in `transform/2`.
  """
  @spec well_formed?(term()) :: boolean()
  def well_formed?(%{"type" => "text", "edits" => [_ | _] = edits} = change)
      when map_size(change) == 2 do
    Enum.all?(edits, &well_formed_edit?/1) and
      edits |> Enum.map(& &1["target"]) |> Enum.uniq() |> length() == length(edits)
  end

  def well_formed?(_change), do: false

  defp well_formed_edit?(%{"target" => target, "delta" => delta} = edit)
       when map_size(edit) == 2 and is_binary(target),
       do: Text.well_formed?(delta)

  defp well_formed_edit?(_edit), do: false

  @doc """
  Wendet eine Änderung auf einen Stand an und rechnet dabei alle Cursor um.

  Die Änderung wird vollständig geprüft; eine ungültige oder fehlerhaft
  aufgebaute Änderung ergibt eine Ablehnung mit Grund und lässt den Stand,
  wie er ist.
  """
  @spec apply_change(State.t(), term()) :: {:ok, State.t()} | {:error, reason()}
  def apply_change(%State{} = state, change) do
    if well_formed?(change),
      do: apply_text(state, change["edits"]),
      else: {:error, :malformed}
  end

  defp apply_text(state, edits) do
    Enum.reduce_while(edits, {:ok, state}, fn edit, {:ok, state} ->
      target = State.target_from_wire(edit["target"])

      with :ok <- check_target(state, target),
           {:ok, text} = State.fetch_text(state, target),
           {:ok, text} <- Text.apply_delta(text, edit["delta"]) do
        state =
          state
          |> State.put_text(target, text)
          |> transform_cursors(target, edit["delta"])

        {:cont, {:ok, state}}
      else
        error -> {:halt, error}
      end
    end)
  end

  defp check_target(_state, :title), do: :ok

  defp check_target(state, id) do
    cond do
      not Map.has_key?(state.items, id) -> {:error, :unknown_item}
      State.deleted?(state, id) -> {:error, :deleted_item}
      true -> :ok
    end
  end

  defp transform_cursors(state, target, delta) do
    cursors =
      Map.new(state.cursors, fn {connection, cursor} ->
        {connection, transform_cursor_at(cursor, target, delta)}
      end)

    %{state | cursors: cursors}
  end

  @doc """
  Rechnet einen Cursor an einer richtig aufgebauten Änderung um, nach
  denselben Regeln wie `apply_change/2`. Fügt die Änderung genau an einer
  Position Text ein, steht sie danach hinter dem eingefügten Text. Ein
  Cursor ohne Paar an seinem Ziel bleibt, wie er ist; `nil` bleibt `nil`.
  """
  @spec transform_cursor(State.cursor() | nil, change()) :: State.cursor() | nil
  def transform_cursor(nil, _change), do: nil

  def transform_cursor(cursor, %{"type" => "text", "edits" => edits}) do
    Enum.reduce(edits, cursor, fn edit, cursor ->
      transform_cursor_at(cursor, State.target_from_wire(edit["target"]), edit["delta"])
    end)
  end

  defp transform_cursor_at(%{target: target} = cursor, target, delta) do
    %{
      cursor
      | anchor: Text.transform_position(cursor.anchor, delta),
        head: Text.transform_position(cursor.head, delta)
    }
  end

  defp transform_cursor_at(cursor, _target, _delta), do: cursor

  @doc """
  Zieht zwei Änderungen, die auf demselben Stand formuliert sind, aneinander
  nach. `earlier` ist die früher eingereihte.

  Gibt beide angepassten Fassungen zurück: die frühere so, wie sie nach der
  späteren aussähe, und die spätere so, dass sie nach der früheren gilt.
  Nachziehen lehnt nie ab; ob eine Fassung gilt, entscheidet
  `apply_change/2`. Beide Änderungen müssen richtig aufgebaut sein
  (`well_formed?/1`).
  """
  @spec transform(change(), change()) :: {change(), change()}
  def transform(%{"type" => "text"} = earlier, %{"type" => "text"} = later) do
    earlier_deltas = Map.new(earlier["edits"], &{&1["target"], &1["delta"]})
    later_deltas = Map.new(later["edits"], &{&1["target"], &1["delta"]})

    {transform_edits(earlier, later_deltas, &elem(Text.transform(&1, &2), 0)),
     transform_edits(later, earlier_deltas, &elem(Text.transform(&2, &1), 1))}
  end

  # Rechnet jedes Paar von `change` an dem Delta der anderen Änderung am
  # selben Ziel um. `fun` bekommt das eigene und das fremde Delta.
  defp transform_edits(change, other_deltas, fun) do
    edits =
      Enum.map(change["edits"], fn edit ->
        case Map.fetch(other_deltas, edit["target"]) do
          {:ok, other} -> %{edit | "delta" => fun.(edit["delta"], other)}
          :error -> edit
        end
      end)

    %{change | "edits" => edits}
  end
end
