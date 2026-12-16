defmodule Listic.Application do
  # See https://elixir.hexdocs.pm/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    children = [
      ListicWeb.Telemetry,
      Listic.Repo,
      {DNSCluster, query: Application.get_env(:listic, :dns_cluster_query) || :ignore},
      {Phoenix.PubSub, name: Listic.PubSub},
      {Registry, keys: :unique, name: Listic.OutlineRegistry},
      {Registry, keys: :unique, name: Listic.ItemIdRegistry},
      {DynamicSupervisor, name: Listic.OutlineSupervisor, strategy: :one_for_one},
      # Start to serve requests, typically the last entry
      ListicWeb.Endpoint
    ]

    # See https://elixir.hexdocs.pm/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Listic.Supervisor]
    Supervisor.start_link(children, opts)
  end

  # Tell Phoenix to update the endpoint configuration
  # whenever the application is updated.
  @impl true
  def config_change(changed, _new, removed) do
    ListicWeb.Endpoint.config_change(changed, removed)
    :ok
  end
end
