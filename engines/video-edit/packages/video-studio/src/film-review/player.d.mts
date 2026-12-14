export interface ReviewCut {
  /** Times in the final video, including overlaps and cover offsets. */
  start: number;
  end: number;
  title?: string;
  note?: string;
  silentIntro?: true;
}
export interface FilmReviewInput {
  src: string;
  title: string;
  edition?: string;
  sourceLabel?: string;
  duration?: number;
  cuts?: ReviewCut[];
  downloadName?: string;
  audioLabel?: string;
  fps?: number;
  sampleRate?: number;
  /** Mean square amplitudes in consecutive 10 ms windows, only for precomputed exports. */
  energy?: number[];
  hasAudio?: boolean;
  warnings?: string[];
  videoSha256?: string;
}
export function mountFilmReview(host: HTMLElement, input: FilmReviewInput): () => void;
export function validateCuts(rows: ReviewCut[] | undefined, duration: number, tolerance?: number): ReviewCut[];
export function measureCuts(power: number[], cuts: ReviewCut[]): Array<number | null>;
export function estimateCuts(values: Array<{time:number; delta:number}>, duration:number): ReviewCut[];
