defmodule Listic.OutlineStore do
  @moduledoc """
  Lädt den Stand einer Liste aus der Datenbank und schreibt ihn zurück.

  Die Brücke zwischen dem Stand des Sync-Kerns (`Listic.Sync.State`) und den
  Ash-Ressourcen in `Listic.Outlines`. Der Listen-Prozess lädt beim Start
  über `load/1` und schreibt über `save/4`.

  Geschrieben wird je Eintrag, was `item_record/3` von ihm festhält: Text,
  abgehakt, Elternteil, Platz unter den Geschwistern und ob er selbst
  gelöscht wurde. Änderungen an anderen Angaben eines Eintrags ergänzen dort
  ihr Feld.

  Die Datenbank hält statt „gelöscht“ den Löschzeitpunkt. Wird ein Eintrag
  gelöscht, schreibt der Listen-Prozess den Zeitpunkt der letzten Änderung
  als Löschzeitpunkt; wird er wiederhergestellt, nimmt er ihn zurück. Ein
  Eintrag, der gelöscht bleibt, behält seinen Löschzeitpunkt. Beim Laden
  entfernt `load/1` endgültig alle Einträge, die vor mehr als 30 Tagen
  gelöscht wurden, samt allem darunter.
  """

  require Ash.Query

  alias Listic.Outlines
  alias Listic.Outlines.Item
  alias Listic.Sync.State

  # Wie lange ein gelöschter Eintrag wiederherstellbar bleibt.
  @retention_days 30

  @doc """
  Lädt den Stand einer Liste samt gelöschter Einträge.

  Vorher entfernt es endgültig alle Einträge der Liste, deren Löschzeitpunkt
  mehr als 30 Tage zurückliegt, samt allem darunter.

  Eine unbekannte oder ungültige Listen-ID ergibt `{:error, :not_found}`;
  andere Fehler werden ausgelöst.
  """
  @spec load(String.t()) :: {:ok, State.t()} | {:error, :not_found}
  def load(outline_id) do
    case Outlines.get_outline(outline_id, load: [:items]) do
      {:ok, outline} -> {:ok, to_state(outline.title, purge_expired(outline.items))}
      {:error, %Ash.Error.Invalid{}} -> {:error, :not_found}
      {:error, error} -> raise error
    end
  end

  # Entfernt die abgelaufenen Einträge samt allem darunter in einem einzigen
  # DELETE, damit kein Unter-Eintrag zwischendurch an einem fehlenden
  # Elternteil hängt. Gibt die übrigen Einträge zurück.
  defp purge_expired(items) do
    cutoff = DateTime.add(DateTime.utc_now(), -@retention_days, :day)

    expired =
      for item <- items,
          item.deleted_at != nil and DateTime.before?(item.deleted_at, cutoff),
          into: MapSet.new(),
          do: item.id

    removed = with_descendants(items, expired)

    if MapSet.size(removed) > 0 do
      ids = MapSet.to_list(removed)

      Item
      |> Ash.Query.filter(id in ^ids)
      |> Ash.bulk_destroy!(:purge, %{}, strategy: :atomic)
    end

    Enum.reject(items, &MapSet.member?(removed, &1.id))
  end

  defp with_descendants(items, ids) do
    children = Enum.group_by(items, & &1.parent_id, & &1.id)
    collect(MapSet.to_list(ids), children, ids)
  end

  defp collect([], _children, found), do: found

  defp collect([id | rest], children, found) do
    below = Map.get(children, id, [])
    collect(below ++ rest, children, MapSet.union(found, MapSet.new(below)))
  end

  defp to_state(title, items) do
    items =
      items
      |> Enum.sort_by(& &1.position)
      |> Enum.map(
        &%{
          id: &1.id,
          parent: &1.parent_id,
          text: &1.text,
          checked: &1.checked,
          deleted: &1.deleted_at != nil
        }
      )

    State.new(title, items)
  end

  @doc """
  Prüft, ob ein Eintrag mit dieser ID in irgendeiner Liste geschrieben ist,
  auch als gelöschter. Die ID eines Eintrags ist über alle Listen eindeutig.

  Fehler beim Lesen werden ausgelöst.
  """
  @spec item_id_taken?(String.t()) :: boolean()
  def item_id_taken?(id) do
    Item
    |> Ash.Query.filter(id == ^id)
    |> Ash.exists?()
  end

  @doc """
  Schreibt in einer Transaktion den Titel aus `state`, den Zeitpunkt der
  letzten Änderung, jeden Eintrag, der in `written`, dem zuletzt
  geschriebenen oder geladenen Stand, fehlt, und jeden, der sich gegenüber
  `written` geändert hat.

  Gibt den Fehler zurück, wenn das Schreiben scheitert; dann ist nichts
  geschrieben.
  """
  @spec save(String.t(), State.t(), State.t(), DateTime.t()) :: :ok | {:error, term()}
  def save(outline_id, %State{} = written, %State{} = state, %DateTime{} = changed_at) do
    # Ein Elternteil steht vor seinen Unter-Einträgen, damit es beim Schreiben
    # schon da ist.
    new_positions = positions(state)
    old_positions = positions(written)

    new_items =
      for id <- tree_order(state, nil), not Map.has_key?(written.items, id) do
        record = item_record(state, new_positions, id)
        record |> to_row(deleted_at(record, changed_at)) |> Map.put(:id, id)
      end

    items =
      for {id, _item} <- state.items,
          Map.has_key?(written.items, id),
          (record = item_record(state, new_positions, id)) !=
            (old = item_record(written, old_positions, id)) do
        row =
          if record.deleted == old.deleted,
            do: to_row(record),
            else: to_row(record, deleted_at(record, changed_at))

        Map.put(row, :id, id)
      end

    with {:ok, outline} <- Outlines.get_outline(outline_id),
         {:ok, _outline} <-
           Outlines.save_outline(outline, %{
             title: state.title,
             changed_at: changed_at,
             new_items: new_items,
             items: items
           }) do
      :ok
    end
  end

  defp tree_order(state, parent) do
    state.children
    |> Map.get(parent, [])
    |> Enum.flat_map(&[&1 | tree_order(state, &1)])
  end

  # Der Platz jedes Eintrags unter seinen Geschwistern, gelöschte mitgezählt.
  defp positions(state) do
    for {_parent, ids} <- state.children,
        {id, position} <- Enum.with_index(ids),
        into: %{},
        do: {id, position}
  end

  # Was die Datenbank von einem Eintrag festhält.
  defp item_record(state, positions, id) do
    item = Map.fetch!(state.items, id)

    %{
      text: item.text,
      checked: item.checked,
      parent_id: item.parent,
      position: Map.fetch!(positions, id),
      deleted: item.deleted
    }
  end

  # Die Zeile, die geschrieben wird: ohne Löschzeitpunkt, wenn er bleibt, wie
  # er ist, sonst mit dem neuen, `nil` für keinen.
  defp to_row(record), do: Map.delete(record, :deleted)
  defp to_row(record, deleted_at), do: record |> to_row() |> Map.put(:deleted_at, deleted_at)

  defp deleted_at(%{deleted: true}, changed_at), do: changed_at
  defp deleted_at(%{deleted: false}, _changed_at), do: nil
end
