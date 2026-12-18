defmodule Listic.Organize.Outline.Supervisor do
  @moduledoc """
  Hält die Listen-Prozesse und ihre beiden Adressbücher zusammen.

  - `Listic.Organize.Outline.Registry` findet den Listen-Prozess zu einer Listen-ID.
  - `Listic.Organize.Outline.ItemIdRegistry` hält die Eintrags-IDs, die Listen-Prozesse
    angenommen haben.
  - `Listic.Organize.Outline.ServerSupervisor` ist der Elternprozess aller Listen-Prozesse.

  Die Listen-Prozesse sind nur über die Adressbücher richtig: Ein neu
  gestartetes, leeres Adressbuch kennt die laufenden Listen-Prozesse und
  ihre IDs nicht mehr. Deshalb enden mit einem Adressbuch alle
  Listen-Prozesse, die bei ihm angemeldet sind; jeder schreibt dabei seinen
  Stand, und das nächste Beitreten startet einen neuen aus der Datenbank.
  Stürzt nur ein Teil einer Registry ab, sorgt dafür ihr Link zu jedem
  angemeldeten Prozess (`Listic.Organize.Outline.Server`); endet eine Registry ganz,
  startet dieser Supervisor alles nach ihr neu (`:rest_for_one`).
  """
  use Supervisor

  @doc false
  def start_link(options) do
    Supervisor.start_link(__MODULE__, options, name: __MODULE__)
  end

  @impl Supervisor
  def init(_options) do
    children = [
      {Registry, keys: :unique, name: Listic.Organize.Outline.Registry},
      {Registry, keys: :unique, name: Listic.Organize.Outline.ItemIdRegistry},
      {DynamicSupervisor, name: Listic.Organize.Outline.ServerSupervisor, strategy: :one_for_one}
    ]

    Supervisor.init(children, strategy: :rest_for_one)
  end
end
