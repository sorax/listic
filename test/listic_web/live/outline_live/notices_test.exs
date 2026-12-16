defmodule ListicWeb.OutlineLive.NoticesTest do
  @moduledoc """
  Die Lösch-Hinweise auf der Listen-Seite. Der Hook meldet ihre vollständige
  Liste über das simulierte Hook-Ereignis `notices`; die LiveView zeichnet
  sie nur. Ihre Knöpfe schicken die ID des gelöschten Eintrags als
  DOM-Ereignis an den Hook.
  """
  use ListicWeb.FeatureCase, async: true

  import Phoenix.LiveViewTest, only: [render: 1, render_hook: 3]

  alias Listic.Outlines

  @bread "00000000-0000-4000-8000-000000000001"
  @cheese "00000000-0000-4000-8000-000000000002"

  setup %{conn: conn} do
    %{session: visit(conn, ~p"/listen/#{Outlines.create_outline!().id}")}
  end

  test "zeichnet jeden gemeldeten Hinweis mit Name, Text und den Knöpfen „Wiederherstellen“ und „Schließen“",
       %{session: session} do
    session
    |> report([notice(@bread, "Alice", "Brot"), notice(@cheese, "Bob", "Käse")])
    |> assert_has("#notices li", count: 2)
    |> assert_has("#notices-#{@bread}", text: "Alice hat „Brot“ gelöscht")
    |> assert_has("#notices-#{@cheese}", text: "Bob hat „Käse“ gelöscht")
    |> assert_has("#notices-#{@bread} button", text: "Wiederherstellen")
    |> assert_has("#notices-#{@bread} button[aria-label='Schließen']")
  end

  test "die Knöpfe reichen die ID des gelöschten Eintrags an den Hook", %{session: session} do
    session
    |> report([notice(@bread, "Alice", "Brot")])
    |> unwrap(fn view ->
      document = view |> render() |> LazyHTML.from_fragment()

      assert dispatch(document, "#restore-#{@bread}") ==
               [
                 [
                   "dispatch",
                   %{
                     "to" => "#outline",
                     "event" => "outline:restore",
                     "detail" => %{"item" => @bread}
                   }
                 ]
               ]

      assert dispatch(document, "#dismiss-#{@bread}") ==
               [
                 [
                   "dispatch",
                   %{
                     "to" => "#outline",
                     "event" => "outline:dismiss",
                     "detail" => %{"item" => @bread}
                   }
                 ]
               ]

      render(view)
    end)
  end

  test "eine neue Liste ersetzt die bisherige; ein geschlossener Hinweis verschwindet",
       %{session: session} do
    session
    |> report([notice(@bread, "Alice", "Brot"), notice(@cheese, "Bob", "Käse")])
    |> report([notice(@cheese, "Bob", "Käse")])
    |> assert_has("#notices li", count: 1)
    |> refute_has("#notices-#{@bread}")
    |> report([])
    |> refute_has("#notices li")
  end

  test "nennt einen gelöschten Eintrag ohne Text als leeren Eintrag", %{session: session} do
    session
    |> report([notice(@bread, "Alice", "")])
    |> assert_has("#notices-#{@bread}", text: "Alice hat einen leeren Eintrag gelöscht")
  end

  test "übergeht Hinweise, die nicht die Form eines Hinweises haben", %{session: session} do
    session
    |> report([%{"item" => @bread}, notice(@cheese, "Bob", "Käse"), "kaputt"])
    |> assert_has("#notices li", count: 1)
    |> assert_has("#notices-#{@cheese}")
  end

  defp notice(item, name, text), do: %{"item" => item, "name" => name, "text" => text}

  defp report(session, notices) do
    unwrap(session, fn view ->
      render_hook(view, "notices", %{"notices" => notices})
    end)
  end

  defp dispatch(document, selector) do
    [click] = document |> LazyHTML.query(selector) |> LazyHTML.attribute("phx-click")
    JSON.decode!(click)
  end
end
