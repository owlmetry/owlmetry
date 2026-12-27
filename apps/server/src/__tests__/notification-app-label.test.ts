import { describe, it, expect } from "vitest";
import { formatAppLabel } from "../services/notifications/app-label.js";

describe("formatAppLabel", () => {
  it("names a single app once, however many issues it has", () => {
    expect(formatAppLabel(["Demo", "Demo"])).toBe("Demo");
  });

  it("names both apps when there are two", () => {
    expect(formatAppLabel(["Demo", "Demo Backend", "Demo"])).toBe("Demo and Demo Backend");
  });

  it("collapses three or more apps to the first plus a count", () => {
    expect(formatAppLabel(["Demo", "Demo Backend", "Demo Android"])).toBe("Demo +2 more");
  });
});
