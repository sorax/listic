defmodule Listic.Organize.Outline.ServerSaveTest do
  # Nicht async: Die Tests stellen Abstände und Frist für alle Listen-Prozesse
  # um, die sie starten.
  use Listic.DataCase, async: false

  import ExUnit.CaptureLog
  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Item
  alias Listic.Organize.Outline
  alias Listic.Organize.Outline.Sync.State

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}

  # Ein Abstand, der während eines Tests nie abläuft.
  @never 3_600_000

  setup do
    previous = Application.get_env(:listic, Listic.Organize.Outline.Server)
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
      outline = Organize.create_outline!()
      [item] = load_items(outline)
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      submit(alice, "k2", 1, insert(item.id, 0, "Milch"))

      assert_saved(outline)
      saved = Organize.get_outline!(outline.id, load: [:items])
      assert saved.title == "Einkauf"
      assert [%{text: "Milch"}] = saved.items
      assert DateTime.after?(saved.changed_at, outline.changed_at)
    end

    test "die Übersicht führt eine eben geänderte Liste danach an erster Stelle" do
      configure(save_delay_ms: 10, save_max_delay_ms: @never)
      changed = Organize.create_outline!()
      newer = Organize.create_outline!()
      assert [%{id: first} | _rest] = Organize.list_outlines!()
      assert first == newer.id

      alice = connect(changed.id, @alice)
      submit(alice, "k1", 0, insert("title", 0, "Geändert"))
      assert_saved(changed)

      assert [%{id: first} | _rest] = Organize.list_outlines!()
      assert first == changed.id
    end

    test "bei andauernden Änderungen wird spätestens nach dem zweiten Abstand geschrieben" do
      configure(save_delay_ms: @never, save_max_delay_ms: 20)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      # Alice tippt ohne Pause weiter, bis geschrieben ist.
      written = type_until_saved(alice, outline, 0)

      assert written > 0
      assert Organize.get_outline!(outline.id).title =~ ~r/^x+$/
    end

    test "der Abstand beginnt mit jeder Änderung neu" do
      configure(save_delay_ms: 100, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      # Alice tippt ohne Pause dreimal so lange, wie der Abstand dauert.
      typed = type_for(alice, outline, 0, System.monotonic_time(:millisecond) + 300)

      assert_saved(outline, 1_000)
      assert Organize.get_outline!(outline.id).title == String.duplicate("x", typed)
    end

    test "nach einem Schreiben zählt der Höchstabstand ab der nächsten Änderung neu" do
      configure(save_delay_ms: @never, save_max_delay_ms: 50, idle_ms: @never)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Ein"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert_saved(outline)

      submitted = System.monotonic_time(:millisecond)
      submit(alice, "k2", 1, insert("title", 3, "kauf"))
      assert {:accepted, %{revision: 2}} = next_event(alice)
      assert_saved(outline)

      assert System.monotonic_time(:millisecond) - submitted >= 50
      assert Organize.get_outline!(outline.id).title == "Einkauf"
    end

    test "geht die letzte Verbindung, wird sofort geschrieben" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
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
      assert Organize.get_outline!(outline.id).title == "Einkauf"
    end
  end

  describe "was geschrieben wird" do
    test "nur die seit dem letzten Schreiben geänderten Einträge" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never, idle_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      second = Ash.Seed.seed!(Item, %{outline_id: outline.id, position: 1})
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert(second.id, 0, "Brot"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      # Ein Text, den der Listen-Prozess nicht kennt; schreibt er den ersten
      # Eintrag mit, ist er überschrieben.
      put_text(first, "unberührt")
      send(alice.pid, :leave)
      assert_saved(outline)

      assert texts(outline) == %{first.id => "unberührt", second.id => "Brot"}

      # Im zweiten Schreiben gilt der zweite Eintrag als geschrieben.
      put_text(second, "unberührt")
      bob = connect(outline.id, @bob)
      submit(bob, "k2", 1, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 2}} = next_event(bob)
      send(bob.pid, :leave)
      assert_saved(outline)

      assert texts(outline) == %{first.id => "unberührt", second.id => "unberührt"}
      assert Organize.get_outline!(outline.id).title == "Einkauf"
    end
  end

  describe "Herunterfahren und Neustart" do
    test "beim geordneten Herunterfahren wird geschrieben" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)

      :ok =
        DynamicSupervisor.terminate_child(
          Listic.Organize.Outline.ServerSupervisor,
          alice.joined.server
        )

      assert_saved(outline)
      assert Organize.get_outline!(outline.id).title == "Einkauf"
    end

    test "endet das Adressbuch der Listen, endet der Listen-Prozess mit ihm, schreibt seinen Stand, und das nächste Beitreten startet einen neuen" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      server = alice.joined.server
      monitor = Process.monitor(server)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)

      # Der Teil der Registry, bei dem der Listen-Prozess angemeldet ist.
      [{_id, partition, :worker, _modules}] =
        Supervisor.which_children(Listic.Organize.Outline.Registry)

      capture_log(fn ->
        Process.exit(partition, :kill)
        assert_receive {:DOWN, ^monitor, :process, ^server, :killed}
      end)

      assert_saved(outline)
      assert Organize.get_outline!(outline.id).title == "Einkauf"

      after_restart = connect(outline.id, @bob).joined
      assert after_restart.server != server
      assert %{"title" => "Einkauf"} = State.to_wire(after_restart.state)
    end

    test "nach Beenden und Neustart liefert das Beitreten denselben Stand mit neuer Prozess-Kennung" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [item] = load_items(outline)
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      submit(alice, "k2", 1, insert(item.id, 0, "Brot"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert {:accepted, %{revision: 2}} = next_event(alice)
      before = connect(outline.id, @bob).joined

      :ok =
        DynamicSupervisor.terminate_child(Listic.Organize.Outline.ServerSupervisor, before.server)

      after_restart = connect(outline.id, @bob).joined

      assert after_restart.server != before.server
      assert after_restart.process != before.process
      assert after_restart.revision == 0
      assert State.to_wire(after_restart.state) == State.to_wire(before.state)

      assert %{"title" => "Einkauf", "items" => [%{"text" => "Brot"}]} =
               State.to_wire(before.state)
    end
  end

  describe "neue Einträge" do
    test "stehen nach Beenden und Neustart am selben Platz, auch verschachtelt und vor gelöschten Geschwistern" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      gone = seed_item(outline, %{text: "weg", position: 1, deleted_at: DateTime.utc_now()})
      last = seed_item(outline, %{text: "Ende", position: 2})
      alice = connect(outline.id, @alice)

      [top, nested, under_first, behind_nested] = for _ <- 1..4, do: Ecto.UUID.generate()

      changes = [
        create(top, nil, first.id),
        create(nested, top, nil),
        create(under_first, first.id, nil),
        insert(under_first, 0, "Unter-Eintrag"),
        create(behind_nested, top, nested)
      ]

      for {change, revision} <- Enum.with_index(changes) do
        submit(alice, "k#{revision}", revision, change)
        assert {:accepted, %{revision: _revision}} = next_event(alice)
      end

      before = restart(outline, alice)

      assert %{
               "items" => [
                 %{
                   "id" => first_id,
                   "children" => [%{"id" => ^under_first, "text" => "Unter-Eintrag"}]
                 },
                 %{
                   "id" => ^top,
                   "text" => "",
                   "children" => [%{"id" => ^nested}, %{"id" => ^behind_nested}]
                 },
                 %{"id" => gone_id, "deleted" => true},
                 %{"id" => last_id}
               ]
             } = before

      assert {first_id, gone_id, last_id} == {first.id, gone.id, last.id}

      # Ein zweites Anlegen nach dem Schreiben verschiebt schon geschriebene
      # Geschwister erneut.
      bob = connect(outline.id, @bob)
      front = Ecto.UUID.generate()
      submit(bob, "k-front", 0, create(front, nil, nil))
      assert {:accepted, %{revision: 1}} = next_event(bob)

      assert %{"items" => [%{"id" => ^front}, %{"id" => ^first_id}, %{"id" => ^top} | _rest]} =
               restart(outline, bob)
    end
  end

  describe "geteilte Einträge" do
    test "stehen nach Beenden und Neustart mit ihrem Text am selben Platz, auch als erster Unter-Eintrag" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      put_text(first, "Milch und Brot")
      under = seed_item(outline, %{text: "darunter", parent_id: first.id, position: 0})
      last = seed_item(outline, %{text: "Käse und Wurst", position: 1, checked: true})
      alice = connect(outline.id, @alice)
      [behind_first, behind_last] = for _ <- 1..2, do: Ecto.UUID.generate()

      changes = [
        split_item(first.id, 5, behind_first),
        split_item(last.id, 4, behind_last)
      ]

      for {change, revision} <- Enum.with_index(changes) do
        submit(alice, "k#{revision}", revision, change)
        assert {:accepted, %{revision: _revision}} = next_event(alice)
      end

      assert %{
               "items" => [
                 %{
                   "id" => first_id,
                   "text" => "Milch",
                   "children" => [
                     %{"id" => ^behind_first, "text" => " und Brot", "checked" => false},
                     %{"id" => under_id}
                   ]
                 },
                 %{"id" => last_id, "text" => "Käse", "checked" => true},
                 %{"id" => ^behind_last, "text" => " und Wurst", "checked" => false}
               ]
             } = restart(outline, alice)

      assert {first_id, under_id, last_id} == {first.id, under.id, last.id}
    end
  end

  describe "verschobene Einträge" do
    test "stehen nach Beenden und Neustart am neuen Platz, samt allem darunter" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      second = seed_item(outline, %{text: "zwei", position: 1})
      under = seed_item(outline, %{text: "darunter", parent_id: second.id, position: 0})
      gone = seed_item(outline, %{text: "weg", position: 2, deleted_at: DateTime.utc_now()})
      third = seed_item(outline, %{text: "drei", position: 3})
      alice = connect(outline.id, @alice)
      fresh = Ecto.UUID.generate()

      changes = [
        # Einrücken samt Unter-Eintrag, dann Tauschen vor einen gelöschten.
        move(second.id, first.id, nil),
        move(third.id, nil, first.id),
        # Ein neuer Eintrag, unter den ein geschriebener wandert.
        create(fresh, nil, nil),
        move(under.id, fresh, nil)
      ]

      for {change, revision} <- Enum.with_index(changes) do
        submit(alice, "k#{revision}", revision, change)
        assert {:accepted, %{revision: _revision}} = next_event(alice)
      end

      assert %{
               "items" => [
                 %{"id" => ^fresh, "children" => [%{"id" => under_id}]},
                 %{"id" => first_id, "children" => [%{"id" => second_id, "children" => []}]},
                 %{"id" => third_id},
                 %{"id" => gone_id, "deleted" => true}
               ]
             } = restart(outline, alice)

      assert {first_id, second_id, under_id, third_id, gone_id} ==
               {first.id, second.id, under.id, third.id, gone.id}

      # Ausrücken nach dem Schreiben verschiebt schon geschriebene Plätze erneut.
      bob = connect(outline.id, @bob)
      submit(bob, "k-out", 0, move(second.id, nil, first.id))
      assert {:accepted, %{revision: 1}} = next_event(bob)

      assert %{
               "items" => [
                 %{"id" => ^fresh},
                 %{"id" => ^first_id, "children" => []},
                 %{"id" => ^second_id},
                 %{"id" => ^third_id},
                 %{"id" => ^gone_id}
               ]
             } = restart(outline, bob)
    end
  end

  describe "abgehakte Einträge" do
    test "behalten ihren Haken nach Beenden und Neustart, auch neue, und ein entfernter Haken bleibt entfernt" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      done = seed_item(outline, %{text: "erledigt", position: 1, checked: true})
      under = seed_item(outline, %{text: "darunter", parent_id: first.id, position: 0})
      alice = connect(outline.id, @alice)
      fresh = Ecto.UUID.generate()

      changes = [
        check_item(first.id, true),
        check_item(done.id, false),
        create(fresh, nil, done.id),
        check_item(fresh, true)
      ]

      for {change, revision} <- Enum.with_index(changes) do
        submit(alice, "k#{revision}", revision, change)
        assert {:accepted, %{revision: _revision}} = next_event(alice)
      end

      assert %{
               "items" => [
                 %{"id" => first_id, "checked" => true, "children" => [%{"checked" => false}]},
                 %{"id" => done_id, "checked" => false},
                 %{"id" => ^fresh, "checked" => true}
               ]
             } = restart(outline, alice)

      assert {first_id, done_id} == {first.id, done.id}
      assert %{checked: false} = Enum.find(load_items(outline), &(&1.id == under.id))

      # Ein Haken nach dem Schreiben wird erneut geschrieben.
      bob = connect(outline.id, @bob)
      submit(bob, "k-uncheck", 0, check_item(first.id, false))
      assert {:accepted, %{revision: 1}} = next_event(bob)

      assert %{"items" => [%{"id" => ^first_id, "checked" => false} | _rest]} =
               restart(outline, bob)
    end
  end

  describe "gelöschte Einträge" do
    test "bleiben nach Beenden und Neustart gelöscht und wiederherstellbar, die Datenbank trägt den Löschzeitpunkt" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      under = seed_item(outline, %{text: "darunter", parent_id: first.id, position: 0})
      second = seed_item(outline, %{text: "zwei", position: 1})
      alice = connect(outline.id, @alice)
      [fresh, replacement] = for _ <- 1..2, do: Ecto.UUID.generate()
      started = DateTime.utc_now()

      changes = [
        # Ein neuer Eintrag, der gelöscht wird, bevor er je geschrieben ist.
        create(fresh, nil, second.id),
        delete_item(fresh),
        delete_item(first.id),
        delete_item(second.id, replacement)
      ]

      for {change, revision} <- Enum.with_index(changes) do
        submit(alice, "k#{revision}", revision, change)
        assert {:accepted, %{revision: _revision}} = next_event(alice)
      end

      assert %{
               "items" => [
                 %{"id" => ^replacement, "deleted" => false},
                 %{"id" => first_id, "deleted" => true, "children" => [%{"deleted" => false}]},
                 %{"id" => second_id, "deleted" => true},
                 %{"id" => ^fresh, "deleted" => true}
               ]
             } = restart(outline, alice)

      assert {first_id, second_id} == {first.id, second.id}

      deleted_at = Map.new(load_items(outline), &{&1.id, &1.deleted_at})
      assert deleted_at[under.id] == nil
      assert deleted_at[replacement] == nil

      for id <- [first.id, second.id, fresh] do
        assert DateTime.compare(deleted_at[id], started) != :lt
      end

      # Wiederherstellen nimmt den Löschzeitpunkt zurück; ein Eintrag, der
      # gelöscht bleibt und nur seinen Platz ändert, behält ihn.
      bob = connect(outline.id, @bob)
      submit(bob, "k-restore", 0, restore_item(first.id))
      submit(bob, "k-front", 1, create(Ecto.UUID.generate(), nil, nil))
      assert {:accepted, %{revision: 1}} = next_event(bob)
      assert {:accepted, %{revision: 2}} = next_event(bob)

      assert %{
               "items" => [_front, _replacement, %{"id" => ^first_id, "deleted" => false} | _rest]
             } =
               restart(outline, bob)

      after_restore = Map.new(load_items(outline), &{&1.id, &1.deleted_at})
      assert after_restore[first.id] == nil
      assert after_restore[second.id] == deleted_at[second.id]
    end

    test "beim Laden entfernt der Listen-Prozess Einträge, die vor mehr als 30 Tagen gelöscht wurden, samt allem darunter endgültig" do
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      now = DateTime.utc_now()
      old = DateTime.add(now, -31, :day)
      young = DateTime.add(now, -29, :day)

      expired = seed_item(outline, %{text: "alt", position: 1, deleted_at: old})
      below = seed_item(outline, %{text: "darunter", parent_id: expired.id, position: 0})
      deeper = seed_item(outline, %{text: "tiefer", parent_id: below.id, position: 0})
      recent = seed_item(outline, %{text: "jung", position: 2, deleted_at: young})

      nested =
        seed_item(outline, %{text: "alt innen", parent_id: first.id, position: 0, deleted_at: old})

      last = seed_item(outline, %{text: "Ende", position: 3})

      state = connect(outline.id, @alice).joined.state

      assert Enum.sort(Map.keys(state.items)) == Enum.sort([first.id, recent.id, last.id])
      assert state.children[nil] == [first.id, recent.id, last.id]
      assert state.children[first.id] in [nil, []]
      assert State.deleted?(state, recent.id)

      stored = Enum.map(load_items(outline), & &1.id)
      assert Enum.sort(stored) == Enum.sort([first.id, recent.id, last.id])
      for id <- [expired.id, below.id, deeper.id, nested.id], do: refute(id in stored)
    end

    test "nach dem Entfernen abgelaufener Einträge stehen die übrigen Geschwister lückenlos auf ihren Plätzen, und das nächste Speichern behält die Reihenfolge" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      old = DateTime.add(DateTime.utc_now(), -31, :day)

      seed_item(outline, %{text: "alt 1", position: 1, deleted_at: old})
      seed_item(outline, %{text: "alt 2", position: 2, deleted_at: old})
      b = seed_item(outline, %{text: "B", position: 3})
      c = seed_item(outline, %{text: "C", position: 4})
      seed_item(outline, %{text: "alt innen", parent_id: first.id, position: 0, deleted_at: old})
      inner = seed_item(outline, %{text: "innen", parent_id: first.id, position: 1})

      alice = connect(outline.id, @alice)

      assert positions(outline) == %{first.id => 0, b.id => 1, c.id => 2, inner.id => 0}

      submit(alice, "k1", 0, insert(c.id, 1, "!"))
      assert {:accepted, %{revision: 1}} = next_event(alice)

      b_id = b.id
      c_id = c.id
      assert %{"items" => [_first, %{"id" => ^b_id}, %{"id" => ^c_id}]} = restart(outline, alice)
      assert positions(outline) == %{first.id => 0, b.id => 1, c.id => 2, inner.id => 0}
    end
  end

  describe "verschmolzene Einträge" do
    test "nach Beenden und Neustart trägt das Ziel den verschmolzenen Text, der verschwundene Eintrag fehlt in der Datenbank, und umgehängte gelöschte Einträge behalten ihren Löschzeitpunkt und bleiben wiederherstellbar" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      put_text(first, "Milch")
      deleted_at = DateTime.add(DateTime.utc_now(), -5, :day)
      second = seed_item(outline, %{text: " und Brot", position: 1})

      gone =
        seed_item(outline, %{
          text: "weg",
          parent_id: second.id,
          position: 0,
          deleted_at: deleted_at
        })

      deeper = seed_item(outline, %{text: "tief", parent_id: gone.id, position: 0})
      third = seed_item(outline, %{text: "Käse", position: 2})
      alice = connect(outline.id, @alice)
      fresh = Ecto.UUID.generate()

      changes = [
        merge_item(second.id, first.id, 5),
        # Ein neuer Eintrag, der verschmolzen wird, bevor er je geschrieben ist.
        create(fresh, nil, third.id),
        insert(fresh, 0, "laib"),
        merge_item(fresh, third.id, 4)
      ]

      for {change, revision} <- Enum.with_index(changes) do
        submit(alice, "k#{revision}", revision, change)
        assert {:accepted, %{revision: _revision}} = next_event(alice)
      end

      first_id = first.id
      gone_id = gone.id
      deeper_id = deeper.id
      third_id = third.id

      assert %{
               "items" => [
                 %{
                   "id" => ^first_id,
                   "text" => "Milch und Brot",
                   "children" => [
                     %{"id" => ^gone_id, "deleted" => true, "children" => [%{"id" => ^deeper_id}]}
                   ]
                 },
                 %{"id" => ^third_id, "text" => "Käselaib", "children" => []}
               ]
             } = restart(outline, alice)

      stored = Map.new(load_items(outline), &{&1.id, &1})
      assert Enum.sort(Map.keys(stored)) == Enum.sort([first.id, gone.id, deeper.id, third.id])
      assert stored[gone.id].parent_id == first.id
      assert stored[gone.id].deleted_at == deleted_at
      assert positions(outline) == %{first.id => 0, gone.id => 0, deeper.id => 0, third.id => 1}

      bob = connect(outline.id, @bob)
      submit(bob, "k-restore", 0, restore_item(gone.id))
      assert {:accepted, %{revision: 1}} = next_event(bob)

      assert %{"items" => [%{"children" => [%{"id" => ^gone_id, "deleted" => false}]}, _third]} =
               restart(outline, bob)
    end
  end

  describe "ein verschmolzener Eintrag, der durch Teilen mit seiner ID zurückkommt" do
    test "gilt vor dem Schreiben und steht nach Beenden und Neustart wieder in der Datenbank" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      put_text(first, "Milch")
      second = seed_item(outline, %{text: " und Brot", position: 1})
      alice = connect(outline.id, @alice)

      submit(alice, "k0", 0, merge_item(second.id, first.id, 5))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      submit(alice, "k1", 1, split_item(first.id, 5, second.id))
      assert {:accepted, %{revision: 2}} = next_event(alice)

      second_id = second.id

      assert %{"items" => [_first, %{"id" => ^second_id, "text" => " und Brot"}]} =
               restart(outline, alice)

      assert texts(outline) == %{first.id => "Milch", second.id => " und Brot"}
    end

    test "bleibt für andere Listen vergeben, gilt auch, nachdem das Verschmelzen geschrieben ist, und steht danach wieder in der Datenbank" do
      configure(save_delay_ms: 10, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      [first] = load_items(outline)
      put_text(first, "Milch")
      second = seed_item(outline, %{text: " und Brot", position: 1})
      alice = connect(outline.id, @alice)

      submit(alice, "k0", 0, merge_item(second.id, first.id, 5))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert_saved(outline)
      assert texts(outline) == %{first.id => "Milch und Brot"}

      other = Organize.create_outline!()
      bob = connect(other.id, @bob)
      submit(bob, "b0", 0, create(second.id, nil, nil))
      assert next_event(bob) == {:rejected, %{id: "b0", reason: :id_taken}}

      submit(alice, "k1", 1, split_item(first.id, 5, second.id))
      assert {:accepted, %{revision: 2}} = next_event(alice)
      assert_saved(outline)
      assert texts(outline) == %{first.id => "Milch", second.id => " und Brot"}
    end
  end

  describe "wenn das Schreiben fehlschlägt" do
    # Das Fehlschlagen erzeugt der Test, indem er die Liste unter dem
    # Listen-Prozess aus der Datenbank nimmt und danach wieder anlegt.
    @tag :capture_log
    test "bleibt der Stand ungeschrieben, der Prozess versucht es erneut und beendet sich erst danach" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never, save_retry_ms: 10, idle_ms: 0)
      outline = Organize.create_outline!()
      [item] = load_items(outline)
      alice = connect(outline.id, @alice)
      server = alice.joined.server
      ref = Process.monitor(server)

      submit(alice, "k1", 0, insert(item.id, 0, "Milch"))
      assert {:accepted, %{revision: 1}} = next_event(alice)

      Repo.query!("DELETE FROM outlines WHERE id = $1", [Ecto.UUID.dump!(outline.id)])
      send(alice.pid, :leave)

      assert_save_failed(outline)
      assert_save_failed(outline)
      refute_received {:DOWN, ^ref, :process, ^server, _reason}

      Ash.Seed.seed!(Outline, %{id: outline.id, changed_at: outline.changed_at})
      Ash.Seed.seed!(Item, %{id: item.id, outline_id: outline.id, position: 0})

      assert_saved(outline)
      assert_receive {:DOWN, ^ref, :process, ^server, :normal}
      assert [%{text: "Milch"}] = load_items(outline)
    end

    @tag :capture_log
    test "schreibt eine Transaktion: scheitert ein Eintrag, bleibt auch der Titel ungeschrieben" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never, save_retry_ms: @never)
      outline = Organize.create_outline!()
      [item] = load_items(outline)
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      submit(alice, "k2", 1, insert(item.id, 0, "Milch"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert {:accepted, %{revision: 2}} = next_event(alice)

      Repo.query!("DELETE FROM items WHERE id = $1", [Ecto.UUID.dump!(item.id)])
      send(alice.pid, :leave)

      assert_save_failed(outline)
      saved = Organize.get_outline!(outline.id)
      assert saved.title == ""
      assert saved.changed_at == outline.changed_at

      # Am Testende schreibt der Prozess noch einmal; dafür muss der Eintrag da sein.
      Ash.Seed.seed!(Item, %{id: item.id, outline_id: outline.id, position: 0})
    end

    @tag :capture_log
    test "neue Änderungen ziehen den nächsten Versuch nicht vor" do
      configure(save_delay_ms: 10, save_max_delay_ms: @never, save_retry_ms: @never)
      outline = Organize.create_outline!()
      [item] = load_items(outline)
      alice = connect(outline.id, @alice)
      Repo.query!("DELETE FROM items WHERE id = $1", [Ecto.UUID.dump!(item.id)])

      submit(alice, "k1", 0, insert(item.id, 0, "Milch"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      assert_save_failed(outline)

      submit(alice, "k2", 1, insert(item.id, 5, "reis"))
      assert {:accepted, %{revision: 2}} = next_event(alice)
      refute_receive {:saved, _metadata}, 100

      # Am Testende schreibt der Prozess noch einmal; dafür muss der Eintrag da sein.
      Ash.Seed.seed!(Item, %{id: item.id, outline_id: outline.id, position: 0})
    end

    test "beim Herunterfahren meldet das Log, dass der ungeschriebene Stand verloren ist" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      Repo.query!("DELETE FROM outlines WHERE id = $1", [Ecto.UUID.dump!(outline.id)])

      log =
        capture_log(fn ->
          :ok =
            DynamicSupervisor.terminate_child(
              Listic.Organize.Outline.ServerSupervisor,
              alice.joined.server
            )
        end)

      assert_save_failed(outline)
      assert log =~ "verloren"
      refute log =~ "neuer Versuch"
    end
  end

  describe "Ende des Prozesses" do
    test "ohne Verbindung und mit geschriebenem Stand beendet sich der Prozess nach Ablauf der Frist" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never, idle_ms: 10)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      server = alice.joined.server
      ref = Process.monitor(server)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      send(alice.pid, :leave)

      assert_saved(outline)
      assert_receive {:DOWN, ^ref, :process, ^server, :normal}
    end

    test "wer vor Ablauf der Frist wieder beitritt, findet dieselbe Prozess-Kennung und den Verlauf vor" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never, idle_ms: @never)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      send(alice.pid, :leave)
      assert_saved(outline)

      bob = connect(outline.id, @bob)
      assert bob.joined.server == alice.joined.server
      assert bob.joined.process == alice.joined.process
      assert bob.joined.revision == 1

      # Der Verlauf reicht noch bis Revision 0 zurück.
      submit(bob, "k2", 0, insert("title", 0, "Mein "))
      assert {:accepted, %{revision: 2, id: "k2"}} = next_event(bob)
    end

    test "tritt jemand vor Ablauf der Frist wieder bei, beendet sich der Prozess nicht" do
      configure(save_delay_ms: @never, save_max_delay_ms: @never, idle_ms: 300)
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      server = alice.joined.server
      ref = Process.monitor(server)

      submit(alice, "k1", 0, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 1}} = next_event(alice)
      send(alice.pid, :leave)
      # Geschrieben wird, sobald die letzte Verbindung gegangen ist.
      assert_saved(outline)

      bob = connect(outline.id, @bob)
      assert bob.joined.server == server

      refute_receive {:DOWN, ^ref, :process, ^server, _reason}, 500
    end
  end

  defp configure(options) do
    current = Application.get_env(:listic, Listic.Organize.Outline.Server, [])
    Application.put_env(:listic, Listic.Organize.Outline.Server, Keyword.merge(current, options))
  end

  defp restore_env(nil), do: Application.delete_env(:listic, Listic.Organize.Outline.Server)

  defp restore_env(previous),
    do: Application.put_env(:listic, Listic.Organize.Outline.Server, previous)

  defp assert_saved(outline, timeout \\ 100) do
    id = outline.id
    assert_receive {:saved, %{outline_id: ^id, result: :ok}}, timeout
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

  defp assert_save_failed(outline) do
    id = outline.id
    assert_receive {:saved, %{outline_id: ^id, result: {:error, _error}}}
  end

  # Reicht ohne Pause ein Zeichen nach dem anderen ein, jedes erst nach der
  # Annahme des vorigen, bis `until` erreicht ist; dabei darf nicht geschrieben
  # werden. Gibt die Zahl der Zeichen zurück.
  defp type_for(connection, outline, revision, until) do
    id = outline.id
    refute_received {:saved, %{outline_id: ^id}}

    if System.monotonic_time(:millisecond) < until do
      submit(connection, "k#{revision}", revision, insert("title", revision, "x"))
      assert {:accepted, %{revision: next}} = next_event(connection)
      type_for(connection, outline, next, until)
    else
      revision
    end
  end

  # Beendet den Listen-Prozess geordnet und tritt danach neu bei. Prüft, dass
  # der neue Prozess denselben Stand geladen hat, und gibt ihn in JSON-Form
  # zurück.
  defp restart(outline, connection) do
    before = connect(outline.id, @bob).joined

    :ok =
      DynamicSupervisor.terminate_child(
        Listic.Organize.Outline.ServerSupervisor,
        connection.joined.server
      )

    after_restart = connect(outline.id, @bob).joined

    assert after_restart.process != before.process

    assert State.to_wire(%{after_restart.state | cursors: %{}}) ==
             State.to_wire(%{before.state | cursors: %{}})

    State.to_wire(after_restart.state)
  end

  defp seed_item(outline, attrs),
    do: Ash.Seed.seed!(Item, Map.put(attrs, :outline_id, outline.id))

  defp load_items(outline), do: Organize.get_outline!(outline.id, load: [:items]).items

  defp positions(outline), do: Map.new(load_items(outline), &{&1.id, &1.position})

  defp texts(outline), do: Map.new(load_items(outline), &{&1.id, &1.text})

  defp put_text(item, text),
    do: Repo.query!("UPDATE items SET text = $1 WHERE id = $2", [text, Ecto.UUID.dump!(item.id)])
end
