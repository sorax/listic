defmodule Listic.Organize.Outline.SyncCasesTest do
  @moduledoc """
  Läuft die gemeinsame Fallsammlung `test/fixtures/sync_cases.json` durch,
  dieselbe Datei, die auch `node --test` liest (`assets/test/sync/cases.test.mjs`).

  Die Datei hat zwei Listen. Stand und Änderungen stehen darin in ihrer
  JSON-Form (`Listic.Organize.Outline.Sync.State`, `Listic.Organize.Outline.Sync`).

  - `apply`: `name`, `state`, `change` und entweder `expected` (der Stand
    danach) oder `rejected` (der Grund der Ablehnung).
  - `transform`: `name`, `state`, die Änderungen `a` und `b`, `first` (`"a"`
    oder `"b"`, die früher eingereihte) und `expected` mit beiden angepassten
    Fassungen unter `a` und `b`. Zusätzlich müssen beide Wege vom Stand aus
    zum selben Stand führen. Ein Fall ohne `state` prüft nur die Fassungen,
    für Änderungen, von denen auf jedem Stand eine nicht gilt.
  """
  use ExUnit.Case, async: true

  alias Listic.Organize.Outline.Sync
  alias Listic.Organize.Outline.Sync.State

  @path Path.expand("../../../fixtures/sync_cases.json", __DIR__)
  @external_resource @path
  @cases @path |> File.read!() |> Jason.decode!()

  describe "Anwenden" do
    for %{"name" => name} = example <- @cases["apply"] do
      @example example
      test name do
        run_apply(@example)
      end
    end
  end

  describe "Nachziehen" do
    for %{"name" => name} = example <- @cases["transform"] do
      @example example
      test name do
        run_transform(@example)
      end
    end
  end

  defp run_apply(%{"state" => state, "change" => change} = example) do
    result = Sync.apply_change(State.from_wire(state), change)

    case example do
      %{"expected" => expected} ->
        assert {:ok, new_state} = result
        assert State.to_wire(new_state) == State.to_wire(State.from_wire(expected))

      %{"rejected" => reason} ->
        assert {:error, actual} = result
        assert Atom.to_string(actual) == reason
    end
  end

  # Prüft beide Fassungen und, wenn der Fall einen Stand hat, dass beide Wege
  # zum selben Stand führen: erst die frühere, dann die nachgezogene spätere,
  # oder erst die spätere, dann die nachgezogene frühere.
  defp run_transform(%{"first" => first, "expected" => expected} = example) do
    second = if first == "a", do: "b", else: "a"
    earlier = example[first]
    later = example[second]

    {earlier_after, later_after} = Sync.transform(earlier, later)

    assert earlier_after == expected[first]
    assert later_after == expected[second]

    if state = example["state"] do
      assert_converges(State.from_wire(state), {earlier, later_after}, {later, earlier_after})
    end
  end

  defp assert_converges(state, {earlier, later_after}, {later, earlier_after}) do
    assert {:ok, via_earlier} = Sync.apply_change(state, earlier)
    assert {:ok, via_earlier} = Sync.apply_change(via_earlier, later_after)
    assert {:ok, via_later} = Sync.apply_change(state, later)
    assert {:ok, via_later} = Sync.apply_change(via_later, earlier_after)
    assert via_earlier == via_later
  end
end
