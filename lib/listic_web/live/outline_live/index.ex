defmodule ListicWeb.OutlineLive.Index do
  @moduledoc """
  Übersicht aller Listen, die zuletzt geänderte zuerst.
  """
  use ListicWeb, :live_view

  import ListicWeb.OutlineComponents

  alias Listic.Organize

  @impl true
  def mount(_params, _session, socket) do
    {:ok,
     socket
     |> assign(:page_title, gettext("Lists"))
     |> stream(:outlines, Organize.list_outlines!())}
  end

  @impl true
  def handle_event("create", _params, socket) do
    outline = Organize.create_outline!()
    {:noreply, push_navigate(socket, to: ~p"/listen/#{outline.id}")}
  end
end
