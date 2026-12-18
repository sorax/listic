defmodule Listic.Organize.Outline.SyncDependenciesTest do
  use ExUnit.Case, async: true

  # Der Sync-Kern ist reines Elixir: Er ruft weder Ash noch die Datenbank
  # noch etwas auf, das Prozesse startet oder Nachrichten schickt. Geprüft
  # werden die Aufrufe in den übersetzten Modulen.

  @forbidden_prefixes ~w(Ash Ecto Postgrex DBConnection Phoenix)
  @forbidden_modules [GenServer, Agent, Task, Process, Registry, Supervisor, DynamicSupervisor]
  @forbidden_erlang [:send, :spawn, :spawn_link, :spawn_monitor, :spawn_opt, :self, :monitor]

  test "der Sync-Kern hängt weder von Ash noch von einem Prozess noch von der Datenbank ab" do
    {:ok, modules} = :application.get_key(:listic, :modules)

    core =
      Enum.filter(
        modules,
        &(&1 == Listic.Organize.Outline.Sync or
            String.starts_with?(inspect(&1), "Listic.Organize.Outline.Sync."))
      )

    assert Listic.Organize.Outline.Sync.State in core

    for module <- core, {callee, function, _arity} <- imports(module) do
      name = inspect(callee)

      refute Enum.any?(
               @forbidden_prefixes,
               &(name == &1 or String.starts_with?(name, &1 <> "."))
             ),
             "#{inspect(module)} ruft #{name}.#{function} auf"

      refute callee in @forbidden_modules, "#{inspect(module)} ruft #{name}.#{function} auf"

      refute callee == :erlang and function in @forbidden_erlang,
             "#{inspect(module)} ruft :erlang.#{function} auf"

      refute String.starts_with?(name, "Listic.") and callee not in core,
             "#{inspect(module)} ruft #{name}.#{function} außerhalb des Sync-Kerns auf"
    end
  end

  defp imports(module) do
    {:ok, {^module, [imports: imports]}} = :beam_lib.chunks(:code.which(module), [:imports])
    imports
  end
end
