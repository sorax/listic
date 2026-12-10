defmodule ListicWeb.PageController do
  use ListicWeb, :controller

  def home(conn, _params) do
    render(conn, :home)
  end
end
