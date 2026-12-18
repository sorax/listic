defmodule ListicWeb.OutlineLive.IndexTest do
  use ListicWeb.FeatureCase, async: true

  alias Listic.Organize.Outline

  defp seed_outline(attrs), do: Ash.Seed.seed!(Outline, attrs)

  test "zeigt alle Listen mit Titel, die zuletzt geänderte zuerst", %{conn: conn} do
    seed_outline(%{title: "Urlaub", changed_at: ~U[2026-12-01 10:00:00.000000Z]})
    seed_outline(%{title: "Einkauf", changed_at: ~U[2026-12-03 10:00:00.000000Z]})
    seed_outline(%{title: "Umzug", changed_at: ~U[2026-12-02 10:00:00.000000Z]})

    conn
    |> visit(~p"/")
    |> assert_has("#outlines a", count: 3)
    |> assert_has("#outlines a", text: "Einkauf", at: 1)
    |> assert_has("#outlines a", text: "Umzug", at: 2)
    |> assert_has("#outlines a", text: "Urlaub", at: 3)
  end

  test "zeigt eine Liste ohne Titel als „Ohne Titel“ und öffnet sie per Klick", %{conn: conn} do
    outline = seed_outline(%{title: ""})

    conn
    |> visit(~p"/")
    |> click_link("#outlines a", "Ohne Titel")
    |> assert_path(~p"/listen/#{outline.id}")
  end

  test "öffnet eine Liste über ihren Titel", %{conn: conn} do
    outline = seed_outline(%{title: "Einkauf"})

    conn
    |> visit(~p"/")
    |> click_link("Einkauf")
    |> assert_path(~p"/listen/#{outline.id}")
    |> assert_has("title", text: "Einkauf")
  end

  test "legt per Knopf eine neue Liste an und führt auf ihre Seite", %{conn: conn} do
    session =
      conn
      |> visit(~p"/")
      |> click_button("Neue Liste")

    assert [outline] = Listic.Organize.list_outlines!(load: [:items])
    assert outline.title == ""
    assert [%{text: ""}] = outline.items

    assert_path(session, ~p"/listen/#{outline.id}")
  end
end
