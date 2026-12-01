import { describe, expect, it } from "vitest";
import { decide, type ConfidenceConfig, type DecisionInput } from "./confidence-policy";

const config: ConfidenceConfig = { version: 1, aiAutoPostThresholdBp: 9000 };
const disabled: ConfidenceConfig = { version: 1, aiAutoPostThresholdBp: 10001 };
const clear: DecisionInput = {
  extractionUsable: true,
  invariantsPass: true,
  accountMappingUnambiguous: true,
  unresolvedDuplicateCandidate: false,
  parsersConflict: false,
  source: "deterministicParser",
  confidenceBp: 0,
  retriedAfterUnknownInChain: false,
  currencySupported: true,
  userConfirmed: false,
  kindKnown: true,
  dateKnown: true,
  typedCashNote: false,
};
const ai: DecisionInput = { ...clear, source: "ai", confidenceBp: 10000 };
const typed: DecisionInput = { ...ai, confidenceBp: 0, typedCashNote: true };
const invalidConfig = expect.objectContaining({ code: "invalidConfig" }) as Error;

describe("decide", () => {
  it("a typed cash note auto-posts with no AI confidence", () => {
    expect(decide(typed, disabled)).toEqual({ outcome: "autoPost", rule: "typedCashNote" });
  });
  it("a typed cash note waits when typedCashAutoPost is false", () => {
    expect(decide(typed, { ...disabled, typedCashAutoPost: false })).toEqual({
      outcome: "needsClarification",
      rule: "aiBelowThreshold",
    });
  });
  it.each([
    [{ unresolvedDuplicateCandidate: true }, "duplicateCandidateUnresolved"],
    [{ dateKnown: false }, "dateUnknown"],
    [{ accountMappingUnambiguous: false }, "accountMappingAmbiguous"],
  ])("a typed cash note does not override %o", (override, rule) => {
    expect(decide({ ...typed, ...override }, disabled)).toEqual({
      outcome: "needsClarification",
      rule,
    });
  });
  it("a user confirmation auto-posts an AI candidate below the threshold", () => {
    expect(decide({ ...ai, confidenceBp: 100, userConfirmed: true }, config)).toEqual({
      outcome: "autoPost",
      rule: "userConfirmed",
    });
  });
  it("a user confirmation overrides a retried-after-unknown chain, because that is why it asked", () => {
    expect(
      decide({ ...clear, retriedAfterUnknownInChain: true, userConfirmed: true }, config),
    ).toEqual({ outcome: "autoPost", rule: "userConfirmed" });
  });
  it.each([
    [{ invariantsPass: false }, "needsClarification", "invariantsFailed"],
    [{ extractionUsable: false }, "failed", "extractionUnusable"],
    [{ currencySupported: false }, "needsClarification", "currencyUnsupported"],
    [{ kindKnown: false }, "needsClarification", "kindUnknown"],
    [{ dateKnown: false }, "needsClarification", "dateUnknown"],
    [{ accountMappingUnambiguous: false }, "needsClarification", "accountMappingAmbiguous"],
    [{ unresolvedDuplicateCandidate: true }, "needsClarification", "duplicateCandidateUnresolved"],
  ])("a user confirmation does not override %o", (override, outcome, rule) => {
    expect(decide({ ...clear, ...override, userConfirmed: true }, config)).toEqual({
      outcome,
      rule,
    });
  });
  it("a parser conflict asks first, and the user's confirmation of the shown reading answers it", () => {
    expect(decide({ ...clear, parsersConflict: true }, config)).toEqual({ outcome: "needsClarification", rule: "parsersConflict" });
    expect(decide({ ...clear, parsersConflict: true, userConfirmed: true }, config)).toEqual({ outcome: "autoPost", rule: "userConfirmed" });
  });
  it("an unsupported currency asks, and comes after the invariants rule", () => {
    expect(decide({ ...clear, currencySupported: false }, config)).toEqual({
      outcome: "needsClarification",
      rule: "currencyUnsupported",
    });
    expect(decide({ ...clear, currencySupported: false, invariantsPass: false }, config)).toEqual({
      outcome: "needsClarification",
      rule: "invariantsFailed",
    });
  });
  it("auto-posts a clear deterministic match", () => {
    expect(decide(clear, config)).toEqual({ outcome: "autoPost", rule: "deterministicClear" });
  });
  it("never auto-posts AI output with a disabled threshold", () => {
    expect(decide(ai, disabled)).toEqual({
      outcome: "needsClarification",
      rule: "aiBelowThreshold",
    });
  });
  it("auto-posts AI output at the threshold", () => {
    expect(decide({ ...ai, confidenceBp: 9000 }, config)).toEqual({
      outcome: "autoPost",
      rule: "aiAboveThreshold",
    });
  });
  it("asks about AI output just below the threshold", () => {
    expect(decide({ ...ai, confidenceBp: 8999 }, config)).toEqual({
      outcome: "needsClarification",
      rule: "aiBelowThreshold",
    });
  });

  it.each([
    ["deterministic", clear],
    ["AI at full confidence", ai],
  ])("never auto-posts a retried-after-unknown chain (%s)", (_n, base) => {
    expect(decide({ ...base, retriedAfterUnknownInChain: true }, config)).toEqual({
      outcome: "needsClarification",
      rule: "retriedAfterUnknown",
    });
  });
  it.each([
    ["deterministic", clear],
    ["AI at full confidence", ai],
  ])("never auto-posts conflicting parsers (%s)", (_n, base) => {
    expect(decide({ ...base, parsersConflict: true }, config)).toEqual({
      outcome: "needsClarification",
      rule: "parsersConflict",
    });
  });

  it.each([
    [{ extractionUsable: false }, "extractionUnusable"],
  ])("fails %o", (o, rule) => {
    expect(decide({ ...clear, ...o }, config)).toEqual({ outcome: "failed", rule });
  });
  it.each([
    // A mapping the posting rules refuse goes back to the user, never to a dead end.
    [{ invariantsPass: false }, "invariantsFailed"],
    [{ accountMappingUnambiguous: false }, "accountMappingAmbiguous"],
    [{ unresolvedDuplicateCandidate: true }, "duplicateCandidateUnresolved"],
  ])("asks about %o", (o, rule) => {
    expect(decide({ ...clear, ...o }, config)).toEqual({ outcome: "needsClarification", rule });
  });

  describe("precedence", () => {
    const mapping = { accountMappingUnambiguous: false };
    const dup = { unresolvedDuplicateCandidate: true };
    const conflict = { parsersConflict: true };
    const retried = { retriedAfterUnknownInChain: true };
    it.each([
      [
        "unusable extraction over invariants",
        { extractionUsable: false, invariantsPass: false },
        "failed",
        "extractionUnusable",
      ],
      [
        "invariants over parsersConflict",
        { invariantsPass: false, ...conflict },
        "needsClarification",
        "invariantsFailed",
      ],
      [
        "failed over retried",
        { extractionUsable: false, ...retried },
        "failed",
        "extractionUnusable",
      ],
      ["invariants over mapping", { invariantsPass: false, ...mapping }, "needsClarification", "invariantsFailed"],
      [
        "parsersConflict over retried",
        { ...conflict, ...retried },
        "needsClarification",
        "parsersConflict",
      ],
      [
        "parsersConflict over mapping",
        { ...conflict, ...mapping },
        "needsClarification",
        "parsersConflict",
      ],
      [
        "parsersConflict over duplicate",
        { ...conflict, ...dup },
        "needsClarification",
        "parsersConflict",
      ],
      [
        "retried over mapping",
        { ...retried, ...mapping },
        "needsClarification",
        "retriedAfterUnknown",
      ],
      [
        "retried over duplicate",
        { ...retried, ...dup },
        "needsClarification",
        "retriedAfterUnknown",
      ],
      [
        "mapping over duplicate",
        { ...mapping, ...dup },
        "needsClarification",
        "accountMappingAmbiguous",
      ],
      [
        "mapping over AI threshold",
        { ...mapping, source: "ai" as const, confidenceBp: 10000 },
        "needsClarification",
        "accountMappingAmbiguous",
      ],
      [
        "duplicate over AI threshold",
        { ...dup, source: "ai" as const, confidenceBp: 10000 },
        "needsClarification",
        "duplicateCandidateUnresolved",
      ],
    ])("%s", (_n, o, outcome, rule) => {
      expect(decide({ ...clear, ...o }, config)).toEqual({ outcome, rule });
    });
  });

  it.each([-1, 10001, 50.5, Number.NaN])("rejects confidence %s", (confidenceBp) => {
    expect(() => decide({ ...clear, confidenceBp }, config)).toThrow(invalidConfig);
  });
  it.each([-1, 10002, 9000.5, Number.NaN])("rejects threshold %s", (aiAutoPostThresholdBp) => {
    expect(() => decide(clear, { version: 1, aiAutoPostThresholdBp })).toThrow(invalidConfig);
  });
});
