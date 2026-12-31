// Hierarchical exact/subtree file mutation lock with strict FIFO anti-starvation scheduling.

import { isCanonicalKeyWithin, resolveRealPathWithMissingTail, toCanonicalKey } from "./canonical-path.ts";

export type FileLockMode = "exact" | "subtree";

export interface FileMutationQueueOptions {
	readonly mode?: FileLockMode;
}

interface ActiveLock {
	readonly key: string;
	readonly mode: FileLockMode;
}

interface WaitEntry {
	readonly key: string;
	readonly mode: FileLockMode;
	readonly grant: () => void;
}

const activeLocks = new Set<ActiveLock>();
const waitQueue: WaitEntry[] = [];
let registrationQueue = Promise.resolve();

function locksConflict(
	left: { readonly key: string; readonly mode: FileLockMode },
	right: { readonly key: string; readonly mode: FileLockMode },
): boolean {
	if (left.key === right.key) return true;
	if (left.mode === "subtree" && isCanonicalKeyWithin(left.key, right.key)) return true;
	if (right.mode === "subtree" && isCanonicalKeyWithin(right.key, left.key)) return true;
	return false;
}

function hasActiveConflict(candidate: { readonly key: string; readonly mode: FileLockMode }): boolean {
	for (const lock of activeLocks) {
		if (locksConflict(lock, candidate)) return true;
	}
	return false;
}

function hasEarlierQueuedConflict(
	candidate: { readonly key: string; readonly mode: FileLockMode },
	limitIndex: number,
): boolean {
	for (let i = 0; i < limitIndex; i++) {
		if (locksConflict(waitQueue[i]!, candidate)) return true;
	}
	return false;
}

function drainWaitQueue(): void {
	let index = 0;
	while (index < waitQueue.length) {
		const entry = waitQueue[index]!;
		if (!hasActiveConflict(entry) && !hasEarlierQueuedConflict(entry, index)) {
			waitQueue.splice(index, 1);
			entry.grant();
			continue;
		}
		index += 1;
	}
}

function enqueueCanonicalLock(
	key: string,
	mode: FileLockMode,
): { readonly ready: Promise<void>; readonly release: () => void } {
	const lock: ActiveLock = { key, mode };
	let state: "waiting" | "active" | "released" = "waiting";
	let waitEntry: WaitEntry | undefined;

	const release = () => {
		if (state === "released") return;
		const previous = state;
		state = "released";
		if (previous === "active") {
			activeLocks.delete(lock);
			drainWaitQueue();
			return;
		}
		if (waitEntry) {
			const idx = waitQueue.indexOf(waitEntry);
			if (idx >= 0) {
				waitQueue.splice(idx, 1);
				drainWaitQueue();
			}
		}
	};

	if (!hasActiveConflict(lock) && !hasEarlierQueuedConflict(lock, waitQueue.length)) {
		state = "active";
		activeLocks.add(lock);
		return { ready: Promise.resolve(), release };
	}

	const ready = new Promise<void>((resolveGrant) => {
		waitEntry = {
			key,
			mode,
			grant: () => {
				if (state !== "waiting") return;
				state = "active";
				activeLocks.add(lock);
				resolveGrant();
			},
		};
		waitQueue.push(waitEntry);
	});

	return { ready, release };
}

/** Serialize file mutation operations with exact-path or subtree hierarchy mutual exclusion. */
export async function withFileMutationQueue<T>(
	filePath: string,
	fn: () => Promise<T>,
	options?: FileMutationQueueOptions,
): Promise<T> {
	const mode: FileLockMode = options?.mode ?? "exact";
	const registration = registrationQueue.then(async () => {
		const realPath = await resolveRealPathWithMissingTail(filePath);
		return enqueueCanonicalLock(toCanonicalKey(realPath), mode);
	});
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const { ready, release } = await registration;
	await ready;
	try {
		return await fn();
	} finally {
		release();
	}
}

/** Acquire multiple file locks in deterministic canonical-key lexicographical order to prevent deadlocks. */
export async function withOrderedFileLocks<T>(
	filePaths: readonly string[],
	mode: FileLockMode,
	fn: () => Promise<T>,
): Promise<T> {
	if (filePaths.length === 0) {
		return await fn();
	}

	const registration = registrationQueue.then(async () => {
		const uniqueKeys = new Set<string>();
		for (const filePath of filePaths) {
			const realPath = await resolveRealPathWithMissingTail(filePath);
			uniqueKeys.add(toCanonicalKey(realPath));
		}
		const sortedKeys = [...uniqueKeys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
		return sortedKeys.map((key) => enqueueCanonicalLock(key, mode));
	});
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const locks = await registration;
	try {
		for (const lock of locks) {
			await lock.ready;
		}
		return await fn();
	} finally {
		for (let index = locks.length - 1; index >= 0; index--) {
			locks[index]!.release();
		}
	}
}
