defmodule Listic.Organize do
  @moduledoc """
  Listen und ihre Einträge in der Datenbank.
  """
  use Ash.Domain, otp_app: :listic

  resources do
    resource Listic.Organize.Outline do
      define :list_outlines, action: :list
      define :get_outline, action: :read, get_by: [:id]
      define :create_outline, action: :create
      define :save_outline, action: :save
    end

    resource Listic.Organize.Item
  end
end
