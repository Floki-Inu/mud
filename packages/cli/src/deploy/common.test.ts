import { describe, expect, it } from "vitest";
import { supportedWorldVersions } from "./common";

describe("supportedWorldVersions", () => {
  it("supports the native selector and System lifecycle protocol", () => {
    expect(supportedWorldVersions).toContain("2.1.0");
  });
});
