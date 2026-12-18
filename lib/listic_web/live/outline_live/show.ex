defmodule ListicWeb.OutlineLive.Show do
  @moduledoc """
  Seite einer Liste.

  Der LiveView-Prozess ist die Verbindung zum Listen-Prozess
  (`Listic.Organize.Outline.Server`). Das Beitreten löst der Hook aus, und
  den Stand bekommt der Hook als Antwort. Von sich aus tritt die LiveView nur
  neu bei, wenn der Strom „veraltet“ meldet oder der Listen-Prozess endet;
  dann reicht sie den vollen Stand als Ereignis `load` an den Hook. Den Baum
  zeichnet allein der Hook; der Server zeichnet ihn nicht vor.

  ## Ereignisse des Hooks

  - `"join"`: tritt der Liste bei, nach einem Verbindungsabbruch mit
    `process` und `revision` des zuletzt bekannten Stands. Die Antwort nennt
    `connection`, `process`, `revision` und alle Verbindungen `connections`
    mit `id`, `editor` und `cursor`, dazu entweder die verpassten Änderungen
    `missed`, jede in der Form eines angenommenen Ereignisses aus dem Strom,
    oder den vollen Stand `state` in seiner JSON-Form
    (`Listic.Organize.Outline.Sync.State.to_wire/1`).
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
  `"accepted"`, `"rejected"`, `"cursor"`, `"joined"` oder `"left"`; die
  übrigen Angaben entsprechen denen des Stroms, mit Zeichenketten als
  Schlüsseln. An der Stelle von „veraltet“ und nach dem Ende des
  Listen-Prozesses steht `"load"` mit den Angaben einer Antwort auf `"join"`
  samt vollem Stand `state`.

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

  import ListicWeb.OutlineComponents

  alias Listic.Organize
  alias Listic.Organize.Outline.Server
  alias Listic.Organize.Outline.Sync.State

  @impl true
  def mount(%{"id" => id}, _session, socket) do
    case Organize.get_outline(id) do
      {:ok, outline} ->
        {:ok,
         socket
         |> assign(:page_title, title_text(outline))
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
  def handle_event("join", params, socket) do
    since = [process: params["process"], revision: params["revision"]]
    {reply, socket} = join(socket, since)
    {:reply, reply, socket}
  end

  def handle_event("submit", params, %{assigns: %{server: server}} = socket) do
    Server.submit(server, %{
      id: params["id"],
      process: params["process"],
      revision: params["revision"],
      change: params["change"]
    })

    {:noreply, socket}
  end

  def handle_event("cursor", params, %{assigns: %{server: server}} = socket) do
    Server.report_cursor(server, %{
      process: params["process"],
      revision: params["revision"],
      cursor: cursor_from_wire(params["cursor"])
    })

    {:noreply, socket}
  end

  def handle_event("notices", %{"notices" => notices}, socket) when is_list(notices) do
    {:noreply, stream(socket, :notices, Enum.map(notices, &notice_from_wire/1), reset: true)}
  end

  # Wie bei `submit` und `cursor` wird nicht gefiltert: Schickt der Hook einen
  # Hinweis in anderer Form, stürzt der Prozess ab und der Fehler steht im
  # Log, statt dass der Hinweis still fehlt.
  defp notice_from_wire(%{"item" => item, "name" => name, "text" => text}),
    do: %{id: item, name: name, text: text}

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

  # Tritt dem Listen-Prozess bei, überwacht ihn und gibt die Antwort in
  # JSON-Form zurück: mit den verpassten Änderungen `missed` oder dem vollen
  # Stand `state`.
  defp join(socket, since) do
    {:ok, joined} = Server.join(socket.assigns.outline.id, socket.assigns.current_editor, since)

    if monitor = socket.assigns[:server_monitor], do: Process.demonitor(monitor, [:flush])

    reply =
      Map.merge(
        %{
          "connection" => joined.connection,
          "process" => joined.process,
          "revision" => joined.revision,
          "connections" => Enum.map(joined.connections, &connection_to_wire/1)
        },
        catch_up_to_wire(joined)
      )

    connections = Map.new(joined.connections, &{&1.id, &1.editor})

    {reply,
     socket
     |> assign(:server, joined.server)
     |> assign(:server_monitor, Process.monitor(joined.server))
     |> assign(:connections, connections)
     |> stream(:editors, editors(connections, socket.assigns.current_editor), reset: true)}
  end

  defp catch_up_to_wire(%{missed: missed}),
    do: %{"missed" => Enum.map(missed, &event_to_wire({:accepted, &1}))}

  defp catch_up_to_wire(%{state: state}), do: %{"state" => State.to_wire(state)}

  # Meldet der Strom „veraltet“ oder endet der Listen-Prozess, tritt die
  # LiveView selbst neu bei und reicht den vollen Stand als Ereignis `load`
  # an den Hook.
  defp reload(socket) do
    {reply, socket} = join(socket, [])
    push_event(socket, "stream", Map.put(reply, "type", "load"))
  end

  # Der Strom des Listen-Prozesses geht in unveränderter Reihenfolge an den
  # Hook.
  @impl true
  def handle_info({Server, _outline_id, :stale}, socket), do: {:noreply, reload(socket)}

  def handle_info({Server, _outline_id, event}, socket) do
    {:noreply,
     socket
     |> track_connections(event)
     |> push_event("stream", event_to_wire(event))}
  end

  def handle_info({:DOWN, monitor, :process, _server, _reason}, socket)
      when monitor == socket.assigns.server_monitor do
    {:noreply, reload(socket)}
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
end
