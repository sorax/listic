defmodule ListicWeb.OutlineLive.Index do
  @moduledoc """
  Übersicht aller Listen, die zuletzt geänderte zuerst.
  """
  use ListicWeb, :live_view

  import ListicWeb.OutlineComponents

  alias Listic.Outlines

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
end
