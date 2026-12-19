import { Type } from 'typebox';

/** An error with an HTTP status; Fastify turns it into a { statusCode, error, message } response. */
export class HttpError extends Error {
	constructor(
		readonly statusCode: number,
		message: string,
		/** Headers to add to the response (e.g. Retry-After). */
		readonly headers: Record<string, string> = {},
	) {
		super(message);
		this.name = 'HttpError';
	}
}

export const ErrorSchema = Type.Object(
	{
		statusCode: Type.Integer(),
		error: Type.String(),
		message: Type.String(),
	},
	{ additionalProperties: true },
);
