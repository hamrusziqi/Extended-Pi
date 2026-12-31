import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRealPathWithMissingTail, toCanonicalKey } from "../src/canonical-path.ts";
import { findGitPaths } from "../src/git-paths.ts";
import { withGitRepoLock } from "../src/git-repo-lock.ts";
import { createTempGitRepo, type TempGitRepo } from "./helpers/git-fixture.ts";

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const repos: TempGitRepo[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
	await Promise.all(repos.splice(0).map((repo) => repo.cleanup()));
	await Promise.all(extraDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("findGitPaths and withGitRepoLock", () => {
	it("returns null outside any git repository", async () => {
		const dir = await mkdtemp(join(tmpdir(), "pi-collab-non-git-"));
		extraDirs.push(dir);
		expect(findGitPaths(dir)).toBeNull();
	});

	it("resolves regular repo paths from root and deeply nested subdirectories", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		const nested = join(repo.repoDir, "packages", "sub", "deep");
		await mkdir(nested, { recursive: true });

		const paths = findGitPaths(nested);
		expect(paths).not.toBeNull();
		expect(toCanonicalKey(await resolveRealPathWithMissingTail(paths!.repoRoot))).toBe(
			toCanonicalKey(await resolveRealPathWithMissingTail(repo.repoDir)),
		);
		expect(toCanonicalKey(await resolveRealPathWithMissingTail(paths!.gitDir))).toBe(
			toCanonicalKey(await resolveRealPathWithMissingTail(join(repo.repoDir, ".git"))),
		);
		expect(paths!.commonGitDir).toBe(paths!.gitDir);
	});

	it("resolves linked git worktree paths and shares commonGitDir lock with main repo", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		const worktreeDir = join(repo.tempRoot, "wt-feature");

		const addWt = await repo.runGit(["worktree", "add", "-b", "feature/wt", worktreeDir]);
		expect(addWt.code).toBe(0);

		const mainPaths = findGitPaths(repo.repoDir)!;
		const wtPaths = findGitPaths(worktreeDir)!;
		expect(mainPaths).not.toBeNull();
		expect(wtPaths).not.toBeNull();

		// Worktree has its own repoRoot and gitDir, but shares commonGitDir with main repo.
		expect(toCanonicalKey(await resolveRealPathWithMissingTail(wtPaths.repoRoot))).not.toBe(
			toCanonicalKey(await resolveRealPathWithMissingTail(mainPaths.repoRoot)),
		);
		expect(toCanonicalKey(await resolveRealPathWithMissingTail(wtPaths.gitDir))).not.toBe(
			toCanonicalKey(await resolveRealPathWithMissingTail(mainPaths.gitDir)),
		);
		expect(toCanonicalKey(await resolveRealPathWithMissingTail(wtPaths.commonGitDir))).toBe(
			toCanonicalKey(await resolveRealPathWithMissingTail(mainPaths.commonGitDir)),
		);

		// Concurrent operations on main repo and linked worktree serialize on commonGitDir.
		const events: string[] = [];
		await Promise.all([
			withGitRepoLock(mainPaths.commonGitDir, async () => {
				events.push("main:start");
				await delay(40);
				events.push("main:end");
			}),
			withGitRepoLock(wtPaths.commonGitDir, async () => {
				events.push("wt:start");
				events.push("wt:end");
			}),
		]);
		expect(events).toEqual(["main:start", "main:end", "wt:start", "wt:end"]);
	});
});
