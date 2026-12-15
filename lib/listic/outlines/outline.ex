defmodule Listic.Outlines.Outline do
  @moduledoc """
  Eine Liste: ein Titel und ein Baum aus Einträgen.
  """
  use Ash.Resource,
    otp_app: :listic,
    domain: Listic.Outlines,
    data_layer: AshPostgres.DataLayer

  postgres do
    table "outlines"
    repo Listic.Repo
  end

  actions do
    defaults [:read]

    read :list do
      prepare build(sort: [changed_at: :desc])
    end

    create :create do
      description "Legt eine Liste mit leerem Titel und ihrem ersten, leeren Eintrag an."
      transaction? true
      change Listic.Outlines.Outline.Changes.CreateFirstItem
    end
  end

  attributes do
    uuid_primary_key :id

    attribute :title, :string do
      allow_nil? false
      default ""
      constraints allow_empty?: true, trim?: false
    end

    attribute :changed_at, :utc_datetime_usec do
      description "Zeitpunkt der letzten Änderung"
      allow_nil? false
      default &DateTime.utc_now/0
    end
  end

  relationships do
    has_many :items, Listic.Outlines.Item
  end
end
