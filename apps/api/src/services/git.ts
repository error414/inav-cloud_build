import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/**
 * Resolves the commit SHA a git ref points to (a tag, a branch or directly a SHA).
 * Returns null if the ref is not in the remote repository.
 */
export async function resolveCommit(repoUrl: string, ref: string): Promise<string | null> {
	if (/^[0-9a-f]{40}$/.test(ref)) return ref;
	if (ref.startsWith('-')) return null;

	// "ref^{}" is the commit an annotated tag points to.
	const { stdout } = await exec('git', ['ls-remote', '--', repoUrl, ref, `${ref}^{}`], {
		timeout: 30_000,
		env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
	});
	const refs = new Map<string, string>();
	for (const line of stdout.split('\n')) {
		const [sha, name] = line.trim().split(/\s+/);
		if (sha && name) refs.set(name, sha);
	}
	return (
		refs.get(`refs/tags/${ref}^{}`) ??
		refs.get(`refs/tags/${ref}`) ??
		refs.get(`refs/heads/${ref}`) ??
		refs.get(ref) ??
		null
	);
}
