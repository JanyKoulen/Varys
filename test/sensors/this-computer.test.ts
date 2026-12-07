import { describe, expect, it } from "vitest";
import {
  isOwnAudio,
  isThisComputer,
  thisComputerDevices,
} from "../../src/sensors/this-computer.js";

describe("this computer", () => {
  it("knows its own audio and the console page as this computer", () => {
    expect(["mac-audio", "computer-audio", "computer"].map(isThisComputer)).toEqual([
      true,
      true,
      true,
    ]);
    expect(isThisComputer("p1")).toBe(false);
    expect(isOwnAudio("computer")).toBe(false);
  });

  it("lists its audio that is on, then the console page", () => {
    expect(thisComputerDevices((id) => id === "computer-audio")).toEqual([
      { id: "computer-audio", name: "Computer speakers and mic" },
      { id: "computer", name: "This computer" },
    ]);
    expect(thisComputerDevices(() => true).map(({ id }) => id)).toEqual([
      "mac-audio",
      "computer-audio",
      "computer",
    ]);
  });
});
