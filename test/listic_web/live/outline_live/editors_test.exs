defmodule ListicWeb.OutlineLive.EditorsTest do
  @moduledoc """
  Die Bearbeiter der Liste oben auf der Listen-Seite. Die Seite tritt über
  das simulierte Hook-Ereignis bei; andere Bearbeiter kommen und gehen als
  Verbindungen aus `Listic.ConnectionHelpers`.
  """
  use ListicWeb.FeatureCase, async: true

  import Listic.ConnectionHelpers
  import Phoenix.LiveViewTest, only: [render: 1, render_hook: 3]

  require Phoenix.LiveViewTest

  alias Listic.Editor
  alias Listic.Outlines

  @alice %Editor{id: "e-alice", name: "Alice", color: "#dc2626"}
  @bob %Editor{id: "e-bob", name: "Bob", color: "#2563eb"}
  @carol %Editor{id: "e-carol", name: "Carol", color: "#16a34a"}

  setup %{conn: conn} do
    outline = Outlines.create_outline!()
    # Bob tritt zuerst bei; so läuft der Listen-Prozess mit der
    # Datenbankverbindung des Tests und endet geordnet am Testende.
    bob = connect(outline.id, @bob)

    # Alice ist der Bearbeiter der Seite.
    conn =
      Phoenix.ConnTest.init_test_session(conn, %{
        "editor" => %{"id" => @alice.id, "name" => @alice.name, "color" => @alice.color}
      })

    %{conn: conn, outline: outline, bob: bob}
  end

  test "zeigt nach dem Beitreten alle Bearbeiter mit Name und Farbe, den eigenen eingeschlossen",
       %{conn: conn, outline: outline} do
    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(&join/1)
    |> assert_has("#editors[aria-label='Bearbeiter dieser Liste']")
    |> assert_has("#editors li", count: 2)
    |> assert_editor_shown(@alice)
    |> assert_editor_shown(@bob)
  end

  test "ein Bearbeiter, der kommt, erscheint, und verschwindet, wenn er geht",
       %{conn: conn, outline: outline} do
    session = conn |> visit(~p"/listen/#{outline.id}") |> with_view(&join/1)

    carol = connect(outline.id, @carol)

    session
    |> with_view(&await_push(&1, "joined"))
    |> assert_has("#editors li", count: 3)
    |> assert_editor_shown(@carol)

    stop_connection(carol)

    session
    |> with_view(&await_push(&1, "left"))
    |> assert_has("#editors li", count: 2)
    |> refute_has("#editors li[data-editor-id='#{@carol.id}']")
  end

  test "ein Bearbeiter mit zwei Verbindungen erscheint einmal und verschwindet erst mit der letzten",
       %{conn: conn, outline: outline} do
    session = conn |> visit(~p"/listen/#{outline.id}") |> with_view(&join/1)

    first = connect(outline.id, @carol)
    second = connect(outline.id, @carol)

    session
    |> with_view(fn view ->
      await_push(view, "joined")
      await_push(view, "joined")
    end)
    |> assert_has("#editors li", count: 3)
    |> assert_editor_shown(@carol)

    stop_connection(first)

    session
    |> with_view(&await_push(&1, "left"))
    |> assert_has("#editors li", count: 3)
    |> assert_editor_shown(@carol)

    stop_connection(second)

    session
    |> with_view(&await_push(&1, "left"))
    |> assert_has("#editors li", count: 2)
    |> refute_has("#editors li[data-editor-id='#{@carol.id}']")
  end

  test "zeigt einen Bearbeiter, der schon mit zwei Verbindungen da ist, nach dem Beitreten einmal",
       %{conn: conn, outline: outline} do
    connect(outline.id, @carol)
    connect(outline.id, @carol)

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(&join/1)
    |> assert_has("#editors li", count: 3)
    |> assert_editor_shown(@carol)
  end

  test "zeigt den eigenen Bearbeiter mit dem neuen Namen, auch wenn ein anderes Fenster noch mit dem alten verbunden ist",
       %{conn: conn, outline: outline} do
    connect(outline.id, %{@alice | name: "Alicia"})

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> with_view(&join/1)
    |> assert_has("#editors li", count: 2)
    |> assert_editor_shown(@alice)
    |> refute_has("#editors li", text: "Alicia")
  end

  test "zeigt den eigenen Bearbeiter weiter mit dem neuen Namen, wenn danach ein Fenster mit dem alten beitritt",
       %{conn: conn, outline: outline} do
    session = conn |> visit(~p"/listen/#{outline.id}") |> with_view(&join/1)

    connect(outline.id, %{@alice | name: "Alicia"})

    session
    |> with_view(&await_push(&1, "joined"))
    |> assert_has("#editors li", count: 2)
    |> assert_editor_shown(@alice)
    |> refute_has("#editors li", text: "Alicia")
  end

  test "zeigt einen anderen Bearbeiter nach dem Umbenennen mit dem neuen Namen",
       %{conn: conn, outline: outline} do
    session = conn |> visit(~p"/listen/#{outline.id}") |> with_view(&join/1)

    old = connect(outline.id, %{@carol | name: "Caro"})
    connect(outline.id, @carol)
    stop_connection(old)

    session
    |> with_view(fn view ->
      await_push(view, "joined")
      await_push(view, "joined")
      await_push(view, "left")
    end)
    |> assert_editor_shown(@carol)
    |> refute_has("#editors li", text: "Caro", exact: true)
  end

  defp assert_editor_shown(session, editor) do
    assert_has(
      session,
      "#editors li[data-editor-id='#{editor.id}'][data-color='#{editor.color}']",
      text: editor.name
    )
  end

  defp join(view) do
    render_hook(view, "join", %{})
    Phoenix.LiveViewTest.assert_reply(view, %{"process" => _process})
  end

  # Wartet, bis die LiveView ein Ereignis des Stroms an den Hook geschickt,
  # es also verarbeitet hat.
  defp await_push(%{proxy: {ref, _topic, _pid}}, type) do
    assert_receive {^ref, {:push_event, "stream", %{"type" => ^type}}}
  end

  # Führt `fun` mit der LiveView der Sitzung aus.
  defp with_view(session, fun) do
    unwrap(session, fn view ->
      fun.(view)
      render(view)
    end)
  end
end
