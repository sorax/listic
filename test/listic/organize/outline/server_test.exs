defmodule Listic.Organize.Outline.ServerTest do
  use Listic.DataCase, async: true

  import Listic.ConnectionHelpers

  alias Listic.Editor
  alias Listic.Organize
  alias Listic.Organize.Item
  alias Listic.Organize.Outline
  alias Listic.Organize.Outline.Server
  alias Listic.Organize.Outline.Sync
  alias Listic.Organize.Outline.Sync.State

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}
  @carol %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}

  describe "join/2" do
    test "lädt den vollen Stand aus der Datenbank, samt gelöschter Einträge" do
      outline = Ash.Seed.seed!(Outline, %{title: "Einkauf"})
      milk = seed_item(outline, %{text: "Milch", position: 1})
      bread = seed_item(outline, %{text: "Brot", position: 0, checked: true})
      fat = seed_item(outline, %{text: "fettarm", parent_id: milk.id, position: 0})

      gone =
        seed_item(outline, %{text: "weg", position: 2, deleted_at: DateTime.utc_now()})

      assert {:ok, joined} = Server.join(outline.id, @alice)

      assert %{connection: connection, revision: 0, process: process} = joined
      assert is_binary(connection) and is_binary(process)
      assert joined.connections == [%{id: connection, editor: @alice, cursor: nil}]

      assert State.to_wire(joined.state) == %{
               "title" => "Einkauf",
               "cursors" => %{},
               "items" => [
                 wire_item(bread.id, "Brot", checked: true),
                 wire_item(milk.id, "Milch", children: [wire_item(fat.id, "fettarm")]),
                 wire_item(gone.id, "weg", deleted: true)
               ]
             }
    end

    test "eine zweite Verbindung erreicht denselben Prozess und sieht beide Verbindungen" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)

      assert bob.joined.server == alice.joined.server
      assert bob.joined.process == alice.joined.process
      assert bob.joined.connection != alice.joined.connection

      assert Enum.sort_by(bob.joined.connections, & &1.editor.name) == [
               %{id: alice.joined.connection, editor: @alice, cursor: nil},
               %{id: bob.joined.connection, editor: @bob, cursor: nil}
             ]
    end

    test "eine unbekannte Listen-ID ergibt einen Fehler, und es läuft kein Prozess dafür" do
      unknown = Ecto.UUID.generate()

      assert Server.join(unknown, @alice) == {:error, :not_found}
      assert Server.join("keine-uuid", @alice) == {:error, :not_found}
      assert Registry.lookup(Listic.Organize.Outline.Registry, unknown) == []
      assert Registry.lookup(Listic.Organize.Outline.Registry, "keine-uuid") == []
    end

    test "gleichzeitige Verbindungen zu einer noch nicht laufenden Liste erreichen denselben Prozess" do
      outline = Organize.create_outline!()

      results = join_at_once(outline.id, 8)

      assert [{:ok, %{server: server}} | _rest] = results
      assert Enum.all?(results, &match?({:ok, %{server: ^server}}, &1))
    end

    test "gleichzeitige Verbindungen zu einer unbekannten Liste bekommen alle den Fehler" do
      unknown = Ecto.UUID.generate()

      assert join_at_once(unknown, 8) == List.duplicate({:error, :not_found}, 8)
      assert Registry.lookup(Listic.Organize.Outline.Registry, unknown) == []
    end

    test "endet der Listen-Prozess, während eine Verbindung beitritt, startet das Beitreten einen neuen" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      server = alice.joined.server

      # Der Prozess nimmt das Beitreten an, beantwortet es aber nicht mehr.
      :sys.suspend(server)
      :erlang.trace(server, true, [:receive])
      joining = Task.async(fn -> Server.join(outline.id, @bob) end)
      assert_receive {:trace, ^server, :receive, {:"$gen_call", _from, {:join, @bob, _since}}}
      GenServer.stop(server)

      assert {:ok, joined} = Task.await(joining)
      assert joined.server != server
      assert [%{editor: @bob}] = joined.connections
    end
  end

  describe "Verbindungen kommen und gehen" do
    test "die übrigen erfahren im Strom, dass eine Verbindung gekommen ist" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      carol = connect(outline.id, @carol)

      assert next_event(alice) == {:joined, connection(bob, @bob)}

      assert next_event(alice) ==
               {:joined, connection(carol, @carol)}

      # Bob erfährt nichts über sein eigenes Kommen, nur über Carol.
      assert next_event(bob) == {:joined, connection(carol, @carol)}
    end

    test "die übrigen erfahren, dass eine Verbindung verlassen hat oder ihr Prozess endete" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      carol = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)
      assert {:joined, _carol} = next_event(alice)

      send(bob.pid, :leave)
      assert next_event(alice) == {:left, %{id: bob.joined.connection}}
      assert next_event(carol) == {:left, %{id: bob.joined.connection}}

      stop_connection(carol)
      assert next_event(alice) == {:left, %{id: carol.joined.connection}}

      # Wer gegangen ist, steht nicht mehr unter den Verbindungen.
      dave = connect(outline.id, @alice)

      assert Enum.map(dave.joined.connections, & &1.id) |> Enum.sort() ==
               Enum.sort([alice.joined.connection, dave.joined.connection])
    end

    test "erneutes Beitreten ersetzt den Eintrag der Verbindung" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)

      send(bob.pid, {:join, outline.id, @bob})
      assert_receive {:joined, pid, rejoined} when pid == bob.pid

      assert rejoined.connection != bob.joined.connection
      assert length(rejoined.connections) == 2
      assert {:joined, _bob} = next_event(alice)
      assert next_event(alice) == {:left, %{id: bob.joined.connection}}
      assert next_event(alice) == {:joined, %{id: rejoined.connection, editor: @bob, cursor: nil}}
    end
  end

  describe "submit/2" do
    test "jede angenommene Änderung erreicht alle Verbindungen, die Revision steigt um eins" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      first = insert("title", 0, "Einkauf")
      submit(alice, "k1", 0, first)

      expected = accepted(1, "k1", first, alice, @alice)
      assert next_event(alice) == expected
      assert next_event(bob) == expected

      second = insert("title", 7, "!")
      submit(bob, "k2", 1, second)

      expected = accepted(2, "k2", second, bob, @bob)
      assert next_event(alice) == expected
      assert next_event(bob) == expected
    end

    test "zwei Einfügungen an derselben Stelle auf derselben Revision bleiben beide erhalten, die früher eingereihte vorn" do
      outline = Organize.create_outline!()
      [item] = Organize.get_outline!(outline.id, load: [:items]).items
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "k1", 0, insert(item.id, 0, "Milch"))
      assert {:accepted, %{revision: 1, id: "k1"}} = next_event(bob)

      # Bob kennt Alices Änderung noch nicht und schreibt auf Revision 0.
      submit(bob, "k2", 0, insert(item.id, 0, "Brot"))

      assert {:accepted, %{revision: 2, id: "k2", change: transformed}} = next_event(bob)
      assert transformed == text(item.id, [%{"retain" => 5}, %{"insert" => "Brot"}])

      assert [%{"text" => "MilchBrot"}] =
               State.to_wire(connect(outline.id, @alice).joined.state)["items"]
    end

    test "ein zweiter Stand, der nur den Strom anwendet, ist gleich dem Stand des Prozesses" do
      outline = Organize.create_outline!()
      [item] = Organize.get_outline!(outline.id, load: [:items]).items
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "a1", 0, insert(item.id, 0, "Milch"))
      submit(bob, "b1", 0, insert("title", 0, "Einkauf"))
      submit(bob, "b2", 0, insert(item.id, 0, "Brot"))
      submit(alice, "a2", 0, text("title", [%{"insert" => "Mein "}]))

      replayed =
        Enum.reduce(1..4, alice.joined.state, fn revision, state ->
          assert {:accepted, %{revision: ^revision, change: change}} = next_event(alice)
          assert {:ok, state} = Sync.apply_change(state, change)
          state
        end)

      assert replayed == connect(outline.id, @alice).joined.state
    end

    test "legen zwei Verbindungen auf derselben Revision hinter demselben Vorgänger an, stehen beide Einträge überall in derselben Reihenfolge" do
      outline = Organize.create_outline!()
      [item] = Organize.get_outline!(outline.id, load: [:items]).items
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      from_alice = Ecto.UUID.generate()
      from_bob = Ecto.UUID.generate()
      submit(alice, "a1", 0, create(from_alice, nil, item.id))
      submit(bob, "b1", 0, create(from_bob, nil, item.id))

      [via_alice, via_bob] =
        for connection <- [alice, bob] do
          Enum.reduce(1..2, connection.joined.state, fn revision, state ->
            assert {:accepted, %{revision: ^revision, change: change}} = next_event(connection)
            assert {:ok, state} = Sync.apply_change(state, change)
            state
          end)
        end

      assert via_alice == via_bob
      assert via_alice == connect(outline.id, @carol).joined.state

      # Die später eingereihte steht direkt hinter dem Vorgänger.
      [first, second] = Enum.drop(via_alice.children[nil], 1)
      assert Enum.sort([first, second]) == Enum.sort([from_alice, from_bob])
      assert hd(via_alice.children[nil]) == item.id
    end

    for {name, positions, texts} <- [
          {"an verschiedenen Stellen", {9, 5}, ["Milch", " und", " Brot"]},
          {"an derselben Stelle", {5, 5}, ["Milch", "", " und Brot"]}
        ] do
      @positions positions
      @texts texts
      test "teilen zwei Verbindungen auf derselben Revision denselben Eintrag #{name}, entstehen drei Einträge mit dem vollständigen Text überall gleich" do
        outline = Organize.create_outline!()
        [item] = Organize.get_outline!(outline.id, load: [:items]).items
        alice = connect(outline.id, @alice)
        bob = connect(outline.id, @bob)
        assert {:joined, _bob} = next_event(alice)

        submit(alice, "a0", 0, insert(item.id, 0, "Milch und Brot"))
        assert {:accepted, %{revision: 1}} = next_event(bob)

        {from_alice, from_bob} = @positions
        submit(alice, "a1", 1, split_item(item.id, from_alice, Ecto.UUID.generate()))
        submit(bob, "b1", 1, split_item(item.id, from_bob, Ecto.UUID.generate()))

        # Alice wendet alles aus ihrem Strom an, Bob alles ab Revision 2 auf
        # den Stand, den er nach dem Tippen hatte.
        typed = State.put_text(bob.joined.state, item.id, "Milch und Brot")

        [via_alice, via_bob] =
          for {connection, state, revisions} <- [
                {alice, alice.joined.state, 1..3},
                {bob, typed, 2..3}
              ] do
            Enum.reduce(revisions, state, fn revision, state ->
              assert {:accepted, %{revision: ^revision, change: change}} = next_event(connection)
              assert {:ok, state} = Sync.apply_change(state, change)
              state
            end)
          end

        assert via_alice == via_bob
        assert via_alice == connect(outline.id, @carol).joined.state

        texts = Enum.map(via_alice.children[nil], &via_alice.items[&1].text)
        assert texts == @texts
        assert Enum.join(texts) == "Milch und Brot"
      end
    end

    test "tippt jemand im hinteren Teil, während ein anderer davor teilt, landet der Text im neuen Eintrag, mit einem Paar je Ziel" do
      outline = Organize.create_outline!()
      [item] = Organize.get_outline!(outline.id, load: [:items]).items
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "a0", 0, insert(item.id, 0, "Milch und Brot"))
      for connection <- [alice, bob], do: assert({:accepted, _change} = next_event(connection))

      fresh = Ecto.UUID.generate()
      submit(alice, "a1", 1, split_item(item.id, 5, fresh))
      assert {:accepted, %{revision: 2}} = next_event(bob)

      # Bob kennt das Teilen noch nicht und tippt vorn und hinten.
      submit(
        bob,
        "b1",
        1,
        text(item.id, [%{"insert" => "Frische "}, %{"retain" => 10}, %{"insert" => "dunkles "}])
      )

      assert {:accepted, %{revision: 3, change: transformed}} = next_event(bob)

      # Das Paar wird am Teilen aufgetrennt: je Ziel genau eins.
      assert transformed == %{
               "type" => "text",
               "edits" => [
                 %{"target" => item.id, "delta" => [%{"insert" => "Frische "}]},
                 %{"target" => fresh, "delta" => [%{"retain" => 5}, %{"insert" => "dunkles "}]}
               ]
             }

      state = connect(outline.id, @carol).joined.state
      assert [item.id, fresh] == state.children[nil]
      assert state.items[item.id].text == "Frische Milch"
      assert state.items[fresh].text == " und dunkles Brot"
    end

    test "löscht jemand den hinteren Teil gleich nach dem Teilen, gilt Tippen im vorderen Teil weiter" do
      outline = Organize.create_outline!()
      [item] = Organize.get_outline!(outline.id, load: [:items]).items
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "a0", 0, insert(item.id, 0, "Milch und Brot"))
      for connection <- [alice, bob], do: assert({:accepted, _change} = next_event(connection))

      fresh = Ecto.UUID.generate()
      submit(alice, "a1", 1, split_item(item.id, 5, fresh))
      submit(alice, "a2", 2, delete_item(fresh))
      assert {:accepted, %{revision: 2}} = next_event(bob)
      assert {:accepted, %{revision: 3}} = next_event(bob)

      # Bob kennt weder das Teilen noch das Löschen und tippt vorn.
      submit(bob, "b1", 1, insert(item.id, 0, "Frische "))

      assert {:accepted, %{revision: 4, change: transformed}} = next_event(bob)
      assert transformed == insert(item.id, 0, "Frische ")

      state = connect(outline.id, @carol).joined.state
      assert state.items[item.id].text == "Frische Milch"
      assert state.items[fresh].deleted
    end

    test "verschieben zwei Verbindungen auf derselben Revision denselben Eintrag, gilt überall die später eingereihte Verschiebung" do
      outline = Organize.create_outline!()
      [first] = Organize.get_outline!(outline.id, load: [:items]).items
      second = seed_item(outline, %{text: "zwei", position: 1})
      third = seed_item(outline, %{text: "drei", position: 2})
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "a1", 0, move(third.id, first.id, nil))
      submit(bob, "b1", 0, move(third.id, second.id, nil))

      [{via_alice, later}, {via_bob, later}] =
        for connection <- [alice, bob] do
          Enum.reduce(1..2, {connection.joined.state, nil}, fn revision, {state, _later} ->
            assert {:accepted, %{revision: ^revision, change: change}} = next_event(connection)
            assert {:ok, state} = Sync.apply_change(state, change)
            {state, change}
          end)
        end

      assert via_alice == via_bob
      assert via_alice == connect(outline.id, @carol).joined.state

      # Welche zuerst eingereiht wird, legt der Listen-Prozess fest; der
      # Eintrag steht unter dem Elternteil der später eingereihten.
      [earlier_parent] = [first.id, second.id] -- [later["parent"]]
      assert via_alice.children[later["parent"]] == [third.id]
      assert via_alice.children[earlier_parent] == []
    end

    test "würde die zweite von zwei gleichzeitigen Verschiebungen einen Kreis schließen, wird sie dem Absender abgelehnt" do
      outline = Organize.create_outline!()
      [first] = Organize.get_outline!(outline.id, load: [:items]).items
      second = seed_item(outline, %{text: "zwei", position: 1})
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      change = move(second.id, first.id, nil)
      submit(alice, "a1", 0, change)
      assert next_event(bob) == accepted(1, "a1", change, alice, @alice)

      # Bob kennt Alices Verschiebung noch nicht und hängt den ersten unter den zweiten.
      submit(bob, "b1", 0, move(first.id, second.id, nil))
      assert next_event(bob) == {:rejected, %{id: "b1", reason: :cycle}}

      state = connect(outline.id, @carol).joined.state
      assert state.children[nil] == [first.id]
      assert state.children[first.id] == [second.id]
    end

    test "haken zwei Verbindungen auf derselben Revision denselben Eintrag um, gilt überall der Wert der später eingereihten" do
      outline = Organize.create_outline!()
      [item] = Organize.get_outline!(outline.id, load: [:items]).items
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "a1", 0, check_item(item.id, true))
      submit(bob, "b1", 0, check_item(item.id, false))

      [{via_alice, later}, {via_bob, later}] =
        for connection <- [alice, bob] do
          Enum.reduce(1..2, {connection.joined.state, nil}, fn revision, {state, _later} ->
            assert {:accepted, %{revision: ^revision, change: change}} = next_event(connection)
            assert {:ok, state} = Sync.apply_change(state, change)
            {state, change}
          end)
        end

      assert via_alice == via_bob
      assert via_alice == connect(outline.id, @carol).joined.state

      # Welche zuerst eingereiht wird, legt der Listen-Prozess fest; es gilt
      # der Wert der später eingereihten.
      assert via_alice.items[item.id].checked == later["value"]
    end

    test "das Abhaken eines gelöschten Eintrags wird dem Absender abgelehnt, die Revision bleibt" do
      outline = Organize.create_outline!()
      gone = seed_item(outline, %{text: "weg", position: 1, deleted_at: DateTime.utc_now()})
      alice = connect(outline.id, @alice)

      submit(alice, "a1", 0, check_item(gone.id, true))
      assert next_event(alice) == {:rejected, %{id: "a1", reason: :deleted_item}}

      submit(alice, "a2", 0, check_item(Ecto.UUID.generate(), true))
      assert next_event(alice) == {:rejected, %{id: "a2", reason: :unknown_item}}

      state = connect(outline.id, @bob).joined.state
      refute state.items[gone.id].checked
    end

    test "eine ungültige Änderung wird nur dem Absender abgelehnt, die Revision bleibt" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      submit(alice, "k1", 0, text("title", [%{"insert" => "zwei\nZeilen"}]))
      assert next_event(alice) == {:rejected, %{id: "k1", reason: :line_break}}

      submit(alice, "k1b", 0, insert("title", 0, <<0>>))
      assert next_event(alice) == {:rejected, %{id: "k1b", reason: :nul_character}}

      submit(alice, "k2", 0, text(Ecto.UUID.generate(), [%{"insert" => "x"}]))
      assert next_event(alice) == {:rejected, %{id: "k2", reason: :unknown_item}}

      change = insert("title", 0, "gilt")
      submit(alice, "k3", 0, change)

      # Bob hat von den Ablehnungen nichts erfahren, und die Revision ist 1.
      assert next_event(bob) == accepted(1, "k3", change, alice, @alice)
    end

    test "ein Anlegen mit der ID eines Eintrags einer anderen Liste wird abgelehnt, und die Liste bleibt speicherbar" do
      other = Organize.create_outline!()
      [taken] = Organize.get_outline!(other.id, load: [:items]).items
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      submit(alice, "k1", 0, create(taken.id, nil, nil))
      assert next_event(alice) == {:rejected, %{id: "k1", reason: :id_taken}}

      change = create(Ecto.UUID.generate(), nil, nil)
      submit(alice, "k2", 0, change)
      assert next_event(alice) == accepted(1, "k2", change, alice, @alice)
    end

    test "ein Anlegen mit einer ID, die eine andere Liste eben angelegt und noch nicht geschrieben hat, wird abgelehnt" do
      first = Organize.create_outline!()
      second = Organize.create_outline!()
      alice = connect(first.id, @alice)
      bob = connect(second.id, @bob)

      id = Ecto.UUID.generate()
      change = create(id, nil, nil)
      submit(alice, "a1", 0, change)
      assert next_event(alice) == accepted(1, "a1", change, alice, @alice)

      submit(bob, "b1", 0, change)
      assert next_event(bob) == {:rejected, %{id: "b1", reason: :id_taken}}
    end

    test "eine fehlerhaft aufgebaute Änderung wird abgelehnt und bringt den Prozess nicht zum Absturz" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      malformed = [
        "kaputt",
        nil,
        %{"type" => "text"},
        %{"type" => "text", "edits" => [%{"target" => "title", "delta" => [%{"retain" => -1}]}]},
        %{"type" => "text", "edits" => [%{"target" => 1, "delta" => []}]},
        %{
          "type" => "text",
          "edits" => [%{"target" => "title", "delta" => [%{"insert" => <<0xFF>>}]}]
        }
      ]

      for {change, index} <- Enum.with_index(malformed) do
        submit(alice, index, 0, change)
        assert next_event(alice) == {:rejected, %{id: index, reason: :malformed}}
      end

      send(
        alice.pid,
        {:submit,
         %{id: "ohne-revision", process: alice.joined.process, change: insert("title", 0, "x")}}
      )

      assert next_event(alice) == {:rejected, %{id: "ohne-revision", reason: :malformed}}

      submit(alice, "k1", 0, insert("title", 0, "gilt"))
      assert {:accepted, %{revision: 1, id: "k1"}} = next_event(alice)
    end

    test "passt die Prozess-Kennung nicht oder die Revision nicht in den Verlauf, kommt „veraltet“" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)

      send(
        alice.pid,
        {:submit,
         %{id: "k1", process: Ecto.UUID.generate(), revision: 0, change: insert("title", 0, "x")}}
      )

      assert next_event(alice) == :stale

      submit(alice, "k2", 1, insert("title", 0, "x"))
      assert next_event(alice) == :stale

      submit(alice, "k3", -1, insert("title", 0, "x"))
      assert next_event(alice) == :stale

      submit(alice, "k4", 0, insert("title", 0, "x"))
      assert {:accepted, %{revision: 1, id: "k4"}} = next_event(alice)
    end

    test "eine Einreichung nach dem Verlassen wird still verworfen" do
      outline = Organize.create_outline!()
      alice = connect(outline.id, @alice)
      bob = connect(outline.id, @bob)
      assert {:joined, _bob} = next_event(alice)

      send(bob.pid, :leave)
      assert next_event(alice) == {:left, %{id: bob.joined.connection}}

      submit(bob, "k1", 0, insert("title", 0, "zu spät"))

      # Bob tritt danach erneut bei; der Prozess hat die Einreichung also schon
      # gesehen, sie aber weder angenommen noch abgelehnt.
      send(bob.pid, {:join, outline.id, @bob})
      assert_receive {:joined, pid, rejoined} when pid == bob.pid
      assert rejoined.revision == 0
      assert rejoined.server == alice.joined.server
      assert next_event(alice) == {:joined, %{id: rejoined.connection, editor: @bob, cursor: nil}}
      refute_received {:stream, ^pid, _event}
    end
  end

  # Lässt `count` Prozesse möglichst zur selben Zeit beitreten.
  defp join_at_once(outline_id, count) do
    tasks =
      for _index <- 1..count do
        Task.async(fn ->
          receive do
            :go -> Server.join(outline_id, @alice)
          end
        end)
      end

    Enum.each(tasks, &send(&1.pid, :go))
    Task.await_many(tasks)
  end

  defp connection(%{joined: joined}, editor),
    do: %{id: joined.connection, editor: editor, cursor: nil}

  defp accepted(revision, id, change, %{joined: joined}, editor) do
    {:accepted,
     %{
       revision: revision,
       id: id,
       change: change,
       sender: %{connection: joined.connection, editor: editor}
     }}
  end

  defp seed_item(outline, attrs) do
    Ash.Seed.seed!(Item, Map.put(attrs, :outline_id, outline.id))
  end

  defp wire_item(id, text, opts \\ []) do
    %{
      "id" => id,
      "text" => text,
      "checked" => Keyword.get(opts, :checked, false),
      "deleted" => Keyword.get(opts, :deleted, false),
      "children" => Keyword.get(opts, :children, [])
    }
  end
end
