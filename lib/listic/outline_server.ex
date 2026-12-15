defmodule Listic.OutlineServer do
  @moduledoc """
  Der Listen-Prozess: einer pro geöffneter Liste.

  Er hält den Stand der Liste im Speicher, reiht die Änderungen aller
  Verbindungen ein und teilt sie ihnen mit. Eine Verbindung ist ein
  beliebiger Prozess; der Listen-Prozess weiß nichts von Browser oder
  LiveView. Er überwacht jede Verbindung und behandelt ihr Ende wie ein
  Verlassen.

  ## Der Strom

  Alles, was der Listen-Prozess einer Verbindung mitteilt, kommt als
  Nachricht `{Listic.OutlineServer, outline_id, event}` in der Reihenfolge,
  in der er es verarbeitet hat. `event` ist eines von:

  - `{:accepted, %{revision: r, id: kennung, change: change, sender: %{connection: id, editor: editor}}}`:
    eine angenommene Änderung in ihrer endgültigen Fassung, an alle
    Verbindungen, auch an den Absender.
  - `{:rejected, %{id: kennung, reason: reason}}`: die Ablehnung einer
    eigenen Änderung, nur an den Absender (Gründe in `Listic.Sync`).
  - `:stale`: Prozess-Kennung oder Verlauf passen nicht zu einer eingereichten
    Änderung, nur an den Absender.
  - `{:joined, connection}` und `{:left, %{id: id}}`: eine andere Verbindung
    ist gekommen oder gegangen.

  Angenommene Änderungen bleiben mindestens 60 Sekunden im Verlauf, damit
  später eintreffende Änderungen an ihnen nachgezogen werden können
  (`config :listic, Listic.OutlineServer, history_ms: 60_000`).
  """
  use GenServer, restart: :temporary

  alias Listic.Editor
  alias Listic.Outlines
  alias Listic.Sync
  alias Listic.Sync.State

  @registry Listic.OutlineRegistry
  @supervisor Listic.OutlineSupervisor
  @join_attempts 3

  @typedoc "Eine Verbindung, wie sie Beitreten und der Strom nennen."
  @type connection :: %{id: String.t(), editor: Editor.t(), cursor: State.cursor() | nil}

  @typedoc "Die Antwort auf ein Beitreten."
  @type joined :: %{
          server: pid(),
          connection: String.t(),
          revision: non_neg_integer(),
          process: String.t(),
          connections: [connection()],
          state: State.t()
        }

  @doc """
  Tritt der Liste als Verbindung bei; die Verbindung ist der aufrufende
  Prozess.

  Startet den Listen-Prozess bei Bedarf. Den Stand lädt dabei der aufrufende
  Prozess aus der Datenbank, damit ein langsames Laden nicht den Start
  anderer Listen aufhält. Eine unbekannte Listen-ID ergibt
  `{:error, :not_found}`; andere Fehler beim Laden werden ausgelöst.

  Endet der Listen-Prozess, während die Verbindung beitritt, startet das
  Beitreten einen neuen.
  """
  @spec join(String.t(), Editor.t()) :: {:ok, joined()} | {:error, :not_found}
  def join(outline_id, %Editor{} = editor), do: join(outline_id, editor, @join_attempts)

  defp join(outline_id, editor, attempts) do
    with {:ok, server} <- ensure_started(outline_id) do
      try do
        GenServer.call(server, {:join, editor})
      catch
        :exit, {reason, {GenServer, :call, _args}} = exit ->
          if attempts > 1 and ended?(reason),
            do: join(outline_id, editor, attempts - 1),
            else: exit(exit)
      end
    end
  end

  defp ended?(reason),
    do: reason in [:noproc, :normal, :shutdown] or match?({:shutdown, _}, reason)

  @doc """
  Reicht eine Änderung ein: mit der Kennung, die der Absender vergibt, der
  Prozess-Kennung und der Revision, auf der sie formuliert wurde.

  Der Listen-Prozess zieht sie an allen seither angenommenen Änderungen nach
  und wendet sie an. Das Einreichen liefert kein Ergebnis; Annahme,
  Ablehnung oder „veraltet“ kommen im Strom.
  """
  @spec submit(pid(), %{id: term(), process: String.t(), revision: integer(), change: term()}) ::
          :ok
  def submit(server, submission) when is_map(submission) do
    GenServer.cast(server, {:submit, self(), submission})
  end

  @doc "Verlässt die Liste; die übrigen Verbindungen erfahren es im Strom."
  @spec leave(pid()) :: :ok
  def leave(server), do: GenServer.cast(server, {:leave, self()})

  # `GenServer.whereis/1` übergeht anders als `Registry.lookup/2` einen schon
  # beendeten Prozess, den die Registry noch nicht ausgetragen hat.
  defp ensure_started(outline_id) do
    case GenServer.whereis(name(outline_id)) do
      server when is_pid(server) -> {:ok, server}
      nil -> start(outline_id)
    end
  end

  defp start(outline_id) do
    with {:ok, state} <- load(outline_id) do
      case DynamicSupervisor.start_child(@supervisor, {__MODULE__, {outline_id, state}}) do
        {:ok, server} -> {:ok, server}
        {:error, {:already_started, server}} -> {:ok, server}
      end
    end
  end

  defp name(outline_id), do: {:via, Registry, {@registry, outline_id}}

  @doc false
  def start_link({outline_id, _state} = arg) do
    GenServer.start_link(__MODULE__, arg, name: name(outline_id))
  end

  @impl GenServer
  def init({outline_id, state}) do
    {:ok,
     %{
       outline_id: outline_id,
       process: Ecto.UUID.generate(),
       revision: 0,
       state: state,
       history: [],
       history_ms: history_ms(),
       connections: %{}
     }}
  end

  defp history_ms do
    :listic |> Application.get_env(__MODULE__, []) |> Keyword.get(:history_ms, 60_000)
  end

  defp load(outline_id) do
    case Outlines.get_outline(outline_id, load: [:items]) do
      {:ok, outline} -> {:ok, to_state(outline)}
      {:error, %Ash.Error.Invalid{}} -> {:error, :not_found}
      {:error, error} -> raise error
    end
  end

  defp to_state(outline) do
    items =
      outline.items
      |> Enum.sort_by(& &1.position)
      |> Enum.map(
        &%{
          id: &1.id,
          parent: &1.parent_id,
          text: &1.text,
          checked: &1.checked,
          deleted: &1.deleted_at != nil
        }
      )

    State.new(outline.title, items)
  end

  @impl GenServer
  def handle_call({:join, editor}, {pid, _tag}, server) do
    server = remove_connection(server, pid)
    id = Ecto.UUID.generate()
    connection = %{id: id, pid: pid, editor: editor, monitor: Process.monitor(pid)}
    broadcast(server, {:joined, public(server, connection)})
    server = put_in(server.connections[pid], connection)

    reply = %{
      server: self(),
      connection: id,
      revision: server.revision,
      process: server.process,
      connections: Enum.map(Map.values(server.connections), &public(server, &1)),
      state: server.state
    }

    {:reply, {:ok, reply}, server}
  end

  @impl GenServer
  def handle_cast({:submit, pid, submission}, server) do
    case Map.fetch(server.connections, pid) do
      {:ok, connection} -> {:noreply, submit_change(server, connection, submission)}
      :error -> {:noreply, server}
    end
  end

  def handle_cast({:leave, pid}, server) do
    {:noreply, remove_connection(server, pid)}
  end

  @impl GenServer
  def handle_info({:DOWN, _ref, :process, pid, _reason}, server) do
    {:noreply, remove_connection(server, pid)}
  end

  defp submit_change(server, connection, submission) do
    id = Map.get(submission, :id)

    with {:ok, revision, change} <- check_submission(server, submission),
         {:ok, later} <- history_since(server, revision),
         change = Enum.reduce(later, change, &elem(Sync.transform(&1.change, &2), 1)),
         {:ok, state} <- Sync.apply_change(server.state, change) do
      accept(server, connection, id, change, state)
    else
      :stale ->
        notify(server, connection, :stale)
        server

      {:error, reason} ->
        notify(server, connection, {:rejected, %{id: id, reason: reason}})
        server
    end
  end

  defp check_submission(server, %{process: process} = submission)
       when process == server.process do
    case submission do
      %{revision: revision, change: change} when is_integer(revision) ->
        if Sync.well_formed?(change), do: {:ok, revision, change}, else: {:error, :malformed}

      _missing ->
        {:error, :malformed}
    end
  end

  defp check_submission(_server, _submission), do: :stale

  # Die seit `revision` angenommenen Änderungen, die älteste zuerst.
  defp history_since(server, revision) do
    later = server.history |> Enum.take_while(&(&1.revision > revision)) |> Enum.reverse()

    cond do
      revision == server.revision -> {:ok, []}
      revision < server.revision and length(later) == server.revision - revision -> {:ok, later}
      true -> :stale
    end
  end

  defp accept(server, connection, id, change, state) do
    revision = server.revision + 1
    now = System.monotonic_time(:millisecond)

    history =
      Enum.take_while(
        [%{revision: revision, change: change, at: now} | server.history],
        &(now - &1.at < server.history_ms)
      )

    server = %{server | revision: revision, state: state, history: history}

    broadcast(
      server,
      {:accepted,
       %{
         revision: revision,
         id: id,
         change: change,
         sender: %{connection: connection.id, editor: connection.editor}
       }}
    )

    server
  end

  defp remove_connection(server, pid) do
    case Map.pop(server.connections, pid) do
      {nil, _connections} ->
        server

      {connection, connections} ->
        Process.demonitor(connection.monitor, [:flush])

        server = %{
          server
          | connections: connections,
            state: State.drop_cursor(server.state, connection.id)
        }

        broadcast(server, {:left, %{id: connection.id}})
        server
    end
  end

  defp broadcast(server, event) do
    for {_pid, connection} <- server.connections, do: notify(server, connection, event)
    :ok
  end

  defp notify(server, connection, event) do
    send(connection.pid, {__MODULE__, server.outline_id, event})
  end

  defp public(server, connection) do
    %{
      id: connection.id,
      editor: connection.editor,
      cursor: Map.get(server.state.cursors, connection.id)
    }
  end
end
