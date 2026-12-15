defmodule ListicWeb.Router do
  use ListicWeb, :router

  pipeline :browser do
    plug :accepts, ["html"]
    plug :fetch_session
    plug :fetch_live_flash
    plug :put_root_layout, html: {ListicWeb.Layouts, :root}
    plug :protect_from_forgery
    plug :put_secure_browser_headers
    plug ListicWeb.CurrentEditor
  end

  pipeline :api do
    plug :accepts, ["json"]
  end

  scope "/", ListicWeb do
    pipe_through :browser

    live_session :default, on_mount: ListicWeb.CurrentEditor do
      live "/", OutlineLive.Index, :index
      live "/listen/:id", OutlineLive.Show, :show
    end

    post "/bearbeiter/name", EditorController, :update_name
  end

  # Other scopes may use custom stacks.
  # scope "/api", ListicWeb do
  #   pipe_through :api
  # end

  # Enable LiveDashboard and Swoosh mailbox preview in development
  if Application.compile_env(:listic, :dev_routes) do
    # If you want to use the LiveDashboard in production, you should put
    # it behind authentication and allow only admins to access it.
    # If your application does not have an admins-only section yet,
    # you can use Plug.BasicAuth to set up some basic authentication
    # as long as you are also using SSL (which you should anyway).
    import Phoenix.LiveDashboard.Router

    scope "/dev" do
      pipe_through :browser

      live_dashboard "/dashboard", metrics: ListicWeb.Telemetry
      forward "/mailbox", Plug.Swoosh.MailboxPreview
    end
  end
end
