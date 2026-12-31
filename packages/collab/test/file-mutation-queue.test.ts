import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isCanonicalKeyWithin, resolveRealPathWithMissingTail, toCanonicalKey } from "../src/canonical-path.ts";
import { withFileMutationQueue, withOrderedFileLocks } from "../src/file-mutation-queue.ts";

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-collab-fmq-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("canonical-path & hierarchical withFileMutationQueue", () => {
	it("enforces strict path separator boundaries in isCanonicalKeyWithin", () => {
		const root = toCanonicalKey(join(tmpdir(), "repo"));
		const inside = toCanonicalKey(join(tmpdir(), "repo", "src", "a.ts"));
		const siblingPrefix = toCanonicalKey(join(tmpdir(), "repo-other", "a.ts"));

		expect(isCanonicalKeyWithin(root, root)).toBe(true);
		expect(isCanonicalKeyWithin(root, inside)).toBe(true);
		expect(isCanonicalKeyWithin(root, siblingPrefix)).toBe(false);
	});

	it("normalizes non-existent tail paths through symlinked ancestor directories", async () => {
		const root = await makeTempDir();
		const realSub = join(root, "real-dir");
		const linkSub = join(root, "link-dir");
		await mkdir(realSub, { recursive: true });
		let symlinkCreated = true;
		try {
			await symlink(realSub, linkSub, process.platform === "win32" ? "junction" : "dir");
		} catch {
			symlinkCreated = false;
		}
		if (!symlinkCreated) return;

		const missingViaReal = join(realSub, "nested", "new-file.ts");
		const missingViaLink = join(linkSub, "nested", "new-file.ts");
		const realKey = toCanonicalKey(await resolveRealPathWithMissingTail(missingViaReal));
		const linkKey = toCanonicalKey(await resolveRealPathWithMissingTail(missingViaLink));
		expect(linkKey).toBe(realKey);

		const events: string[] = [];
		await Promise.all([
			withFileMutationQueue(missingViaReal, async () => {
				events.push("real:start");
				await delay(30);
				events.push("real:end");
			}),
			withFileMutationQueue(missingViaLink, async () => {
				events.push("link:start");
				events.push("link:end");
			}),
		]);
		expect(events).toEqual(["real:start", "real:end", "link:start", "link:end"]);
	});

	it("serializes subtree locks against descendant exact locks while allowing unrelated siblings in parallel", async () => {
		const root = await makeTempDir();
		const repoDir = join(root, "repo");
		const otherDir = join(root, "other");
		const fileInRepo = join(repoDir, "src", "index.ts");
		const fileInOther = join(otherDir, "file.ts");
		const order: string[] = [];

		await Promise.all([
			withFileMutationQueue(
				repoDir,
				async () => {
					order.push("subtree:start");
					await delay(40);
					order.push("subtree:end");
				},
				{ mode: "subtree" },
			),
			withFileMutationQueue(fileInRepo, async () => {
				order.push("descendant:start");
				order.push("descendant:end");
			}),
			withFileMutationQueue(fileInOther, async () => {
				order.push("other:start");
				order.push("other:end");
			}),
		]);

		expect(order.indexOf("subtree:end")).toBeLessThan(order.indexOf("descendant:start"));
		expect(order.indexOf("other:start")).toBeLessThan(order.indexOf("subtree:end"));
	});

	it("prevents FIFO starvation of a queued subtree lock by subsequent exact locks in the same subtree", async () => {
		const root = await makeTempDir();
		const repoDir = join(root, "repo");
		const fileA = join(repoDir, "a.ts");
		const fileB = join(repoDir, "b.ts");
		const order: string[] = [];

		const p1 = withFileMutationQueue(fileA, async () => {
			order.push("a:start");
			await delay(50);
			order.push("a:end");
		});
		await delay(5);
		const p2 = withFileMutationQueue(
			repoDir,
			async () => {
				order.push("subtree:start");
				await delay(20);
				order.push("subtree:end");
			},
			{ mode: "subtree" },
		);
		await delay(5);
		const p3 = withFileMutationQueue(fileB, async () => {
			order.push("b:start");
			order.push("b:end");
		});

		await Promise.all([p1, p2, p3]);
		expect(order).toEqual(["a:start", "a:end", "subtree:start", "subtree:end", "b:start", "b:end"]);
	});

	it("releases locks cleanly when the callback throws", async () => {
		const root = await makeTempDir();
		const target = join(root, "throw.ts");

		await expect(
			withFileMutationQueue(target, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		const next = await withFileMutationQueue(target, async () => "recovered");
		expect(next).toBe("recovered");
	});

	it("acquires multiple locks in deterministic sorted order via withOrderedFileLocks without deadlock", async () => {
		const root = await makeTempDir();
		const fileA = join(root, "a.ts");
		const fileB = join(root, "b.ts");
		const events: string[] = [];

		await Promise.all([
			withOrderedFileLocks([fileB, fileA, fileB], "exact", async () => {
				events.push("first:start");
				await delay(30);
				events.push("first:end");
			}),
			withOrderedFileLocks([fileA, fileB], "exact", async () => {
				events.push("second:start");
				events.push("second:end");
			}),
		]);

		expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
	});
});
