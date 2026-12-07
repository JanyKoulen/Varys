import { describe, expect, it } from "vitest";
import { customEventNameProblem } from "../../src/core/events.js";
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

  it("goes by a short hash of a name in another script, the same for any spelling of it", () => {
    expect(personKey("李娜")).toMatch(/^p_[0-9a-f]{6}$/);
    expect(personKey("Аня")).toMatch(/^p_[0-9a-f]{6}$/);
    expect(personKey("李娜")).not.toBe(personKey("王芳"));
    expect(personKey("АНЯ ")).toBe(personKey("Аня"));
    // The Latin part alone would give both the same key.
    expect(personKey("李 Li")).toMatch(/^li_[0-9a-f]{6}$/);
    expect(personKey("李 Li")).not.toBe(personKey("Li"));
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
  });

  it("takes a name in any script", () => {
    expect(personNameSchema.parse("李娜")).toBe("李娜");
    expect(personNameSchema.safeParse("Аня").success).toBe(true);
  });
});

describe("arrival events", () => {
  it("are named after the person, and say who and how sure", () => {
    expect(personArrivedEvent("Åsa")).toBe("asa_arrived");
    expect(personArrivedEvent("Mary Jane")).toBe("mary_jane_arrived");
    const li = personArrivedEvent("李娜");
    expect(li).toMatch(/^p_[0-9a-f]{6}_arrived$/);
    expect(customEventNameProblem(li)).toBeUndefined();
    expect(personEventText(li, "李娜, 90% sure")).toEqual({
      text: "saw 李娜 arrive",
      detail: "90% sure",
    });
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
