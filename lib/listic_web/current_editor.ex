defmodule ListicWeb.CurrentEditor do
  @moduledoc """
  Bearbeiter-Auskunft: die eine Stelle, die für eine Anfrage oder eine
  LiveView-Sitzung beantwortet, wer der Bearbeiter ist.

  Bis zur Anmeldung über Keycloak liegt der Bearbeiter in der Browser-Sitzung.
  Beim ersten Besuch legt der Plug einen zufälligen an. Anfragen bekommen ihn
  als `conn.assigns.current_editor`, LiveViews über `on_mount/4` als
  `socket.assigns.current_editor`.
  """

  @behaviour Plug

  import Plug.Conn

  alias Listic.Editor

  @session_key "editor"

  @impl Plug
  def init(opts), do: opts

  @impl Plug
  def call(conn, _opts) do
    case from_session(get_session(conn)) do
      {:ok, editor} ->
        assign(conn, :current_editor, editor)

      :error ->
        put_editor(conn, Editor.random())
    end
  end

  @doc """
  Ändert den Namen des Bearbeiters der Anfrage, siehe `Listic.Editor.rename/2`.
  Setzt voraus, dass die Anfrage durch diesen Plug gelaufen ist.
  """
  @spec rename(Plug.Conn.t(), String.t()) :: {:ok, Plug.Conn.t()} | {:error, :blank}
  def rename(%Plug.Conn{assigns: %{current_editor: editor}} = conn, name) do
    with {:ok, editor} <- Editor.rename(editor, name) do
      {:ok, put_editor(conn, editor)}
    end
  end

  @doc """
  Gibt LiveViews den Bearbeiter aus der Sitzung als `:current_editor`.
  """
  def on_mount(:default, _params, session, socket) do
    {:ok, editor} = from_session(session)
    {:cont, Phoenix.Component.assign(socket, :current_editor, editor)}
  end

  defp put_editor(conn, editor) do
    conn
    |> put_session(@session_key, to_session(editor))
    |> assign(:current_editor, editor)
  end

  defp from_session(%{@session_key => %{"id" => id, "name" => name, "color" => color}}),
    do: {:ok, %Editor{id: id, name: name, color: color}}

  defp from_session(_session), do: :error

  defp to_session(%Editor{id: id, name: name, color: color}),
    do: %{"id" => id, "name" => name, "color" => color}
end
