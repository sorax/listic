defmodule ListicWeb.OutlineLive.Show do
  @moduledoc """
  Seite einer Liste.

  Der LiveView-Prozess ist die Verbindung zum Listen-Prozess
  (`Listic.OutlineServer`). Er tritt nicht von sich aus bei: Das Beitreten
  löst der Hook aus, und den Stand bekommt der Hook als Antwort. Den Baum
  zeichnet allein der Hook; der Server zeichnet ihn nicht vor.

  ## Ereignisse des Hooks

  - `"join"`: tritt der Liste bei. Die Antwort nennt `connection`,
    `process`, `revision` und den vollen Stand `state` in seiner JSON-Form
    (`Listic.Sync.State.to_wire/1`).
  - `"submit"`: reicht eine Änderung mit `id`, `process`, `revision` und
    `change` ein. Es gibt keine Antwort; das Ergebnis kommt im Strom.

  ## Ereignisse an den Hook

  Jede Nachricht des Stroms geht als Ereignis `"stream"` an den Hook, in der
  Reihenfolge, in der der Listen-Prozess sie verarbeitet hat. `"type"` ist
  `"accepted"`, `"rejected"`, `"stale"`, `"joined"` oder `"left"`; die
  übrigen Angaben entsprechen denen des Stroms, mit Zeichenketten als
  Schlüsseln.
  """
  use ListicWeb, :live_view

  alias Listic.Outlines
  alias Listic.OutlineServer
  alias Listic.Sync.State
  alias ListicWeb.OutlineLive.Title

  @impl true
  def mount(%{"id" => id}, _session, socket) do
    case Outlines.get_outline(id) do
      {:ok, outline} ->
        {:ok,
         socket
         |> assign(:page_title, Title.display(outline))
         |> assign(:outline, outline)}

      # Unknown and malformed IDs both end up here; other errors crash.
      {:error, %Ash.Error.Invalid{}} ->
        {:ok,
         socket
         |> put_flash(:error, gettext("This list does not exist."))
         |> push_navigate(to: ~p"/")}
    end
  end

  @impl true
  def handle_event("join", _params, socket) do
    {:ok, joined} = OutlineServer.join(socket.assigns.outline.id, socket.assigns.current_editor)

    reply = %{
      "connection" => joined.connection,
      "process" => joined.process,
      "revision" => joined.revision,
      "state" => State.to_wire(joined.state)
    }

    {:reply, reply, assign(socket, :server, joined.server)}
  end

  def handle_event("submit", params, %{assigns: %{server: server}} = socket) do
    OutlineServer.submit(server, %{
      id: params["id"],
      process: params["process"],
      revision: params["revision"],
      change: params["change"]
    })

    {:noreply, socket}
  end

  # Der Strom des Listen-Prozesses geht in unveränderter Reihenfolge an den
  # Hook.
  @impl true
  def handle_info({OutlineServer, _outline_id, event}, socket) do
    {:noreply, push_event(socket, "stream", event_to_wire(event))}
  end

  defp event_to_wire({:accepted, accepted}) do
    %{
      "type" => "accepted",
      "revision" => accepted.revision,
      "id" => accepted.id,
      "change" => accepted.change,
      "sender" => %{
        "connection" => accepted.sender.connection,
        "editor" => editor_to_wire(accepted.sender.editor)
      }
    }
  end

  defp event_to_wire({:rejected, rejected}) do
    %{"type" => "rejected", "id" => rejected.id, "reason" => Atom.to_string(rejected.reason)}
  end

  defp event_to_wire(:stale), do: %{"type" => "stale"}

  defp event_to_wire({:joined, connection}) do
    %{
      "type" => "joined",
      "connection" => %{
        "id" => connection.id,
        "editor" => editor_to_wire(connection.editor),
        "cursor" => cursor_to_wire(connection.cursor)
      }
    }
  end

  defp event_to_wire({:left, left}), do: %{"type" => "left", "id" => left.id}

  defp cursor_to_wire(nil), do: nil

  defp cursor_to_wire(cursor) do
    %{
      "target" => State.target_to_wire(cursor.target),
      "anchor" => cursor.anchor,
      "head" => cursor.head
    }
  end

  defp editor_to_wire(editor),
    do: %{"id" => editor.id, "name" => editor.name, "color" => editor.color}

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app
      flash={@flash}
      current_editor={@current_editor}
      return_to={~p"/listen/#{@outline.id}"}
    >
      <.link
        id="back-to-overview"
        navigate={~p"/"}
        class="inline-flex items-center gap-1 text-sm text-zinc-500 transition hover:text-zinc-900 dark:hover:text-zinc-100"
      >
        <.icon name="hero-arrow-left-mini" class="size-4" />
        {gettext("Back to overview")}
      </.link>

      <div
        id="outline"
        class="mt-6"
        phx-hook="Outline"
        phx-update="ignore"
        data-outline-id={@outline.id}
        data-title-placeholder={gettext("Untitled")}
      >
      </div>
    </Layouts.app>
    """
  end
end
