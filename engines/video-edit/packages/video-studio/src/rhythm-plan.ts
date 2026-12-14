/** Editorial rhythm is measured on the finished timeline, independently of provider clip length. */
import { createHash } from "node:crypto";

export const RHYTHM_PLAN_VERSION = "editorial-rhythm/v1";
export type RhythmProfile = "natural" | "fast-cut" | "cinematic";
export type RhythmRole = "fast" | "hold" | "breath" | "story";
export interface RhythmSegment {
  id: string; sourceId: string; inSeconds: number; outSeconds: number; durationSeconds?: number;
  role?: RhythmRole; cutReason?: string; beatIndex?: number;
  /** Explicit source intervals that must survive intact: a spoken sentence or complete action. */
  protectedRanges?: Array<{ inSeconds: number; outSeconds: number; kind: "speech" | "action"; reason: string }>;
  lockTrim?: boolean;
}
export interface RhythmBeatEvidence {
  status: "measured" | "unverified"; sourceSha256: string; method: string;
  beatTimesSeconds: number[]; /** Times already mapped onto this output timeline. */
  confidence?: number;
}
export interface RhythmSoundCue {
  atSeconds: number; kind: "impact" | "whoosh" | "ambience" | "silence" | "music-entry" | "music-exit";
  reason: string; gainDb?: number;
}
export interface RhythmPlanInput {
  profile?: RhythmProfile; segments: RhythmSegment[]; beatEvidence?: RhythmBeatEvidence;
  soundCues?: RhythmSoundCue[]; beatToleranceSeconds?: number;
}
export interface RhythmPlan {
  version: typeof RHYTHM_PLAN_VERSION; profile: RhythmProfile; inputSha256: string;
  totalSeconds: number; cutTimesSeconds: number[];
  segments: Array<RhythmSegment & { durationSeconds: number; startSeconds: number; endSeconds: number }>;
  beatEvidence: RhythmBeatEvidence | null; soundCues: RhythmSoundCue[];
}
export interface RhythmIssue { code: string; severity: "error" | "advisory"; segmentId: string | null; detail: string }
export interface RhythmAudit {
  version: typeof RHYTHM_PLAN_VERSION; pass: boolean; status: "passed" | "failed" | "unverified";
  plan: RhythmPlan | null; issues: RhythmIssue[];
  /** Output intervals measured before any transition overlap, independent of the authored plan. */
  outputClock: { cutTimesSeconds: number[]; totalSeconds: number; maxDriftSeconds: number } | null;
  evidence: { timeline: "declared" | "measured"; artisticQuality: "unverified"; beatAlignment: "declared" | "unverified" };
}
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const round = (value: number): number => Number(value.toFixed(6));
const FAST_SECONDS = 1.2;
const REST_SECONDS = 1.5;
// Source boundaries are written to the trim filters with microsecond precision.
const SOURCE_EPSILON = 0.000001;

/** Strictly compile declared ranges. No automatic speed changes, source padding, or invented beats. */
export function buildRhythmPlan(input: RhythmPlanInput): RhythmPlan {
  if (!input || typeof input !== "object" || !Array.isArray(input.segments) || !input.segments.length) throw new Error("RHYTHM_SEGMENTS_REQUIRED");
  if (input.profile !== undefined && !["natural", "fast-cut", "cinematic"].includes(input.profile)) throw new Error("RHYTHM_PROFILE_INVALID");
  let cursor = 0;
  const seen = new Set<string>();
  const segments = Array.from(input.segments, (segment) => {
    if (!segment || typeof segment !== "object" || typeof segment.id !== "string" || !segment.id.trim() || seen.has(segment.id)
      || typeof segment.sourceId !== "string" || !segment.sourceId.trim()) throw new Error("RHYTHM_SEGMENT_ID_INVALID");
    seen.add(segment.id);
    if (!finite(segment.inSeconds) || !finite(segment.outSeconds) || segment.inSeconds < 0 || segment.outSeconds <= segment.inSeconds) throw new Error(`RHYTHM_SOURCE_RANGE_INVALID: ${segment.id}`);
    const durationSeconds = round(segment.outSeconds - segment.inSeconds);
    if (segment.durationSeconds !== undefined && (!finite(segment.durationSeconds) || Math.abs(segment.durationSeconds - durationSeconds) > 0.002)) throw new Error(`RHYTHM_DURATION_CONFLICT: ${segment.id}`);
    if (segment.role !== undefined && !["fast", "hold", "breath", "story"].includes(segment.role)) throw new Error(`RHYTHM_ROLE_INVALID: ${segment.id}`);
    const startSeconds = cursor; cursor = round(cursor + durationSeconds);
    if (!finite(cursor) || cursor <= startSeconds || round(segment.outSeconds) <= round(segment.inSeconds)) throw new Error(`RHYTHM_SOURCE_RANGE_INVALID: ${segment.id}`);
    return { ...segment, durationSeconds, startSeconds, endSeconds: cursor };
  });
  return { version: RHYTHM_PLAN_VERSION, profile: input.profile ?? "natural", inputSha256: digest(input), totalSeconds: cursor,
    cutTimesSeconds: segments.slice(0, -1).map((segment) => segment.endSeconds), segments,
    beatEvidence: input.beatEvidence ?? null, soundCues: input.soundCues ?? [] };
}

