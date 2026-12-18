defmodule Listic.Organize.Outline.Sync do
  @moduledoc """
  Der Sync-Kern: Änderungen auf einen Stand anwenden und zwei Änderungen
  aneinander nachziehen.

  Reines Elixir ohne Ash, ohne Prozess und ohne Datenbank (ADR 0001). Den
  Stand beschreibt `Listic.Organize.Outline.Sync.State`.

  ## Datenform der Änderungen

  Eine Änderung ist eine JSON-Form mit dem Schlüssel `type`. Es gibt acht
  Arten.

  „Text ändern“:

      {"type": "text",
       "edits": [{"target": "a", "delta": [{"retain": 5}, {"insert": "!"}]}]}

  `edits` enthält ein oder mehrere Paare aus Ziel (`"title"` oder die ID eines
  Eintrags) und Delta, je Ziel höchstens eines. Ein Delta hat das Format von
  `delta` und `quill-delta`, ohne Attribute; Positionen zählen in
  UTF-16-Einheiten.

  „Anlegen“:

      {"type": "create", "item": "<neue ID>", "parent": "a", "after": "b"}

  legt einen leeren Eintrag direkt hinter den Vorgänger `after` unter das
  Elternteil `parent`; ohne Vorgänger (`null`) als ersten unter dem
  Elternteil, ohne Elternteil (`null`) auf oberster Ebene. Die neue ID ist
  eine UUID in Kleinbuchstaben, die der Absender erzeugt.

  „Verschieben“:

      {"type": "move", "item": "c", "parent": "a", "after": "b"}

  setzt den Eintrag `item` samt allem darunter direkt hinter den Vorgänger
  `after` unter das Elternteil `parent`, mit denselben Angaben für Elternteil
  und Vorgänger wie beim Anlegen. Steht der Eintrag schon dort, wohin er
  soll, etwa hinter sich selbst, bleibt er an seinem Platz.

  „Abhaken“:

      {"type": "check", "item": "a", "value": true}

  setzt abgehakt am Eintrag `item` auf den Wahrheitswert `value`. Der Haken
  gilt nur für den Eintrag selbst; seine Unter-Einträge behalten ihren Stand.

  „Löschen“:

      {"type": "delete", "item": "a", "replacement": "<Ersatz-ID>"}

  markiert nur den Eintrag `item` als gelöscht; die Einträge darunter bleiben
  unverändert und gelten als gelöscht, weil ein Eintrag über ihnen gelöscht
  ist. Gelöschte Einträge bleiben im Stand an ihrem Platz. Stünde die Liste
  danach ohne sichtbaren Eintrag da, legt dieselbe Änderung einen leeren
  Eintrag mit der Ersatz-ID `replacement` als ersten auf oberster Ebene an.
  Die Ersatz-ID ist eine UUID in Kleinbuchstaben, für jedes Löschen frisch;
  ob sie frei ist, wird nur geprüft, wenn der Ersatz-Eintrag entsteht.

  „Wiederherstellen“:

      {"type": "restore", "item": "a"}

  nimmt die Markierung des Eintrags `item` zurück; er steht samt allem
  darunter wieder an seinem alten Platz. Das gilt nur, wenn der Eintrag
  selbst gelöscht wurde und keiner der Einträge über ihm als gelöscht gilt.

  „Teilen“:

      {"type": "split", "item": "a", "position": 5, "new_item": "<neue ID>"}

  macht den Text des Eintrags `item` ab der Stelle `position` zu einem neuen
  Eintrag mit der ID `new_item`, einer UUID in Kleinbuchstaben, die der
  Absender erzeugt. Hat der geteilte Eintrag sichtbare Unter-Einträge, wird
  der neue ihr erster, sonst sein nächstes Geschwister, direkt hinter ihm.
  Der neue Eintrag ist nicht abgehakt; der geteilte behält seinen Haken. Die
  Stelle liegt zwischen 0 und der Textlänge, beide eingeschlossen, gezählt in
  UTF-16-Einheiten.

  „Verschmelzen“:

      {"type": "merge", "item": "b", "target": "a", "position": 5}

  hängt den Text des Eintrags `item` an den des Ziels `target` an; der
  Eintrag verschwindet endgültig aus dem Stand. Gelöschte Einträge unter ihm
  hängen danach in ihrer Reihenfolge als letzte unter dem Ziel und bleiben
  wiederherstellbar. Die Stelle `position` ist die Länge des Ziel-Texts
  davor, gezählt in UTF-16-Einheiten. Das gilt nur, wenn der Eintrag keine
  sichtbaren Unter-Einträge hat und das Ziel der sichtbare Eintrag direkt
  über ihm ist; der Titel ist kein Ziel.

  Kennung, Prozess-Kennung und Revision gehören nicht zur Änderung selbst,
  sondern zu ihrem Einreichen beim Listen-Prozess.
  """

  alias Listic.Organize.Outline.Sync.State
  alias Listic.Organize.Outline.Sync.Text

  @typedoc "Eine Änderung in ihrer JSON-Form."
  @type change :: map()

  @typedoc """
  Grund einer Ablehnung:

  - `:malformed`: Die Änderung ist fehlerhaft aufgebaut.
  - `:unknown_item`: Ein genannter Eintrag existiert nicht.
  - `:deleted_item`: Ein genannter Eintrag gilt als gelöscht.
  - `:length_mismatch`: Ein Delta oder die Stelle eines Teilens reicht über das
    Textende hinaus, oder die Stelle eines Verschmelzens ist nicht die Länge
    des Ziel-Texts.
  - `:split_surrogate`: Eine Position durchschneidet ein Zeichen aus zwei UTF-16-Einheiten.
  - `:line_break`: Ein Text enthielte danach einen Zeilenumbruch.
  - `:nul_character`: Ein Text enthielte danach ein NUL-Zeichen, das Postgres
    nicht speichern kann.
  - `:id_taken`: Die neue ID ist schon vergeben, auch an einen gelöschten Eintrag.
  - `:not_a_child`: Der Vorgänger ist kein Unter-Eintrag des genannten Elternteils.
  - `:cycle`: Das neue Elternteil eines Verschiebens ist der Eintrag selbst oder
    einer der Einträge darunter.
  - `:not_deleted`: Der wiederhergestellte Eintrag wurde nicht selbst gelöscht.
  - `:has_children`: Der verschmolzene Eintrag hat sichtbare Unter-Einträge.
  - `:not_above`: Das Ziel eines Verschmelzens ist nicht der sichtbare Eintrag
    direkt über dem verschmolzenen.
  """
  @type reason ::
          :malformed
          | :unknown_item
          | :deleted_item
          | :length_mismatch
          | :split_surrogate
          | :line_break
          | :nul_character
          | :id_taken
          | :not_a_child
          | :cycle
          | :not_deleted
          | :has_children
          | :not_above

  @doc """
  Prüft, ob eine Änderung richtig aufgebaut ist, ohne sie an einem Stand zu
  messen. Nur richtig aufgebaute Änderungen dürfen in `transform/2`.
  """
  @spec well_formed?(term()) :: boolean()
  def well_formed?(%{"type" => "text", "edits" => [_ | _] = edits} = change)
      when map_size(change) == 2 do
    Enum.all?(edits, &well_formed_edit?/1) and
      edits |> Enum.map(& &1["target"]) |> Enum.uniq() |> length() == length(edits)
  end

  def well_formed?(
        %{"type" => "create", "item" => item, "parent" => parent, "after" => predecessor} = change
      )
      when map_size(change) == 4 and is_binary(item) and (is_binary(parent) or is_nil(parent)) and
             (is_binary(predecessor) or is_nil(predecessor)),
      do: uuid?(item)

  def well_formed?(
        %{"type" => "move", "item" => item, "parent" => parent, "after" => predecessor} = change
      )
      when map_size(change) == 4 and is_binary(item) and (is_binary(parent) or is_nil(parent)) and
             (is_binary(predecessor) or is_nil(predecessor)),
      do: true

  def well_formed?(%{"type" => "check", "item" => item, "value" => value} = change)
      when map_size(change) == 3 and is_binary(item) and is_boolean(value),
      do: true

  def well_formed?(%{"type" => "delete", "item" => item, "replacement" => replacement} = change)
      when map_size(change) == 3 and is_binary(item) and is_binary(replacement),
      do: uuid?(replacement)

  def well_formed?(
        %{"type" => "split", "item" => item, "position" => position, "new_item" => new_item} =
          change
      )
      when map_size(change) == 4 and is_binary(item) and is_integer(position) and position >= 0 and
             is_binary(new_item),
      do: uuid?(new_item)

  def well_formed?(
        %{"type" => "merge", "item" => item, "target" => target, "position" => position} =
          change
      )
      when map_size(change) == 4 and is_binary(item) and is_binary(target) and
             is_integer(position) and position >= 0,
      do: true

  def well_formed?(%{"type" => "restore", "item" => item} = change)
      when map_size(change) == 2 and is_binary(item),
      do: true

  def well_formed?(_change), do: false

  # Eine UUID in Kleinbuchstaben, wie sie `crypto.randomUUID()` im Browser
  # und die Datenbank liefern. Großbuchstaben kämen beim Laden klein zurück
  # und passten nicht mehr zum Stand im Speicher.
  defp uuid?(id),
    do: id =~ ~r/\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/

  defp well_formed_edit?(%{"target" => target, "delta" => delta} = edit)
       when map_size(edit) == 2 and is_binary(target),
       do: Text.well_formed?(delta)

  defp well_formed_edit?(_edit), do: false

  @doc """
  Wendet eine Änderung auf einen Stand an und rechnet dabei alle Cursor um.

  Die Änderung wird vollständig geprüft; eine ungültige oder fehlerhaft
  aufgebaute Änderung ergibt eine Ablehnung mit Grund und lässt den Stand,
  wie er ist.
  """
  @spec apply_change(State.t(), term()) :: {:ok, State.t()} | {:error, reason()}
  def apply_change(%State{} = state, change) do
    if well_formed?(change), do: apply_kind(state, change), else: {:error, :malformed}
  end

  defp apply_kind(state, %{"type" => "text", "edits" => edits}), do: apply_text(state, edits)
  defp apply_kind(state, %{"type" => "create"} = change), do: apply_create(state, change)
  defp apply_kind(state, %{"type" => "move"} = change), do: apply_move(state, change)
  defp apply_kind(state, %{"type" => "check"} = change), do: apply_check(state, change)
  defp apply_kind(state, %{"type" => "delete"} = change), do: apply_delete(state, change)
  defp apply_kind(state, %{"type" => "restore"} = change), do: apply_restore(state, change)
  defp apply_kind(state, %{"type" => "split"} = change), do: apply_split(state, change)
  defp apply_kind(state, %{"type" => "merge"} = change), do: apply_merge(state, change)

  # Verschmelzen versetzt Cursor im verschwundenen Eintrag um die Stelle in
  # das Ziel. Der Titel (`"title"`) ist kein Eintrag und deshalb kein Ziel.
  defp apply_merge(state, %{"item" => item, "target" => target, "position" => position}) do
    with :ok <- check_target(state, item),
         :ok <- check_target(state, target),
         :ok <- check_no_visible_children(state, item),
         :ok <- check_above(state, item, target),
         :ok <- check_length(state.items[target].text, position) do
      state = State.merge_item(state, item, target)

      cursors =
        Map.new(state.cursors, fn {connection, cursor} ->
          {connection, merge_cursor(cursor, item, target, position)}
        end)

      {:ok, %{state | cursors: cursors}}
    end
  end

  defp merge_cursor(%{target: item} = cursor, item, target, position),
    do: %{target: target, anchor: cursor.anchor + position, head: cursor.head + position}

  defp merge_cursor(cursor, _item, _target, _position), do: cursor

  defp check_no_visible_children(state, item),
    do: if(State.visible_children?(state, item), do: {:error, :has_children}, else: :ok)

  defp check_above(state, item, target),
    do: if(State.item_above(state, item) == target, do: :ok, else: {:error, :not_above})

  defp check_length(text, position),
    do: if(Text.utf16_length(text) == position, do: :ok, else: {:error, :length_mismatch})

  # Teilen versetzt Cursor hinter der Stelle in den neuen Eintrag.
  defp apply_split(state, %{"item" => item, "position" => position, "new_item" => new_item}) do
    with :ok <- check_target(state, item),
         :ok <- check_new_id(state, new_item),
         {:ok, front, back} <- Text.split(state.items[item].text, position) do
      {parent, predecessor} =
        if State.visible_children?(state, item),
          do: {item, nil},
          else: {state.items[item].parent, item}

      state =
        state
        |> State.insert_item(new_item, parent, predecessor)
        |> State.put_text(item, front)
        |> State.put_text(new_item, back)

      cursors =
        Map.new(state.cursors, fn {connection, cursor} ->
          {connection, split_cursor(cursor, item, position, new_item)}
        end)

      {:ok, %{state | cursors: cursors}}
    end
  end

  # Positionen hinter der Stelle wandern in den neuen Eintrag; eine genau an
  # der Stelle bleibt am Ende des vorderen Teils. Liegen Anfang und Ende
  # danach in verschiedenen Einträgen, fällt die Auswahl auf ihr Ende
  # zusammen.
  defp split_cursor(%{target: item} = cursor, item, position, new_item) do
    {anchor_target, anchor} = split_position(cursor.anchor, item, position, new_item)
    {head_target, head} = split_position(cursor.head, item, position, new_item)

    if anchor_target == head_target,
      do: %{target: head_target, anchor: anchor, head: head},
      else: %{target: head_target, anchor: head, head: head}
  end

  defp split_cursor(cursor, _item, _position, _new_item), do: cursor

  defp split_position(at, _item, position, new_item) when at > position,
    do: {new_item, at - position}

  defp split_position(at, item, _position, _new_item), do: {item, at}

  # Löschen leert die Cursor im gelöschten Zweig. Bleibt kein sichtbarer
  # Eintrag, entsteht der Ersatz-Eintrag; nur dann zählt, ob die Ersatz-ID
  # frei ist.
  defp apply_delete(state, %{"item" => item, "replacement" => replacement}) do
    with :ok <- check_target(state, item) do
      state = state |> State.put_deleted(item, true) |> clear_cursors_in_branch(item)

      cond do
        State.any_visible?(state) -> {:ok, state}
        Map.has_key?(state.items, replacement) -> {:error, :id_taken}
        true -> {:ok, State.insert_item(state, replacement, nil, nil)}
      end
    end
  end

  # Wiederherstellen lässt alle Cursor unverändert.
  defp apply_restore(state, %{"item" => item}) do
    cond do
      not Map.has_key?(state.items, item) -> {:error, :unknown_item}
      not state.items[item].deleted -> {:error, :not_deleted}
      State.deleted?(state, state.items[item].parent) -> {:error, :deleted_item}
      true -> {:ok, State.put_deleted(state, item, false)}
    end
  end

  defp clear_cursors_in_branch(state, item) do
    cursors =
      Map.reject(state.cursors, fn {_connection, cursor} -> in_branch?(state, cursor, item) end)

    %{state | cursors: cursors}
  end

  # Ob ein Cursor in dem Eintrag `item` oder einem Eintrag darunter steht.
  defp in_branch?(_state, %{target: :title}, _item), do: false

  defp in_branch?(state, %{target: target}, item),
    do: Map.has_key?(state.items, target) and item in State.self_and_ancestors(state, target)

  # Anlegen lässt alle Cursor unverändert.
  defp apply_create(state, %{"item" => item, "parent" => parent, "after" => predecessor}) do
    with :ok <- check_new_id(state, item),
         :ok <- check_optional_item(state, parent),
         :ok <- check_optional_item(state, predecessor),
         :ok <- check_child(state, parent, predecessor) do
      {:ok, State.insert_item(state, item, parent, predecessor)}
    end
  end

  # Verschieben lässt alle Cursor unverändert; sie bleiben in ihrem Eintrag.
  defp apply_move(state, %{"item" => item, "parent" => parent, "after" => predecessor}) do
    with :ok <- check_target(state, item),
         :ok <- check_optional_item(state, parent),
         :ok <- check_optional_item(state, predecessor),
         :ok <- check_no_cycle(state, item, parent),
         :ok <- check_child(state, parent, predecessor) do
      {:ok, State.move_item(state, item, parent, predecessor)}
    end
  end

  # Abhaken lässt alle Cursor unverändert.
  defp apply_check(state, %{"item" => item, "value" => value}) do
    with :ok <- check_target(state, item) do
      {:ok, State.put_checked(state, item, value)}
    end
  end

  # Das neue Elternteil ist weder der Eintrag selbst noch einer darunter: Der
  # Eintrag steht nicht über dem neuen Elternteil.
  defp check_no_cycle(state, item, parent) do
    if item in State.self_and_ancestors(state, parent), do: {:error, :cycle}, else: :ok
  end

  defp check_new_id(state, id),
    do: if(Map.has_key?(state.items, id), do: {:error, :id_taken}, else: :ok)

  defp check_optional_item(_state, nil), do: :ok
  defp check_optional_item(state, id), do: check_target(state, id)

  defp check_child(_state, _parent, nil), do: :ok

  defp check_child(state, parent, predecessor) do
    if state.items[predecessor].parent == parent, do: :ok, else: {:error, :not_a_child}
  end

  defp apply_text(state, edits) do
    Enum.reduce_while(edits, {:ok, state}, fn edit, {:ok, state} ->
      target = State.target_from_wire(edit["target"])

      with :ok <- check_target(state, target),
           {:ok, text} = State.fetch_text(state, target),
           {:ok, text} <- Text.apply_delta(text, edit["delta"]) do
        state =
          state
          |> State.put_text(target, text)
          |> transform_cursors(target, edit["delta"])

        {:cont, {:ok, state}}
      else
        error -> {:halt, error}
      end
    end)
  end

  defp check_target(_state, :title), do: :ok

  defp check_target(state, id) do
    cond do
      not Map.has_key?(state.items, id) -> {:error, :unknown_item}
      State.deleted?(state, id) -> {:error, :deleted_item}
      true -> :ok
    end
  end

  defp transform_cursors(state, target, delta) do
    cursors =
      Map.new(state.cursors, fn {connection, cursor} ->
        {connection, transform_cursor_at(cursor, target, delta)}
      end)

    %{state | cursors: cursors}
  end

  @doc """
  Rechnet einen Cursor an einer richtig aufgebauten Änderung um, nach
  denselben Regeln wie `apply_change/2`; `state` ist der Stand, auf den die
  Änderung angewendet wurde. Fügt die Änderung genau an einer Position Text
  ein, steht sie danach hinter dem eingefügten Text. Teilen versetzt
  Positionen hinter der Stelle in den neuen Eintrag, Verschmelzen Positionen
  im verschwundenen Eintrag um die Stelle in das Ziel. Löschen leert einen
  Cursor im gelöschten Zweig. Ein Cursor ohne Paar an seinem Ziel bleibt,
  wie er ist; `nil` bleibt `nil`.
  """
  @spec transform_cursor(State.cursor() | nil, change(), State.t()) :: State.cursor() | nil
  def transform_cursor(nil, _change, _state), do: nil

  def transform_cursor(cursor, %{"type" => type}, _state)
      when type in ["create", "move", "check", "restore"],
      do: cursor

  def transform_cursor(cursor, %{"type" => "delete", "item" => item}, state),
    do: if(in_branch?(state, cursor, item), do: nil, else: cursor)

  def transform_cursor(cursor, %{"type" => "split"} = change, _state),
    do: split_cursor(cursor, change["item"], change["position"], change["new_item"])

  def transform_cursor(cursor, %{"type" => "merge"} = change, _state),
    do: merge_cursor(cursor, change["item"], change["target"], change["position"])

  def transform_cursor(cursor, %{"type" => "text", "edits" => edits}, _state) do
    Enum.reduce(edits, cursor, fn edit, cursor ->
      transform_cursor_at(cursor, State.target_from_wire(edit["target"]), edit["delta"])
    end)
  end

  defp transform_cursor_at(%{target: target} = cursor, target, delta) do
    %{
      cursor
      | anchor: Text.transform_position(cursor.anchor, delta),
        head: Text.transform_position(cursor.head, delta)
    }
  end

  defp transform_cursor_at(cursor, _target, _delta), do: cursor

  @doc """
  Zieht zwei Änderungen, die auf demselben Stand formuliert sind, aneinander
  nach. `earlier` ist die früher eingereihte.

  Gibt beide angepassten Fassungen zurück: die frühere so, wie sie nach der
  späteren aussähe, und die spätere so, dass sie nach der früheren gilt.
  Nachziehen lehnt nie ab; ob eine Fassung gilt, entscheidet
  `apply_change/2`. Beide Änderungen müssen richtig aufgebaut sein
  (`well_formed?/1`).
  """
  @spec transform(change(), change()) :: {change(), change()}
  def transform(%{"type" => "text"} = earlier, %{"type" => "text"} = later) do
    earlier_deltas = Map.new(earlier["edits"], &{&1["target"], &1["delta"]})
    later_deltas = Map.new(later["edits"], &{&1["target"], &1["delta"]})

    {transform_edits(earlier, later_deltas, &elem(Text.transform(&1, &2), 0)),
     transform_edits(later, earlier_deltas, &elem(Text.transform(&2, &1), 1))}
  end

  # Text an X und Teilen von X: Die Text-Änderung wird an der Stelle
  # aufgetrennt, die Stelle wird wie ein Cursor umgerechnet. Das gilt
  # unabhängig davon, welche früher eingereiht ist.
  def transform(%{"type" => "text"} = earlier, %{"type" => "split"} = later),
    do: {split_edits(earlier, later), shift_split(later, earlier)}

  def transform(%{"type" => "split"} = earlier, %{"type" => "text"} = later),
    do: {shift_split(earlier, later), split_edits(later, earlier)}

  # Teilen von X an Teilen von X: Das mit der größeren Stelle zielt auf den
  # neuen Eintrag des anderen, seine Stelle sinkt um dessen Stelle; bei
  # gleicher Stelle gilt das für das früher eingereihte. Das andere bleibt
  # unverändert.
  def transform(
        %{"type" => "split", "item" => item} = earlier,
        %{"type" => "split", "item" => item} = later
      ) do
    if earlier["position"] >= later["position"],
      do: {split_behind(earlier, later), later},
      else: {earlier, split_behind(later, earlier)}
  end

  # Text an B und Verschmelzen von B in A: Die Text-Änderung zielt auf A,
  # versetzt um die Stelle; die Stelle wird an Text an A wie ein Cursor
  # umgerechnet. Das gilt unabhängig davon, welche früher eingereiht ist.
  def transform(%{"type" => "text"} = earlier, %{"type" => "merge"} = later),
    do: {merge_edits(earlier, later), shift_merge(later, earlier)}

  def transform(%{"type" => "merge"} = earlier, %{"type" => "text"} = later),
    do: {shift_merge(earlier, later), merge_edits(later, earlier)}

  # Teilen von B an Verschmelzen von B in A: Das Teilen zielt auf A, versetzt
  # um die Stelle des Verschmelzens. Verschmelzen von B in A an Teilen von A:
  # Das Verschmelzen zielt auf den neuen Eintrag, seine Stelle sinkt um die
  # Stelle des Teilens.
  def transform(%{"type" => "split"} = earlier, %{"type" => "merge"} = later),
    do: {split_at_merge(earlier, later), merge_at_split(later, earlier)}

  def transform(%{"type" => "merge"} = earlier, %{"type" => "split"} = later),
    do: {merge_at_split(earlier, later), split_at_merge(later, earlier)}

  # Verschmelzen von B in A an Verschmelzen von A in Z: Das Verschmelzen
  # zielt auf Z, versetzt um die Stelle des anderen.
  def transform(%{"type" => "merge"} = earlier, %{"type" => "merge"} = later),
    do: {merge_at_merge(earlier, later), merge_at_merge(later, earlier)}

  # Strukturänderungen und Abhaken nennen IDs; ob sie gelten, entscheidet das
  # Anwenden auf dem aktuellen Stand. Jedes übrige Paar bleibt deshalb
  # unverändert. Haken zwei denselben Eintrag um, gilt so der Wert der
  # später eingereihten.
  def transform(earlier, later), do: {earlier, later}

  # Trennt das Paar am geteilten Eintrag an der Stelle: Was davor liegt,
  # bleibt beim Eintrag, was dahinter liegt, zielt auf den neuen. Ein Teil
  # ohne Wirkung wird kein Paar, damit die Text-Änderung keinen Eintrag nennt,
  # den sie nicht ändert; wird dieser gelöscht, gilt sie so weiter. Bleibt
  # kein Teil mit Wirkung, bleibt das Paar am Eintrag. Trägt die
  # Text-Änderung schon ein Paar für den neuen Eintrag, ist auf dem
  # gemeinsamen Stand eine der beiden ungültig: Entweder gibt es den Eintrag
  # dort, oder seine ID ist frei. Die Text-Änderung bleibt dann unverändert,
  # damit je Ziel höchstens ein Paar steht.
  defp split_edits(text, %{"item" => item, "position" => position, "new_item" => new_item}) do
    if Enum.any?(text["edits"], &(&1["target"] == new_item)) do
      text
    else
      edits =
        Enum.flat_map(text["edits"], fn
          %{"target" => ^item, "delta" => delta} = edit ->
            split_edit(edit, new_item, Text.split_delta(delta, position))

          edit ->
            [edit]
        end)

      %{text | "edits" => edits}
    end
  end

  defp split_edit(edit, _new_item, {front, []}), do: [%{edit | "delta" => front}]
  defp split_edit(_edit, new_item, {[], back}), do: [%{"target" => new_item, "delta" => back}]

  defp split_edit(edit, new_item, {front, back}),
    do: [%{edit | "delta" => front}, %{"target" => new_item, "delta" => back}]

  defp shift_split(split, text) do
    case Enum.find(text["edits"], &(&1["target"] == split["item"])) do
      nil -> split
      edit -> %{split | "position" => Text.transform_position(split["position"], edit["delta"])}
    end
  end

  # Das Teilen `split` zielt auf den neuen Eintrag von `other`, das an einer
  # Stelle davor teilt.
  defp split_behind(split, other) do
    %{split | "item" => other["new_item"], "position" => split["position"] - other["position"]}
  end

  # Das Paar am verschmolzenen Eintrag zielt auf das Ziel, versetzt um die
  # Stelle. Trägt die Text-Änderung schon ein Paar für das Ziel, werden beide
  # zu einem Delta an dessen Platz: das für das Ziel, aufgefüllt bis zur
  # Stelle, dahinter das für den verschmolzenen Eintrag.
  defp merge_edits(text, %{"item" => item, "target" => target, "position" => position}) do
    case Enum.find(text["edits"], &(&1["target"] == item)) do
      nil ->
        text

      %{"delta" => back} ->
        joined? = Enum.any?(text["edits"], &(&1["target"] == target))

        edits =
          Enum.flat_map(text["edits"], fn
            %{"target" => ^target, "delta" => front} ->
              [%{"target" => target, "delta" => Text.join_deltas(front, position, back)}]

            %{"target" => ^item} when joined? ->
              []

            %{"target" => ^item} ->
              [%{"target" => target, "delta" => Text.join_deltas([], position, back)}]

            edit ->
              [edit]
          end)

        %{text | "edits" => edits}
    end
  end

  defp shift_merge(merge, text) do
    case Enum.find(text["edits"], &(&1["target"] == merge["target"])) do
      nil -> merge
      edit -> %{merge | "position" => Text.transform_position(merge["position"], edit["delta"])}
    end
  end

  defp split_at_merge(%{"item" => item} = split, %{"item" => item} = merge),
    do: %{split | "item" => merge["target"], "position" => split["position"] + merge["position"]}

  defp split_at_merge(split, _merge), do: split

  # Eine Stelle unter 0 entsteht nur an Änderungen, von denen eine auf dem
  # gemeinsamen Stand nicht gilt; sie bleibt bei 0, damit die Fassung
  # richtig aufgebaut bleibt.
  defp merge_at_split(%{"target" => item} = merge, %{"item" => item} = split) do
    %{
      merge
      | "target" => split["new_item"],
        "position" => max(merge["position"] - split["position"], 0)
    }
  end

  defp merge_at_split(merge, _split), do: merge

  defp merge_at_merge(%{"target" => item} = merge, %{"item" => item} = other),
    do: %{
      merge
      | "target" => other["target"],
        "position" => merge["position"] + other["position"]
    }

  defp merge_at_merge(merge, _other), do: merge

  # Rechnet jedes Paar von `change` an dem Delta der anderen Änderung am
  # selben Ziel um. `fun` bekommt das eigene und das fremde Delta.
  defp transform_edits(change, other_deltas, fun) do
    edits =
      Enum.map(change["edits"], fn edit ->
        case Map.fetch(other_deltas, edit["target"]) do
          {:ok, other} -> %{edit | "delta" => fun.(edit["delta"], other)}
          :error -> edit
        end
      end)

    %{change | "edits" => edits}
  end
end
