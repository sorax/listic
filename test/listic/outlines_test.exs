defmodule Listic.OutlinesTest do
  use Listic.DataCase, async: true

  alias Listic.Outlines

  describe "create_outline!/0" do
    test "legt eine Liste mit leerem Titel und genau einem leeren Eintrag an" do
      outline = Outlines.create_outline!()

      assert %{title: "", items: [item]} = Outlines.get_outline!(outline.id, load: [:items])
      assert item.text == ""
      assert item.parent_id == nil
      assert item.checked == false
      assert item.deleted_at == nil
    end
  end
end
