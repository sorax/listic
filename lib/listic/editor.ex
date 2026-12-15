defmodule Listic.Editor do
  @moduledoc """
  Ein Bearbeiter: eine Person, die für die anderen an Name und Farbe
  erkennbar ist.

  Bis zur Anmeldung über Keycloak bekommt jeder Besucher einen zufälligen
  Bearbeiter mit deutschem Vornamen und einer Farbe aus einer festen Palette.
  """

  @enforce_keys [:id, :name, :color]
  defstruct [:id, :name, :color]

  @type t :: %__MODULE__{id: String.t(), name: String.t(), color: String.t()}

  @names ~w(
    Anna Ben Clara David Emil Frieda Greta Hannes Ida Jonas Karla Lotte
    Lukas Mathilde Mia Noah Oskar Paula Rosa Simon Thea Till Vera Wilhelm
  )

  # Tailwind 600 tones: readable as text on white and as cursor colour.
  @palette ~w(#dc2626 #ea580c #ca8a04 #16a34a #0d9488 #2563eb #7c3aed #db2777)

  # The name lives in the session cookie, which holds at most 4 KB. A
  # character may consist of any number of code points, so the name is
  # bounded in bytes as well: 40 characters of up to 4 bytes each.
  @max_name_length 40
  @max_name_bytes 160

  @doc "Die größte Länge eines Namens in Zeichen."
  @spec max_name_length() :: pos_integer()
  def max_name_length, do: @max_name_length

  @doc "Die feste Palette der Bearbeiter-Farben."
  @spec palette() :: [String.t()]
  def palette, do: @palette

  @doc """
  Gibt dem Bearbeiter einen neuen Namen; ID und Farbe bleiben.

  Leerzeichen am Rand fallen weg, und ein längerer Name wird auf
  `max_name_length/0` Zeichen gekürzt. Zeichen aus vielen kombinierenden
  Codepoints kürzen ihn darüber hinaus auf höchstens 160 Bytes; ein Zeichen,
  das nicht mehr ganz hineinpasst, fällt weg. Ein Name, der danach leer ist,
  wird nicht übernommen.
  """
  @spec rename(t(), String.t()) :: {:ok, t()} | {:error, :blank}
  def rename(%__MODULE__{} = editor, name) when is_binary(name) do
    case name |> String.trim() |> truncate() |> String.trim() do
      "" -> {:error, :blank}
      name -> {:ok, %{editor | name: name}}
    end
  end

  defp truncate(name) do
    name
    |> Stream.unfold(&String.next_grapheme/1)
    |> Enum.take(@max_name_length)
    |> Enum.reduce_while("", fn grapheme, acc ->
      if byte_size(acc) + byte_size(grapheme) <= @max_name_bytes,
        do: {:cont, acc <> grapheme},
        else: {:halt, acc}
    end)
  end

  @doc "Ein neuer Bearbeiter mit zufälliger ID, zufälligem Namen und zufälliger Farbe."
  @spec random() :: t()
  def random do
    %__MODULE__{
      id: Ecto.UUID.generate(),
      name: Enum.random(@names),
      color: Enum.random(@palette)
    }
  end
end
