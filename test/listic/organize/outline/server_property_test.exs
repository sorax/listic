defmodule Listic.Organize.Outline.ServerPropertyTest do
  use Listic.DataCase, async: true
  use ExUnitProperties

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Item
  alias Listic.Organize.Outline.Sync
  alias Listic.Organize.Outline.Sync.State
  alias Listic.Organize.Outline.Sync.Text

  @editors [
    %Editor{id: "e-alice", name: "Alice", color: "#dc2626"},
    %Editor{id: "e-bob", name: "Bob", color: "#2563eb"},
    %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}
  ]

  @observer %Editor{id: "e-dave", name: "Dave", color: "#9333ea"}

  # Eine Text-Änderung, ein Anlegen, ein Teilen, ein Verschmelzen, ein
  # Verschieben, ein Abhaken, ein Löschen oder ein Wiederherstellen als
  # Zufallszahlen;
  # `build_change/2` macht daraus eine Änderung auf dem Stand ihrer Revision.
  # `lag` sagt, wie viele Revisionen sie hinter der aktuellen formuliert ist.
  # Text-Änderungen, Anlegen und Teilen gelten auf diesem Stand. Teilen trifft
  # einen sichtbaren Eintrag an einer Zeichengrenze (`at`). Verschmelzen
  # trifft einen sichtbaren Eintrag ohne sichtbare Unter-Einträge mit dem
  # Eintrag darüber; gibt es keinen solchen, verschmilzt es einen Eintrag mit
  # sich selbst und wird abgelehnt. Ein Anlegen kommt
  # hinter einen sichtbaren Eintrag (`:after`), als ersten unter ihn
  # (`:first_child`) oder als ersten auf oberste Ebene (`:first`).
  # Verschieben wählt Eintrag, Elternteil (`parent`) und Vorgänger (`after`)
  # unter den sichtbaren Einträgen frei und kann deshalb einen Kreis schließen;
  # mit `stray` kommt der Vorgänger auch von einem anderen Elternteil.
  # Abhaken setzt einen sichtbaren Eintrag auf `value`, auch auf den Wert, den
  # er schon hat. Löschen trifft einen sichtbaren Eintrag mit frischer
  # Ersatz-ID. Wiederherstellen trifft einen selbst gelöschten Eintrag, auch
  # einen unter einem gelöschten, und ohne solchen einen beliebigen.
  defp edit do
    fixed_map(%{
      kind:
        frequency([
          {3, constant(:text)},
          {1, constant(:create)},
          {2, constant(:split)},
          {2, constant(:merge)},
          {2, constant(:move)},
          {1, constant(:check)},
          {2, constant(:delete)},
          {1, constant(:restore)}
        ]),
      place: member_of([:after, :first_child, :first]),
      parent: non_negative_integer(),
      after: non_negative_integer(),
      stray: frequency([{4, constant(false)}, {1, constant(true)}]),
      value: boolean(),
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

  # Der Beobachter reicht nichts ein und meldet keinen Cursor; so enthält sein
  # Strom alles, was den Stand des Prozesses ändert, auch die Cursor aller
  # anderen Verbindungen.
  property "zufällige Text-Änderungen, Anlegen, Teilen, Verschmelzen, Verschieben, Abhaken, Löschen, Wiederherstellen und Cursor-Meldungen mehrerer Verbindungen mit veralteten Revisionen" do
    check all(rounds <- list_of(list_of(edit(), min_length: 1, max_length: 3), max_length: 12)) do
      outline = Organize.create_outline!()
      [first] = Organize.get_outline!(outline.id, load: [:items]).items
      seed_item(outline, %{text: "unten", parent_id: first.id, position: 0})
      seed_item(outline, %{text: "weg", position: 1, deleted_at: DateTime.utc_now()})

      observer = connect(outline.id, @observer)
      connections = Enum.map(@editors, &connect(outline.id, &1))
      initial = observer.joined.state
      for _connection <- connections, do: assert({:joined, _connection} = next_event(observer))

      states =
        Enum.reduce(rounds, %{0 => initial}, fn round, states ->
          revision = map_size(states) - 1

          # In jeder Runde reicht jede beteiligte Verbindung eine Änderung
          # gegen eine Revision vom Rundenanfang oder davor ein, meldet danach
          # wahlweise ihren Cursor und wartet auf die Antwort zu ihrer
          # Einreichung, bevor die nächste einreicht. Die Reihenfolge legt
          # also der Test fest; geübt wird das Nachziehen an veralteten
          # Revisionen, nicht eine zufällige Ankunftsreihenfolge.
          submissions =
            round
            |> Enum.zip(connections)
            |> Enum.with_index()
            |> Enum.map(fn {{edit, connection}, index} ->
              base = max(revision - edit.lag, 0)
              change = build_change(Map.fetch!(states, base), edit)
              id = "#{revision}-#{index}"
              submit(connection, id, base, change)
              reported = report(connection, edit.cursor, states, revision)
              {answer(connection, id, change), reported}
            end)

          events =
            Enum.count(submissions, &match?({:accepted, _reported}, &1)) +
              Enum.count(submissions, &match?({_answer, true}, &1))

          Enum.reduce(1..events//1, states, fn _event, states ->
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

            current = Map.fetch!(states, map_size(states) - 1)
            assert_valid_cursors(current)
            assert visible_items(current) != []
            states
          end)
        end)

      replayed = Map.fetch!(states, map_size(states) - 1)
      checker = connect(outline.id, hd(@editors))
      assert checker.joined.state == replayed
      assert_valid(replayed, initial, merged(states))

      Enum.each([checker | connections], &stop_connection/1)
      flush_stream()
    end
  end

  # Meldet den Cursor der Verbindung, außer ohne Meldung. Gibt zurück, ob
  # gemeldet wurde.
  defp report(_connection, nil, _states, _revision), do: false

  defp report(connection, report, states, revision) do
    base = max(revision - report.lag, 0)
    report_cursor(connection, base, build_cursor(Map.fetch!(states, base), report))
    true
  end

  # Die Antwort des Listen-Prozesses auf die Einreichung `id` im Strom der
  # Verbindung: angenommen oder abgelehnt. Abgelehnt wird nur ein
  # Verschieben oder ein Anlegen, dessen Platz eine andere Verschiebung
  # verändert hat, eine Änderung an einem Eintrag, den inzwischen jemand
  # gelöscht oder verschmolzen hat, ein Wiederherstellen, das nicht oder
  # nicht mehr gilt, und ein Verschmelzen, dessen Eintrag inzwischen
  # Unter-Einträge oder einen anderen Eintrag über sich hat. Ein Verschmelzen
  # scheitert auch an seiner Stelle, wenn zwischenzeitlich ein anderer
  # Eintrag darüber stand und ins Ziel verschmolzen ist, oder wenn es einen
  # Eintrag mit sich selbst verschmilzt und ein Teilen ihn auf einen anderen
  # umlenkt.
  defp answer(%{pid: pid}, id, change) do
    receive do
      {:stream, ^pid, {:accepted, %{id: ^id}}} ->
        :accepted

      {:stream, ^pid, {:rejected, %{id: ^id, reason: reason}}} ->
        assert reason in rejections(change)
        :rejected
    after
      1_000 -> flunk("keine Antwort auf die Einreichung #{id}")
    end
  end

  @rejections [
    :cycle,
    :not_a_child,
    :deleted_item,
    :not_deleted,
    :unknown_item,
    :has_children,
    :not_above
  ]

  defp rejections(%{"type" => "merge"}), do: [:length_mismatch | @rejections]
  defp rejections(_change), do: @rejections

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

  defp build_change(state, %{kind: :split} = edit) do
    item = pick(visible_items(state), edit.target)
    split_item(item, pick(boundaries(state.items[item].text), edit.at), Ecto.UUID.generate())
  end

  defp build_change(state, %{kind: :merge} = edit) do
    candidates =
      for id <- visible_items(state),
          not State.visible_children?(state, id),
          above = State.item_above(state, id),
          above != nil,
          do: {id, above}

    case candidates do
      [] ->
        item = pick(visible_items(state), edit.target)
        merge_item(item, item, 0)

      candidates ->
        {item, above} = pick(candidates, edit.target)
        merge_item(item, above, Text.utf16_length(state.items[above].text))
    end
  end

  defp build_change(state, %{kind: :move} = edit) do
    items = visible_items(state)
    item = pick(items, edit.target)
    parent = pick([nil | items], edit.parent)

    candidates =
      if edit.stray,
        do: items,
        else: state.children |> Map.get(parent, []) |> Enum.reject(&State.deleted?(state, &1))

    move(item, parent, pick([nil | candidates], edit.after))
  end

  defp build_change(state, %{kind: :check} = edit) do
    check_item(pick(visible_items(state), edit.target), edit.value)
  end

  defp build_change(state, %{kind: :delete} = edit) do
    delete_item(pick(visible_items(state), edit.target))
  end

  defp build_change(state, %{kind: :restore} = edit) do
    items = in_order(state)
    deleted = Enum.filter(items, &state.items[&1].deleted)
    restore_item(pick(if(deleted == [], do: items, else: deleted), edit.target))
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

  defp pick(list, number), do: Enum.at(list, rem(number, length(list)))

  defp visible_items(state), do: state |> in_order() |> Enum.reject(&State.deleted?(state, &1))

  # Alle Einträge in der Reihenfolge des Baums. Die Auswahl hängt so nur vom
  # Verlauf der Änderungen ab, nicht von den zufälligen IDs neuer Einträge;
  # derselbe Seed wiederholt deshalb denselben Lauf.
  defp in_order(state, parent \\ nil) do
    state.children |> Map.get(parent, []) |> Enum.flat_map(&[&1 | in_order(state, &1)])
  end

  # Die Positionen in UTF-16-Einheiten, die kein Zeichen durchschneiden.
  defp boundaries(text) do
    text
    |> String.to_charlist()
    |> Enum.scan(0, fn char, position -> position + if(char > 0xFFFF, do: 2, else: 1) end)
    |> then(&[0 | &1])
  end

  # Die Einträge, die ein angenommenes Verschmelzen hat verschwinden lassen.
  defp merged(states) do
    for {revision, state} <- states,
        revision > 0,
        id <- Map.keys(Map.fetch!(states, revision - 1).items),
        not Map.has_key?(state.items, id),
        into: MapSet.new(),
        do: id
  end

  # Der Baum ist gültig: Jeder Eintrag steht genau einmal unter seinem
  # Elternteil, ohne Kreis, kein Eintrag des Anfangs fehlt, außer er ist
  # verschmolzen, und mindestens einer ist sichtbar.
  defp assert_valid(state, initial, merged) do
    for id <- Map.keys(initial.items), do: assert(Map.has_key?(state.items, id) or id in merged)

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
