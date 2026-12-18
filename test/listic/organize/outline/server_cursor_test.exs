defmodule Listic.Organize.Outline.ServerCursorTest do
  @moduledoc """
  Cursor an der Schnittstelle des Listen-Prozesses: melden, nachziehen,
  verteilen, verwerfen, beim Beitreten nennen und beim Gehen entfernen.
  """
  use Listic.DataCase, async: true

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Item

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}
  @carol %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}

  setup do
    outline = Organize.create_outline!()
    [item] = Organize.get_outline!(outline.id, load: [:items]).items

    deleted =
      Ash.Seed.seed!(Item, %{
        outline_id: outline.id,
        text: "weg",
        position: 1,
        deleted_at: DateTime.utc_now()
      })

    alice = connect(outline.id, @alice)
    bob = connect(outline.id, @bob)
    assert {:joined, _bob} = next_event(alice)
    %{outline: outline, item: item.id, deleted: deleted.id, alice: alice, bob: bob}
  end

  describe "Cursor melden" do
    test "eine gemeldete Auswahl erreicht die anderen Verbindungen, nicht den Absender",
         %{outline: outline, item: item, alice: alice, bob: bob} do
      carol = connect(outline.id, @carol)
      assert {:joined, _carol} = next_event(alice)
      assert {:joined, _carol} = next_event(bob)

      report_cursor(alice, 0, %{target: item, anchor: 0, head: 0})

      expected =
        {:cursor, %{connection: alice.joined.connection, cursor: cursor(item, 0, 0), revision: 0}}

      assert next_event(bob) == expected
      assert next_event(carol) == expected
      refute_stream(alice, bob, 0)
    end

    test "eine Meldung auf älterer Revision wird auf den aktuellen Stand nachgezogen, die Revision bleibt",
         %{item: item, alice: alice, bob: bob} do
      submit(bob, "b1", 0, insert(item, 0, "Milch"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert {:accepted, %{revision: 1}} = next_event(bob)

      # Alice kennt Bobs Einfügung noch nicht und steht am Textanfang.
      report_cursor(alice, 0, %{target: item, anchor: 0, head: 0})

      assert next_event(bob) ==
               {:cursor,
                %{connection: alice.joined.connection, cursor: cursor(item, 5, 5), revision: 1}}

      submit(bob, "b2", 1, insert(item, 5, "!"))
      assert {:accepted, %{revision: 2, id: "b2"}} = next_event(bob)
    end

    test "eine Auswahl im Titel wird verteilt", %{alice: alice, bob: bob} do
      submit(alice, "a1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(bob)

      report_cursor(alice, 1, %{target: :title, anchor: 7, head: 2})

      assert next_event(bob) ==
               {:cursor,
                %{connection: alice.joined.connection, cursor: cursor(:title, 7, 2), revision: 1}}
    end

    test "ein leerer Cursor wird als leer verteilt", %{item: item, alice: alice, bob: bob} do
      report_cursor(alice, 0, %{target: item, anchor: 0, head: 0})
      assert {:cursor, %{cursor: %{target: ^item}}} = next_event(bob)

      report_cursor(alice, 0, nil)

      assert next_event(bob) ==
               {:cursor, %{connection: alice.joined.connection, cursor: nil, revision: 0}}
    end

    test "eine Meldung, die auf keinen gültigen Platz zeigt oder fehlerhaft aufgebaut ist, wird verworfen",
         %{item: item, deleted: deleted, alice: alice, bob: bob} do
      submit(bob, "b1", 0, insert(item, 0, "a😀"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert {:accepted, %{revision: 1}} = next_event(bob)

      for cursor <- [
            # Ein Eintrag, den es nicht gibt, und einer, der als gelöscht gilt.
            %{target: Ecto.UUID.generate(), anchor: 0, head: 0},
            %{target: deleted, anchor: 0, head: 0},
            # Hinter dem Textende und mitten in einem Zeichen aus zwei Einheiten.
            %{target: item, anchor: 0, head: 4},
            %{target: item, anchor: 2, head: 2},
            # Fehlerhaft aufgebaut.
            %{target: item, anchor: -1, head: 0},
            %{target: item, anchor: 0},
            %{target: item, anchor: 0, head: 0, extra: true},
            %{target: 1, anchor: 0, head: 0},
            "kaputt"
          ] do
        report_cursor(alice, 1, cursor)
      end

      send(alice.pid, {:cursor, %{process: alice.joined.process, cursor: nil}})

      refute_stream(bob, alice, 1)

      report_cursor(alice, 2, %{target: item, anchor: 3, head: 0})
      assert {:cursor, %{cursor: %{target: ^item, anchor: 3, head: 0}}} = next_event(bob)
    end

    test "eine Meldung mit fremder Prozess-Kennung oder einer Revision außerhalb des Verlaufs ergibt „veraltet“",
         %{item: item, alice: alice, bob: bob} do
      cursor = %{target: item, anchor: 0, head: 0}

      send(alice.pid, {:cursor, %{process: Ecto.UUID.generate(), revision: 0, cursor: cursor}})
      assert next_event(alice) == :stale

      report_cursor(alice, 1, cursor)
      assert next_event(alice) == :stale

      report_cursor(alice, -1, cursor)
      assert next_event(alice) == :stale

      refute_stream(bob, alice, 0)
    end
  end

  describe "Cursor im Stand" do
    test "die Antwort auf das Beitreten nennt die Cursor aller Verbindungen, umgerechnet an späteren Änderungen",
         %{outline: outline, item: item, alice: alice, bob: bob} do
      report_cursor(alice, 0, %{target: item, anchor: 0, head: 0})
      assert {:cursor, _alice} = next_event(bob)
      report_cursor(bob, 0, %{target: :title, anchor: 0, head: 0})
      assert {:cursor, _bob} = next_event(alice)

      submit(bob, "b1", 0, insert(item, 0, "Brot"))
      assert {:accepted, %{revision: 1}} = next_event(alice)

      carol = connect(outline.id, @carol)

      assert Enum.sort_by(carol.joined.connections, & &1.editor.name) == [
               %{id: alice.joined.connection, editor: @alice, cursor: cursor(item, 4, 4)},
               %{id: bob.joined.connection, editor: @bob, cursor: cursor(:title, 0, 0)},
               %{id: carol.joined.connection, editor: @carol, cursor: nil}
             ]

      assert carol.joined.state.cursors == %{
               alice.joined.connection => cursor(item, 4, 4),
               bob.joined.connection => cursor(:title, 0, 0)
             }
    end

    test "verschiebt jemand den Eintrag eines Cursors oder einen darüber, bleibt der Cursor in seinem Eintrag",
         %{outline: outline, item: item, alice: alice, bob: bob} do
      [above, below] = for _ <- 1..2, do: Ecto.UUID.generate()
      submit(bob, "b1", 0, create(above, nil, nil))
      submit(bob, "b2", 1, create(below, item, nil))
      submit(bob, "b3", 2, insert(below, 0, "Brot"))

      for revision <- 1..3, connection <- [alice, bob] do
        assert {:accepted, %{revision: ^revision}} = next_event(connection)
      end

      report_cursor(alice, 3, %{target: below, anchor: 1, head: 3})
      assert {:cursor, _alice} = next_event(bob)

      # Erst der Eintrag selbst, dann der Eintrag darüber, gemeldet auf Revision 3.
      submit(bob, "b4", 3, move(below, nil, item))
      submit(bob, "b5", 4, move(item, above, nil))

      for revision <- 4..5, connection <- [alice, bob] do
        assert {:accepted, %{revision: ^revision}} = next_event(connection)
      end

      carol = connect(outline.id, @carol)
      assert carol.joined.state.cursors[alice.joined.connection] == cursor(below, 1, 3)
      assert {:joined, _carol} = next_event(bob)

      report_cursor(alice, 3, %{target: below, anchor: 2, head: 2})

      assert next_event(bob) ==
               {:cursor,
                %{connection: alice.joined.connection, cursor: cursor(below, 2, 2), revision: 5}}
    end

    test "hakt jemand den Eintrag eines Cursors ab, bleibt der Cursor, wo er war",
         %{outline: outline, item: item, alice: alice, bob: bob} do
      submit(bob, "b1", 0, insert(item, 0, "Milch"))
      for connection <- [alice, bob], do: assert({:accepted, _change} = next_event(connection))

      report_cursor(alice, 1, %{target: item, anchor: 1, head: 4})
      assert {:cursor, _alice} = next_event(bob)

      submit(bob, "b2", 1, check_item(item, true))
      submit(bob, "b3", 2, check_item(item, false))

      for revision <- 2..3, connection <- [alice, bob] do
        assert {:accepted, %{revision: ^revision}} = next_event(connection)
      end

      carol = connect(outline.id, @carol)
      assert carol.joined.state.cursors[alice.joined.connection] == cursor(item, 1, 4)
      assert {:joined, _carol} = next_event(bob)

      # Eine Meldung von vor dem Abhaken wird unverändert nachgezogen.
      report_cursor(alice, 1, %{target: item, anchor: 2, head: 2})

      assert next_event(bob) ==
               {:cursor,
                %{connection: alice.joined.connection, cursor: cursor(item, 2, 2), revision: 3}}
    end

    test "teilt jemand den Eintrag eines Cursors, wandert der Cursor hinter der Stelle in den neuen Eintrag, einer an der Stelle bleibt, und eine Auswahl über die Stelle fällt auf ihr Ende zusammen",
         %{outline: outline, item: item, alice: alice, bob: bob} do
      carol = connect(outline.id, @carol)
      for connection <- [alice, bob], do: assert({:joined, _carol} = next_event(connection))

      submit(bob, "b1", 0, insert(item, 0, "Milch und Brot"))

      for connection <- [alice, bob, carol],
          do: assert({:accepted, %{revision: 1}} = next_event(connection))

      report_cursor(alice, 1, %{target: item, anchor: 8, head: 8})
      report_cursor(carol, 1, %{target: item, anchor: 5, head: 5})
      for _ <- 1..2, do: assert({:cursor, _cursor} = next_event(bob))

      fresh = Ecto.UUID.generate()
      submit(bob, "b2", 1, split_item(item, 5, fresh))
      assert {:accepted, %{revision: 2}} = next_event(bob)

      dave = connect(outline.id, %Editor{id: "e-dave", name: "Dave", color: "#9333ea"})
      assert dave.joined.state.cursors[alice.joined.connection] == cursor(fresh, 3, 3)
      assert dave.joined.state.cursors[carol.joined.connection] == cursor(item, 5, 5)
      assert {:joined, _dave} = next_event(bob)

      # Eine Auswahl über die Stelle, gemessen vor dem Teilen, wird
      # nachgezogen und fällt auf ihr Ende im neuen Eintrag zusammen.
      report_cursor(alice, 1, %{target: item, anchor: 2, head: 10})

      assert next_event(bob) ==
               {:cursor,
                %{connection: alice.joined.connection, cursor: cursor(fresh, 5, 5), revision: 2}}
    end

    test "geht eine Verbindung, ist ihr Cursor weg",
         %{outline: outline, item: item, alice: alice, bob: bob} do
      report_cursor(bob, 0, %{target: item, anchor: 0, head: 0})
      assert {:cursor, _bob} = next_event(alice)

      stop_connection(bob)
      assert next_event(alice) == {:left, %{id: bob.joined.connection}}

      carol = connect(outline.id, @carol)
      assert carol.joined.state.cursors == %{}
      assert Enum.all?(carol.joined.connections, &(&1.cursor == nil))
    end
  end

  defp cursor(target, anchor, head), do: %{target: target, anchor: anchor, head: head}

  # Prüft, dass der Listen-Prozess der Verbindung bis hierher nichts mehr
  # geschickt hat: Eine Änderung, die `other` auf `revision` einreicht, ist
  # das nächste Ereignis in ihrem Strom.
  defp refute_stream(connection, other, revision) do
    submit(other, "sentinel", revision, insert("title", 0, "x"))
    assert {:accepted, %{id: "sentinel"}} = next_event(connection)
  end
end
