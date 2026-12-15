defmodule Listic.OutlinesCreateRollbackTest do
  # Nicht async: Der Test ändert vorübergehend die Tabelle `items`, und das
  # ALTER TABLE sperrt sie bis zum Ende der Sandbox-Transaktion.
  use Listic.DataCase, async: false

  alias Listic.Outlines

  describe "create_outline/0" do
    test "lässt keine Liste ohne Eintrag zurück, wenn der erste Eintrag scheitert" do
      Listic.Repo.query!(
        "ALTER TABLE items ADD CONSTRAINT items_test_reject_all CHECK (false) NOT VALID"
      )

      assert {:error, _} = Outlines.create_outline()
      assert Outlines.list_outlines!() == []
    end
  end
end
