export const FILM_CLOCK_VERSION: "workloom.film-clock/v1";
export type ShotClock = {duration:number; frames:number; samples:number; overlapFrames:number; startFrame:number; endFrame:number};
export interface FilmClock {schemaVersion:typeof FILM_CLOCK_VERSION; fps:number; shots:ShotClock[]; sourceFrames:number; programmeFrames:number; programmeSeconds:number}
export interface MeasuredClock {fps:number; frames:number; videoSeconds:number; videoStart:number; audioSeconds:number|null; audioStart:number|null}
export function filmClock(seconds:number[],fps:number,options?:{overlapSeconds?:number; enteringShots?:number[]; declaredSeconds?:number}): FilmClock;
export function readFilmClock(path:string,ffprobe:string):MeasuredClock;
export function checkSourceClock(actual:MeasuredClock,target:ShotClock,fps:number,id:string,options?:{requireAudio?:boolean; lockTrim?:boolean}):{availableFrames:number;trimmedFrames:number};
export function assertFilmClock(actual:MeasuredClock,frames:number,fps:number,requireAudio?:boolean):MeasuredClock;
