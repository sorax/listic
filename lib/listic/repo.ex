defmodule Listic.Repo do
  use Ecto.Repo,
    otp_app: :listic,
    adapter: Ecto.Adapters.Postgres
end
