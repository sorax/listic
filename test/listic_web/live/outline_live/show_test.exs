defmodule ListicWeb.OutlineLive.ShowTest do
  use ListicWeb.FeatureCase, async: true

  alias Listic.Organize.Outline

  test "führt von der Liste zurück zur Übersicht", %{conn: conn} do
    outline = Ash.Seed.seed!(Outline, %{title: "Einkauf"})

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> click_link("Zur Übersicht")
    |> assert_path(~p"/")
    |> assert_has("#outlines a", text: "Einkauf")
  end

  test "überlässt den Baum dem Hook und zeichnet ihn nicht vor", %{conn: conn} do
    outline = Listic.Organize.create_outline!()

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> assert_has("#outline[phx-hook='Outline'][phx-update='ignore']")
    |> refute_has("#outline *")
  end

  test "hält die Hinweise zur Verbindung verborgen bereit, damit der Hook sie ohne Server einblenden kann",
       %{conn: conn} do
    outline = Listic.Organize.create_outline!()

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> assert_has("#connection-status[phx-update='ignore']")
    |> assert_has("#connection-lost[hidden]", text: "Verbindung unterbrochen")
    |> assert_has("#connection-locked[hidden]",
      text: "Die Liste ist gesperrt, bis die Verbindung wieder steht."
    )
    |> assert_has("#inputs-lost[hidden]",
      text: "Die Liste musste neu geladen werden. Deine letzten Eingaben fehlen."
    )
    |> assert_has("#inputs-lost button[aria-label='Schließen']")
  end

  test "zeigt eine Liste ohne Titel als „Ohne Titel“ im Seitentitel", %{conn: conn} do
    outline = Ash.Seed.seed!(Outline, %{title: ""})

    conn
    |> visit(~p"/listen/#{outline.id}")
    |> assert_has("title", text: "Ohne Titel")
  end

  test "führt bei einer unbekannten Liste mit Hinweis zur Übersicht", %{conn: conn} do
    conn
    |> visit(~p"/listen/#{Ecto.UUID.generate()}")
    |> assert_path(~p"/")
    |> assert_has("#flash-error", text: "Diese Liste gibt es nicht.")
  end

  test "führt bei einer ungültigen Listen-ID mit Hinweis zur Übersicht", %{conn: conn} do
    conn
    |> visit("/listen/keine-uuid")
    |> assert_path(~p"/")
    |> assert_has("#flash-error", text: "Diese Liste gibt es nicht.")
  end
end
