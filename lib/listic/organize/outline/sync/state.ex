defmodule Listic.Organize.Outline.Sync.State do
  @moduledoc """
  Der Stand einer Liste im Sync-Kern: Titel, Einträge samt der Angabe
  „gelöscht“ und die Cursor der Verbindungen.

  Reines Elixir ohne Ash, Prozess oder Datenbank.

  ## Datenform

  Nach außen, etwa in der Fallsammlung und später zum Browser, hat der Stand
  diese JSON-Form (`to_wire/1`, `from_wire/1`):

      {
        "title": "Einkauf",
        "items": [
          {"id": "a", "text": "Milch", "checked": false, "deleted": false,
           "children": [...]}
        ],
        "cursors": {"<Verbindungs-ID>": {"target": "a", "anchor": 0, "head": 5}}
      }

  Die Einträge stehen als Baum in der Reihenfolge der Geschwister. `deleted`
  sagt, ob der Eintrag selbst gelöscht wurde; als gelöscht gilt er auch, wenn
  ein Eintrag über ihm gelöscht wurde (`deleted?/2`). `from_wire/1` setzt für
  fehlende Felder `checked`, `deleted`, `children` und `cursors` die leeren
  Werte ein.

  Ein Cursor ist eine Auswahl im Titel (`"target": "title"`) oder in einem
  Eintrag: `anchor` ist ihr Anfang, `head` ihr Ende, beides Positionen in
  UTF-16-Einheiten. Eine Verbindung ohne Cursor fehlt in `cursors`.
  """

  alias Listic.Organize.Outline.Sync.Text

  @enforce_keys [:title]
  defstruct title: "", items: %{}, children: %{nil => []}, cursors: %{}

  @typedoc "ID eines Eintrags."
  @type item_id :: String.t()

  @typedoc "Ziel einer Text-Änderung oder eines Cursors: der Titel oder ein Eintrag."
  @type target :: :title | item_id()

  @type item :: %{
          id: item_id(),
          text: String.t(),
          checked: boolean(),
          parent: item_id() | nil,
          deleted: boolean()
        }

  @type cursor :: %{target: target(), anchor: non_neg_integer(), head: non_neg_integer()}

  @type t :: %__MODULE__{
          title: String.t(),
          items: %{item_id() => item()},
          children: %{(item_id() | nil) => [item_id()]},
          cursors: %{String.t() => cursor()}
        }

  @doc """
  Baut einen Stand aus Titel und Einträgen.

  Die Einträge kommen als flache Liste mit `id`, `parent`, `text`, `checked`
  und `deleted`; Geschwister stehen in ihrer Reihenfolge.
  """
  @spec new(String.t(), [item()]) :: t()
  def new(title, items) do
    items = Enum.map(items, &Map.take(&1, [:id, :text, :checked, :parent, :deleted]))

    %__MODULE__{
      title: title,
      items: Map.new(items, &{&1.id, &1}),
      children: Map.merge(%{nil => []}, Enum.group_by(items, & &1.parent, & &1.id))
    }
  end

  @doc "Liest einen Stand aus seiner JSON-Form."
  @spec from_wire(map()) :: t()
  def from_wire(%{"title" => title} = wire) do
    items = flatten(Map.get(wire, "items", []), nil)

    cursors =
      Map.new(Map.get(wire, "cursors", %{}), fn {connection, cursor} ->
        {connection,
         %{
           target: target_from_wire(cursor["target"]),
           anchor: cursor["anchor"],
           head: cursor["head"]
         }}
      end)

    %{new(title, items) | cursors: cursors}
  end

  defp flatten(items, parent) do
    Enum.flat_map(items, fn item ->
      own = %{
        id: item["id"],
        text: Map.get(item, "text", ""),
        checked: Map.get(item, "checked", false),
        deleted: Map.get(item, "deleted", false),
        parent: parent
      }

      [own | flatten(Map.get(item, "children", []), item["id"])]
    end)
  end

  @doc "Schreibt einen Stand in seine JSON-Form."
  @spec to_wire(t()) :: map()
  def to_wire(%__MODULE__{} = state) do
    %{
      "title" => state.title,
      "items" => tree_to_wire(state, nil),
      "cursors" =>
        Map.new(state.cursors, fn {connection, cursor} ->
          {connection,
           %{
             "target" => target_to_wire(cursor.target),
             "anchor" => cursor.anchor,
             "head" => cursor.head
           }}
        end)
    }
  end

  defp tree_to_wire(state, parent) do
    state.children
    |> Map.get(parent, [])
    |> Enum.map(fn id ->
      item = Map.fetch!(state.items, id)

      %{
        "id" => id,
        "text" => item.text,
        "checked" => item.checked,
        "deleted" => item.deleted,
        "children" => tree_to_wire(state, id)
      }
    end)
  end

  @doc "Liest ein Ziel aus der JSON-Form: `\"title\"` ist der Titel, alles andere eine Eintrags-ID."
  @spec target_from_wire(String.t()) :: target()
  def target_from_wire("title"), do: :title
  def target_from_wire(id), do: id

  @doc "Schreibt ein Ziel in die JSON-Form."
  @spec target_to_wire(target()) :: String.t()
  def target_to_wire(:title), do: "title"
  def target_to_wire(id), do: id

  @doc "Der Text des Ziels, oder `:error`, wenn es kein solches Ziel gibt."
  @spec fetch_text(t(), target()) :: {:ok, String.t()} | :error
  def fetch_text(state, :title), do: {:ok, state.title}

  def fetch_text(state, id) do
    case Map.fetch(state.items, id) do
      {:ok, item} -> {:ok, item.text}
      :error -> :error
    end
  end

  @doc "Setzt den Text des Ziels, das es geben muss."
  @spec put_text(t(), target(), String.t()) :: t()
  def put_text(state, :title, text), do: %{state | title: text}

  def put_text(state, id, text) do
    %{state | items: Map.update!(state.items, id, &%{&1 | text: text})}
  end

  @doc "Setzt abgehakt am Eintrag `id`, den es geben muss, auf `value`."
  @spec put_checked(t(), item_id(), boolean()) :: t()
  def put_checked(state, id, value) do
    %{state | items: Map.update!(state.items, id, &%{&1 | checked: value})}
  end

  @doc "Setzt die Angabe, ob der Eintrag `id`, den es geben muss, selbst gelöscht wurde."
  @spec put_deleted(t(), item_id(), boolean()) :: t()
  def put_deleted(state, id, value) do
    %{state | items: Map.update!(state.items, id, &%{&1 | deleted: value})}
  end

  @doc "Ob die Liste mindestens einen sichtbaren, also nicht gelöschten Eintrag hat."
  @spec any_visible?(t()) :: boolean()
  def any_visible?(state), do: Enum.any?(state.children[nil], &(not state.items[&1].deleted))

  @doc """
  Fügt einen leeren Eintrag `id` unter `parent` ein (`nil` für die oberste
  Ebene): direkt hinter `predecessor`, ohne Vorgänger (`nil`) als ersten.
  Der Vorgänger muss ein Unter-Eintrag von `parent` sein.
  """
  @spec insert_item(t(), item_id(), item_id() | nil, item_id() | nil) :: t()
  def insert_item(state, id, parent, predecessor) do
    item = %{id: id, text: "", checked: false, parent: parent, deleted: false}
    siblings = Map.get(state.children, parent, [])

    index =
      if predecessor == nil,
        do: 0,
        else: Enum.find_index(siblings, &(&1 == predecessor)) + 1

    %{
      state
      | items: Map.put(state.items, id, item),
        children: Map.put(state.children, parent, List.insert_at(siblings, index, id))
    }
  end

  @doc """
  Ob der Eintrag `id`, den es geben muss, sichtbare Unter-Einträge hat, also
  solche, die nicht selbst gelöscht wurden.
  """
  @spec visible_children?(t(), item_id()) :: boolean()
  def visible_children?(state, id),
    do: state.children |> Map.get(id, []) |> Enum.any?(&(not state.items[&1].deleted))

  @doc """
  Versetzt den Eintrag `id` samt allem darunter unter `parent` (`nil` für die
  oberste Ebene): direkt hinter `predecessor`, ohne Vorgänger (`nil`) als
  ersten. Der Vorgänger muss ein Unter-Eintrag von `parent` sein; ist er der
  Eintrag selbst, bleibt dieser an seinem Platz.
  """
  @spec move_item(t(), item_id(), item_id() | nil, item_id() | nil) :: t()
  def move_item(state, id, _parent, id), do: state

  def move_item(state, id, parent, predecessor) do
    old_parent = Map.fetch!(state.items, id).parent
    children = Map.update!(state.children, old_parent, &List.delete(&1, id))
    siblings = Map.get(children, parent, [])

    index =
      if predecessor == nil,
        do: 0,
        else: Enum.find_index(siblings, &(&1 == predecessor)) + 1

    %{
      state
      | items: Map.update!(state.items, id, &%{&1 | parent: parent}),
        children: Map.put(children, parent, List.insert_at(siblings, index, id))
    }
  end

  @doc """
  Verschmilzt den Eintrag `id` mit dem Eintrag `target`; beide muss es
  geben. Der Text von `id` kommt hinter den von `target`, die Unter-Einträge
  von `id` hängen in ihrer Reihenfolge als letzte unter `target`, und `id`
  verschwindet aus dem Stand. Cursor bleiben, wie sie sind.
  """
  @spec merge_item(t(), item_id(), item_id()) :: t()
  def merge_item(state, id, target) do
    %{parent: parent, text: text} = Map.fetch!(state.items, id)
    {moved, children} = Map.pop(state.children, id, [])

    items =
      Enum.reduce(moved, Map.delete(state.items, id), fn child, items ->
        Map.update!(items, child, &%{&1 | parent: target})
      end)

    children =
      children
      |> Map.update!(parent, &List.delete(&1, id))
      |> then(fn children ->
        if moved == [], do: children, else: Map.update(children, target, moved, &(&1 ++ moved))
      end)

    put_text(
      %{state | items: items, children: children},
      target,
      state.items[target].text <> text
    )
  end

  @doc """
  Der sichtbare Eintrag direkt über dem Eintrag `id`, den es geben muss, in
  der Reihenfolge der Anzeige: der letzte sichtbare Eintrag im Zweig des
  sichtbaren Geschwisters davor, ohne solches das Elternteil; auf oberster
  Ebene ohne sichtbares Geschwister davor `nil`.
  """
  @spec item_above(t(), item_id()) :: item_id() | nil
  def item_above(state, id) do
    parent = Map.fetch!(state.items, id).parent

    previous =
      state.children
      |> Map.get(parent, [])
      |> Enum.take_while(&(&1 != id))
      |> Enum.reverse()
      |> Enum.find(&(not state.items[&1].deleted))

    if previous, do: last_in_branch(state, previous), else: parent
  end

  defp last_in_branch(state, id) do
    last =
      state.children
      |> Map.get(id, [])
      |> Enum.reverse()
      |> Enum.find(&(not state.items[&1].deleted))

    if last, do: last_in_branch(state, last), else: id
  end

  @doc """
  Der Eintrag `id` und alle Einträge über ihm, vom Eintrag aufwärts; für
  `nil`, die oberste Ebene, keiner. Der Eintrag muss existieren.
  """
  @spec self_and_ancestors(t(), item_id() | nil) :: [item_id()]
  def self_and_ancestors(_state, nil), do: []

  def self_and_ancestors(state, id),
    do: [id | self_and_ancestors(state, Map.fetch!(state.items, id).parent)]

  @doc """
  Ob ein Eintrag als gelöscht gilt: Er selbst oder einer der Einträge über
  ihm wurde gelöscht. Der Eintrag muss existieren; `nil`, die oberste Ebene,
  gilt nie als gelöscht.
  """
  @spec deleted?(t(), item_id() | nil) :: boolean()
  def deleted?(_state, nil), do: false

  def deleted?(state, id) do
    item = Map.fetch!(state.items, id)
    item.deleted or deleted?(state, item.parent)
  end

  @doc """
  Ob ein Cursor richtig aufgebaut ist: ein Ziel (`:title` oder eine
  Eintrags-ID) mit Anfang und Ende als nicht negative ganze Zahlen, ohne
  weitere Schlüssel. Ob er auf einen gültigen Platz zeigt, prüft
  `valid_cursor?/2`.
  """
  @spec well_formed_cursor?(term()) :: boolean()
  def well_formed_cursor?(%{target: target, anchor: anchor, head: head} = cursor)
      when map_size(cursor) == 3 and (target == :title or is_binary(target)) and
             is_integer(anchor) and anchor >= 0 and is_integer(head) and head >= 0,
      do: true

  def well_formed_cursor?(_cursor), do: false

  @doc """
  Ob ein richtig aufgebauter Cursor auf einen gültigen Platz zeigt: Sein Ziel
  ist der Titel oder ein Eintrag, der nicht als gelöscht gilt, und Anfang
  und Ende liegen im Text, ohne ein Zeichen aus zwei UTF-16-Einheiten zu
  durchschneiden.
  """
  @spec valid_cursor?(t(), cursor()) :: boolean()
  def valid_cursor?(state, %{target: target, anchor: anchor, head: head}) do
    with true <-
           target == :title or (Map.has_key?(state.items, target) and not deleted?(state, target)),
         {:ok, text} <- fetch_text(state, target) do
      Text.boundary?(text, anchor) and Text.boundary?(text, head)
    end
  end

  @doc "Setzt den Cursor einer Verbindung; `nil` entfernt ihn."
  @spec put_cursor(t(), String.t(), cursor() | nil) :: t()
  def put_cursor(state, connection, nil), do: drop_cursor(state, connection)

  def put_cursor(state, connection, cursor) do
    %{state | cursors: Map.put(state.cursors, connection, cursor)}
  end

  @doc "Entfernt den Cursor einer Verbindung."
  @spec drop_cursor(t(), String.t()) :: t()
  def drop_cursor(state, connection) do
    %{state | cursors: Map.delete(state.cursors, connection)}
  end
end
