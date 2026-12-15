defmodule Listic.ConnectionHelpers do
  @moduledoc """
  Verbindungen zum Listen-Prozess für Tests.

  Jede Verbindung läuft in einem eigenen Prozess. Sie leitet alles, was sie
  vom Listen-Prozess bekommt, als `{:stream, pid, event}` an den Test weiter
  und reicht auf Zuruf ein, tritt erneut bei oder verlässt die Liste.
  """
  import ExUnit.Assertions
  import ExUnit.Callbacks

  alias Listic.OutlineServer

  @doc "Startet eine Verbindung, die der Liste beitritt."
  def connect(outline_id, editor) do
    test = self()

    pid =
      start_supervised!(
        Supervisor.child_spec(
          {Task, fn -> run_connection(test, outline_id, editor) end},
          id: make_ref()
        )
      )

    assert_receive {:joined, ^pid, joined}
    %{pid: pid, joined: joined}
  end

  defp run_connection(test, outline_id, editor) do
    # Der Listen-Prozess nutzt die Datenbankverbindung des Tests, wenn diese
    # Verbindung ihn startet.
    Process.put(:"$callers", [test])
    {:ok, joined} = OutlineServer.join(outline_id, editor)
    send(test, {:joined, self(), joined})
    relay(test, joined.server)
  end

  defp relay(test, server) do
    receive do
      {:submit, submission} ->
        OutlineServer.submit(server, submission)
        relay(test, server)

      {:join, outline_id, editor} ->
        {:ok, joined} = OutlineServer.join(outline_id, editor)
        send(test, {:joined, self(), joined})
        relay(test, server)

      :leave ->
        OutlineServer.leave(server)
        relay(test, server)

      {OutlineServer, _outline_id, event} ->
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

  @doc "Eine Text-Änderung mit einem Paar."
  def text(target, delta),
    do: %{"type" => "text", "edits" => [%{"target" => target, "delta" => delta}]}

  @doc "Eine Text-Änderung, die an `at` Text einfügt."
  def insert(target, 0, text), do: text(target, [%{"insert" => text}])
  def insert(target, at, text), do: text(target, [%{"retain" => at}, %{"insert" => text}])
end
