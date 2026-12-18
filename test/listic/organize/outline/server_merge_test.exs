defmodule Listic.Organize.Outline.ServerMergeTest do
  @moduledoc """
  Verschmelzen an der Schnittstelle des Listen-Prozesses: Cursor im
  verschwundenen Eintrag, Tippen im unteren Eintrag während des
  Verschmelzens, Ablehnungen und gelöschte Einträge unter dem verschwundenen.
  """
  use Listic.DataCase, async: true

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Outline.Sync.State

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}
  @carol %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}

  # Eine Liste mit `upper` („Milch“) und darunter auf oberster Ebene `lower`
  # („ und Brot“); Alice und Bob sind verbunden, der Stand hat Revision 3.
  setup do
    outline = Organize.create_outline!()
    [upper] = Organize.get_outline!(outline.id, load: [:items]).items
    alice = connect(outline.id, @alice)
    bob = connect(outline.id, @bob)
    assert {:joined, _bob} = next_event(alice)

    lower = Ecto.UUID.generate()

    for {change, revision} <-
          Enum.with_index([
            insert(upper.id, 0, "Milch"),
            create(lower, nil, upper.id),
            insert(lower, 0, " und Brot")
          ]) do
      submit(bob, "s#{revision}", revision, change)
      assert {:accepted, _accepted} = next_event(alice)
      assert {:accepted, _accepted} = next_event(bob)
    end

    %{outline: outline, upper: upper.id, lower: lower, alice: alice, bob: bob}
  end

  test "Verschmelzen hängt den Text an den Eintrag darüber, der Eintrag verschwindet, und der Cursor eines anderen darin steht danach im Ziel am selben Text",
       %{outline: outline, upper: upper, lower: lower, alice: alice, bob: bob} do
    report_cursor(alice, 3, %{target: lower, anchor: 5, head: 9})
    assert {:cursor, _alice} = next_event(bob)

    submit(bob, "b1", 3, merge_item(lower, upper, 5))

    for connection <- [alice, bob],
        do: assert({:accepted, %{revision: 4}} = next_event(connection))

    state = observe(outline, bob)
    assert state.items[upper].text == "Milch und Brot"
    refute Map.has_key?(state.items, lower)
    assert state.children[nil] == [upper]
    assert state.cursors[alice.joined.connection] == %{target: upper, anchor: 10, head: 14}
  end

  test "eine Cursor-Meldung im verschwundenen Eintrag, gemessen vor dem Verschmelzen, kommt im Ziel am selben Text an",
       %{upper: upper, lower: lower, alice: alice, bob: bob} do
    submit(bob, "b1", 3, merge_item(lower, upper, 5))

    for connection <- [alice, bob],
        do: assert({:accepted, %{revision: 4}} = next_event(connection))

    report_cursor(alice, 3, %{target: lower, anchor: 1, head: 1})

    assert next_event(bob) ==
             {:cursor,
              %{
                connection: alice.joined.connection,
                cursor: %{target: upper, anchor: 6, head: 6},
                revision: 4
              }}
  end

  test "tippt jemand im unteren Eintrag, während ein anderer ihn verschmilzt, steht der Text danach im Ziel an der richtigen Stelle",
       %{outline: outline, upper: upper, lower: lower, alice: alice, bob: bob} do
    submit(alice, "a1", 3, merge_item(lower, upper, 5))
    assert {:accepted, %{revision: 4}} = next_event(bob)

    # Bob kennt das Verschmelzen noch nicht und tippt in beiden Einträgen.
    submit(
      bob,
      "b1",
      3,
      %{
        "type" => "text",
        "edits" => [
          %{"target" => upper, "delta" => [%{"insert" => "Frische "}]},
          %{"target" => lower, "delta" => [%{"retain" => 5}, %{"insert" => "dunkles "}]}
        ]
      }
    )

    assert {:accepted, %{revision: 5, change: transformed}} = next_event(bob)

    # Beide Paare werden ein Delta am Ziel.
    assert transformed == %{
             "type" => "text",
             "edits" => [
               %{
                 "target" => upper,
                 "delta" => [
                   %{"insert" => "Frische "},
                   %{"retain" => 10},
                   %{"insert" => "dunkles "}
                 ]
               }
             ]
           }

    assert observe(outline, bob).items[upper].text == "Frische Milch und dunkles Brot"
  end

  test "ein Verschmelzen, das auf dem aktuellen Stand nicht gilt, wird dem Absender abgelehnt, die Revision bleibt",
       %{upper: upper, lower: lower, alice: alice, bob: bob} do
    between = Ecto.UUID.generate()
    submit(bob, "b1", 3, create(between, nil, upper))
    assert {:accepted, %{revision: 4}} = next_event(alice)

    submit(alice, "a1", 3, merge_item(lower, upper, 5))
    assert next_event(alice) == {:rejected, %{id: "a1", reason: :not_above}}

    submit(bob, "b2", 4, create(Ecto.UUID.generate(), lower, nil))
    assert {:accepted, %{revision: 5}} = next_event(alice)

    submit(alice, "a2", 5, merge_item(lower, between, 0))
    assert next_event(alice) == {:rejected, %{id: "a2", reason: :has_children}}
  end

  # Zwischenzeitlich stand ein anderer Eintrag zwischen beiden und ist ins
  # Ziel verschmolzen. Danach steht das Ziel wieder direkt darüber, aber
  # sein Text ist länger als die Stelle; welcher Text dazukam, kennt das
  # Verschmelzen nicht.
  test "ein veraltetes Verschmelzen, dessen Ziel inzwischen den Text eines anderen verschmolzenen Eintrags trägt, wird abgelehnt, und beide Texte bleiben",
       %{outline: outline, upper: upper, lower: lower, alice: alice, bob: bob} do
    between = Ecto.UUID.generate()

    for {change, revision} <-
          Enum.with_index(
            [
              create(between, upper, nil),
              insert(between, 0, " und Käse"),
              merge_item(between, upper, 5)
            ],
            3
          ) do
      submit(bob, "b#{revision}", revision, change)
      assert {:accepted, _accepted} = next_event(alice)
      assert {:accepted, _accepted} = next_event(bob)
    end

    submit(alice, "a1", 3, merge_item(lower, upper, 5))
    assert next_event(alice) == {:rejected, %{id: "a1", reason: :length_mismatch}}

    state = observe(outline, bob)
    assert state.items[upper].text == "Milch und Käse"
    assert state.items[lower].text == " und Brot"
  end

  test "gelöschte Einträge unter dem verschwundenen hängen danach als letzte unter dem Ziel und lassen sich wiederherstellen",
       %{outline: outline, upper: upper, lower: lower, alice: alice, bob: bob} do
    [kept, gone] = for _ <- 1..2, do: Ecto.UUID.generate()

    for {change, revision} <-
          Enum.with_index(
            [
              create(kept, upper, nil),
              delete_item(kept),
              create(gone, lower, nil),
              insert(gone, 0, "weg"),
              delete_item(gone),
              merge_item(lower, upper, 5)
            ],
            3
          ) do
      submit(alice, "a#{revision}", revision, change)
      assert {:accepted, _accepted} = next_event(alice)
      assert {:accepted, _accepted} = next_event(bob)
    end

    merged = observe(outline, bob)
    assert merged.children[upper] == [kept, gone]
    assert merged.items[gone].parent == upper
    assert State.deleted?(merged, gone)

    submit(bob, "b1", 9, restore_item(gone))
    assert {:accepted, %{revision: 10}} = next_event(bob)

    restored = observe(outline, bob)
    refute State.deleted?(restored, gone)
    assert restored.items[gone].text == "weg"
  end

  test "ein Teilen mit der ID eines eben verschmolzenen Eintrags, den dieser Listen-Prozess angelegt hat, gilt und bringt den Eintrag zurück",
       %{outline: outline, upper: upper, lower: lower, alice: alice, bob: bob} do
    submit(alice, "a1", 3, merge_item(lower, upper, 5))
    assert {:accepted, %{revision: 4}} = next_event(alice)

    submit(alice, "a2", 4, split_item(upper, 5, lower))
    assert {:accepted, %{revision: 5}} = next_event(alice)
    assert {:accepted, %{revision: 4}} = next_event(bob)
    assert {:accepted, %{revision: 5}} = next_event(bob)

    state = observe(outline, bob)
    assert state.items[upper].text == "Milch"
    assert state.items[lower].text == " und Brot"
    assert state.children[nil] == [upper, lower]
  end

  test "die ID eines verschmolzenen Eintrags bleibt für andere Listen vergeben",
       %{upper: upper, lower: lower, alice: alice} do
    submit(alice, "a1", 3, merge_item(lower, upper, 5))
    assert {:accepted, %{revision: 4}} = next_event(alice)

    other = Organize.create_outline!()
    carol = connect(other.id, @carol)
    submit(carol, "c1", 0, create(lower, nil, nil))
    assert next_event(carol) == {:rejected, %{id: "c1", reason: :id_taken}}
  end

  # Der Stand, den eine neue Verbindung beim Beitreten bekommt. Sie verlässt
  # die Liste gleich wieder; `connection` erfährt beides.
  defp observe(outline, connection) do
    observer = connect(outline.id, @carol)
    assert {:joined, _observer} = next_event(connection)
    stop_connection(observer)
    assert {:left, _observer} = next_event(connection)
    observer.joined.state
  end
end
