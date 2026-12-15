defmodule Listic.Outlines.Outline.Changes.CreateFirstItem do
  @moduledoc """
  Legt nach dem Anlegen einer Liste in derselben Transaktion ihren ersten, leeren Eintrag an.
  """
  use Ash.Resource.Change

  alias Listic.Outlines.Item

  @impl true
  def change(changeset, _opts, context) do
    Ash.Changeset.after_action(changeset, fn _changeset, outline ->
      Item
      |> Ash.Changeset.for_create(:create, %{outline_id: outline.id, position: 0}, scope: context)
      |> Ash.create()
      |> case do
        {:ok, _item} -> {:ok, outline}
        {:error, error} -> {:error, error}
      end
    end)
  end
end
