defmodule ListicWeb.OutlineLive.ServerLifecycleTest do
  @moduledoc """
  Wann die Listen-Seite den Listen-Prozess startet und wann er endet.
  """
  # Nicht async: Der letzte Test stellt die Frist ohne Verbindung für alle
  # Listen-Prozesse um, die er startet.
  use ListicWeb.ConnCase, async: false

  import Phoenix.LiveViewTest

  alias Listic.Organize

  setup do
    previous = Application.get_env(:listic, Listic.Organize.Outline.Server)

    on_exit(fn ->
      if previous,
        do: Application.put_env(:listic, Listic.Organize.Outline.Server, previous),
        else: Application.delete_env(:listic, Listic.Organize.Outline.Server)
    end)

    outline = Organize.create_outline!()

    # Ein Listen-Prozess, der noch läuft, endet vor der Datenbankverbindung
    # des Tests, statt die 60 Sekunden ohne Verbindung in spätere Tests
    # hineinzulaufen.
    on_exit(fn ->
      with server when is_pid(server) <- outline_server(outline) do
        GenServer.stop(server)
      end
    end)

    %{outline: outline}
  end

  test "das Öffnen der Seite startet keinen Listen-Prozess", %{conn: conn, outline: outline} do
    {:ok, _view, _html} = live(conn, ~p"/listen/#{outline.id}")

    assert outline_server(outline) == nil
  end

  test "das erste Beitreten startet den Listen-Prozess, jedes weitere nutzt denselben",
       %{conn: conn, outline: outline} do
    {:ok, alice, _html} = live(conn, ~p"/listen/#{outline.id}")
    join(alice)

    server = outline_server(outline)
    assert is_pid(server)

    # Eine zweite Sitzung, wie ein anderer Bearbeiter in einem anderen Browser.
    {:ok, bob, _html} = live(build_conn(), ~p"/listen/#{outline.id}")
    join(bob)

    assert outline_server(outline) == server
  end

  test "der Listen-Prozess endet erst, wenn die letzte Seite geschlossen ist",
       %{conn: conn, outline: outline} do
    configure(idle_ms: 0)
    # Mit einer geschlossenen Seite endet auch ihr Test-Client, der mit dem
    # Test verbunden ist.
    Process.flag(:trap_exit, true)

    {:ok, alice, _html} = live(conn, ~p"/listen/#{outline.id}")
    join(alice)
    {:ok, bob, _html} = live(build_conn(), ~p"/listen/#{outline.id}")
    join(bob)

    server = outline_server(outline)
    monitor = Process.monitor(server)

    close(alice)
    # Bob erfährt, dass Alice gegangen ist; der Listen-Prozess hat ihr Ende
    # also verarbeitet.
    assert_push_event(bob, "stream", %{"type" => "left"})
    refute_received {:DOWN, ^monitor, :process, ^server, _reason}
    assert outline_server(outline) == server

    close(bob)
    assert_receive {:DOWN, ^monitor, :process, ^server, :normal}
    assert outline_server(outline) == nil
  end

  defp join(view) do
    render_hook(view, "join", %{})
    assert_reply(view, %{"connection" => _connection})
  end

  # Schließt die Seite: Der LiveView-Prozess endet mit demselben Grund wie
  # beim Schließen des Tabs.
  defp close(view), do: GenServer.stop(view.pid, {:shutdown, :closed})

  defp outline_server(outline),
    do: GenServer.whereis({:via, Registry, {Listic.Organize.Outline.Registry, outline.id}})

  defp configure(options) do
    current = Application.get_env(:listic, Listic.Organize.Outline.Server, [])
    Application.put_env(:listic, Listic.Organize.Outline.Server, Keyword.merge(current, options))
  end
end
