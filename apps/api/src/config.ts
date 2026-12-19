// The only place where the API reads environment variables. The values come from the root .env
// (passed in by docker-compose.yml).

function required(name: string): string {
	const value = process.env[name];
	if (value === undefined || value === '') {
		throw new Error(`Missing environment variable ${name}`);
	}
	return value;
}

function optional(name: string, fallback: string): string {
	const value = process.env[name];
	return value === undefined || value === '' ? fallback : value;
}

function int(name: string, fallback: number): number {
	const raw = optional(name, String(fallback));
	const value = Number.parseInt(raw, 10);
	if (Number.isNaN(value)) {
		throw new Error(`Environment variable ${name} is not a number: ${raw}`);
	}
	return value;
}

export const config = {
	env: optional('APP_ENV', 'prod') as 'dev' | 'prod',
	host: optional('API_HOST', '0.0.0.0'),
	port: int('API_PORT', 3000),
	db: {
		host: required('PGHOST'),
		port: int('PGPORT', 5432),
		database: required('PGDATABASE'),
		user: required('PGUSER'),
		password: required('PGPASSWORD'),
	},
	/** The repository INAV is built from. */
	inavRepoUrl: optional('INAV_REPO_URL', 'https://github.com/iNavFlight/inav.git'),
	admin: {
		user: required('ADMIN_USER'),
		password: required('ADMIN_PASSWORD'),
		sessionSecret: required('SESSION_SECRET'),
		sessionHours: int('ADMIN_SESSION_HOURS', 12),
	},
	s3: {
		endpoint: required('S3_ENDPOINT'),
		publicEndpoint: optional('S3_PUBLIC_ENDPOINT', required('S3_ENDPOINT')),
		region: optional('S3_REGION', 'us-east-1'),
		bucket: required('S3_BUCKET'),
		accessKey: required('S3_ACCESS_KEY'),
		secretKey: required('S3_SECRET_KEY'),
		forcePathStyle: optional('S3_FORCE_PATH_STYLE', 'true') === 'true',
	},
} as const;
