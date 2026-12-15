defmodule Listic.OutlineStore do
  @moduledoc """
  Lädt den Stand einer Liste aus der Datenbank und schreibt ihn zurück.

  Die Brücke zwischen dem Stand des Sync-Kerns (`Listic.Sync.State`) und den
  Ash-Ressourcen in `Listic.Outlines`. Der Listen-Prozess lädt beim Start
  über `load/1` und schreibt über `save/4`.

  Geschrieben wird je Eintrag, was `item_record/2` von ihm festhält. Bisher
  ist das der Text; Änderungen an anderen Angaben eines Eintrags ergänzen
  dort ihr Feld.
  """

  alias Listic.Outlines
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
  Schreibt in einer Transaktion den Titel aus `state`, den Zeitpunkt der
  letzten Änderung und jeden Eintrag, der sich gegenüber `written`, dem
  zuletzt geschriebenen oder geladenen Stand, geändert hat.

  Gibt den Fehler zurück, wenn das Schreiben scheitert; dann ist nichts
  geschrieben.
  """
  @spec save(String.t(), State.t(), State.t(), DateTime.t()) :: :ok | {:error, term()}
  def save(outline_id, %State{} = written, %State{} = state, %DateTime{} = changed_at) do
    items =
      for {id, _item} <- state.items,
          Map.has_key?(written.items, id),
          (record = item_record(state, id)) != item_record(written, id),
          do: Map.put(record, :id, id)

    with {:ok, outline} <- Outlines.get_outline(outline_id),
         {:ok, _outline} <-
           Outlines.save_outline(outline, %{
             title: state.title,
             changed_at: changed_at,
             items: items
           }) do
      :ok
    end
  end

  # Was die Datenbank von einem Eintrag festhält.
  defp item_record(state, id) do
    item = Map.fetch!(state.items, id)
    %{text: item.text}
  end
end
