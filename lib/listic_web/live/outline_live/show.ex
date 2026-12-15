defmodule ListicWeb.OutlineLive.Show do
  @moduledoc """
  Seite einer Liste. Vorerst nur die Hülle mit dem Rückweg zur Übersicht;
  den Baum zeichnet später der Hook.
  """
  use ListicWeb, :live_view

  alias Listic.Outlines
  alias ListicWeb.OutlineLive.Title

  @impl true
  def mount(%{"id" => id}, _session, socket) do
    case Outlines.get_outline(id) do
      {:ok, outline} ->
        {:ok,
         socket
         |> assign(:page_title, Title.display(outline))
         |> assign(:outline, outline)}

      # Unknown and malformed IDs both end up here; other errors crash.
      {:error, %Ash.Error.Invalid{}} ->
        {:ok,
         socket
         |> put_flash(:error, gettext("This list does not exist."))
         |> push_navigate(to: ~p"/")}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app
      flash={@flash}
      current_editor={@current_editor}
      return_to={~p"/listen/#{@outline.id}"}
    >
      <.link
        id="back-to-overview"
        navigate={~p"/"}
        class="inline-flex items-center gap-1 text-sm text-zinc-500 transition hover:text-zinc-900 dark:hover:text-zinc-100"
      >
        <.icon name="hero-arrow-left-mini" class="size-4" />
        {gettext("Back to overview")}
      </.link>

      <div id="outline" class="mt-6" data-outline-id={@outline.id}></div>
    </Layouts.app>
    """
  end
end
