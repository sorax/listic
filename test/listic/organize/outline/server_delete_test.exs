defmodule Listic.Organize.Outline.ServerDeleteTest do
  @moduledoc """
  Löschen und Wiederherstellen an der Schnittstelle des Listen-Prozesses:
  Ersatz-Eintrag, Cursor im gelöschten Zweig, Ablehnungen und Einträge, die
  mit ihrem Elternteil gelöscht und wiederhergestellt werden.
  """
  use Listic.DataCase, async: true

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Outline.Sync.State

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}
  @carol %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}

  # Eine Liste mit dem ersten Eintrag `first`, darunter `child`, und dahinter
  # `second` auf oberster Ebene; Alice und Bob sind verbunden.
  setup do
    outline = Organize.create_outline!()
    [first] = Organize.get_outline!(outline.id, load: [:items]).items
    alice = connect(outline.id, @alice)
    bob = connect(outline.id, @bob)
    assert {:joined, _bob} = next_event(alice)

    [child, second] = for _ <- 1..2, do: Ecto.UUID.generate()

    for {change, revision} <-
          Enum.with_index([
            create(child, first.id, nil),
            insert(child, 0, "Kind"),
            create(second, nil, first.id)
          ]) do
      submit(bob, "s#{revision}", revision, change)
      assert {:accepted, _accepted} = next_event(alice)
      assert {:accepted, _accepted} = next_event(bob)
    end

    %{outline: outline, first: first.id, child: child, second: second, alice: alice, bob: bob}
  end

  test "Löschen leert die Cursor aller Verbindungen im gelöschten Zweig und lässt die übrigen",
       %{outline: outline, first: first, child: child, second: second, alice: alice, bob: bob} do
    carol = connect(outline.id, @carol)
    for connection <- [alice, bob], do: assert({:joined, _carol} = next_event(connection))

    report_cursor(alice, 3, %{target: child, anchor: 2, head: 2})
    assert {:cursor, _alice} = next_event(bob)
    report_cursor(carol, 3, %{target: second, anchor: 0, head: 0})
    assert {:cursor, _carol} = next_event(bob)

    submit(bob, "b1", 3, delete_item(first))
    assert {:accepted, %{revision: 4}} = next_event(bob)

    dave = connect(outline.id, %Editor{id: "e-dave", name: "Dave", color: "#9333ea"})

    assert dave.joined.state.cursors == %{
             carol.joined.connection => %{target: second, anchor: 0, head: 0}
           }
  end

  test "eine Cursor-Meldung von vor einem Löschen kommt geleert an, auch wenn der Eintrag inzwischen wiederhergestellt ist",
       %{first: first, child: child, alice: alice, bob: bob} do
    submit(bob, "b1", 3, delete_item(first))
    submit(bob, "b2", 4, restore_item(first))

    for revision <- 4..5, connection <- [alice, bob] do
      assert {:accepted, %{revision: ^revision}} = next_event(connection)
    end

    # Alice hat ihren Cursor im Kind gemessen, bevor sie das Löschen kannte.
    report_cursor(alice, 3, %{target: child, anchor: 1, head: 1})

    assert next_event(bob) ==
             {:cursor, %{connection: alice.joined.connection, cursor: nil, revision: 5}}
  end

  test "der letzte sichtbare Eintrag wird durch den Ersatz-Eintrag ersetzt, der gelöschte bleibt wiederherstellbar",
       %{outline: outline, first: first, second: second, alice: alice, bob: bob} do
    replacement = Ecto.UUID.generate()
    submit(alice, "a1", 3, delete_item(second))
    submit(alice, "a2", 4, delete_item(first, replacement))

    for revision <- 4..5 do
      assert {:accepted, %{revision: ^revision}} = next_event(bob)
    end

    state = observe(outline, bob)

    assert [%{"id" => ^replacement, "text" => "", "deleted" => false}, %{"id" => ^first}, _second] =
             State.to_wire(state)["items"]

    submit(alice, "a3", 5, restore_item(first))
    assert {:accepted, %{revision: 6, change: %{"type" => "restore"}}} = next_event(bob)
  end

  test "eine Ersatz-ID, die schon eine andere Liste vergeben hat, wird nur geprüft, wenn der Ersatz-Eintrag entsteht",
       %{first: first, second: second, alice: alice} do
    other = Organize.create_outline!()
    [taken] = Organize.get_outline!(other.id, load: [:items]).items

    submit(alice, "a1", 3, delete_item(second, taken.id))
    assert {:accepted, %{revision: 4}} = next_event(alice)

    submit(alice, "a2", 4, delete_item(first, taken.id))
    assert next_event(alice) == {:rejected, %{id: "a2", reason: :id_taken}}

    # Ohne Ersatz-Eintrag wurde die ID auch nicht in Beschlag genommen.
    fresh = Ecto.UUID.generate()
    submit(alice, "a3", 4, delete_item(first, fresh))
    assert {:accepted, %{revision: 5}} = next_event(alice)
    submit(alice, "a4", 5, insert(fresh, 0, "neu"))
    assert {:accepted, %{revision: 6}} = next_event(alice)
  end

  test "eine Änderung, die einen eben gelöschten Eintrag nennt, wird abgelehnt",
       %{first: first, child: child, second: second, alice: alice, bob: bob} do
    submit(bob, "b1", 3, delete_item(first))
    assert {:accepted, %{revision: 4}} = next_event(alice)

    for {change, index} <-
          Enum.with_index([
            insert(child, 0, "x"),
            create(Ecto.UUID.generate(), first, nil),
            move(second, nil, first),
            check_item(child, true),
            delete_item(child)
          ]) do
      submit(alice, "a#{index}", 3, change)
      assert next_event(alice) == {:rejected, %{id: "a#{index}", reason: :deleted_item}}
    end
  end

  test "Wiederherstellen wird abgelehnt, wenn der Eintrag nicht selbst gelöscht wurde oder ein Eintrag über ihm gelöscht ist",
       %{first: first, child: child, alice: alice, bob: bob} do
    submit(alice, "a1", 3, restore_item(first))
    assert next_event(alice) == {:rejected, %{id: "a1", reason: :not_deleted}}

    submit(bob, "b1", 3, delete_item(child))
    submit(bob, "b2", 4, delete_item(first))
    for revision <- 4..5, do: assert({:accepted, %{revision: ^revision}} = next_event(alice))

    submit(alice, "a2", 5, restore_item(child))
    assert next_event(alice) == {:rejected, %{id: "a2", reason: :deleted_item}}
  end

  test "ein Eintrag, der unter ein Elternteil geschoben wurde, das gleichzeitig gelöscht wird, kommt mit dessen Wiederherstellen zurück",
       %{outline: outline, first: first, second: second, alice: alice, bob: bob} do
    # Beide auf Revision 3: Alice schiebt `second` unter `first`, Bob löscht `first`.
    submit(alice, "a1", 3, move(second, first, nil))
    assert {:accepted, %{revision: 4}} = next_event(bob)
    submit(bob, "b1", 3, delete_item(first))
    assert {:accepted, %{revision: 5}} = next_event(bob)

    deleted = observe(outline, bob)
    assert State.deleted?(deleted, second)
    assert State.any_visible?(deleted)

    submit(bob, "b2", 5, restore_item(first))
    assert {:accepted, %{revision: 6}} = next_event(bob)

    restored = observe(outline, bob)
    refute State.deleted?(restored, second)
    assert restored.items[second].parent == first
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
