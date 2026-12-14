/** The delivery clock comes from authored shot intervals, never a supplier's container duration. */
import { execFileSync } from "node:child_process";

export const FILM_CLOCK_VERSION = "workloom.film-clock/v1";
const positive = n => Number.isFinite(n) && n > 0;
const integer = n => Number.isSafeInteger(n) && n > 0;

// Rounding every clip independently accumulates an unbounded error. Quantise absolute
// cuts, then difference them. Audio shares the same half-open intervals at 48 kHz.
export function filmClock(seconds, fps, { overlapSeconds = 0, enteringShots = [], declaredSeconds } = {}) {
  if (!integer(fps) || fps > 120 || !Array.isArray(seconds) || !seconds.length
    || !Number.isFinite(overlapSeconds) || overlapSeconds < 0
    || !Array.isArray(enteringShots) || enteringShots.some(n => !integer(n) || n < 2 || n > seconds.length)) {
    throw new Error("FILM_CLOCK_ARGUMENT_INVALID");
  }
  const overlapFrames = Math.round(overlapSeconds * fps);
  if (overlapSeconds > 0 && !integer(overlapFrames)) throw new Error("FILM_TRANSITION_BELOW_ONE_FRAME");
  let cursor = 0, endFrame = 0, programmeFrames = 0;
  const shots = Array.from(seconds, (duration, index) => {
    if (!positive(duration)) throw new Error("FILM_SHOT_DURATION_INVALID: " + (index + 1));
    cursor += duration;
    const next = Math.round(cursor * fps + 1e-9);
    const frames = next - endFrame;
    const samples = Math.round(next * 48000 / fps) - Math.round(endFrame * 48000 / fps);
    if (!integer(frames) || !integer(samples)) throw new Error("FILM_SHOT_FRAME_RANGE_INVALID: " + (index + 1));
    const overlap = index && (!enteringShots.length || enteringShots.includes(index + 1)) ? overlapFrames : 0;
    const startFrame = programmeFrames - overlap;
    programmeFrames = startFrame + frames;
    endFrame = next;
    return { duration, frames, samples, overlapFrames: overlap, startFrame, endFrame: programmeFrames };
  });
  for (const [index, shot] of shots.entries()) {
    if (shot.overlapFrames + (shots[index + 1]?.overlapFrames ?? 0) >= shot.frames) {
      throw new Error("FILM_TRANSITION_EXCEEDS_SHOT: " + (index + 1));
    }
  }
  if (declaredSeconds !== undefined && (!positive(declaredSeconds) || Math.round(declaredSeconds * fps + 1e-9) !== endFrame)) {
    throw new Error("FILM_CLOCK_TOTAL_CONFLICT: declared " + declaredSeconds + "s, shots " + cursor + "s");
  }
  return { schemaVersion: FILM_CLOCK_VERSION, fps, shots, sourceFrames: endFrame,
    programmeFrames, programmeSeconds: programmeFrames / fps };
}

/** Decode rather than trusting nb_frames, a flag, or the longest track in the container. */
export function readFilmClock(path, ffprobe) {
  const json = execFileSync(ffprobe, ["-v", "error", "-protocol_whitelist", "file,pipe",
    "-count_frames", "-show_entries", "stream=codec_type,duration,avg_frame_rate,nb_read_frames,start_time,sample_rate",
    "-of", "json", path], { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 1_200_000,
    stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, LANG: "C" } });
  const streams = JSON.parse(json).streams ?? [];
  const video = streams.filter(stream => stream.codec_type === "video");
  const audio = streams.filter(stream => stream.codec_type === "audio");
  if (video.length !== 1 || audio.length > 1) throw new Error("FILM_CLOCK_STREAMS_AMBIGUOUS: " + path);
  const [numerator, denominator] = String(video[0].avg_frame_rate).split("/").map(Number);
  const fps = numerator / denominator;
  const frames = Number(video[0].nb_read_frames);
  const videoSeconds = Number(video[0].duration);
  const videoStart = Number(video[0].start_time);
  const audioSeconds = audio.length ? Number(audio[0].duration) : null;
  const audioStart = audio.length ? Number(audio[0].start_time) : null;
  if (!positive(fps) || !integer(frames) || !positive(videoSeconds) || !Number.isFinite(videoStart)
    || audio.length && (!positive(audioSeconds) || !Number.isFinite(audioStart) || !integer(Number(audio[0].nb_read_frames)))) {
    throw new Error("FILM_CLOCK_UNREADABLE: " + path);
  }
  return { fps, frames, videoSeconds, videoStart, audioSeconds, audioStart };
}

export function checkSourceClock(actual, target, fps, id, { requireAudio = false, lockTrim = false } = {}) {
  const sourceSeconds = Math.min(actual.videoSeconds, actual.frames / actual.fps);
  // A fractional source interval may straddle the last delivery frame, e.g.
  // 25 frames at 24 fps become 31 or 32 frames at 30 fps depending on cut phase.
  // Consume that last sample only when the source covers the authored interval.
  const available = sourceSeconds + 1e-6 >= target.duration
    ? Math.max(target.frames, Math.round(sourceSeconds * fps)) : Math.round(sourceSeconds * fps);
  if (!integer(available) || available < target.frames) {
    throw new Error(`FILM_SOURCE_SHORT: ${id} has ${available}/${target.frames} delivery frames`);
  }
  const audio = actual.audioSeconds;
  // MOV edit lists resolve the end of encoded AAC to milliseconds. Accommodate
  // container rounding only. A missing soundtrack must not become native sound.
  if ((requireAudio && audio === null) || (audio !== null && audio + 0.001 < Math.min(target.duration, target.frames / fps))) {
    throw new Error(`FILM_AUDIO_SHORT: ${id} has ${audio ?? 0}s for ${target.frames}/${fps}`);
  }
  if (lockTrim && (available > target.frames || audio !== null && audio > target.frames / fps + 0.001)) {
    throw new Error("FILM_LOCKED_SOURCE_TRIMMED: " + id);
  }
  return { availableFrames: available, trimmedFrames: available - target.frames };
}

export function assertFilmClock(actual, frames, fps, requireAudio = true) {
  if (!integer(frames) || !integer(fps) || actual.frames !== frames || !positive(actual.fps)
    || Math.abs(actual.fps - fps) > 0.00001 || !positive(actual.videoSeconds)
    || Math.abs(actual.videoSeconds - frames / fps) > 0.00001 || Math.abs(actual.videoStart) > 0.00001) {
    throw new Error(`FILM_VIDEO_CLOCK_MISMATCH: got ${actual.frames}f/${actual.fps}fps, expected ${frames}f/${fps}fps`);
  }
  if ((requireAudio || actual.audioSeconds !== null) && (!positive(actual.audioSeconds)
    || Math.abs(actual.audioSeconds - frames / fps) > 0.00101 || Math.abs(actual.audioStart) > 0.00101)) {
    throw new Error(`FILM_AUDIO_CLOCK_MISMATCH: got ${actual.audioSeconds}s, expected ${frames}/${fps}`);
  }
  return actual;
}
