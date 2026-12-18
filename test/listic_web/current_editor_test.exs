defmodule ListicWeb.CurrentEditorTest do
  use ListicWeb.FeatureCase, async: true

  alias Listic.Organize.Outline

  setup do
    %{outline: Ash.Seed.seed!(Outline, %{title: "Einkauf"})}
  end

  test "gibt dem Besucher beim ersten Besuch Name und Farbe und zeigt sie im Kopf beider Seiten",
       %{conn: conn, outline: outline} do
    session = visit(conn, ~p"/")
    editor = current_editor(session)

    assert editor.id =~ ~r/\A[0-9a-f-]{36}\z/
    assert String.trim(editor.name) != ""
    assert editor.color in Listic.Editor.palette()

    session
    |> visit(~p"/listen/#{outline.id}")
    |> assert_editor(editor)
  end

  test "ändert den Namen über das Feld im Kopf und kehrt zur Seite zurück",
       %{conn: conn, outline: outline} do
    session = visit(conn, ~p"/listen/#{outline.id}")
    editor = current_editor(session)

    session
    |> fill_in("Dein Name", with: "Bertha")
    |> click_button("Namen speichern")
    |> assert_path(~p"/listen/#{outline.id}")
    |> assert_editor(%{editor | name: "Bertha"})
    |> visit(~p"/")
    |> assert_editor(%{editor | name: "Bertha"})
  end

  test "übernimmt einen Namen aus Leerzeichen nicht und behält den bisherigen", %{conn: conn} do
    session = visit(conn, ~p"/")
    editor = current_editor(session)

    session
    |> fill_in("Dein Name", with: "   ")
    |> click_button("Namen speichern")
    |> assert_path(~p"/")
    |> assert_has("#flash-error", text: "Der Name darf nicht leer sein.")
    |> assert_editor(editor)
  end

  test "entfernt Leerzeichen am Rand des neuen Namens", %{conn: conn} do
    session = visit(conn, ~p"/")
    editor = current_editor(session)

    session
    |> fill_in("Dein Name", with: "  Bertha  ")
    |> click_button("Namen speichern")
    |> assert_editor(%{editor | name: "Bertha"})
  end

  test "kürzt einen sehr langen Namen auf 40 Zeichen", %{conn: conn} do
    session = visit(conn, ~p"/")
    editor = current_editor(session)

    session
    |> fill_in("Dein Name", with: String.duplicate("Ö", 5000))
    |> click_button("Namen speichern")
    |> assert_editor(%{editor | name: String.duplicate("Ö", 40)})
  end

  # Reads the editor shown in the page header.
  defp current_editor(session) do
    unwrap(session, fn view ->
      html = Phoenix.LiveViewTest.render(view)
      send(self(), {:page_html, html})
      html
    end)

    assert_received {:page_html, html}
    document = LazyHTML.from_fragment(html)

    [id] = document |> LazyHTML.query("#current-editor") |> LazyHTML.attribute("data-editor-id")
    [name] = document |> LazyHTML.query("#current-editor-name") |> LazyHTML.attribute("value")
    [color] = document |> LazyHTML.query("#current-editor") |> LazyHTML.attribute("data-color")

    %{id: id, name: name, color: color}
  end

  defp assert_editor(session, editor) do
    session
    |> assert_has("#current-editor[data-editor-id='#{editor.id}'][data-color='#{editor.color}']")
    |> assert_has("#current-editor-name", value: editor.name)
  end
end
