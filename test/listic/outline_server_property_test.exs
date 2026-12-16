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

  # Eine Text-Änderung oder ein Anlegen als Zufallszahlen; `build_change/2`
  # macht daraus eine Änderung, die auf dem Stand ihrer Revision gilt. `lag`
  # sagt, wie viele Revisionen sie hinter der aktuellen formuliert ist. Ein
  # Anlegen kommt hinter einen sichtbaren Eintrag (`:after`), als ersten
  # unter ihn (`:first_child`) oder als ersten auf oberste Ebene (`:first`).
  defp edit do
    fixed_map(%{
      kind: frequency([{3, constant(:text)}, {1, constant(:create)}]),
      place: member_of([:after, :first_child, :first]),
      lag: integer(0..6),
      target: non_negative_integer(),
      at: non_negative_integer(),
      length: integer(0..3),
      insert: string([?a..?c, ?ä, 0x1F600..0x1F601], max_length: 3),
      cursor: one_of([constant(nil), cursor()])
    })
  end

  # Eine Cursor-Meldung als Zufallszahlen; `build_cursor/2` macht daraus eine
  # Auswahl, die auf dem Stand ihrer Revision gültig ist. `empty` meldet
  # einen leeren Cursor.
  defp cursor do
    fixed_map(%{
      lag: integer(0..6),
      target: non_negative_integer(),
      anchor: non_negative_integer(),
      head: non_negative_integer(),
      empty: boolean()
    })
  end

  # Der Beobachter meldet keinen Cursor; so enthält sein Strom alles, was den
  # Stand des Prozesses ändert, auch die Cursor aller anderen Verbindungen.
  property "zufällige Text-Änderungen, Anlegen und Cursor-Meldungen mehrerer Verbindungen mit veralteten Revisionen" do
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

          # In jeder Runde reicht jede beteiligte Verbindung eine Änderung ein
          # und meldet danach wahlweise ihren Cursor, alle gleichzeitig; die
          # Reihenfolge legt der Listen-Prozess fest.
          reports =
            round
            |> Enum.zip(connections)
            |> Enum.with_index()
            |> Enum.map(fn {{edit, connection}, index} ->
              base = max(revision - edit.lag, 0)
              change = build_change(Map.fetch!(states, base), edit)
              submit(connection, "#{revision}-#{index}", base, change)
              report(connection, observer, edit.cursor, states, revision)
            end)

          events = length(round) + Enum.count(reports, & &1)

          Enum.reduce(1..events, states, fn _event, states ->
            current = map_size(states) - 1

            states =
              case next_event(observer) do
                {:accepted, %{revision: revision, change: change}} ->
                  assert revision == current + 1
                  assert {:ok, state} = Sync.apply_change(Map.fetch!(states, current), change)
                  Map.put(states, revision, state)

                {:cursor, %{connection: connection, cursor: cursor}} ->
                  state = State.put_cursor(Map.fetch!(states, current), connection, cursor)
                  Map.put(states, current, state)
              end

            assert_valid_cursors(Map.fetch!(states, map_size(states) - 1))
            states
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

  # Meldet den Cursor der Verbindung, außer beim Beobachter oder ohne
  # Meldung. Gibt zurück, ob gemeldet wurde.
  defp report(connection, observer, report, states, revision) do
    if connection != observer and report do
      base = max(revision - report.lag, 0)
      report_cursor(connection, base, build_cursor(Map.fetch!(states, base), report))
      true
    else
      false
    end
  end

  defp build_cursor(_state, %{empty: true}), do: nil

  defp build_cursor(state, report) do
    targets = [:title | visible_items(state)]
    target = Enum.at(targets, rem(report.target, length(targets)))
    {:ok, text} = State.fetch_text(state, target)
    boundaries = boundaries(text)

    %{
      target: target,
      anchor: Enum.at(boundaries, rem(report.anchor, length(boundaries))),
      head: Enum.at(boundaries, rem(report.head, length(boundaries)))
    }
  end

  # Jeder Cursor zeigt auf eine gültige Stelle: in den Titel oder einen
  # sichtbaren Eintrag, innerhalb des Texts und nicht mitten in ein Zeichen
  # aus zwei UTF-16-Einheiten.
  defp assert_valid_cursors(state) do
    for {_connection, cursor} <- state.cursors do
      assert cursor.target in [:title | visible_items(state)]
      {:ok, text} = State.fetch_text(state, cursor.target)
      assert cursor.anchor in boundaries(text)
      assert cursor.head in boundaries(text)
    end
  end

  defp build_change(state, %{kind: :create} = edit) do
    item = Ecto.UUID.generate()
    items = visible_items(state)
    anchor = Enum.at(items, rem(edit.target, length(items)))

    case edit.place do
      :after -> create(item, state.items[anchor].parent, anchor)
      :first_child -> create(item, anchor, nil)
      :first -> create(item, nil, nil)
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

  # Die Einträge über `id`; bricht bei einem Kreis ab, sobald sich einer
  # wiederholt.
  defp ancestors(state, id, seen) do
    case state.items[id].parent do
      nil ->
        seen

      parent ->
        if parent in seen, do: [parent | seen], else: ancestors(state, parent, [parent | seen])
    end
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

  # Der Baum ist gültig: Jeder Eintrag steht genau einmal unter seinem
  # Elternteil, ohne Kreis, kein Eintrag des Anfangs fehlt, und mindestens
  # einer ist sichtbar.
  defp assert_valid(state, initial) do
    assert Enum.all?(Map.keys(initial.items), &Map.has_key?(state.items, &1))

    placed = state.children |> Map.values() |> List.flatten()
    assert Enum.sort(placed) == Enum.sort(Map.keys(state.items))

    for {parent, ids} <- state.children, id <- ids do
      assert state.items[id].parent == parent

      assert ancestors(state, id, []) |> Enum.uniq() |> length() ==
               length(ancestors(state, id, []))
    end

    assert visible_items(state) != []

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
