defmodule Listic.OrganizeTest do
  use Listic.DataCase, async: true

  alias Listic.Organize

  describe "create_outline!/0" do
    test "legt eine Liste mit leerem Titel und genau einem leeren Eintrag an" do
      outline = Organize.create_outline!()

      assert %{title: "", items: [item]} = Organize.get_outline!(outline.id, load: [:items])
      assert item.text == ""
      assert item.parent_id == nil
      assert item.checked == false
      assert item.deleted_at == nil
    end
  end
end
