defmodule ListicWeb.OutlineLive.ConnectionTest do
  @moduledoc """
  Die Listen-Seite als Verbindung: simulierte Hook-Ereignisse hinein,
  Antworten und Ereignisse aus dem Strom heraus.
  """
  use ListicWeb.FeatureCase, async: true

  import Listic.ConnectionHelpers
  import Phoenix.LiveViewTest, only: [render: 1, render_hook: 3]

  require Phoenix.LiveViewTest

  alias Listic.Editor
  alias Listic.Outlines

  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}
  @carol %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}

  setup do
    outline = Outlines.create_outline!()
    # Bob tritt zuerst bei; so läuft der Listen-Prozess mit der
    # Datenbankverbindung des Tests und endet geordnet am Testende.
    bob = connect(outline.id, @bob)
    [item] = bob.joined.state.children[nil]
    %{outline: outline, bob: bob, item: item}
  end

  test "Beitreten liefert den Stand als Antwort", %{conn: conn, outline: outline, item: item} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      render_hook(view, "join", %{})

      Phoenix.LiveViewTest.assert_reply(view, %{
        "connection" => connection,
        "process" => process,
        "revision" => 0,
        "state" => %{
          "title" => "",
          "items" => [
            %{
              "id" => ^item,
              "text" => "",
              "checked" => false,
              "deleted" => false,
              "children" => []
            }
          ]
        }
      })

      assert is_binary(connection) and is_binary(process)
    end)
  end

  test "eine eingereichte Änderung kommt als Ereignis aus dem Strom zurück",
       %{conn: conn, outline: outline, bob: bob, item: item} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      process = join(view)
      # Der Bearbeiter der Seite, wie ihn die Bearbeiter-Auskunft liefert.
      assert {:joined, %{id: connection, editor: editor}} = next_event(bob)

      change = insert(item, 0, "Milch")
      submit_hook(view, "c-1", process, 0, change)

      Phoenix.LiveViewTest.assert_push_event(view, "stream", %{
        "type" => "accepted",
        "revision" => 1,
        "id" => "c-1",
        "change" => ^change,
        "sender" => %{"connection" => ^connection, "editor" => sender}
      })

      assert sender == %{"id" => editor.id, "name" => editor.name, "color" => editor.color}
      assert {:accepted, %{revision: 1, id: "c-1"}} = next_event(bob)
    end)
  end

  test "die Änderungen einer zweiten Verbindung kommen in derselben Reihenfolge an",
       %{conn: conn, outline: outline, bob: bob, item: item} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      process = join(view)
      assert {:joined, %{id: page}} = next_event(bob)

      submit(bob, "b-1", 0, insert(item, 0, "Brot"))
      submit_hook(view, "p-1", process, 0, insert(item, 0, "Milch"))
      assert {:accepted, %{revision: 1}} = first = next_event(bob)
      assert {:accepted, %{revision: 2}} = second = next_event(bob)
      submit(bob, "b-2", 2, insert("title", 0, "Einkauf"))
      assert {:accepted, %{revision: 3}} = third = next_event(bob)

      for {:accepted, accepted} <- [first, second, third] do
        assert %{"type" => "accepted", "revision" => revision, "id" => id, "change" => change} =
                 next_push(view)

        assert {revision, id, change} == {accepted.revision, accepted.id, accepted.change}
      end

      # Beide Einreichungen auf Revision 0 bleiben erhalten.
      assert {:accepted, %{sender: %{connection: ^page}}} =
               Enum.find([first, second], &match?({:accepted, %{id: "p-1"}}, &1))
    end)
  end

  test "die Ablehnung einer eigenen Änderung kommt aus dem Strom",
       %{conn: conn, outline: outline, item: item} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      process = join(view)
      submit_hook(view, "p-1", process, 0, insert(item, 0, "zwei\nZeilen"))

      assert next_push(view) == %{"type" => "rejected", "id" => "p-1", "reason" => "line_break"}
    end)
  end

  test "eine Einreichung mit fremder Prozess-Kennung ergibt „veraltet“ im Strom",
       %{conn: conn, outline: outline, item: item} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      join(view)
      submit_hook(view, "p-1", Ecto.UUID.generate(), 0, insert(item, 0, "Milch"))

      assert next_push(view) == %{"type" => "stale"}
    end)
  end

  test "Kommen und Gehen anderer Verbindungen kommt aus dem Strom",
       %{conn: conn, outline: outline} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      join(view)
      carol = connect(outline.id, @carol)
      carol_id = carol.joined.connection

      assert next_push(view) == %{
               "type" => "joined",
               "connection" => %{
                 "id" => carol_id,
                 "editor" => %{"id" => "e-carol", "name" => "Carol", "color" => "#16a34a"},
                 "cursor" => nil
               }
             }

      stop_connection(carol)
      assert next_push(view) == %{"type" => "left", "id" => carol_id}
    end)
  end

  test "eine Verbindung mit Cursor kommt mit seiner JSON-Form aus dem Strom",
       %{conn: conn, outline: outline, item: item} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      join(view)

      for {target, wire_target} <- [{:title, "title"}, {item, item}] do
        cursor = %{target: target, anchor: 1, head: 3}
        connection = %{id: "c-carol", editor: @carol, cursor: cursor}
        send(view.pid, {Listic.OutlineServer, outline.id, {:joined, connection}})

        assert %{
                 "type" => "joined",
                 "connection" => %{
                   "cursor" => %{"target" => ^wire_target, "anchor" => 1, "head" => 3}
                 }
               } = next_push(view)
      end
    end)
  end

  # Das nächste Ereignis, das die LiveView an den Hook schickt.
  defp next_push(%{proxy: {ref, _topic, _pid}}) do
    assert_receive {^ref, {:push_event, "stream", payload}}
    payload
  end

  # Tritt über das Hook-Ereignis bei und gibt die Prozess-Kennung zurück.
  defp join(view) do
    render_hook(view, "join", %{})
    Phoenix.LiveViewTest.assert_reply(view, %{"process" => process})
    process
  end

  defp submit_hook(view, id, process, revision, change) do
    render_hook(view, "submit", %{
      "id" => id,
      "process" => process,
      "revision" => revision,
      "change" => change
    })
  end

  # Führt `fun` mit der LiveView der Sitzung aus.
  defp with_view(session, fun) do
    unwrap(session, fn view ->
      fun.(view)
      render(view)
    end)
  end
end
