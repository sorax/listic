defmodule Listic.Outlines.Item do
  @moduledoc """
  Ein Eintrag einer Liste.

  Der Platz unter den Geschwistern ist `position`, eine ganze Zahl ab 0 innerhalb
  desselben Elternteils (oder der obersten Ebene). Gelöschte Einträge behalten
  ihren Platz und zählen mit.
  """
  use Ash.Resource,
    otp_app: :listic,
    domain: Listic.Outlines,
    data_layer: AshPostgres.DataLayer

  postgres do
    table "items"
    repo Listic.Repo

    references do
      reference :outline, on_delete: :delete, index?: true

      # Bewusst ohne Kaskade: Wer einen Eintrag entfernt, entfernt seine
      # Unter-Einträge ausdrücklich mit (etwa im selben DELETE). Ein Eintrag,
      # dessen Unter-Einträge noch an ihm hängen, lässt sich nicht stumm
      # samt ihnen löschen; der Schreibbefehl scheitert stattdessen.
      reference :parent, index?: true
    end
  end

  actions do
    defaults [:read]

    create :create do
      accept [:outline_id, :parent_id, :position]
    end

    create :insert do
      description """
      Schreibt einen Eintrag, den der Listen-Prozess angelegt hat, mit der ID,
      die der Absender der Änderung erzeugt hat.
      """

      accept [:id, :outline_id, :parent_id, :position, :text, :checked, :deleted_at]
    end

    update :save do
      description "Schreibt den Stand eines Eintrags aus dem Listen-Prozess."
      accept [:text, :checked, :parent_id, :position, :deleted_at]
    end

    destroy :purge do
      description """
      Entfernt Einträge endgültig, die länger gelöscht sind, als sie
      wiederherstellbar bleiben. Wer sie entfernt, entfernt die Einträge
      darunter im selben Aufruf mit.
      """
    end

    destroy :remove do
      description """
      Entfernt Einträge, die durch Verschmelzen endgültig verschwunden sind.
      Ihre Unter-Einträge hängen dann schon unter dem Ziel.
      """
    end
  end

  attributes do
    # Beschreibbar, weil der Absender eines Anlegens die ID erzeugt.
    uuid_primary_key :id, writable?: true

    attribute :position, :integer do
      description "Platz unter den Geschwistern, ab 0"
      allow_nil? false
      constraints min: 0
    end

    attribute :text, :string do
      allow_nil? false
      default ""
      constraints allow_empty?: true, trim?: false
    end

    attribute :checked, :boolean do
      allow_nil? false
      default false
    end

    attribute :deleted_at, :utc_datetime_usec
  end

  relationships do
    belongs_to :outline, Listic.Outlines.Outline do
      allow_nil? false
    end

    belongs_to :parent, __MODULE__
  end
end
