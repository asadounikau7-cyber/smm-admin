import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { grabFrames, judgeFrames } from "./frameCheck";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe("frame check", () => {
  it.skipIf(!hasFfmpeg)("grabs small JPEG frames spread over an episode", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "fc-")), "v.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=540x960:rate=10:duration=6", "-pix_fmt", "yuv420p", "-y", file]);
    const frames = await grabFrames(file, 6, 3);
    expect(frames).toHaveLength(3);
    for (const f of frames) expect(f.subarray(0, 2).toString("hex")).toBe("ffd8"); // JPEG
  });

  const fake = (r: unknown) => ({ beta: { messages: { parse: async () => r } } }) as unknown as Anthropic;

  it("a refusal or an unreadable answer counts as a doubt", async () => {
    expect((await judgeFrames([Buffer.from("x")], fake({ stop_reason: "refusal", stop_details: { category: "general_harms" }, parsed_output: null }))).verdict).toBe("unsure");
    expect((await judgeFrames([Buffer.from("x")], fake({ stop_reason: "end_turn", parsed_output: null }))).verdict).toBe("unsure");
    expect((await judgeFrames([Buffer.from("x")], fake({ stop_reason: "end_turn", parsed_output: { verdict: "no_children", reason: "adults only" } }))).verdict).toBe("no_children");
  });
});
