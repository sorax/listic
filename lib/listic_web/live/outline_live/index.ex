defmodule ListicWeb.OutlineLive.Index do
  @moduledoc """
  Übersicht aller Listen, die zuletzt geänderte zuerst.
  """
  use ListicWeb, :live_view

  alias Listic.Outlines
  alias ListicWeb.OutlineLive.Title

  @impl true
  def mount(_params, _session, socket) do
    {:ok,
     socket
     |> assign(:page_title, gettext("Lists"))
     |> stream(:outlines, Outlines.list_outlines!())}
  end

  @impl true
  def handle_event("create", _params, socket) do
    outline = Outlines.create_outline!()
    {:noreply, push_navigate(socket, to: ~p"/listen/#{outline.id}")}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <Layouts.app flash={@flash} current_editor={@current_editor} return_to={~p"/"}>
      <div class="flex items-center justify-between gap-4">
        <h1 class="text-2xl font-semibold tracking-tight">{gettext("Lists")}</h1>
        <button
          id="create-outline"
          type="button"
          phx-click="create"
          phx-disable-with={gettext("Creating …")}
          class="inline-flex items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white shadow-sm transition hover:bg-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
        >
          <.icon name="hero-plus-mini" class="size-4" />
          {gettext("New list")}
        </button>
      </div>

      <ul
        id="outlines"
        phx-update="stream"
        class="mt-6 divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-700 dark:border-zinc-700"
      >
        <li id="outlines-empty" class="hidden px-4 py-6 text-center text-sm text-zinc-500 only:block">
          {gettext("No lists yet.")}
        </li>
        <li :for={{dom_id, outline} <- @streams.outlines} id={dom_id}>
          <.link
            navigate={~p"/listen/#{outline.id}"}
            class={[
              "block px-4 py-3 transition hover:bg-zinc-50 dark:hover:bg-zinc-800",
              outline.title == "" && "italic text-zinc-500"
            ]}
          >
            {Title.display(outline)}
          </.link>
        </li>
      </ul>
    </Layouts.app>
    """
  end
end
