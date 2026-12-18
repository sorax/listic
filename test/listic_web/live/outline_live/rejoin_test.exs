defmodule ListicWeb.OutlineLive.RejoinTest do
  @moduledoc """
  Die Listen-Seite nach einem Abbruch: Beitreten des Hooks mit
  Prozess-Kennung und Revision, und das erneute Beitreten der LiveView
  selbst, wenn der Listen-Prozess endet.
  """
  # Nicht async: Tritt die LiveView nach dem Ende des Listen-Prozesses neu
  # bei, lädt sie den Stand und startet einen neuen Listen-Prozess; beide
  # brauchen die Datenbankverbindung des Tests.
  use ListicWeb.FeatureCase, async: false

  import Listic.ConnectionHelpers
  import Phoenix.LiveViewTest, only: [render: 1, render_hook: 3]

  require Phoenix.LiveViewTest

  alias Listic.Editor
  alias Listic.Organize

  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}

  setup do
    outline = Organize.create_outline!()

    # Ein Listen-Prozess, den die LiveView gestartet hat, endet vor der
    # Datenbankverbindung des Tests.
    on_exit(fn ->
      with server when is_pid(server) <- outline_server(outline) do
        GenServer.stop(server)
      end
    end)

    %{outline: outline}
  end

  test "der Hook tritt mit Prozess-Kennung und Revision bei und bekommt die verpassten Änderungen",
       %{conn: conn, outline: outline} do
    bob = connect(outline.id, @bob)
    [item] = bob.joined.state.children[nil]
    submit(bob, "b-1", 0, insert(item, 0, "Milch"))
    assert {:accepted, %{revision: 1}} = next_event(bob)

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      render_hook(view, "join", %{"process" => bob.joined.process, "revision" => 0})

      Phoenix.LiveViewTest.assert_reply(
        view,
        %{
          "revision" => 1,
          "missed" => [
            %{
              "type" => "accepted",
              "revision" => 1,
              "id" => "b-1",
              "change" => change,
              "sender" => %{"connection" => sender, "editor" => %{"id" => "e-bob"}}
            }
          ]
        } = reply
      )

      assert change == insert(item, 0, "Milch")
      assert sender == bob.joined.connection
      refute Map.has_key?(reply, "state")
    end)
  end

  test "endet der Listen-Prozess, tritt die LiveView selbst neu bei und reicht den vollen Stand an den Hook",
       %{conn: conn, outline: outline} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      render_hook(view, "join", %{})
      Phoenix.LiveViewTest.assert_reply(view, %{"process" => process})

      server = outline_server(outline)
      Process.exit(server, :kill)

      assert %{
               "type" => "load",
               "process" => reloaded,
               "revision" => 0,
               "connection" => connection,
               "connections" => [%{"id" => connection}],
               "state" => %{"title" => "", "items" => [%{"id" => item}]}
             } = next_push(view)

      assert reloaded != process
      assert outline_server(outline) not in [nil, server]

      # Die Seite ist Verbindung des neuen Listen-Prozesses.
      submit_hook(view, "p-1", reloaded, 0, insert(item, 0, "Milch"))
      assert %{"type" => "accepted", "id" => "p-1", "revision" => 1} = next_push(view)
    end)
  end

  test "meldet der Strom „veraltet“, tritt die LiveView selbst neu bei und reicht den vollen Stand an den Hook",
       %{conn: conn, outline: outline} do
    bob = connect(outline.id, @bob)
    [item] = bob.joined.state.children[nil]

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(fn view ->
      render_hook(view, "join", %{})
      Phoenix.LiveViewTest.assert_reply(view, %{"connection" => first})
      submit(bob, "b-1", 0, insert(item, 0, "Milch"))
      assert %{"type" => "accepted", "revision" => 1} = next_push(view)

      submit_hook(view, "p-1", Ecto.UUID.generate(), 0, insert(item, 0, "x"))

      assert %{
               "type" => "load",
               "process" => process,
               "revision" => 1,
               "connection" => connection,
               "state" => %{"items" => [%{"text" => "Milch"}]}
             } = next_push(view)

      assert process == bob.joined.process
      assert connection != first
    end)
  end

  # Das nächste Ereignis, das die LiveView an den Hook schickt.
  defp next_push(%{proxy: {ref, _topic, _pid}}) do
    assert_receive {^ref, {:push_event, "stream", payload}}
    payload
  end

  defp submit_hook(view, id, process, revision, change) do
    render_hook(view, "submit", %{
      "id" => id,
      "process" => process,
      "revision" => revision,
      "change" => change
    })
  end

  defp outline_server(outline),
    do: GenServer.whereis({:via, Registry, {Listic.Organize.Outline.Registry, outline.id}})

  # Führt `fun` mit der LiveView der Sitzung aus.
  defp with_view(session, fun) do
    unwrap(session, fn view ->
      fun.(view)
      render(view)
    end)
  end
end