/** Use only time-coded evidence. Absence of annotations says nothing about visual complexity. */
function densityAdvice(plan: RhythmPlan): RhythmIssue[] {
  const issues: RhythmIssue[] = [];
  let shortRun = 0;
  for (const segment of plan.segments) {
    const advise = (code: string, detail: string) => issues.push({ code, detail, segmentId: segment.id, severity: "advisory" });
    shortRun = segment.durationSeconds <= FAST_SECONDS ? shortRun + 1 : 0;
    if (shortRun === 4) advise("RHYTHM_DENSE_RUN", `Four consecutive short shots by ${segment.endSeconds}s. Check whether to hold the result before the next detail.`);
    const ranges = [...(segment.protectedRanges ?? [])].sort((a, b) => a.inSeconds - b.inSeconds);
    let end = segment.inSeconds, occupied = 0;
    // Plan and source protections may overlap or describe the same action twice.
    for (const range of ranges) {
      occupied += Math.max(0, range.outSeconds - Math.max(end, range.inSeconds));
      end = Math.max(end, range.outSeconds);
    }
    if (shortRun && ranges.some(r => r.kind === "speech") && ranges.some(r => r.kind === "action")) {
      advise("RHYTHM_STACKED_DETAILS", `Speech and action share ${segment.durationSeconds}s. Check readability or give the reveal its own hold.`);
    }
    if (segment.role === "breath" && (segment.durationSeconds < REST_SECONDS || occupied >= 0.8 * segment.durationSeconds)) {
      advise("RHYTHM_BUSY_BREATH", `Declared rest lasts ${segment.durationSeconds}s with ${round(occupied)}s of protected action or speech. Review the pause after the action.`);
    }
  }
  return issues;
}

