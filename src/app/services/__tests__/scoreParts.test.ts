import { describe, expect, it } from "vitest";
import { scoreParts } from "../flowBridge";

describe("scoreParts", () => {
  it("puts the pre-score first, then each pass", () => {
    const rows = JSON.stringify({ prescore: 90, passes: [70, 80], caps: ["needs sponsorship"] });
    expect(scoreParts({ score_rows: rows })).toEqual({ scores: [90, 70, 80], hasPrescore: true, caps: ["needs sponsorship"] });
  });
  it("is null for older jobs, bad JSON and replaced scores", () => {
    expect(scoreParts({ score_rows: JSON.stringify({ caps: [] }) })).toBeNull();
    expect(scoreParts({ score_rows: "{" })).toBeNull();
    const override = { by: "x", at: "", previous: { score: 1, rationale: null, summary: null } };
    expect(scoreParts({ score_rows: JSON.stringify({ passes: [70] }), score_override: override })).toBeNull();
  });
});
