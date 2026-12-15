defmodule ListicWeb.EditorControllerTest do
  use ListicWeb.ConnCase, async: true

  for return_to <- [
        "//example.com",
        "https://example.com/",
        "/\\example.com",
        "/%09/example.com",
        "/\t/example.com",
        nil
      ] do
    test "führt nach dem Ändern des Namens bei #{inspect(return_to)} zur Übersicht", %{conn: conn} do
      conn =
        conn
        |> put_private(:plug_skip_csrf_protection, true)
        |> post(~p"/bearbeiter/name", %{
          "editor" => %{"name" => "Bertha"},
          "return_to" => unquote(return_to)
        })

      assert redirected_to(conn) == ~p"/"
    end
  end
end