/** Errors concern verifiable contracts; editorial suggestions never masquerade as visual review. */
export function auditRhythmPlan(input: RhythmPlanInput, options: {
  sourceDurationsSeconds?: Record<string, number>; actualDurationsSeconds?: number[]; frameToleranceSeconds?: number;
} = {}): RhythmAudit {
  const issues: RhythmIssue[] = [];
  const issue = (code: string, severity: RhythmIssue["severity"], detail: string, segmentId: string | null = null): void => { issues.push({ code, severity, detail, segmentId }); };
  let plan: RhythmPlan;
  try { plan = buildRhythmPlan(input); } catch (error) {
    issue("RHYTHM_INPUT_INVALID", "error", error instanceof Error ? error.message : String(error));
    return { version: RHYTHM_PLAN_VERSION, pass: false, status: "failed", plan: null, outputClock: null, issues,
      evidence: { timeline: "declared", artisticQuality: "unverified", beatAlignment: "unverified" } };
  }
  const tolerance = options.frameToleranceSeconds ?? 0.05;
  if (!finite(tolerance) || tolerance < 0 || tolerance > 0.2) issue("RHYTHM_TOLERANCE_INVALID", "error", "Frame tolerance must be between 0 and 0.2 seconds");
  const safeTolerance = finite(tolerance) && tolerance >= 0 && tolerance <= 0.2 ? tolerance : 0.05;
  for (const segment of plan.segments) {
    const sourceDuration = options.sourceDurationsSeconds?.[segment.sourceId];
    if (options.sourceDurationsSeconds && (!finite(sourceDuration) || sourceDuration <= 0)) issue("RHYTHM_SOURCE_UNMEASURED", "error", "Source duration has no current probe evidence", segment.id);
    else if (sourceDuration !== undefined && segment.outSeconds > sourceDuration + safeTolerance) issue("RHYTHM_SOURCE_OVERRUN", "error", `Source ends at ${sourceDuration}s; requested out point is ${segment.outSeconds}s`, segment.id);
    if (segment.lockTrim && (segment.inSeconds > SOURCE_EPSILON || sourceDuration !== undefined && Math.abs(segment.outSeconds - sourceDuration) > SOURCE_EPSILON)) issue("RHYTHM_LOCKED_SOURCE_TRIMMED", "error", "Complete-action trim lock requires the entire measured source", segment.id);
    if (segment.protectedRanges !== undefined && !Array.isArray(segment.protectedRanges)) issue("RHYTHM_PROTECTION_INVALID", "error", "protectedRanges must be an array", segment.id);
    for (const range of Array.isArray(segment.protectedRanges) ? segment.protectedRanges : []) {
      if (!range || !finite(range.inSeconds) || !finite(range.outSeconds) || range.inSeconds < 0 || range.outSeconds <= range.inSeconds
        || !["speech", "action"].includes(range.kind) || typeof range.reason !== "string" || !range.reason.trim()) issue("RHYTHM_PROTECTION_INVALID", "error", "Protected interval requires source in/out, kind, and evidence reason", segment.id);
      else if (range.inSeconds < segment.inSeconds - SOURCE_EPSILON || range.outSeconds > segment.outSeconds + SOURCE_EPSILON
        || sourceDuration !== undefined && range.outSeconds > sourceDuration + SOURCE_EPSILON) issue("RHYTHM_PROTECTED_CONTENT_CUT", "error", `${range.kind}: ${range.reason}`, segment.id);
    }
    if (plan.profile === "fast-cut" && (typeof segment.cutReason !== "string" || !segment.cutReason.trim())) issue("RHYTHM_CUT_REASON_MISSING", "error", "Explicit fast cut requires a story, action, speech, or measured beat reason", segment.id);
  }
  if (plan.profile === "fast-cut") {
    // These are transparent editorial heuristics, not universal cinematic quality thresholds.
    const fast = plan.segments.filter((segment) => segment.role === "fast" && segment.durationSeconds <= FAST_SECONDS);
    const rests = plan.segments.filter((segment) => ["hold", "breath"].includes(segment.role ?? "") && segment.durationSeconds >= REST_SECONDS);
    if (!fast.length || !rests.length) issue("RHYTHM_FAST_SLOW_MISSING", "error", "Fast-cut contract requires at least one fast segment <=1.2s and one hold/breath >=1.5s; cut duration alone is insufficient");
    if (!plan.segments.some((segment) => segment.role === "breath")) issue("RHYTHM_BREATH_MISSING", "error", "Fast-cut contract requires a declared breathing moment");
    if (!plan.soundCues.length) issue("RHYTHM_SOUND_UNPLANNED", "advisory", "No action/ambience/music contrast cues were declared; sound design remains unverified");
  } else if (plan.segments.length >= 4) {
    let shortest = Infinity, longest = 0;
    for (const segment of plan.segments) {
      shortest = Math.min(shortest, segment.durationSeconds);
      longest = Math.max(longest, segment.durationSeconds);
    }
    if (longest - shortest < 0.1) issue("RHYTHM_FLAT_DURATION", "advisory", "Shot lengths are uniform; review whether the story needs an emphasis or breathing moment");
  }
  if (!issues.some(entry => entry.severity === "error")) {
    for (const advice of densityAdvice(plan)) issues.push(advice);
  }
  const actual = options.actualDurationsSeconds;
  let outputClock: RhythmAudit["outputClock"] = null;
  if (actual !== undefined) {
    if (!Array.isArray(actual) || actual.length !== plan.segments.length) issue("RHYTHM_OUTPUT_COUNT_MISMATCH", "error", "Measured output intervals do not cover the declared sequence");
    else {
      let total = 0, maxDrift = 0, complete = true;
      const cuts: number[] = [];
      for (const [i, segment] of plan.segments.entries()) {
        const duration = actual[i];
        if (!finite(duration) || duration <= 0 || !finite(total + duration)) {
          complete = false;
          issue("RHYTHM_OUTPUT_DURATION_MISMATCH", "error", "A positive measured duration is required", segment.id);
          continue;
        }
        if (round(Math.abs(duration - segment.durationSeconds)) > safeTolerance) issue("RHYTHM_OUTPUT_DURATION_MISMATCH", "error", `Measured ${duration}s; planned ${segment.durationSeconds}s`, segment.id);
        // Composition trims programme audio to each exported picture interval.
        if (Array.isArray(segment.protectedRanges) && segment.protectedRanges.some(r => r && r.outSeconds > segment.inSeconds + duration + SOURCE_EPSILON)) {
          issue("RHYTHM_PROTECTED_CONTENT_CUT", "error", "Measured picture clock would trim the protected ending", segment.id);
        }
        total += duration;
        if (i < actual.length - 1) cuts.push(round(total));
        maxDrift = Math.max(maxDrift, Math.abs(total - segment.endSeconds));
      }
      if (complete) outputClock = { cutTimesSeconds: cuts, totalSeconds: round(total), maxDriftSeconds: round(maxDrift) };
    }
  }
  const beats = plan.beatEvidence;
  let measuredBeats = false;
  if (beats) {
    measuredBeats = beats.status === "measured" && /^[a-f0-9]{64}$/i.test(beats.sourceSha256) && typeof beats.method === "string" && Boolean(beats.method.trim())
      && Array.isArray(beats.beatTimesSeconds) && beats.beatTimesSeconds.length > 0
      && Array.from(beats.beatTimesSeconds).every((time, index, all) => finite(time) && time >= 0 && (index === 0 || time > all[index - 1]!))
      && (beats.confidence === undefined || finite(beats.confidence) && beats.confidence >= 0 && beats.confidence <= 1);
    if (!measuredBeats) issue("RHYTHM_BEAT_EVIDENCE_UNVERIFIED", "advisory", "Measured beats require a source hash, method and strictly increasing finite timestamps; BPM metadata is insufficient");
  }
  const beatTolerance = input.beatToleranceSeconds ?? 0.08;
  if (!finite(beatTolerance) || beatTolerance < 0 || beatTolerance > 0.2) issue("RHYTHM_BEAT_TOLERANCE_INVALID", "error", "Beat tolerance must be between 0 and 0.2 seconds");
  let previousBeat = -1;
  for (const [i, segment] of plan.segments.entries()) {
    if (segment.beatIndex === undefined) continue;
    const beat = measuredBeats && Number.isInteger(segment.beatIndex) && segment.beatIndex > previousBeat && i < plan.cutTimesSeconds.length
      ? beats!.beatTimesSeconds[segment.beatIndex] : undefined;
    if (beat === undefined) {
      issue("RHYTHM_BEAT_REFERENCE_INVALID", "error", "Each beat claim requires a real cut and a distinct increasing measured beat", segment.id);
      continue;
    }
    previousBeat = segment.beatIndex;
    const cut = outputClock?.cutTimesSeconds[i] ?? segment.endSeconds;
    if (round(Math.abs(beat - segment.endSeconds)) > beatTolerance || round(Math.abs(beat - cut)) > beatTolerance) {
      issue("RHYTHM_BEAT_MISALIGNED", "error", `Declared cut ${segment.endSeconds}s, current cut ${cut}s, beat ${beat}s`, segment.id);
    }
  }
  if (!Array.isArray(plan.soundCues)) issue("RHYTHM_SOUND_CUE_INVALID", "error", "soundCues must be an array");
  const cues = Array.isArray(plan.soundCues) ? plan.soundCues : [];
  const soundEnd = Math.min(plan.totalSeconds, outputClock?.totalSeconds ?? plan.totalSeconds);
  for (const cue of cues) if (!cue || !finite(cue.atSeconds) || cue.atSeconds < 0 || cue.atSeconds > plan.totalSeconds
    || ["impact", "whoosh"].includes(cue.kind) && (cue.atSeconds >= soundEnd || Math.round(cue.atSeconds * 1000) / 1000 >= soundEnd)
    || !["impact", "whoosh", "ambience", "silence", "music-entry", "music-exit"].includes(cue.kind) || typeof cue.reason !== "string" || !cue.reason.trim()
    || cue.gainDb !== undefined && (!finite(cue.gainDb) || cue.gainDb < -60 || cue.gainDb > 0)) issue("RHYTHM_SOUND_CUE_INVALID", "error", "Sound cue requires a valid output time, supported kind, reason, and gain between -60 and 0 dB");
  if (outputClock && outputClock.maxDriftSeconds > safeTolerance) {
    const effectTimes = new Set(cues.filter(cue => cue && ["impact", "whoosh"].includes(cue.kind)).map(cue => cue.atSeconds));
    const endMismatch = round(Math.abs(outputClock.totalSeconds - plan.totalSeconds)) > safeTolerance;
    const cueMismatch = outputClock.cutTimesSeconds.some((cut, i) => effectTimes.has(plan.cutTimesSeconds[i]!)
      && round(Math.abs(cut - plan.cutTimesSeconds[i]!)) > safeTolerance);
    issue("RHYTHM_CLOCK_DRIFT", cueMismatch || (effectTimes.size && endMismatch) ? "error" : "advisory",
      `Cumulative edit clock differs by up to ${outputClock.maxDriftSeconds}s. Review cut and cue alignment.`);
  }
  const pass = !issues.some((entry) => entry.severity === "error");
  return { version: RHYTHM_PLAN_VERSION, pass, status: pass ? outputClock ? "passed" : "unverified" : "failed", plan, issues, outputClock,
    // Supplied timestamps can be compared; this pure audit did not decode their music source.
    evidence: { timeline: outputClock ? "measured" : "declared", artisticQuality: "unverified", beatAlignment: previousBeat >= 0 ? "declared" : "unverified" } };
}

