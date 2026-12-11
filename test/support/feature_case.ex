defmodule ListicWeb.FeatureCase do
  @moduledoc false

  use ExUnit.CaseTemplate

  alias Ecto.Adapters.SQL.Sandbox

  using do
    quote do
      use ListicWeb, :verified_routes

      import ListicWeb.FeatureCase

      import PhoenixTest
    end
  end

  setup tags do
    pid = Sandbox.start_owner!(Listic.Repo, shared: not tags[:async])
    on_exit(fn -> Sandbox.stop_owner(pid) end)

    {:ok, conn: Phoenix.ConnTest.build_conn()}
  end
end
