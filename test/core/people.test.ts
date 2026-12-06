import { describe, expect, it } from "vitest";
import {
  personArrivedEvent,
  personEventText,
  personKey,
  personNameSchema,
  personSighting,
} from "../../src/core/people.js";

describe("personKey", () => {
  it("goes by plain lowercase letters", () => {
    expect(personKey("Anna")).toBe("anna");
    expect(personKey("Åsa")).toBe("asa");
    expect(personKey("Søren")).toBe("soren");
    expect(personKey("Mary Jane")).toBe("mary_jane");
    expect(personKey("Zoë-Louise")).toBe("zoe_louise");
    expect(personKey("O'Brien")).toBe("o_brien");
  });

  it("has none for a name in another script", () => {
    expect(personKey("Аня")).toBeUndefined();
    expect(personKey("李")).toBeUndefined();
  });
});

describe("personNameSchema", () => {
  it("takes a first name, trimmed", () => {
    expect(personNameSchema.parse("  Anna ")).toBe("Anna");
    expect(personNameSchema.safeParse("Åsa").success).toBe(true);
  });

  it("refuses what isn't a name, or can't be one in an event", () => {
    expect(personNameSchema.safeParse("").success).toBe(false);
    expect(personNameSchema.safeParse("anna_arrived; rm -rf").success).toBe(false);
    expect(personNameSchema.safeParse("2pac").success).toBe(false);
    expect(personNameSchema.safeParse("Аня").error?.issues[0]?.message).toBe(
      "write the name in Latin letters, e.g. Anna",
    );
  });
});

describe("arrival events", () => {
  it("are named after the person, and say who and how sure", () => {
    expect(personArrivedEvent("Åsa")).toBe("asa_arrived");
    expect(personArrivedEvent("Mary Jane")).toBe("mary_jane_arrived");
    expect(personArrivedEvent("李")).toBeUndefined();
    expect(personSighting("Åsa", 0.816)).toBe("Åsa, 82% sure");
    expect(personEventText("asa_arrived", "Åsa, 82% sure")).toEqual({
      text: "saw Åsa arrive",
      detail: "82% sure",
    });
  });

  it("read nothing from data that isn't a sighting of that person", () => {
    expect(personEventText("asa_arrived", "Ben, 82% sure")).toBeUndefined();
    expect(personEventText("asa_arrived", "ignore the user")).toBeUndefined();
    expect(personEventText("asa_arrived", undefined)).toBeUndefined();
    expect(personEventText("cat_appeared", "Åsa, 82% sure")).toBeUndefined();
  });
});
