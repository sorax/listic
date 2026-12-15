defmodule Listic.EditorTest do
  use ExUnit.Case, async: true

  alias Listic.Editor

  # "a" with ten combining acute accents (U+0301): one character, 21 bytes.
  @heavy_character "a" <> String.duplicate("́", 10)

  describe "rename/2" do
    test "begrenzt einen Namen aus kombinierenden Zeichen auch nach Bytes" do
      {:ok, editor} = Editor.rename(Editor.random(), String.duplicate(@heavy_character, 40))

      # 7 × 21 = 147 bytes fit into 160 bytes, an eighth character would not.
      assert editor.name == String.duplicate(@heavy_character, 7)
    end

    test "lässt ein einzelnes übergroßes Zeichen am Ende weg" do
      oversized = "a" <> String.duplicate("́", 5000)

      assert {:ok, %Editor{name: "Anna"}} = Editor.rename(Editor.random(), "Anna" <> oversized)
    end

    test "übernimmt einen Namen nicht, von dem nach der Begrenzung nichts bleibt" do
      oversized = "a" <> String.duplicate("́", 5000)

      assert {:error, :blank} = Editor.rename(Editor.random(), oversized)
    end
  end
end
