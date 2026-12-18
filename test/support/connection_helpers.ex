defmodule Listic.ConnectionHelpers do
  @moduledoc """
  Verbindungen zum Listen-Prozess für Tests.

  Jede Verbindung läuft in einem eigenen Prozess. Sie leitet alles, was sie
  vom Listen-Prozess bekommt, als `{:stream, pid, event}` an den Test weiter
  und reicht auf Zuruf ein, meldet ihren Cursor, tritt erneut bei oder
  verlässt die Liste.

  Der Listen-Prozess schreibt über die Datenbankverbindung des Tests. Am
  Testende wird er beendet, nachdem die Verbindungen beendet sind und bevor
  die Datenbankverbindung des Tests endet; so schreibt er alles, was noch
  ungeschrieben ist, solange er sie noch nutzen darf.
  """
  import ExUnit.Assertions
  import ExUnit.Callbacks

  alias Ecto.Adapters.SQL.Sandbox
  alias Listic.Organize.Outline.Server

  @doc """
  Startet eine Verbindung, die der Liste beitritt, und erlaubt dem
  Listen-Prozess die Datenbankverbindung des Tests. `since` nennt wahlweise
  Prozess-Kennung und letzte bekannte Revision (`Server.join/3`).
  """
  def connect(outline_id, editor, since \\ []) do
    test = self()

    pid =
      start_supervised!(
        Supervisor.child_spec(
          {Task, fn -> run_connection(test, outline_id, editor, since) end},
          id: make_ref()
        )
      )

    assert_receive {:joined, ^pid, joined}, 2_000
    allow_database(joined.server)
    %{pid: pid, joined: joined}
  end

  @doc """
  Erlaubt einem Listen-Prozess die Datenbankverbindung des Tests und beendet
  ihn geordnet am Testende.

  `on_exit/2`-Rückrufe laufen erst, wenn die Verbindungen des Tests beendet
  sind, und in umgekehrter Reihenfolge ihres Anlegens; dieser also vor dem
  Ende der Datenbankverbindung aus `Listic.DataCase`.
  """
  def allow_database(server) do
    Sandbox.allow(Listic.Repo, self(), server)

    on_exit(fn ->
      try do
        GenServer.stop(server)
      catch
        :exit, _ended -> :ok
      end
    end)
  end

  defp run_connection(test, outline_id, editor, since) do
    # Beim Beitreten lädt die Verbindung den Stand über die
    # Datenbankverbindung des Tests.
    Process.put(:"$callers", [test])
    {:ok, joined} = Server.join(outline_id, editor, since)
    send(test, {:joined, self(), joined})
    relay(test, joined.server)
  end

  defp relay(test, server) do
    receive do
      {:submit, submission} ->
        Server.submit(server, submission)
        relay(test, server)

      {:cursor, report} ->
        Server.report_cursor(server, report)
        relay(test, server)

      {:join, outline_id, editor} ->
        {:ok, joined} = Server.join(outline_id, editor)
        send(test, {:joined, self(), joined})
        relay(test, server)

      :leave ->
        Server.leave(server)
        relay(test, server)

      {Server, _outline_id, event} ->
        send(test, {:stream, self(), event})
        relay(test, server)
    end
  end

  @doc "Beendet den Prozess einer Verbindung, ohne dass sie die Liste verlässt."
  def stop_connection(%{pid: pid}) do
    ref = Process.monitor(pid)
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^ref, :process, ^pid, :killed}
  end

  @doc "Das nächste Ereignis im Strom der Verbindung."
  def next_event(%{pid: pid}) do
    assert_receive {:stream, ^pid, event}
    event
  end

  @doc "Lässt die Verbindung eine Änderung auf `revision` einreichen."
  def submit(connection, id, revision, change) do
    send(
      connection.pid,
      {:submit, %{id: id, process: connection.joined.process, revision: revision, change: change}}
    )
  end

  @doc """
  Lässt die Verbindung ihren Cursor melden, gemessen auf `revision`; `nil`
  meldet einen leeren Cursor.
  """
  def report_cursor(connection, revision, cursor) do
    send(
      connection.pid,
      {:cursor, %{process: connection.joined.process, revision: revision, cursor: cursor}}
    )
  end

  @doc "Eine Text-Änderung mit einem Paar."
  def text(target, delta),
    do: %{"type" => "text", "edits" => [%{"target" => target, "delta" => delta}]}

  @doc "Ein Anlegen: neuer Eintrag `item` unter `parent` hinter `predecessor`."
  def create(item, parent, predecessor),
    do: %{"type" => "create", "item" => item, "parent" => parent, "after" => predecessor}

  @doc "Ein Verschieben: Eintrag `item` samt allem darunter unter `parent` hinter `predecessor`."
  def move(item, parent, predecessor),
    do: %{"type" => "move", "item" => item, "parent" => parent, "after" => predecessor}

  @doc "Ein Abhaken: setzt abgehakt am Eintrag `item` auf `value`."
  def check_item(item, value), do: %{"type" => "check", "item" => item, "value" => value}

  @doc "Ein Löschen: markiert den Eintrag `item`, mit frischer Ersatz-ID, wenn keine genannt ist."
  def delete_item(item, replacement \\ Ecto.UUID.generate()),
    do: %{"type" => "delete", "item" => item, "replacement" => replacement}

  @doc "Ein Wiederherstellen: nimmt die Markierung des Eintrags `item` zurück."
  def restore_item(item), do: %{"type" => "restore", "item" => item}

  @doc """
  Ein Teilen: der Text des Eintrags `item` ab `position` wird zum neuen
  Eintrag `new_item`.
  """
  def split_item(item, position, new_item),
    do: %{"type" => "split", "item" => item, "position" => position, "new_item" => new_item}

  @doc """
  Ein Verschmelzen: der Text des Eintrags `item` kommt hinter den des Ziels
  `target`, dessen Text vorher `position` lang ist.
  """
  def merge_item(item, target, position),
    do: %{"type" => "merge", "item" => item, "target" => target, "position" => position}

  @doc "Eine Text-Änderung, die an `at` Text einfügt."
  def insert(target, 0, text), do: text(target, [%{"insert" => text}])
  def insert(target, at, text), do: text(target, [%{"retain" => at}, %{"insert" => text}])
end
