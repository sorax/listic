defmodule ListicWeb.EditorController do
  @moduledoc """
  Ändert den Namen des Bearbeiters. Das läuft als gewöhnliche HTTP-Anfrage,
  weil eine LiveView die Sitzung nicht schreiben kann; danach lädt die Seite
  neu, von der aus geändert wurde.
  """
  use ListicWeb, :controller

  alias ListicWeb.CurrentEditor

  def update_name(conn, %{"editor" => %{"name" => name}} = params) do
    return_to = return_path(params["return_to"])

    case CurrentEditor.rename(conn, name) do
      {:ok, conn} ->
        redirect(conn, to: return_to)

      {:error, :blank} ->
        conn
        |> put_flash(:error, gettext("The name must not be empty."))
        |> redirect(to: return_to)
    end
  end

  # Only paths on this site; anything else goes to the overview. A second
  # leading slash, backslashes, tabs, line breaks and an encoded tab would let a
  # browser resolve the path to another host.
  defp return_path("/" <> rest = path) do
    if String.starts_with?(rest, "/") or
         String.contains?(path, ["\\", "\t", "\n", "\r", "%09"]) do
      ~p"/"
    else
      path
    end
  end

  defp return_path(_path), do: ~p"/"
end
