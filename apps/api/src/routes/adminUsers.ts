import type { FastifyPluginAsyncTypebox } from '@fastify/type-provider-typebox';
import { Type, type TSchema } from 'typebox';
import { requireAdmin, requireUserManager } from '../auth.js';
import { ErrorSchema, HttpError } from '../errors.js';
import { createUser, deleteUser, listLogins, listUsers, updateUser } from '../services/users.js';

const SECURITY: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { basicAuth: [] }];
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const IdParams = Type.Object({ id: Type.String({ pattern: '^[0-9]+$' }) });

// No colon in the name: HTTP Basic splits the name from the password at the first one.
const Username = Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$' });
const Password = Type.String({ minLength: 8, maxLength: 200 });
const ExpiresAt = Nullable(Type.String({ format: 'date-time', description: 'null = never expires' }));

const UserSchema = Type.Object({
	id: Type.String(),
	username: Type.String(),
	expiresAt: Nullable(Type.String({ format: 'date-time' })),
	expired: Type.Boolean({ description: 'Past its expiry; the account cannot sign in' }),
	lastLoginAt: Nullable(Type.String({ format: 'date-time' })),
	createdAt: Type.String({ format: 'date-time' }),
});

const LoginSchema = Type.Object({
	id: Type.String(),
	at: Type.String({ format: 'date-time' }),
	username: Type.String({ description: 'The name as it was typed in' }),
	ip: Nullable(Type.String()),
	userAgent: Nullable(Type.String()),
	success: Type.Boolean(),
	reason: Nullable(Type.String({ description: 'Why it failed: unknown_user, wrong_password or expired' })),
});

/** Admin accounts and the sign-in log. An account with an expiry can read them, not change them. */
export const adminUsersRoutes: FastifyPluginAsyncTypebox = async (app) => {
	app.addHook('preHandler', requireAdmin);

	app.get(
		'/api/admin/users',
		{
			schema: {
				summary: 'Admin accounts',
				description: 'The built-in account comes from .env and cannot be changed here.',
				tags: ['admin'],
				security: SECURITY,
				response: {
					200: Type.Object({
						builtIn: Type.Object({ username: Type.String(), lastLoginAt: Nullable(Type.String({ format: 'date-time' })) }),
						users: Type.Array(UserSchema),
					}),
					401: ErrorSchema,
				},
			},
		},
		async () => listUsers(),
	);

	app.post(
		'/api/admin/users',
		{
			preHandler: requireUserManager,
			schema: {
				summary: 'Add an admin account',
				description: 'Not allowed for an account that has an expiry.',
				tags: ['admin'],
				security: SECURITY,
				body: Type.Object({ username: Username, password: Password, expiresAt: Type.Optional(ExpiresAt) }),
				response: { 201: UserSchema, 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 409: ErrorSchema },
			},
		},
		async (request, reply) => {
			const { username, password, expiresAt = null } = request.body;
			return reply.code(201).send(await createUser({ username, password, expiresAt }));
		},
	);

	app.patch(
		'/api/admin/users/:id',
		{
			preHandler: requireUserManager,
			schema: {
				summary: 'Change the password or the expiry of an account',
				description:
					'What is left out stays as it is. A new password signs the account out everywhere. ' +
					'Not allowed for an account that has an expiry.',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				body: Type.Object({ password: Type.Optional(Password), expiresAt: Type.Optional(ExpiresAt) }),
				response: { 200: UserSchema, 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request) => {
			const user = await updateUser(request.params.id, request.body);
			if (!user) throw new HttpError(404, 'User does not exist');
			return user;
		},
	);

	app.delete(
		'/api/admin/users/:id',
		{
			preHandler: requireUserManager,
			schema: {
				summary: 'Delete an account',
				description:
					'The account is signed out at once. Its entries in the sign-in log stay. ' +
					'Not allowed for an account that has an expiry.',
				tags: ['admin'],
				security: SECURITY,
				params: IdParams,
				response: { 204: Type.Null(), 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema },
			},
		},
		async (request, reply) => {
			if (!(await deleteUser(request.params.id))) throw new HttpError(404, 'User does not exist');
			return reply.code(204).send(null);
		},
	);

	app.get(
		'/api/admin/logins',
		{
			schema: {
				summary: 'Sign-in log of the admin UI, newest first',
				description: 'Attempts through the sign-in form, kept for 180 days. Requests with HTTP Basic are not logged.',
				tags: ['admin'],
				security: SECURITY,
				querystring: Type.Object({
					search: Type.Optional(Type.String({ description: 'Part of the user name or of the IP address' })),
					outcome: Type.Optional(Type.Union([Type.Literal('success'), Type.Literal('failure')])),
					limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 50 })),
					offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
				}),
				response: {
					200: Type.Object({ items: Type.Array(LoginSchema), total: Type.Integer() }),
					401: ErrorSchema,
				},
			},
		},
		async (request) => {
			const { limit = 50, offset = 0, ...filter } = request.query;
			return listLogins({ ...filter, limit, offset });
		},
	);
};
