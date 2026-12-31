// Canonical filesystem path resolution and strict boundary checks across platforms.

import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

export interface CanonicalizedPath {
	readonly absolutePath: string;
	readonly realPath: string;
	readonly canonicalKey: string;
}

export type HostPathResolver = (rawPath: string, cwd: string, mode: "read" | "write") => Promise<string>;

function isMissingPathError(error: unknown): boolean {
	// Node filesystem error check at OS trust boundary.
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

/** Resolve realpath for a path whose leaf or tail directories may not exist yet. */
export async function resolveRealPathWithMissingTail(targetPath: string): Promise<string> {
	let current = resolve(targetPath);
	const missingTail: string[] = [];

	while (true) {
		try {
			const resolvedAncestor = await realpath(current);
			return missingTail.length === 0 ? resolvedAncestor : join(resolvedAncestor, ...missingTail.reverse());
		} catch (error) {
			if (!isMissingPathError(error)) {
				throw error;
			}
			const parent = dirname(current);
			if (parent === current) {
				return missingTail.length === 0 ? current : join(current, ...missingTail.reverse());
			}
			missingTail.push(basename(current));
			current = parent;
		}
	}
}

/** Synchronous variant of resolveRealPathWithMissingTail. */
export function resolveRealPathWithMissingTailSync(targetPath: string): string {
	let current = resolve(targetPath);
	const missingTail: string[] = [];

	while (true) {
		try {
			const resolvedAncestor = realpathSync(current);
			return missingTail.length === 0 ? resolvedAncestor : join(resolvedAncestor, ...missingTail.reverse());
		} catch (error) {
			if (!isMissingPathError(error)) {
				throw error;
			}
			const parent = dirname(current);
			if (parent === current) {
				return missingTail.length === 0 ? current : join(current, ...missingTail.reverse());
			}
			missingTail.push(basename(current));
			current = parent;
		}
	}
}

/** Convert an absolute or relative path into a normalized platform comparison key. */
export function toCanonicalKey(resolvedPath: string): string {
	const normalized = resolve(resolvedPath);
	if (process.platform === "win32") {
		const lowered = normalized.replaceAll("/", "\\").toLowerCase();
		// Preserve root trailing backslash like "c:\" or "\\server\share\".
		if (lowered.length > 3 && lowered.endsWith("\\")) {
			return lowered.slice(0, -1);
		}
		return lowered;
	}
	if (normalized.length > 1 && normalized.endsWith("/")) {
		return normalized.slice(0, -1);
	}
	return normalized;
}

/** Resolve rawPath against cwd (or optional host resolver), follow existing symlinks, and compute canonical key. */
export async function canonicalizeFilePath(
	rawPath: string,
	cwd: string = process.cwd(),
	options?: { readonly resolveHostPath?: HostPathResolver; readonly mode?: "read" | "write" },
): Promise<CanonicalizedPath> {
	const absolutePath = options?.resolveHostPath
		? await options.resolveHostPath(rawPath, cwd, options.mode ?? "read")
		: resolve(cwd, rawPath);
	const realPath = await resolveRealPathWithMissingTail(absolutePath);
	return {
		absolutePath,
		realPath,
		canonicalKey: toCanonicalKey(realPath),
	};
}

/** Return true iff childKey equals parentKey or lies strictly inside parentKey on a path separator boundary. */
export function isCanonicalKeyWithin(parentKey: string, childKey: string): boolean {
	if (childKey === parentKey) return true;
	const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
	return childKey.startsWith(prefix);
}
