defmodule Listic.OutlineServerSaveTest do
  # Nicht async: Die Tests stellen Abstände und Frist für alle Listen-Prozesse
  # um, die sie starten.
  use Listic.DataCase, async: false

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Outlines

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}

  # Ein Abstand, der während eines Tests nie abläuft.
  @never 3_600_000

  setup do
    previous = Application.get_env(:listic, Listic.OutlineServer)
    on_exit(fn -> restore_env(previous) end)

    test = self()
    handler = "save-#{inspect(make_ref())}"

    :telemetry.attach(
      handler,
      [:listic, :outline_server, :save],
      fn _event, _measurements, metadata, _config -> send(test, {:saved, metadata}) end,
      nil
    )

    on_exit(fn -> :telemetry.detach(handler) end)
  end

  describe "wann geschrieben wird" do
    test "nach einer Text-Änderung und dem Abstand stehen Titel und Text in der Datenbank" do
      configure(save_delay_ms: 10, save_max_delay_ms: @never)
      outline = Outlines.create_outline!()
      [item] = load_items(outline)
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      submit(alice, "k2", 1, insert(item.id, 0, "Milch"))

      assert_saved(outline)
      saved = Outlines.get_outline!(outline.id, load: [:items])
      assert saved.title == "Einkauf"
      assert [%{text: "Milch"}] = saved.items
      assert DateTime.after?(saved.changed_at, outline.changed_at)
    end

    test "die Übersicht führt eine eben geänderte Liste danach an erster Stelle" do
      configure(save_delay_ms: 10, save_max_delay_ms: @never)
      changed = Outlines.create_outline!()
      newer = Outlines.create_outline!()
      assert [%{id: first} | _rest] = Outlines.list_outlines!()
      assert first == newer.id

      alice = connect(changed.id, @alice)
      submit(alice, "k1", 0, insert("title", 0, "Geändert"))
      assert_saved(changed)

      assert [%{id: first} | _rest] = Outlines.list_outlines!()
      assert first == changed.id
    end

    test "bei andauernden Änderungen wird spätestens nach dem zweiten Abstand geschrieben" do
      configure(save_delay_ms: @never, save_max_delay_ms: 20)
      outline = Outlines.create_outline!()
      alice = connect(outline.id, @alice)

      # Alice tippt ohne Pause weiter, bis geschrieben ist.
      written = type_until_saved(alice, outline, 0)

      assert written > 0
      assert Outlines.get_outline!(outline.id).title =~ ~r/^x+$/
    end

    test "geht die letzte Verbindung, wird sofort geschrieben" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Outlines.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)

      send(bob.pid, :leave)
      assert next_event(alice) == {:left, %{id: bob.joined.connection}}
      refute_received {:saved, _metadata}

      send(alice.pid, :leave)
      assert_saved(outline)
      assert Outlines.get_outline!(outline.id).title == "Einkauf"
    end
  end

  defp configure(options) do
    current = Application.get_env(:listic, Listic.OutlineServer, [])
    Application.put_env(:listic, Listic.OutlineServer, Keyword.merge(current, options))
  end

  defp restore_env(nil), do: Application.delete_env(:listic, Listic.OutlineServer)
  defp restore_env(previous), do: Application.put_env(:listic, Listic.OutlineServer, previous)

  defp assert_saved(outline) do
    id = outline.id
    assert_receive {:saved, %{outline_id: ^id, result: :ok}}
  end

  # Reicht ein Zeichen nach dem anderen ein, jedes erst nach der Annahme des
  # vorigen, bis der Listen-Prozess schreibt. Gibt die Zahl der Zeichen zurück.
  defp type_until_saved(connection, outline, revision) do
    id = outline.id

    receive do
      {:saved, %{outline_id: ^id, result: :ok}} -> revision
    after
      0 ->
        submit(connection, "k#{revision}", revision, insert("title", revision, "x"))
        assert {:accepted, %{revision: next}} = next_event(connection)
        type_until_saved(connection, outline, next)
    end
  end

  defp load_items(outline), do: Outlines.get_outline!(outline.id, load: [:items]).items
end
