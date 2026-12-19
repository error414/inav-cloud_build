import {
	type BucketLocationConstraint,
	CreateBucketCommand,
	DeleteObjectCommand,
	GetObjectCommand,
	HeadBucketCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from './config.js';

function client(endpoint: string): S3Client {
	return new S3Client({
		endpoint,
		region: config.s3.region,
		forcePathStyle: config.s3.forcePathStyle,
		credentials: {
			accessKeyId: config.s3.accessKey,
			secretAccessKey: config.s3.secretKey,
		},
		// Otherwise the SDK adds checksums to presigned URLs that
		// a plain HTTP client (worker, browser) does not send.
		requestChecksumCalculation: 'WHEN_REQUIRED',
		responseChecksumValidation: 'WHEN_REQUIRED',
	});
}

/** Client for calls made by the API (internal address). */
export const s3 = client(config.s3.endpoint);

// A presigned URL includes the server address in its signature, so it is signed
// against the address under which S3 is visible from outside.
const publicS3 = client(config.s3.publicEndpoint);

/** Creates the bucket if it is missing. Returns true when it was created. */
export async function ensureBucket(): Promise<boolean> {
	try {
		await s3.send(new HeadBucketCommand({ Bucket: config.s3.bucket }));
		return false;
	} catch (err) {
		// Only a missing bucket is created; denied access or an unreachable storage is reported as is.
		const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
		if (status !== 404) throw err;
		await s3.send(
			new CreateBucketCommand({
				Bucket: config.s3.bucket,
				// AWS requires the region to be named for every region except us-east-1.
				CreateBucketConfiguration:
					config.s3.region === 'us-east-1'
						? undefined
						: { LocationConstraint: config.s3.region as BucketLocationConstraint },
			}),
		);
		return true;
	}
}

/** Short-lived link for downloading a file directly from S3. */
export function presignDownload(
	key: string,
	options: { filename?: string; contentType?: string; expiresSeconds?: number } = {},
): Promise<string> {
	return getSignedUrl(
		publicS3,
		new GetObjectCommand({
			Bucket: config.s3.bucket,
			Key: key,
			ResponseContentDisposition: options.filename
				? `attachment; filename="${options.filename.replace(/[^\w.-]/g, '_')}"`
				: undefined,
			ResponseContentType: options.contentType,
		}),
		{ expiresIn: options.expiresSeconds ?? 300 },
	);
}

/** Short-lived link the worker uploads a file to with PUT. */
export function presignUpload(key: string, expiresSeconds = 900): Promise<string> {
	return getSignedUrl(publicS3, new PutObjectCommand({ Bucket: config.s3.bucket, Key: key }), {
		expiresIn: expiresSeconds,
	});
}

/** Object size in bytes, or null if it does not exist. */
export async function objectSize(key: string): Promise<number | null> {
	try {
		const head = await s3.send(new HeadObjectCommand({ Bucket: config.s3.bucket, Key: key }));
		return head.ContentLength ?? 0;
	} catch (err) {
		const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
		if (status === 404) return null;
		throw err;
	}
}

/** Object content as text, or null if it does not exist. */
export async function objectText(key: string): Promise<string | null> {
	try {
		const object = await s3.send(new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }));
		return (await object.Body?.transformToString('utf-8')) ?? '';
	} catch (err) {
		const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
		if (status === 404) return null;
		throw err;
	}
}

/** Deletes an object. A missing object is not an error. */
export async function deleteObject(key: string): Promise<void> {
	try {
		await s3.send(new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key }));
	} catch (err) {
		const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
		if (status !== 404) throw err;
	}
}

/** Iterates over all objects with the given prefix (page by page). */
export async function* listObjects(prefix: string): AsyncGenerator<Array<{ key: string; lastModified: Date }>> {
	let token: string | undefined;
	do {
		const page = await s3.send(
			new ListObjectsV2Command({ Bucket: config.s3.bucket, Prefix: prefix, ContinuationToken: token }),
		);
		yield (page.Contents ?? []).flatMap((object) =>
			object.Key && object.LastModified ? [{ key: object.Key, lastModified: object.LastModified }] : [],
		);
		token = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (token);
}