/** Only explicitly authored synthetic cues execute here; ambience/music need their own source receipts. */
export function rhythmSfxPlacements(input: RhythmPlanInput): Array<{ atSec: number; kind: "impact" | "whoosh"; gainDb: number; reason: string }> {
  const audit = auditRhythmPlan(input);
  if (!audit.pass || !audit.plan) throw new Error("RHYTHM_SOUND_PLAN_INVALID");
  return audit.plan.soundCues.filter((cue): cue is RhythmSoundCue & { kind: "impact" | "whoosh" } => cue.kind === "impact" || cue.kind === "whoosh")
    .map((cue) => ({ atSec: cue.atSeconds, kind: cue.kind, gainDb: cue.gainDb ?? -18, reason: cue.reason }));
}

/** Same 1x timeline for picture and programme audio; reset timestamps only, never accelerate speech. */
export function rhythmTrimFilters(segment: Pick<RhythmSegment, "inSeconds" | "outSeconds">, sourceFps?: number): { video: string; audio: string } {
  if (!finite(segment.inSeconds) || !finite(segment.outSeconds) || segment.inSeconds < 0 || segment.outSeconds <= segment.inSeconds) throw new Error("RHYTHM_SOURCE_RANGE_INVALID");
  const range = `start=${segment.inSeconds.toFixed(6)}:end=${segment.outSeconds.toFixed(6)}`;
  if (sourceFps !== undefined && (!finite(sourceFps) || sourceFps <= 0)) throw new Error("RHYTHM_VIDEO_CLOCK_UNREADABLE");
  // Preserve at most one frame of phase between the requested start and the
  // first retained frame. The output fps filter resamples on the audio clock.
  const pts = sourceFps && segment.inSeconds > 0
    ? `'PTS-STARTPTS+clip(STARTPTS-${segment.inSeconds.toFixed(6)}/TB,0,1/${sourceFps}/TB)'`
    : "PTS-STARTPTS";
  return { video: `trim=${range},setpts=${pts}`, audio: `atrim=${range},asetpts=PTS-STARTPTS` };
}
