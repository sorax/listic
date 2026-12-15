defmodule ListicWeb.Layouts do
  @moduledoc """
  This module holds layouts and related functionality
  used by your application.
  """
  use ListicWeb, :html

  # Embed all files in layouts/* within this module.
  # The default root.html.heex file contains the HTML
  # skeleton of your application, namely HTML headers
  # and other static content.
  embed_templates "layouts/*"

  @doc """
  Renders your app layout.

  This function is typically invoked from every template,
  and it often contains your application menu, sidebar,
  or similar.

  ## Examples

      <Layouts.app flash={@flash} current_editor={@current_editor} return_to={~p"/"}>
        <h1>Content</h1>
      </Layouts.app>

  """
  attr :flash, :map, required: true, doc: "the map of flash messages"

  attr :current_editor, Listic.Editor,
    required: true,
    doc: "the editor from `ListicWeb.CurrentEditor`"

  attr :return_to, :string,
    required: true,
    doc: "the path to come back to after renaming the editor"

  slot :inner_block, required: true

  def app(assigns) do
    ~H"""
    <header class="border-b border-zinc-200 dark:border-zinc-800">
      <div class="mx-auto flex max-w-2xl items-center justify-between gap-4 px-4 py-4 sm:px-6 lg:px-8">
        <.link navigate={~p"/"} class="text-lg font-semibold tracking-tight">Listic</.link>
        <.current_editor editor={@current_editor} return_to={@return_to} />
      </div>
    </header>

    <main class="px-4 py-10 sm:px-6 lg:px-8">
      <div class="mx-auto max-w-2xl">
        {render_slot(@inner_block)}
      </div>
    </main>

    <.flash_group flash={@flash} />
    """
  end

  attr :editor, Listic.Editor, required: true
  attr :return_to, :string, required: true

  defp current_editor(assigns) do
    ~H"""
    <.form
      for={%{}}
      as={:editor}
      id="current-editor"
      action={~p"/bearbeiter/name"}
      data-editor-id={@editor.id}
      data-color={@editor.color}
      class="group flex items-center gap-1"
    >
      <span
        class="size-3 shrink-0 rounded-full ring-2 ring-white dark:ring-zinc-900"
        style={"background-color: #{@editor.color}"}
        aria-hidden="true"
      />
      <label for="current-editor-name" class="sr-only">{gettext("Your name")}</label>
      <input
        id="current-editor-name"
        type="text"
        name="editor[name]"
        value={@editor.name}
        required
        maxlength={Listic.Editor.max_name_length()}
        autocomplete="off"
        class="w-36 rounded-md border border-transparent bg-transparent px-2 py-1 text-sm font-medium transition hover:border-zinc-200 focus:border-zinc-300 focus:outline-none focus:ring-2 focus:ring-zinc-200 dark:hover:border-zinc-700 dark:focus:border-zinc-600 dark:focus:ring-zinc-700"
      />
      <input type="hidden" name="return_to" value={@return_to} />
      <button
        type="submit"
        class="rounded-md p-1 text-zinc-400 opacity-0 transition group-focus-within:opacity-100 hover:bg-zinc-100 hover:text-zinc-900 focus-visible:opacity-100 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
      >
        <.icon name="hero-check-mini" class="size-4" />
        <span class="sr-only">{gettext("Save name")}</span>
      </button>
    </.form>
    """
  end

  @doc """
  Shows the flash group with standard titles and content.

  ## Examples

      <.flash_group flash={@flash} />
  """
  attr :flash, :map, required: true, doc: "the map of flash messages"
  attr :id, :string, default: "flash-group", doc: "the optional id of flash container"

  def flash_group(assigns) do
    ~H"""
    <div id={@id} aria-live="polite">
      <.flash kind={:info} flash={@flash} />
      <.flash kind={:error} flash={@flash} />

      <.flash
        id="client-error"
        kind={:error}
        title={gettext("We can't find the internet")}
        phx-disconnected={
          show(".phx-client-error #client-error")
          |> JS.remove_attribute("hidden", to: ".phx-client-error #client-error")
        }
        phx-connected={hide("#client-error") |> JS.set_attribute({"hidden", ""})}
        hidden
      >
        {gettext("Attempting to reconnect")}
        <.icon name="hero-arrow-path" class="ml-1 size-3 motion-safe:animate-spin" />
      </.flash>

      <.flash
        id="server-error"
        kind={:error}
        title={gettext("Something went wrong!")}
        phx-disconnected={
          show(".phx-server-error #server-error")
          |> JS.remove_attribute("hidden", to: ".phx-server-error #server-error")
        }
        phx-connected={hide("#server-error") |> JS.set_attribute({"hidden", ""})}
        hidden
      >
        {gettext("Attempting to reconnect")}
        <.icon name="hero-arrow-path" class="ml-1 size-3 motion-safe:animate-spin" />
      </.flash>
    </div>
    """
  end
end
