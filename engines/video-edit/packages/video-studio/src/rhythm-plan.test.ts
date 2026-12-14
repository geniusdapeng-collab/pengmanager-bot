import { describe, expect, it } from "vitest";
import { auditRhythmPlan, buildRhythmPlan, rhythmSfxPlacements, rhythmTrimFilters, type RhythmPlanInput } from "./rhythm-plan.js";
const plan = (): RhythmPlanInput => ({ profile: "fast-cut", segments: [
  { id: "cut", sourceId: "s1", inSeconds: 1, outSeconds: 1.5, role: "fast", cutReason: "hand reaches product" },
  { id: "reveal", sourceId: "s2", inSeconds: 0, outSeconds: 2, role: "hold", cutReason: "reveal useful scale" },
  { id: "rest", sourceId: "s3", inSeconds: 0, outSeconds: 3, role: "breath", cutReason: "listen to room tone" },
], soundCues: [{ kind: "ambience", atSeconds: 2.5, reason: "room tone preserves breathing moment" }] });
const codes = (p: RhythmPlanInput, o: Parameters<typeof auditRhythmPlan>[1] = {}) => auditRhythmPlan(p, o).issues.map((issue) => issue.code);
describe("source-bound editorial rhythm", () => {
  it("compiles the actual source intervals and output cuts", () => {
    const p = buildRhythmPlan(plan()); expect(p.totalSeconds).toBe(5.5); expect(p.cutTimesSeconds).toEqual([0.5, 2.5]);
    expect(p.segments[2]!.startSeconds).toBe(2.5); expect(p.inputSha256).toHaveLength(64);
  });
  it("declared planning cannot claim measured delivery", () => { expect(auditRhythmPlan(plan()).status).toBe("unverified"); });
  it("accepts the measured planned output and explicitly keeps aesthetic quality unverified", () => {
    const result = auditRhythmPlan(plan(), { sourceDurationsSeconds: { s1: 4, s2: 4, s3: 4 }, actualDurationsSeconds: [0.5, 2, 3] });
    expect(result.pass).toBe(true); expect(result.status).toBe("passed"); expect(result.evidence.artisticQuality).toBe("unverified");
  });
  it("rejects provider minimum duration masquerading as a half-second cut", () => { expect(codes(plan(), { actualDurationsSeconds: [4, 4, 4] })).toContain("RHYTHM_OUTPUT_DURATION_MISMATCH"); });
  it("rejects all-fast cuts and a missing breathing moment", () => {
    const p = plan(); p.segments = p.segments.map((s) => ({ ...s, outSeconds: s.inSeconds + 0.5, role: "fast" }));
    expect(codes(p)).toEqual(expect.arrayContaining(["RHYTHM_FAST_SLOW_MISSING", "RHYTHM_BREATH_MISSING"]));
  });
  it("rejects trimming a protected sentence or action", () => {
    const p = plan(); p.segments[0]!.protectedRanges = [{ inSeconds: 0.5, outSeconds: 2, kind: "speech", reason: "complete sentence" }];
    expect(codes(p)).toContain("RHYTHM_PROTECTED_CONTENT_CUT");
  });
  it("accepts an intact protected action", () => {
    const p = plan(); p.segments[2]!.protectedRanges = [{ inSeconds: 0, outSeconds: 3, kind: "action", reason: "door opens and settles" }]; expect(auditRhythmPlan(p).pass).toBe(true);
  });
  it("requires a measured entire source for a trim lock", () => {
    const p = plan(); p.segments[0]!.lockTrim = true; expect(codes(p, { sourceDurationsSeconds: { s1: 4, s2: 4, s3: 4 } })).toContain("RHYTHM_LOCKED_SOURCE_TRIMMED");
  });
  it("rejects unknown or exhausted sources and sequence-count mismatch", () => {
    const p = plan(); expect(codes(p, { sourceDurationsSeconds: { s1: 1, s2: 4 } })).toEqual(expect.arrayContaining(["RHYTHM_SOURCE_OVERRUN", "RHYTHM_SOURCE_UNMEASURED"]));
    expect(codes(p, { actualDurationsSeconds: [0.5] })).toContain("RHYTHM_OUTPUT_COUNT_MISMATCH");
  });
  it.each<{ segments: RhythmPlanInput["segments"] }>([
    { segments: [] },
    { segments: [{ id: "x", sourceId: "s", inSeconds: 0, outSeconds: 0 }] },
    { segments: [{ id: "x", sourceId: "s", inSeconds: -1, outSeconds: 1 }] },
    { segments: [{ id: "x", sourceId: "s", inSeconds: 0, outSeconds: NaN }] },
  ])("rejects invalid ranges %j", ({ segments }) => { expect(auditRhythmPlan({ segments }).pass).toBe(false); });
  it("rejects duplicate ids, unsupported profiles and duration conflicts", () => {
    const p = plan(); p.segments[1]!.id = p.segments[0]!.id; expect(auditRhythmPlan(p).pass).toBe(false);
    const q = plan(); q.segments[0]!.durationSeconds = 4; expect(auditRhythmPlan(q).pass).toBe(false);
    expect(auditRhythmPlan({ ...plan(), profile: "guess" as never }).pass).toBe(false);
  });
  it("does not mistake declared BPM or empty analysis for measured beats", () => {
    const p = plan(); p.beatEvidence = { status: "measured", sourceSha256: "", method: "metadata", beatTimesSeconds: [] }; p.segments[0]!.beatIndex = 0;
    expect(codes(p)).toEqual(expect.arrayContaining(["RHYTHM_BEAT_EVIDENCE_UNVERIFIED", "RHYTHM_BEAT_REFERENCE_INVALID"]));
  });
  it("checks cuts against source-bound measured beats", () => {
    const p = plan(); p.beatEvidence = { status: "measured", sourceSha256: "a".repeat(64), method: "onset pulse analysis", beatTimesSeconds: [0.5, 2.5] }; p.segments[0]!.beatIndex = 0;
    expect(auditRhythmPlan(p).evidence.beatAlignment).toBe("declared"); p.beatEvidence.beatTimesSeconds[0] = 0.9; expect(codes(p)).toContain("RHYTHM_BEAT_MISALIGNED");
  });
  it("rejects out-of-window sound and nonsensical tolerances", () => {
    const p = plan(); p.soundCues![0]!.atSeconds = 99; expect(codes(p)).toContain("RHYTHM_SOUND_CUE_INVALID");
    expect(codes(plan(), { frameToleranceSeconds: 4 })).toContain("RHYTHM_TOLERANCE_INVALID");
  });
  it("uniform natural scenes get an advisory instead of an aesthetic rejection", () => {
    const p = { segments: [0, 1, 2, 3].map((i) => ({ id: String(i), sourceId: String(i), inSeconds: 0, outSeconds: 4 })) };
    expect(auditRhythmPlan(p).pass).toBe(true); expect(codes(p)).toContain("RHYTHM_FLAT_DURATION");
  });
  it("preserves original 1x speech with equal picture/audio intervals", () => {
    const filters = rhythmTrimFilters({ inSeconds: 1, outSeconds: 1.5 });
    expect(filters.video).toBe("trim=start=1.000000:end=1.500000,setpts=PTS-STARTPTS"); expect(filters.audio).toBe("atrim=start=1.000000:end=1.500000,asetpts=PTS-STARTPTS"); expect(JSON.stringify(filters)).not.toMatch(/atempo|\*PTS|\/PTS/);
  });
  it("executes only authored synthetic cues and never fills all cuts with effects", () => {
    const p = plan(); p.soundCues!.push({ atSeconds: 0.5, kind: "impact", reason: "latch releases", gainDb: -24 });
    expect(rhythmSfxPlacements(p)).toEqual([{ atSec: 0.5, kind: "impact", reason: "latch releases", gainDb: -24 }]);
    expect(rhythmSfxPlacements(plan())).toEqual([]);
  });
  it("rejects an inaudible end-point cue and unsafe effect gain", () => {
    const p = plan(); p.soundCues = [{ atSeconds: 5.5, kind: "impact", reason: "too late" }]; expect(auditRhythmPlan(p).pass).toBe(false);
    p.soundCues = [{ atSeconds: 0.5, kind: "impact", reason: "too loud", gainDb: 10 }]; expect(() => rhythmSfxPlacements(p)).toThrow(/RHYTHM_SOUND_PLAN_INVALID/);
  });
});

