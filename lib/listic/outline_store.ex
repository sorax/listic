defmodule Listic.OutlineStore do
  @moduledoc """
  Lädt den Stand einer Liste aus der Datenbank und schreibt ihn zurück.

  Die Brücke zwischen dem Stand des Sync-Kerns (`Listic.Sync.State`) und den
  Ash-Ressourcen in `Listic.Outlines`. Der Listen-Prozess lädt beim Start
  über `load/1` und schreibt über `save/4`.

  Geschrieben wird je Eintrag, was `item_record/3` von ihm festhält: Text,
  abgehakt, Elternteil und Platz unter den Geschwistern. Änderungen an anderen Angaben
  eines Eintrags ergänzen dort ihr Feld.
  """

  require Ash.Query

  alias Listic.Outlines
  alias Listic.Outlines.Item
  alias Listic.Sync.State

  @doc """
  Lädt den Stand einer Liste samt gelöschter Einträge.

  Eine unbekannte oder ungültige Listen-ID ergibt `{:error, :not_found}`;
  andere Fehler werden ausgelöst.
  """
  @spec load(String.t()) :: {:ok, State.t()} | {:error, :not_found}
  def load(outline_id) do
    case Outlines.get_outline(outline_id, load: [:items]) do
      {:ok, outline} -> {:ok, to_state(outline)}
      {:error, %Ash.Error.Invalid{}} -> {:error, :not_found}
      {:error, error} -> raise error
    end
  end

  defp to_state(outline) do
    items =
      outline.items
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

    State.new(outline.title, items)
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
      for id <- tree_order(state, nil),
          not Map.has_key?(written.items, id),
          do: Map.put(item_record(state, new_positions, id), :id, id)

    items =
      for {id, _item} <- state.items,
          Map.has_key?(written.items, id),
          (record = item_record(state, new_positions, id)) !=
            item_record(written, old_positions, id),
          do: Map.put(record, :id, id)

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
      position: Map.fetch!(positions, id)
    }
  end
end
