import { EventEmitter } from 'node:events';

// Internal API events: what changed and should be pushed live to the admin UI.
// Works within a single process; multiple API instances would need
// the events distributed through Postgres (LISTEN/NOTIFY).

export interface LogEvent {
	jobId: string;
	seq: number;
	text: string;
}

export interface ImageLogEvent {
	workerId: string;
	seq: number;
	text: string;
}

export const bus = new EventEmitter();

/** A new chunk of a worker's build image preparation log arrived. */
export function notifyImageLog(event: ImageLogEvent): void {
	bus.emit('image-log', event);
}

/** The state of jobs or workers changed. */
export function notifyChanged(): void {
	bus.emit('changed');
}

/** A new log chunk arrived. */
export function notifyLog(event: LogEvent): void {
	bus.emit('log', event);
}
