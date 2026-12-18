defmodule Listic.Organize.Outline.ServerRejoinTest do
  @moduledoc """
  Beitreten mit Prozess-Kennung und Revision: verpasste Änderungen oder der
  volle Stand.
  """
  use Listic.DataCase, async: true

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Outline.Sync.State

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}

  setup do
    outline = Organize.create_outline!()
    alice = connect(outline.id, @alice)
    [item] = alice.joined.state.children[nil]
    %{outline: outline, alice: alice, item: item}
  end

  test "mit passender Prozess-Kennung und einer Revision im Verlauf kommen die verpassten Änderungen in der Reihenfolge der Revisionen",
       %{outline: outline, alice: alice, item: item} do
    bob = connect(outline.id, @bob)
    assert {:joined, _bob} = next_event(alice)
    stop_connection(bob)
    assert {:left, _bob} = next_event(alice)

    submit(alice, "k1", 0, insert(item, 0, "Milch"))
    assert {:accepted, first} = next_event(alice)
    submit(alice, "k2", 1, insert("title", 0, "Einkauf"))
    assert {:accepted, second} = next_event(alice)

    rejoined = connect(outline.id, @bob, process: alice.joined.process, revision: 0)

    assert rejoined.joined.missed == [first, second]
    assert [%{revision: 1, id: "k1"}, %{revision: 2, id: "k2"}] = rejoined.joined.missed
    refute Map.has_key?(rejoined.joined, :state)
    assert rejoined.joined.revision == 2
    assert rejoined.joined.process == alice.joined.process

    assert Enum.sort(Enum.map(rejoined.joined.connections, & &1.id)) ==
             Enum.sort([alice.joined.connection, rejoined.joined.connection])
  end

  test "nennt das Beitreten die aktuelle Revision, gibt es keine verpassten Änderungen",
       %{outline: outline, alice: alice, item: item} do
    submit(alice, "k1", 0, insert(item, 0, "Milch"))
    assert {:accepted, %{revision: 1}} = next_event(alice)

    rejoined = connect(outline.id, @bob, process: alice.joined.process, revision: 1)

    assert rejoined.joined.missed == []
    assert rejoined.joined.revision == 1
  end

  test "mit fremder Prozess-Kennung oder einer Revision, die es nicht gibt, kommt der volle Stand",
       %{outline: outline, alice: alice, item: item} do
    submit(alice, "k1", 0, insert(item, 0, "Milch"))
    assert {:accepted, %{revision: 1}} = next_event(alice)

    for since <- [
          [process: Ecto.UUID.generate(), revision: 0],
          [process: alice.joined.process, revision: 2],
          [process: alice.joined.process, revision: -1],
          [process: alice.joined.process, revision: "0"],
          [process: alice.joined.process]
        ] do
      rejoined = connect(outline.id, @bob, since)

      refute Map.has_key?(rejoined.joined, :missed)
      assert rejoined.joined.revision == 1
      assert State.to_wire(rejoined.joined.state)["items"] |> hd() |> Map.get("text") == "Milch"
    end
  end

  test "ein einzelner Bearbeiter, der innerhalb der Frist wieder beitritt, bekommt die verpassten Änderungen, weil der Listen-Prozess ohne Verbindung weiterlebt",
       %{outline: outline, alice: alice, item: item} do
    submit(alice, "k1", 0, insert(item, 0, "Milch"))
    assert {:accepted, accepted} = next_event(alice)
    stop_connection(alice)

    rejoined = connect(outline.id, @alice, process: alice.joined.process, revision: 0)

    assert rejoined.joined.server == alice.joined.server
    assert rejoined.joined.missed == [accepted]
    assert rejoined.joined.revision == 1
  end

  test "eine Änderung, deren Kennung schon angenommen ist, verwirft der Listen-Prozess still, auch über eine andere Verbindung",
       %{outline: outline, alice: alice, item: item} do
    rejoined = connect(outline.id, @alice, process: alice.joined.process, revision: 0)
    assert {:joined, _rejoined} = next_event(alice)

    submit(rejoined, "k1", 0, insert(item, 0, "Milch"))
    assert {:accepted, %{revision: 1, id: "k1"}} = next_event(rejoined)
    assert {:accepted, %{revision: 1, id: "k1"}} = next_event(alice)

    submit(alice, "k1", 0, insert(item, 0, "Milch"))
    submit(rejoined, "k1", 0, insert(item, 0, "Milch"))
    submit(rejoined, "k2", 1, insert("title", 0, "Einkauf"))

    assert {:accepted, %{revision: 2, id: "k2"}} = next_event(alice)
    assert {:accepted, %{revision: 2, id: "k2"}} = next_event(rejoined)

    again = connect(outline.id, @bob, process: alice.joined.process, revision: 0)
    assert [%{id: "k1", change: change}, %{id: "k2"}] = again.joined.missed
    assert change == insert(item, 0, "Milch")
  end
end
