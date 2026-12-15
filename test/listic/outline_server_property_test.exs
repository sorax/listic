defmodule Listic.OutlineServerPropertyTest do
  use Listic.DataCase, async: true
  use ExUnitProperties

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Outlines
  alias Listic.Outlines.Item
  alias Listic.Sync
  alias Listic.Sync.State

  @editors [
    %Editor{id: "e-alice", name: "Alice", color: "#dc2626"},
    %Editor{id: "e-bob", name: "Bob", color: "#2563eb"},
    %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}
  ]

  # Eine Text-Änderung als Zufallszahlen; `build_change/2` macht daraus eine
  # Änderung, die auf dem Stand ihrer Revision gilt. `lag` sagt, wie viele
  # Revisionen sie hinter der aktuellen formuliert ist.
  defp edit do
    fixed_map(%{
      lag: integer(0..6),
      target: non_negative_integer(),
      at: non_negative_integer(),
      length: integer(0..3),
      insert: string([?a..?c, ?ä, 0x1F600..0x1F601], max_length: 3)
    })
  end

  property "zufällige Text-Änderungen mehrerer Verbindungen mit veralteten Revisionen" do
    check all(rounds <- list_of(list_of(edit(), min_length: 1, max_length: 3), max_length: 12)) do
      outline = Outlines.create_outline!()
      [first] = Outlines.get_outline!(outline.id, load: [:items]).items
      seed_item(outline, %{text: "unten", parent_id: first.id, position: 0})
      seed_item(outline, %{text: "weg", position: 1, deleted_at: DateTime.utc_now()})

      connections = Enum.map(@editors, &connect(outline.id, &1))
      [observer | others] = connections
      initial = observer.joined.state
      for _other <- others, do: assert({:joined, _connection} = next_event(observer))

      states =
        Enum.reduce(rounds, %{0 => initial}, fn round, states ->
          revision = map_size(states) - 1

          # In jeder Runde reicht jede beteiligte Verbindung eine Änderung ein,
          # alle gleichzeitig; die Reihenfolge legt der Listen-Prozess fest.
          round
          |> Enum.zip(connections)
          |> Enum.with_index()
          |> Enum.each(fn {{edit, connection}, index} ->
            base = max(revision - edit.lag, 0)
            change = build_change(Map.fetch!(states, base), edit)
            submit(connection, "#{revision}-#{index}", base, change)
          end)

          Enum.reduce(1..length(round), states, fn _accepted, states ->
            next = map_size(states)
            assert {:accepted, %{revision: ^next, change: change}} = next_event(observer)
            assert {:ok, state} = Sync.apply_change(Map.fetch!(states, next - 1), change)
            Map.put(states, next, state)
          end)
        end)

      replayed = Map.fetch!(states, map_size(states) - 1)
      checker = connect(outline.id, hd(@editors))
      assert checker.joined.state == replayed
      assert_valid(replayed, initial)

      Enum.each([checker | connections], &stop_connection/1)
      flush_stream()
    end
  end

  defp build_change(state, edit) do
    targets = [:title | visible_items(state)]
    target = Enum.at(targets, rem(edit.target, length(targets)))
    {:ok, text} = State.fetch_text(state, target)

    boundaries = boundaries(text)
    from = rem(edit.at, length(boundaries))
    to = min(from + edit.length, length(boundaries) - 1)
    at = Enum.at(boundaries, from)
    delete = Enum.at(boundaries, to) - at

    delta =
      Enum.reject(
        [
          at > 0 && %{"retain" => at},
          delete > 0 && %{"delete" => delete},
          edit.insert != "" && %{"insert" => edit.insert}
        ],
        &(&1 == false)
      )

    text(State.target_to_wire(target), delta)
  end

  defp visible_items(state) do
    state.items |> Map.keys() |> Enum.reject(&State.deleted?(state, &1)) |> Enum.sort()
  end

  # Die Positionen in UTF-16-Einheiten, die kein Zeichen durchschneiden.
  defp boundaries(text) do
    text
    |> String.to_charlist()
    |> Enum.scan(0, fn char, position -> position + if(char > 0xFFFF, do: 2, else: 1) end)
    |> then(&[0 | &1])
  end

  defp assert_valid(state, initial) do
    assert Map.keys(state.items) == Map.keys(initial.items)
    assert state.children == initial.children

    for text <- [state.title | Enum.map(Map.values(state.items), & &1.text)] do
      assert String.valid?(text)
      refute String.contains?(text, ["\n", "\r"])
    end
  end

  defp flush_stream do
    receive do
      {:stream, _pid, _event} -> flush_stream()
    after
      0 -> :ok
    end
  end

  defp seed_item(outline, attrs) do
    Ash.Seed.seed!(Item, Map.put(attrs, :outline_id, outline.id))
  end
end
