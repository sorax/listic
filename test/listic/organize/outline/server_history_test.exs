defmodule Listic.Organize.Outline.ServerHistoryTest do
  # Nicht async: Der Test stellt die Verweildauer des Verlaufs für alle
  # Listen-Prozesse um, die er startet.
  use Listic.DataCase, async: false

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}

  setup do
    previous = Application.get_env(:listic, Listic.Organize.Outline.Server)
    Application.put_env(:listic, Listic.Organize.Outline.Server, history_ms: 0)

    on_exit(fn ->
      if previous,
        do: Application.put_env(:listic, Listic.Organize.Outline.Server, previous),
        else: Application.delete_env(:listic, Listic.Organize.Outline.Server)
    end)
  end

  test "reicht der Verlauf nicht bis zur genannten Revision zurück, kommt „veraltet“" do
    outline = Organize.create_outline!()
    alice = connect(outline.id, @alice)

    submit(alice, "k1", 0, insert("title", 0, "a"))
    assert {:accepted, %{revision: 1}} = next_event(alice)

    submit(alice, "k2", 0, insert("title", 0, "b"))
    assert next_event(alice) == :stale

    submit(alice, "k3", 1, insert("title", 0, "c"))
    assert {:accepted, %{revision: 2, id: "k3"}} = next_event(alice)
  end

  test "reicht der Verlauf nicht bis zur genannten Revision zurück, bringt ein Beitreten den vollen Stand" do
    outline = Organize.create_outline!()
    alice = connect(outline.id, @alice)

    submit(alice, "k1", 0, insert("title", 0, "a"))
    assert {:accepted, %{revision: 1}} = next_event(alice)

    rejoined = connect(outline.id, @bob, process: alice.joined.process, revision: 0)

    refute Map.has_key?(rejoined.joined, :missed)
    assert rejoined.joined.revision == 1
    assert rejoined.joined.state.title == "a"
  end
end
