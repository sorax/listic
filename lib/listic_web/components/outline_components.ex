defmodule ListicWeb.OutlineComponents do
  @moduledoc """
  Bausteine, die eine Liste außerhalb der Liste selbst zeigen.
  """
  use Phoenix.Component
  use Gettext, backend: ListicWeb.Gettext

  @doc """
  Der Titel einer Liste als Text; eine Liste ohne Titel heißt „Ohne Titel“.
  """
  def title_text(%{title: ""}), do: gettext("Untitled")
  def title_text(%{title: title}), do: title

  @doc """
  Der Titel einer Liste zum Anzeigen; „Ohne Titel“ steht kursiv und grau.
  """
  attr :outline, :map, required: true

  def outline_title(assigns) do
    ~H"""
    <span class={@outline.title == "" && "italic text-zinc-500"}>{title_text(@outline)}</span>
    """
  end
end
