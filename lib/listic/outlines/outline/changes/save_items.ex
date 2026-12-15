defmodule Listic.Outlines.Outline.Changes.SaveItems do
  @moduledoc """
  Schreibt beim Speichern einer Liste in derselben Transaktion die geänderten
  Einträge aus dem Argument `items`.

  Jeder Eintrag muss in der Datenbank schon zu dieser Liste gehören; fehlt
  einer, scheitert das ganze Speichern.
  """
  use Ash.Resource.Change

  require Ash.Query

  alias Ash.Error.Query.NotFound
  alias Listic.Outlines.Item

  @impl true
  def change(changeset, _opts, context) do
    Ash.Changeset.after_action(changeset, fn changeset, outline ->
      changes = Ash.Changeset.get_argument(changeset, :items)

      with {:ok, items} <- fetch_items(outline, Enum.map(changes, & &1.id), context),
           :ok <- update_items(items, changes, context) do
        {:ok, outline}
      end
    end)
  end

  defp fetch_items(_outline, [], _context), do: {:ok, %{}}

  defp fetch_items(outline, ids, context) do
    Item
    |> Ash.Query.filter(outline_id == ^outline.id and id in ^ids)
    |> Ash.read(scope: context)
    |> case do
      {:ok, items} when length(items) == length(ids) ->
        {:ok, Map.new(items, &{&1.id, &1})}

      {:ok, items} ->
        missing = ids -- Enum.map(items, & &1.id)
        {:error, NotFound.exception(resource: Item, primary_key: missing)}

      {:error, error} ->
        {:error, error}
    end
  end

  defp update_items(items, changes, context) do
    Enum.reduce_while(changes, :ok, fn change, :ok ->
      items
      |> Map.fetch!(change.id)
      |> Ash.Changeset.for_update(:save, Map.delete(change, :id), scope: context)
      |> Ash.update()
      |> case do
        {:ok, _item} -> {:cont, :ok}
        {:error, error} -> {:halt, {:error, error}}
      end
    end)
  end
end
