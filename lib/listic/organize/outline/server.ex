defmodule Listic.Organize.Outline.Server do
  @moduledoc """
  Der Listen-Prozess: einer pro geöffneter Liste.

  Er hält den Stand der Liste im Speicher, reiht die Änderungen aller
  Verbindungen ein und teilt sie ihnen mit. Eine Verbindung ist ein
  beliebiger Prozess; der Listen-Prozess weiß nichts von Browser oder
  LiveView. Er überwacht jede Verbindung und behandelt ihr Ende wie ein
  Verlassen.

  ## Der Strom

  Alles, was der Listen-Prozess einer Verbindung mitteilt, kommt als
  Nachricht `{Listic.Organize.Outline.Server, outline_id, event}` in der Reihenfolge,
  in der er es verarbeitet hat. `event` ist eines von:

  - `{:accepted, %{revision: r, id: kennung, change: change, sender: %{connection: id, editor: editor}}}`:
    eine angenommene Änderung in ihrer endgültigen Fassung, an alle
    Verbindungen, auch an den Absender.
  - `{:rejected, %{id: kennung, reason: reason}}`: die Ablehnung einer
    eigenen Änderung, nur an den Absender (Gründe in `Listic.Organize.Outline.Sync`;
    `:id_unverified`, wenn sich nicht prüfen ließ, ob eine neue ID
    frei ist).
  - `:stale`: Prozess-Kennung oder Verlauf passen nicht zu einer eingereichten
    Änderung oder Cursor-Meldung, nur an den Absender.
  - `{:cursor, %{connection: id, cursor: cursor, revision: r}}`: der Cursor
    einer anderen Verbindung, nachgezogen auf den aktuellen Stand mit der
    Revision `r`; `nil` ist ein leerer Cursor.
  - `{:joined, connection}` und `{:left, %{id: id}}`: eine andere Verbindung
    ist gekommen oder gegangen. Mit ihr geht auch ihr Cursor.

  Angenommene Änderungen bleiben mindestens 60 Sekunden im Verlauf, damit
  später eintreffende Änderungen an ihnen nachgezogen werden können.

  ## Neue IDs

  Die ID eines Eintrags ist über alle Listen eindeutig, weil sie in der
  Datenbank der Primärschlüssel ist. Ein Anlegen, ein Teilen und ein
  Löschen, das den Ersatz-Eintrag anlegt, nimmt der Listen-Prozess deshalb
  nur an, wenn die neue ID weder in seinem Stand noch in der Datenbank
  vergeben ist und kein anderer Listen-Prozess sie schon angenommen hat;
  sonst lehnt er es mit `:id_taken` ab. Dafür trägt er jede ID, die er
  annimmt, bis zu seinem Ende in `Listic.Organize.Outline.ItemIdRegistry` ein. So kann eine
  neue ID das Schreiben seiner Liste nicht dauerhaft scheitern lassen.

  Lässt ein Verschmelzen einen Eintrag verschwinden, trägt der Listen-Prozess
  dessen ID ebenso ein. Sie bleibt so bis zu seinem Ende für diese Liste
  vergeben, und ein Teilen mit ihr, etwa als Rückgängig des Verschmelzens,
  gilt, auch wenn der Eintrag noch oder schon nicht mehr in der Datenbank
  steht.

  ## Speichern

  Der Listen-Prozess schreibt seinen Stand über `Listic.Organize.Outline.Store` nach
  Postgres: 2 Sekunden nach der letzten Änderung, bei andauernden Änderungen
  spätestens 5 Sekunden nach der ersten ungeschriebenen, sofort, wenn die
  letzte Verbindung geht, und beim geordneten Herunterfahren. Schlägt das
  Schreiben fehl, bleibt der Stand ungeschrieben, und der Prozess versucht es
  alle 5 Sekunden erneut. Scheitert das Schreiben beim Herunterfahren, ist der
  ungeschriebene Stand verloren; das Log meldet es als Fehler.

  Er beendet sich, wenn 60 Sekunden lang keine Verbindung besteht und alles
  geschrieben ist. Bis dahin bleiben Prozess-Kennung und Verlauf erhalten.
  Endet eine der Registries, bei denen er angemeldet ist, endet er mit ihr und
  schreibt dabei wie beim Herunterfahren; das nächste Beitreten startet einen
  neuen (`Listic.Organize.Outline.Supervisor`).

  Jeder Schreibversuch meldet das Telemetrie-Ereignis
  `[:listic, :outline_server, :save]` mit den Metadaten `outline_id` und
  `result` (`:ok` oder `{:error, error}`).

  ## Einstellungen

  Alle Zeiten in Millisekunden, mit ihren Standardwerten:

      config :listic, Listic.Organize.Outline.Server,
        history_ms: 60_000,
        save_delay_ms: 2_000,
        save_max_delay_ms: 5_000,
        save_retry_ms: 5_000,
        idle_ms: 60_000

  Ein Listen-Prozess liest sie bei seinem Start.
  """
  use GenServer, restart: :temporary

  require Logger

  alias Listic.Editor
  alias Listic.Organize.Outline.Store
  alias Listic.Organize.Outline.Sync
  alias Listic.Organize.Outline.Sync.State

  @registry Listic.Organize.Outline.Registry
  @item_ids Listic.Organize.Outline.ItemIdRegistry
  @supervisor Listic.Organize.Outline.ServerSupervisor
  @join_attempts 3

  @typedoc "Eine Verbindung, wie sie Beitreten und der Strom nennen."
  @type connection :: %{id: String.t(), editor: Editor.t(), cursor: State.cursor() | nil}

  @typedoc "Eine angenommene Änderung, wie der Strom und das Beitreten sie nennen."
  @type accepted :: %{
          revision: pos_integer(),
          id: term(),
          change: term(),
          sender: %{connection: String.t(), editor: Editor.t()}
        }

  @typedoc """
  Die Antwort auf ein Beitreten: mit den verpassten Änderungen `missed` oder
  mit dem vollen Stand `state`, nie mit beidem.
  """
  @type joined :: %{
          required(:server) => pid(),
          required(:connection) => String.t(),
          required(:revision) => non_neg_integer(),
          required(:process) => String.t(),
          required(:connections) => [connection()],
          optional(:state) => State.t(),
          optional(:missed) => [accepted()]
        }

  @doc """
  Tritt der Liste als Verbindung bei; die Verbindung ist der aufrufende
  Prozess.

  `since` nennt wahlweise die Prozess-Kennung (`:process`) und die letzte
  bekannte Revision (`:revision`), etwa nach einem Verbindungsabbruch. Ist es
  die Kennung dieses Listen-Prozesses und reicht sein Verlauf bis zu der
  Revision zurück, enthält die Antwort unter `:missed` die seither
  angenommenen Änderungen in der Reihenfolge ihrer Revisionen, mit denselben
  Angaben wie im Strom. Sonst enthält sie unter `:state` den vollen Stand.

  Startet den Listen-Prozess bei Bedarf. Den Stand lädt dabei der aufrufende
  Prozess aus der Datenbank, damit ein langsames Laden nicht den Start
  anderer Listen aufhält. Eine unbekannte Listen-ID ergibt
  `{:error, :not_found}`; andere Fehler beim Laden werden ausgelöst.

  Endet der Listen-Prozess, während die Verbindung beitritt, startet das
  Beitreten einen neuen.
  """
  @spec join(String.t(), Editor.t(), keyword()) :: {:ok, joined()} | {:error, :not_found}
  def join(outline_id, %Editor{} = editor, since \\ []),
    do: join(outline_id, editor, Map.new(since), @join_attempts)

  defp join(outline_id, editor, since, attempts) do
    with {:ok, server} <- ensure_started(outline_id) do
      try do
        GenServer.call(server, {:join, editor, since})
      catch
        :exit, {reason, {GenServer, :call, _args}} = exit ->
          if attempts > 1 and ended?(reason),
            do: join(outline_id, editor, since, attempts - 1),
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

  Eine Änderung gilt höchstens einmal je Kennung: Ist unter ihrer Kennung
  seit ihrer Revision schon eine Änderung angenommen, von welcher Verbindung
  auch immer, verwirft der Listen-Prozess sie still.
  """
  @spec submit(pid(), %{id: term(), process: String.t(), revision: integer(), change: term()}) ::
          :ok
  def submit(server, submission) when is_map(submission) do
    GenServer.cast(server, {:submit, self(), submission})
  end

  @doc """
  Meldet den Cursor der Verbindung: eine Auswahl `%{target: ziel, anchor:
  anfang, head: ende}` oder `nil` für einen leeren Cursor, mit der
  Prozess-Kennung und der Revision, auf der sie gemessen wurde.

  Der Listen-Prozess zieht die Auswahl an allen seither angenommenen
  Änderungen nach und verteilt sie an die anderen Verbindungen. Zeigt sie
  danach auf keinen gültigen Platz oder ist sie fehlerhaft aufgebaut,
  verwirft er sie still. Passen Prozess-Kennung oder Verlauf nicht, kommt
  „veraltet“ im Strom. Eine Cursor-Meldung ist keine Änderung und erhöht die
  Revision nicht.
  """
  @spec report_cursor(pid(), %{
          process: String.t(),
          revision: integer(),
          cursor: State.cursor() | nil
        }) :: :ok
  def report_cursor(server, report) when is_map(report) do
    GenServer.cast(server, {:cursor, self(), report})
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
    with {:ok, state} <- Store.load(outline_id) do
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
    # Damit `terminate/2` beim geordneten Herunterfahren schreiben kann.
    Process.flag(:trap_exit, true)

    {:ok,
     %{
       outline_id: outline_id,
       process: Ecto.UUID.generate(),
       revision: 0,
       state: state,
       written: state,
       changed_at: nil,
       save_due: nil,
       save_timer: nil,
       retrying: false,
       idle_timer: nil,
       history: [],
       config: config(),
       connections: %{}
     }}
  end

  defp config do
    config = Application.get_env(:listic, __MODULE__, [])

    %{
      history_ms: Keyword.get(config, :history_ms, 60_000),
      save_delay_ms: Keyword.get(config, :save_delay_ms, 2_000),
      save_max_delay_ms: Keyword.get(config, :save_max_delay_ms, 5_000),
      save_retry_ms: Keyword.get(config, :save_retry_ms, 5_000),
      idle_ms: Keyword.get(config, :idle_ms, 60_000)
    }
  end

  @impl GenServer
  def handle_call({:join, editor, since}, {pid, _tag}, server) do
    server = server |> cancel_idle_timer() |> remove_connection(pid)
    id = Ecto.UUID.generate()
    connection = %{id: id, pid: pid, editor: editor, monitor: Process.monitor(pid)}
    broadcast(server, {:joined, public(server, connection)})
    server = put_in(server.connections[pid], connection)

    reply = %{
      server: self(),
      connection: id,
      revision: server.revision,
      process: server.process,
      connections: Enum.map(Map.values(server.connections), &public(server, &1))
    }

    {:reply, {:ok, Map.merge(reply, catch_up(server, since))}, server}
  end

  # Die verpassten Änderungen, wenn Prozess-Kennung und Revision passen und
  # der Verlauf so weit zurückreicht, sonst der volle Stand.
  defp catch_up(%{process: process} = server, %{process: process, revision: revision})
       when is_integer(revision) do
    case history_since(server, revision) do
      {:ok, later} ->
        %{missed: Enum.map(later, &Map.take(&1, [:revision, :id, :change, :sender]))}

      :stale ->
        %{state: server.state}
    end
  end

  defp catch_up(server, _since), do: %{state: server.state}

  @impl GenServer
  def handle_cast({:submit, pid, submission}, server) do
    case Map.fetch(server.connections, pid) do
      {:ok, connection} -> {:noreply, submit_change(server, connection, submission)}
      :error -> {:noreply, server}
    end
  end

  def handle_cast({:cursor, pid, report}, server) do
    case Map.fetch(server.connections, pid) do
      {:ok, connection} -> {:noreply, report_cursor(server, connection, report)}
      :error -> {:noreply, server}
    end
  end

  def handle_cast({:leave, pid}, server) do
    {:noreply, leave_connection(server, pid)}
  end

  @impl GenServer
  def handle_info({:DOWN, _ref, :process, pid, _reason}, server) do
    {:noreply, leave_connection(server, pid)}
  end

  # Weil der Prozess Exits abfängt, kommt das Ende eines verlinkten Prozesses
  # als Nachricht. Verlinkt sind neben dem Elternprozess, dessen Ende
  # `GenServer` selbst behandelt, nur die beiden Registries, bei denen er sich
  # anmeldet. Endet eine, endet er mit ihr, denn neu gestartet kennt sie ihn
  # und seine IDs nicht mehr.
  def handle_info({:EXIT, _registry, reason}, server), do: {:stop, reason, server}

  def handle_info({:timeout, timer, :save}, %{save_timer: timer} = server) do
    server |> save() |> continue()
  end

  def handle_info({:timeout, timer, :idle}, %{idle_timer: timer} = server) do
    continue(%{server | idle_timer: :expired})
  end

  # Ein Zeitgeber, den der Prozess schon ersetzt hat, kann noch zugestellt
  # werden; er zählt nicht mehr.
  def handle_info({:timeout, _stale, _event}, server), do: {:noreply, server}

  # Beim Beenden gibt es keinen weiteren Versuch: Scheitert das Schreiben,
  # ist der ungeschriebene Stand verloren.
  @impl GenServer
  def terminate(_reason, %{changed_at: nil}), do: :ok

  def terminate(_reason, server) do
    result = attempt_save(server)

    with {:error, error} <- result do
      Logger.error(
        "Schreiben der Liste #{server.outline_id} beim Beenden fehlgeschlagen, " <>
          "der ungeschriebene Stand ist verloren: #{describe(error)}"
      )
    end

    report_save(server, result)
    :ok
  end

  # Geht die letzte Verbindung, schreibt der Prozess sofort.
  defp leave_connection(server, pid) do
    server = remove_connection(server, pid)

    if server.connections == %{},
      do: server |> save() |> start_idle_timer(),
      else: server
  end

  # Ohne Verbindung beendet sich der Prozess nach `idle_ms`.
  defp start_idle_timer(server) do
    server = cancel_idle_timer(server)
    %{server | idle_timer: :erlang.start_timer(server.config.idle_ms, self(), :idle)}
  end

  defp cancel_idle_timer(server) do
    if is_reference(server.idle_timer), do: :erlang.cancel_timer(server.idle_timer)
    %{server | idle_timer: nil}
  end

  # Der Prozess beendet sich, wenn die Frist ohne Verbindung abgelaufen und
  # alles geschrieben ist.
  defp continue(%{idle_timer: :expired, changed_at: nil} = server), do: {:stop, :normal, server}
  defp continue(server), do: {:noreply, server}

  # Schreibt, was seit dem letzten Schreiben geändert wurde. Schlägt das fehl,
  # bleibt es ungeschrieben, und der Prozess versucht es nach `save_retry_ms`
  # erneut, ohne dass neue Änderungen den Versuch vorziehen.
  defp save(%{changed_at: nil} = server), do: server

  defp save(server) do
    server = cancel_save_timer(server)
    result = attempt_save(server)

    case result do
      :ok ->
        report_save(server, result)
        %{server | written: server.state, changed_at: nil, save_due: nil, retrying: false}

      {:error, error} ->
        Logger.warning(
          "Schreiben der Liste #{server.outline_id} fehlgeschlagen, neuer Versuch in " <>
            "#{server.config.save_retry_ms} ms: #{describe(error)}"
        )

        report_save(server, result)
        %{schedule_save(server, server.config.save_retry_ms) | retrying: true}
    end
  end

  # Das Telemetrie-Ereignis folgt dem Logeintrag, damit wer darauf wartet,
  # auch die Warnung schon vorfindet.
  defp report_save(server, result) do
    :telemetry.execute([:listic, :outline_server, :save], %{}, %{
      outline_id: server.outline_id,
      result: result
    })
  end

  defp attempt_save(server) do
    Store.save(server.outline_id, server.written, server.state, server.changed_at)
  rescue
    exception -> {:error, exception}
  catch
    :exit, reason -> {:error, reason}
  end

  defp describe(error) when is_exception(error), do: Exception.message(error)
  defp describe(error), do: inspect(error)

  # Geschrieben wird `save_delay_ms` nach der letzten Änderung, spätestens aber
  # `save_max_delay_ms` nach der ersten ungeschriebenen.
  defp mark_changed(server, now) do
    due = server.save_due || now + server.config.save_max_delay_ms
    server = %{server | changed_at: DateTime.utc_now(), save_due: due}

    if server.retrying,
      do: server,
      else: schedule_save(server, max(0, min(server.config.save_delay_ms, due - now)))
  end

  defp schedule_save(server, delay) do
    server = cancel_save_timer(server)
    %{server | save_timer: :erlang.start_timer(delay, self(), :save)}
  end

  defp cancel_save_timer(%{save_timer: nil} = server), do: server

  defp cancel_save_timer(server) do
    :erlang.cancel_timer(server.save_timer)
    %{server | save_timer: nil}
  end

  # Eine Änderung, deren Kennung seit ihrer Revision schon angenommen ist,
  # verwirft der Listen-Prozess still: Nach einem Verbindungsabbruch reicht
  # der Absender sie über die neue Verbindung noch einmal ein, während die
  # alte sie vielleicht noch zustellt. Die Annahme der ersten Fassung kommt
  # im Strom; sie gilt so höchstens einmal.
  defp submit_change(server, connection, submission) do
    id = Map.get(submission, :id)

    with {:ok, revision, change} <- check_submission(server, submission),
         {:ok, later} <- history_since(server, revision),
         false <- Enum.any?(later, &(&1.id == id)),
         change = Enum.reduce(later, change, &elem(Sync.transform(&1.change, &2), 1)),
         {:ok, state} <- Sync.apply_change(server.state, change),
         :ok <- claim_new_ids(server, state) do
      reserve_vanished_ids(server, state)
      accept(server, connection, id, change, state)
    else
      :stale ->
        notify(server, connection, :stale)
        server

      {:error, reason} ->
        notify(server, connection, {:rejected, %{id: id, reason: reason}})
        server

      true ->
        server
    end
  end

  # Der Stand kennt nur die IDs dieser Liste. Die Registry hält die IDs, die
  # laufende Listen-Prozesse angenommen, aber vielleicht noch nicht
  # geschrieben haben; die Datenbank die geschriebenen. Ein Listen-Prozess
  # schreibt, bevor er endet, also fehlt eine ID nie in beiden zugleich.
  #
  # Neu sind die IDs, die der Stand nach der Änderung mehr hat als vorher:
  # die eines Anlegens, die neue ID eines Teilens und die Ersatz-ID eines
  # Löschens, wenn der Ersatz-Eintrag entsteht.
  defp claim_new_ids(server, state) do
    state.items
    |> Map.keys()
    |> Enum.reject(&Map.has_key?(server.state.items, &1))
    |> Enum.reduce_while(:ok, fn id, :ok ->
      case claim_new_id(server, id) do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  # Eine ID, die dieser Prozess schon eingetragen hat und die nicht im Stand
  # steht, gehört einem Eintrag, den ein Verschmelzen hat verschwinden lassen;
  # sie ist frei für ihn, auch wenn die Datenbank ihn noch führt.
  defp claim_new_id(server, id) do
    owner = self()

    case Registry.register(@item_ids, id, nil) do
      {:ok, _owner} -> check_id_unwritten(server, id)
      {:error, {:already_registered, ^owner}} -> :ok
      {:error, {:already_registered, _owner}} -> {:error, :id_taken}
    end
  end

  # Trägt die IDs ein, die der Stand nach der Änderung weniger hat als vorher,
  # also die durch Verschmelzen verschwundenen Einträge.
  defp reserve_vanished_ids(server, state) do
    for id <- Map.keys(server.state.items), not Map.has_key?(state.items, id) do
      Registry.register(@item_ids, id, nil)
    end

    :ok
  end

  defp check_id_unwritten(server, id) do
    if Store.item_id_taken?(id) do
      Registry.unregister(@item_ids, id)
      {:error, :id_taken}
    else
      :ok
    end
  rescue
    exception ->
      Registry.unregister(@item_ids, id)

      Logger.warning(
        "Prüfen der neuen ID #{id} in Liste #{server.outline_id} fehlgeschlagen: " <>
          Exception.message(exception)
      )

      {:error, :id_unverified}
  end

  defp report_cursor(server, connection, report) do
    with {:ok, revision, cursor} <- check_report(server, report),
         {:ok, later} <- history_since(server, revision),
         cursor = Enum.reduce(later, cursor, &Sync.transform_cursor(&2, &1.change, &1.base)),
         true <- cursor == nil or State.valid_cursor?(server.state, cursor) do
      server = %{server | state: State.put_cursor(server.state, connection.id, cursor)}

      broadcast_others(
        server,
        connection,
        {:cursor, %{connection: connection.id, cursor: cursor, revision: server.revision}}
      )

      server
    else
      :stale ->
        notify(server, connection, :stale)
        server

      _discarded ->
        server
    end
  end

  defp check_report(%{process: process}, %{process: process} = report) do
    case report do
      %{revision: revision, cursor: cursor} when is_integer(revision) ->
        if cursor == nil or State.well_formed_cursor?(cursor),
          do: {:ok, revision, cursor},
          else: :malformed

      _missing ->
        :malformed
    end
  end

  defp check_report(_server, _report), do: :stale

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

    accepted = %{
      revision: revision,
      id: id,
      change: change,
      sender: %{connection: connection.id, editor: connection.editor}
    }

    history =
      Enum.take_while(
        [Map.merge(accepted, %{base: server.state, at: now}) | server.history],
        &(now - &1.at < server.config.history_ms)
      )

    server =
      mark_changed(%{server | revision: revision, state: state, history: history}, now)

    broadcast(server, {:accepted, accepted})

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

  defp broadcast_others(server, sender, event) do
    for {_pid, connection} <- server.connections, connection.id != sender.id do
      notify(server, connection, event)
    end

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
