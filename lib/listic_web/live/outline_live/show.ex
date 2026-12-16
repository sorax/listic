defmodule ListicWeb.OutlineLive.Show do
  @moduledoc """
  Seite einer Liste.

  Der LiveView-Prozess ist die Verbindung zum Listen-Prozess
  (`Listic.OutlineServer`). Er tritt nicht von sich aus bei: Das Beitreten
  löst der Hook aus, und den Stand bekommt der Hook als Antwort. Den Baum
  zeichnet allein der Hook; der Server zeichnet ihn nicht vor.

  ## Ereignisse des Hooks

  - `"join"`: tritt der Liste bei. Die Antwort nennt `connection`,
    `process`, `revision`, alle Verbindungen `connections` mit `id`,
    `editor` und `cursor` und den vollen Stand `state` in seiner JSON-Form
    (`Listic.Sync.State.to_wire/1`).
  - `"submit"`: reicht eine Änderung mit `id`, `process`, `revision` und
    `change` ein. Es gibt keine Antwort; das Ergebnis kommt im Strom.
  - `"cursor"`: meldet den eigenen Cursor mit `process`, `revision` und
    `cursor` (`{"target", "anchor", "head"}` oder `null`). Es gibt keine
    Antwort.
  - `"notices"`: meldet die vollständige Liste der offenen Lösch-Hinweise
    `notices`, jeder mit `item`, `name` und `text`. Es gibt keine Antwort.

  ## Ereignisse an den Hook

  Jede Nachricht des Stroms geht als Ereignis `"stream"` an den Hook, in der
  Reihenfolge, in der der Listen-Prozess sie verarbeitet hat. `"type"` ist
  `"accepted"`, `"rejected"`, `"stale"`, `"cursor"`, `"joined"` oder `"left"`; die
  übrigen Angaben entsprechen denen des Stroms, mit Zeichenketten als
  Schlüsseln.

  ## Bearbeiter der Liste

  Oben zeichnet die LiveView, nicht der Hook, alle Bearbeiter der Liste mit
  Name und Farbe, den eigenen eingeschlossen. Sie kennt die Verbindungen aus
  der Antwort auf das Beitreten und aus „gekommen“ und „gegangen“ im Strom.
  Ein Bearbeiter erscheint einmal, auch mit mehreren Verbindungen, und
  verschwindet erst mit seiner letzten.

  ## Lösch-Hinweise

  Die offenen Lösch-Hinweise gehören zum Sync-Modul im Browser. Die LiveView
  zeichnet sie nur, jedes Mal aus der vollständigen Liste, die der Hook
  meldet; den Wortlaut bestimmt sie. Die Knöpfe „Wiederherstellen“ und
  „Schließen“ gehen nicht über den Server: Sie schicken die DOM-Ereignisse
  `outline:restore` und `outline:dismiss` mit der ID des gelöschten Eintrags
  (`detail.item`) an den Bereich des Hooks.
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
         |> assign(:outline, outline)
         |> assign(:connections, %{})
         |> stream(:editors, [])
         |> stream(:notices, [])}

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
      "connections" => Enum.map(joined.connections, &connection_to_wire/1),
      "state" => State.to_wire(joined.state)
    }

    connections = Map.new(joined.connections, &{&1.id, &1.editor})

    {:reply, reply,
     socket
     |> assign(:server, joined.server)
     |> assign(:connections, connections)
     |> stream(:editors, editors(connections, socket.assigns.current_editor), reset: true)}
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

  def handle_event("cursor", params, %{assigns: %{server: server}} = socket) do
    OutlineServer.report_cursor(server, %{
      process: params["process"],
      revision: params["revision"],
      cursor: cursor_from_wire(params["cursor"])
    })

    {:noreply, socket}
  end

  def handle_event("notices", %{"notices" => notices}, socket) when is_list(notices) do
    {:noreply, stream(socket, :notices, Enum.flat_map(notices, &notice_from_wire/1), reset: true)}
  end

  # Was nicht die Form eines Hinweises hat, kann nur ein fehlerhafter Hook
  # schicken; es wird übergangen.
  defp notice_from_wire(%{"item" => item, "name" => name, "text" => text})
       when is_binary(item) and is_binary(name) and is_binary(text),
       do: [%{id: item, name: name, text: text}]

  defp notice_from_wire(_notice), do: []

  # Jeder Bearbeiter einmal, der eigene vorn. Den eigenen liefert die
  # Bearbeiter-Auskunft: Ein anderes Fenster desselben Bearbeiters kann noch
  # mit seinem alten Namen verbunden sein.
  defp editors(connections, current_editor) do
    others =
      connections
      |> Map.values()
      |> Enum.reject(&(&1.id == current_editor.id))
      |> Enum.uniq_by(& &1.id)

    [current_editor | others]
  end

  # Der Strom des Listen-Prozesses geht in unveränderter Reihenfolge an den
  # Hook.
  @impl true
  def handle_info({OutlineServer, _outline_id, event}, socket) do
    {:noreply,
     socket
     |> track_connections(event)
     |> push_event("stream", event_to_wire(event))}
  end

  defp track_connections(socket, {:joined, connection}) do
    socket = update(socket, :connections, &Map.put(&1, connection.id, connection.editor))

    # Den eigenen Eintrag ersetzt kein anderes Fenster desselben Bearbeiters:
    # Es kann mit seinem alten Namen beitreten.
    if connection.editor.id == socket.assigns.current_editor.id,
      do: socket,
      else: stream_insert(socket, :editors, connection.editor)
  end

  defp track_connections(socket, {:left, %{id: id}}) do
    case Map.pop(socket.assigns.connections, id) do
      {nil, _connections} ->
        socket

      {editor, connections} ->
        socket = assign(socket, :connections, connections)

        # Ein Bearbeiter verschwindet erst mit seiner letzten Verbindung.
        if Enum.any?(Map.values(connections), &(&1.id == editor.id)),
          do: socket,
          else: stream_delete(socket, :editors, editor)
    end
  end

  defp track_connections(socket, _event), do: socket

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

  defp event_to_wire({:cursor, cursor}) do
    %{
      "type" => "cursor",
      "connection" => cursor.connection,
      "cursor" => cursor_to_wire(cursor.cursor),
      "revision" => cursor.revision
    }
  end

  defp event_to_wire({:joined, connection}),
    do: %{"type" => "joined", "connection" => connection_to_wire(connection)}

  defp event_to_wire({:left, left}), do: %{"type" => "left", "id" => left.id}

  defp connection_to_wire(connection) do
    %{
      "id" => connection.id,
      "editor" => editor_to_wire(connection.editor),
      "cursor" => cursor_to_wire(connection.cursor)
    }
  end

  # Was nicht die Form eines Cursors hat, geht unverändert weiter; der
  # Listen-Prozess verwirft es als fehlerhaft aufgebaut.
  defp cursor_from_wire(%{"target" => target, "anchor" => anchor, "head" => head} = cursor)
       when map_size(cursor) == 3 and is_binary(target) do
    %{target: State.target_from_wire(target), anchor: anchor, head: head}
  end

  defp cursor_from_wire(cursor), do: cursor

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
      <div class="flex flex-wrap items-center justify-between gap-3">
        <.link
          id="back-to-overview"
          navigate={~p"/"}
          class="inline-flex items-center gap-1 text-sm text-zinc-500 transition hover:text-zinc-900 dark:hover:text-zinc-100"
        >
          <.icon name="hero-arrow-left-mini" class="size-4" />
          {gettext("Back to overview")}
        </.link>

        <ul
          id="editors"
          phx-update="stream"
          aria-label={gettext("Editors of this list")}
          class="flex flex-wrap items-center justify-end gap-1.5"
        >
          <li
            :for={{dom_id, editor} <- @streams.editors}
            id={dom_id}
            data-editor-id={editor.id}
            data-color={editor.color}
            class="inline-flex items-center gap-1.5 rounded-full border border-zinc-200 py-0.5 pr-2.5 pl-1.5 text-xs font-medium text-zinc-700 dark:border-zinc-700 dark:text-zinc-200"
          >
            <span
              class="size-2.5 shrink-0 rounded-full"
              style={"background-color: #{editor.color}"}
              aria-hidden="true"
            />
            {editor.name}
          </li>
        </ul>
      </div>

      <div
        id="outline"
        class="relative mt-6"
        phx-hook="Outline"
        phx-update="ignore"
        data-outline-id={@outline.id}
        data-title-placeholder={gettext("Untitled")}
      >
      </div>

      <ul
        id="notices"
        phx-update="stream"
        aria-live="polite"
        class="fixed right-4 bottom-4 z-40 flex w-80 flex-col gap-2 sm:w-96"
      >
        <li
          :for={{dom_id, notice} <- @streams.notices}
          id={dom_id}
          role="status"
          class="flex items-center gap-3 rounded-lg border border-zinc-200 bg-white py-2.5 pr-2 pl-4 text-sm text-zinc-700 shadow-lg dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
        >
          <p class="min-w-0 flex-1 truncate">
            <%= if notice.text == "" do %>
              {gettext("%{name} deleted an empty item", name: notice.name)}
            <% else %>
              {gettext("%{name} deleted “%{text}”", name: notice.name, text: notice.text)}
            <% end %>
          </p>
          <button
            id={"restore-#{notice.id}"}
            type="button"
            phx-click={JS.dispatch("outline:restore", to: "#outline", detail: %{item: notice.id})}
            class="shrink-0 rounded-md px-2 py-1 font-medium text-zinc-900 transition hover:bg-zinc-100 active:scale-95 dark:text-zinc-100 dark:hover:bg-zinc-800"
          >
            {gettext("Restore")}
          </button>
          <button
            id={"dismiss-#{notice.id}"}
            type="button"
            aria-label={gettext("close")}
            phx-click={JS.dispatch("outline:dismiss", to: "#outline", detail: %{item: notice.id})}
            class="shrink-0 rounded-md p-1 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <.icon name="hero-x-mark-mini" class="size-4" />
          </button>
        </li>
      </ul>
    </Layouts.app>
    """
  end
end
