defmodule Listic.Outlines.Outline.Changes.SaveItems do
  @moduledoc """
  Schreibt beim Speichern einer Liste in derselben Transaktion erst die neuen
  Einträge aus dem Argument `new_items`, dann die geänderten aus `items`, und
  entfernt zuletzt die durch Verschmelzen verschwundenen aus `removed_items`.
  Neue Einträge stehen vor den geänderten, weil ein geänderter Eintrag unter
  einen neuen gerückt sein kann; entfernt wird zuletzt, weil die gelöschten
  Unter-Einträge eines verschwundenen Eintrags erst unter das Ziel rücken.

  Jeder geänderte Eintrag muss in der Datenbank schon zu dieser Liste
  gehören; fehlt einer, scheitert das ganze Speichern. Entfernt werden nur
  Einträge dieser Liste.
  """
  use Ash.Resource.Change

  require Ash.Query

  alias Ash.Error.Query.NotFound
  alias Listic.Outlines.Item

  @impl true
  def change(changeset, _opts, context) do
    Ash.Changeset.after_action(changeset, fn changeset, outline ->
      new_items = Ash.Changeset.get_argument(changeset, :new_items)
      changes = Ash.Changeset.get_argument(changeset, :items)
      removed = Ash.Changeset.get_argument(changeset, :removed_items)

      with :ok <- insert_items(outline, new_items, context),
           {:ok, items} <- fetch_items(outline, Enum.map(changes, & &1.id), context),
           :ok <- update_items(items, changes, context),
           :ok <- remove_items(outline, removed, context) do
        {:ok, outline}
      end
    end)
  end

  defp remove_items(_outline, [], _context), do: :ok

  defp remove_items(outline, ids, context) do
    Item
    |> Ash.Query.filter(outline_id == ^outline.id and id in ^ids)
    |> Ash.bulk_destroy(:remove, %{}, strategy: :atomic, return_errors?: true, scope: context)
    |> case do
      %Ash.BulkResult{status: :success} -> :ok
      %Ash.BulkResult{errors: errors} -> {:error, errors}
    end
  end

  defp insert_items(outline, new_items, context) do
    Enum.reduce_while(new_items, :ok, fn item, :ok ->
      Item
      |> Ash.Changeset.for_create(:insert, Map.put(item, :outline_id, outline.id), scope: context)
      |> Ash.create()
      |> case do
        {:ok, _item} -> {:cont, :ok}
        {:error, error} -> {:halt, {:error, error}}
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
