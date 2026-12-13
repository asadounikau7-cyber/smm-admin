import { describe, expect, it } from "vitest";
import { themeRank } from "./themes";

describe("themes", () => {
  it("puts CEO, revenge, mafia and marriage stories first and fantasy last", () => {
    expect(themeRank({ title: "Sorry CEO, Your Ex-Wife Is Untouchable" })).toBe(0);
    expect(themeRank({ title: "The Mafia Don's Maid" })).toBe(0);
    expect(themeRank({ title: "Racing Hearts" })).toBe(1);
    expect(themeRank({ title: "Don't Look Back" })).toBe(1);
    expect(themeRank({ title: "The Alpha's Rejected Luna" })).toBe(2);
    expect(themeRank({ title: "Accidental Consort for the Dragon King" })).toBe(2);
    expect(themeRank({ title: "Drowned Bride, Billionaire Queen" })).toBe(1); // both: neutral
    expect(themeRank({ title: "Racing Hearts", hookTitle: "He married her for revenge" })).toBe(0);
  });
});
