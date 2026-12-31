// Per-repository FIFO mutex keyed by canonicalized commonGitDir so main repos and linked worktrees share one lock.

import { resolveRealPathWithMissingTail, toCanonicalKey } from "./canonical-path.ts";

const repoQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

/** Serialize Git mutations targeting the same repository or any linked worktree sharing commonGitDir. */
export async function withGitRepoLock<T>(commonGitDir: string, fn: () => Promise<T>): Promise<T> {
	const registration = registrationQueue.then(async () => {
		const realPath = await resolveRealPathWithMissingTail(commonGitDir);
		const key = toCanonicalKey(realPath);
		const currentQueue = repoQueues.get(key) ?? Promise.resolve();

		let releaseNext!: () => void;
		const nextQueue = new Promise<void>((resolveQueue) => {
			releaseNext = resolveQueue;
		});
		const chainedQueue = currentQueue.then(() => nextQueue);
		repoQueues.set(key, chainedQueue);

		return { key, currentQueue, chainedQueue, releaseNext };
	});
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const { key, currentQueue, chainedQueue, releaseNext } = await registration;
	await currentQueue;
	try {
		return await fn();
	} finally {
		releaseNext();
		if (repoQueues.get(key) === chainedQueue) {
			repoQueues.delete(key);
		}
	}
}
