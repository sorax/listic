defmodule Listic.Outlines do
  @moduledoc """
  Listen und ihre Einträge in der Datenbank.
  """
  use Ash.Domain, otp_app: :listic

  resources do
    resource Listic.Outlines.Outline do
      define :list_outlines, action: :list
      define :get_outline, action: :read, get_by: [:id]
      define :create_outline, action: :create
      define :save_outline, action: :save
    end

    resource Listic.Outlines.Item
  end
end
