defmodule ListicWeb.OutlineLive.Title do
  @moduledoc """
  Anzeige des Titels einer Liste außerhalb der Liste selbst.
  """
  use Gettext, backend: ListicWeb.Gettext

  @doc """
  Den Titel einer Liste zum Anzeigen; eine Liste ohne Titel heißt „Ohne Titel“.
  """
  def display(%{title: ""}), do: gettext("Untitled")
  def display(%{title: title}), do: title
end