describe("cut clock and editorial density", () => {
  it("checks measured cuts against the beat even when each clip and the film length are in tolerance", () => {
    const p = plan();
    p.beatEvidence = { status: "measured", sourceSha256: "a".repeat(64), method: "onsets", beatTimesSeconds: [2.5] };
    p.segments[1]!.beatIndex = 0;
    p.beatToleranceSeconds = 0.02;
    expect(auditRhythmPlan(p).pass).toBe(true);
    const result = auditRhythmPlan(p, { actualDurationsSeconds: [0.52, 2.02, 2.96] });
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "RHYTHM_BEAT_MISALIGNED", segmentId: "reveal" }));
    expect(result).toMatchObject({ status: "failed", outputClock: { cutTimesSeconds: [0.52, 2.54], totalSeconds: 5.5, maxDriftSeconds: 0.04 } });
    expect(auditRhythmPlan(p, { actualDurationsSeconds: [0.51, 2.01, 2.98] }).pass).toBe(true);
  });
  it("cannot claim a cut on the final end or twice on the same beat", () => {
    const p = plan();
    p.segments[2]!.beatIndex = 0;
    expect(codes(p)).toContain("RHYTHM_BEAT_REFERENCE_INVALID");
    const q: RhythmPlanInput = { segments: [0, 1, 2].map(i => ({ id: String(i), sourceId: "s", inSeconds: 0, outSeconds: 0.1, beatIndex: i < 2 ? 0 : undefined })),
      beatEvidence: { status: "measured", sourceSha256: "b".repeat(64), method: "onsets", beatTimesSeconds: [0.15] } };
    expect(codes(q)).toContain("RHYTHM_BEAT_REFERENCE_INVALID");
  });
  it("rejects incomplete output evidence, even when a sparse array has the right length", () => {
    for (const actualDurationsSeconds of [Array<number>(3), [0.5], [0.5, NaN, 3]]) {
      expect(auditRhythmPlan(plan(), { actualDurationsSeconds })).toMatchObject({
        pass: false, status: "failed", evidence: { timeline: "declared" }, outputClock: null,
      });
    }
    expect(auditRhythmPlan({ segments: Array(3) }).pass).toBe(false);
    expect(auditRhythmPlan({ segments: [{ id: "x", sourceId: "s", inSeconds: 0, outSeconds: 1e-7 }] }).pass).toBe(false);
  });
  it("flags accumulated drift without vetoing an unanchored edit and protects timed effects", () => {
    const p = plan(), actualDurationsSeconds = [0.53, 2.03, 3.03];
    const result = auditRhythmPlan(p, { actualDurationsSeconds });
    expect(result.pass).toBe(true);
    expect(result.issues).toContainEqual(expect.objectContaining({ code: "RHYTHM_CLOCK_DRIFT", severity: "advisory" }));
    p.soundCues = [{ atSeconds: 2.5, kind: "impact", reason: "door shut" }];
    expect(auditRhythmPlan(p, { actualDurationsSeconds }).pass).toBe(false);
    p.soundCues[0]!.atSeconds = 5.49;
    expect(codes(p, { actualDurationsSeconds: [0.5, 2, 2.98] })).toContain("RHYTHM_SOUND_CUE_INVALID");
  });
  it("does not use output frame tolerance to cut protected source speech", () => {
    const p = plan();
    p.segments[0]!.protectedRanges = [{ inSeconds: 0.99, outSeconds: 1.5, kind: "speech", reason: "first consonant" }];
    expect(codes(p, { frameToleranceSeconds: 0.2 })).toContain("RHYTHM_PROTECTED_CONTENT_CUT");
  });
  it("points to dense runs, stacked details and busy rests without requiring a creative retry", () => {
    const p: RhythmPlanInput = { profile: "cinematic", segments: [1, 0.9, 0.7, 0.45, 0.6, 2.1].map((duration, i) => ({
      id: String(i), sourceId: String(i), inSeconds: 0, outSeconds: duration, role: i === 5 ? "breath" : "story",
    })) };
    const speech = { inSeconds: 0, outSeconds: 0.8, kind: "speech" as const, reason: "spoken answer" };
    p.segments[0]!.protectedRanges = [speech, { ...speech, kind: "action", reason: "reveal the answer" }];
    p.segments[1]!.protectedRanges = [speech, speech];
    p.segments[5]!.protectedRanges = [speech, speech];
    const original = structuredClone(p);
    const result = auditRhythmPlan(p);
    expect(p).toEqual(original);
    expect(result.pass).toBe(true);
    expect(result.issues.map(i => [i.code, i.segmentId, i.severity])).toEqual([
      ["RHYTHM_STACKED_DETAILS", "0", "advisory"], ["RHYTHM_DENSE_RUN", "3", "advisory"],
    ]);
    p.segments[5]!.protectedRanges.push({ ...speech, inSeconds: 0.6, outSeconds: 1.9 });
    expect(codes(p)).toContain("RHYTHM_BUSY_BREATH");
  });
});
