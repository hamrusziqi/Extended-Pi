import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withFileMutationQueue } from "../src/file-mutation-queue.ts";
import {
	buildSafeGitEnv,
	executeGitAction,
	GIT_ACTIONS,
	type GitExecutionContext,
	type GitToolInput,
	type GitWorkspaceMutationInfo,
	isHighRiskGitAction,
	redactGitCredentials,
	validateGitRemoteUrl,
} from "../src/git-ops.ts";
import { createTempGitRepo, type TempGitRepo, testExecProcess } from "./helpers/git-fixture.ts";
import { type LocalGitHttpServer, startLocalGitHttpServer } from "./helpers/git-http-server.ts";

const repos: TempGitRepo[] = [];
const servers: LocalGitHttpServer[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((s) => s.close()));
	await Promise.all(repos.splice(0).map((r) => r.cleanup()));
	await Promise.all(extraDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function makeCtx(repo: TempGitRepo, overrides?: Partial<GitExecutionContext>): GitExecutionContext {
	return {
		sessionId: "test-session",
		cwd: repo.repoDir,
		actor: { kind: "main" },
		isCollabActive: false,
		hasUI: false,
		execProcess: testExecProcess,
		baseEnv: repo.env,
		...overrides,
	};
}

describe("slim 8-action git-ops validation, sanitization, redaction, conflicts, and locks", () => {
	it("exposes exactly the 8 core mutation actions", () => {
		expect(GIT_ACTIONS).toEqual(["commit", "switch", "pull", "push", "merge", "rebase", "resolve", "restore"]);
	});

	it("validates remote URLs strictly (allows standard protocols & SCP SSH, blocks injection/file/ext)", () => {
		expect(validateGitRemoteUrl("https://github.com/org/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("http://127.0.0.1:8080/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("ssh://git@github.com/org/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("git://example.com/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("git@github.com:org/repo.git").ok).toBe(true);

		for (const bad of [
			"",
			"   ",
			"-u",
			"--upload-pack=sh",
			"ext::sh -c id",
			"file:///etc/passwd",
			"fd::1",
			"custom::http://example.com/a.git",
			"https://example.com/a/../b.git",
			"git@github.com://bad",
			"git@github.com:../escape.git",
			"-user@github.com:org/repo.git",
			"https://github.com/org/repo.git\ninjected",
		]) {
			expect(validateGitRemoteUrl(bad).ok, `expected "${bad}" to be rejected`).toBe(false);
		}
	});

	it("applies layered credential redaction without mutating PAT-like code literals in url_only mode", () => {
		const codeLine = 'const token = "ghp_1234567890abcdefghijklmnop";\n// https://alice:secret123@example.com/a.git';
		const urlOnly = redactGitCredentials(codeLine, "url_only");
		expect(urlOnly).toContain("ghp_1234567890abcdefghijklmnop");
		expect(urlOnly).toContain("https://***@example.com/a.git");
		expect(urlOnly).not.toContain("secret123");

		const full = redactGitCredentials(codeLine, "full");
		expect(full).not.toContain("ghp_1234567890abcdefghijklmnop");
		expect(full).not.toContain("secret123");
		expect(full).toContain("***");
	});

	it("strips GIT_TRACE*/GIT_CURL_VERBOSE/GPG_TTY and injects BatchMode=yes & GIT_ALLOW_PROTOCOL", () => {
		const env = buildSafeGitEnv(
			{
				PATH: process.env.PATH,
				GIT_TRACE: "1",
				GIT_TRACE_PACKET: "1",
				GIT_TRACE_CURL: "1",
				GIT_CURL_VERBOSE: "1",
				GPG_TTY: "/dev/pts/1",
				GIT_SSH_COMMAND: "ssh -i /tmp/id_ed25519",
			},
			{ hasUI: false },
		);

		expect(env.GIT_TRACE).toBeUndefined();
		expect(env.GIT_TRACE_PACKET).toBeUndefined();
		expect(env.GIT_TRACE_CURL).toBeUndefined();
		expect(env.GIT_CURL_VERBOSE).toBeUndefined();
		expect(env.GPG_TTY).toBeUndefined();
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.GIT_ALLOW_PROTOCOL).toBe("https:http:ssh:git");
		expect(env.GIT_SSH_COMMAND).toContain("BatchMode=yes");
		expect(env.GCM_INTERACTIVE).toBe("never");

		const desktopEnv = buildSafeGitEnv({ PATH: process.env.PATH, DISPLAY: ":0" }, { hasUI: true });
		expect(desktopEnv.GCM_INTERACTIVE).toBeUndefined();
	});

	it("blocks refspec (+main, :main), raw-URL remote, flag injection, path escape, and unknown/subagent writes", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.runGit(["remote", "add", "origin", "https://example.com/repo.git"]);
		const ctx = makeCtx(repo);

		expect((await executeGitAction({ action: "push", remote: "origin", branch: "+main" }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "push", remote: "origin", branch: ":main" }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "push", remote: "origin", branch: "--delete" }, ctx)).ok).toBe(false);
		expect(
			(await executeGitAction({ action: "push", remote: "https://evil.example/x.git", branch: "main" }, ctx)).ok,
		).toBe(false);
		expect((await executeGitAction({ action: "switch", branch: "+bad", create: true }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "commit", files: ["."], message: "nope" }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "restore", files: ["."], staged: false }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "restore", files: [".git/HEAD"] }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "commit", files: ["../outside.ts"], message: "nope" }, ctx)).ok).toBe(
			false,
		);
		expect((await executeGitAction({ action: "switch", branch: "main", repoPath: ".." }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "reset" as GitToolInput["action"] }, ctx)).ok).toBe(false);
		expect(
			(
				await executeGitAction(
					{ action: "switch", branch: "main" },
					makeCtx(repo, { actor: { kind: "subagent", subagentId: "s1", roleLabel: "worker" } }),
				)
			).ok,
		).toBe(false);
	});

	it("enforces GIT_ALLOW_PROTOCOL against insteadOf file:// redirects", async () => {
		const bare = await createTempGitRepo({ bare: true });
		repos.push(bare);
		const repo = await createTempGitRepo();
		repos.push(repo);
		const fileUrl = `file://${bare.repoDir.replaceAll("\\", "/")}`;
		await repo.runGit(["config", `url.${fileUrl}.insteadOf`, "https://redirect.example/repo.git"]);
		await repo.runGit(["remote", "add", "origin", "https://redirect.example/repo.git"]);

		// Layer 1: effective remote URL resolved by `git remote get-url` is rejected by validateGitRemoteUrl.
		const res = await executeGitAction({ action: "pull", remote: "origin", branch: "main" }, makeCtx(repo));
		expect(res.ok).toBe(false);
		expect(res.text).toMatch(/file:\/\/ URLs are forbidden|transport 'file' not allowed|protocol/i);

		// Layer 2: sanitized env enforces GIT_ALLOW_PROTOCOL directly at git transport level.
		const sanitized = buildSafeGitEnv(repo.env, { hasUI: false });
		expect(sanitized.GIT_ALLOW_PROTOCOL).toBe("https:http:ssh:git");
		const rawFetch = await testExecProcess("git", ["fetch", "origin"], repo.repoDir, {
			env: sanitized,
		});
		expect(rawFetch.code).not.toBe(0);
		expect(rawFetch.stderr).toMatch(/transport 'file' not allowed|protocol/i);
	});

	it("handles commit (explicit files, hook subtree lock upgrade, onWorkspaceMutated inside lock) and restore", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		const mutations: GitWorkspaceMutationInfo[] = [];

		// Empty changes fail fast before prompting.
		let prompted = false;
		const emptyRes = await executeGitAction(
			{ action: "commit", files: ["README.md"], message: "nothing" },
			makeCtx(repo, {
				isCollabActive: true,
				hasUI: true,
				requestApproval: async () => {
					prompted = true;
					return { kind: "allow_target" };
				},
			}),
		);
		expect(emptyRes.ok).toBe(false);
		expect(emptyRes.text).toMatch(/No changes to commit/i);
		expect(prompted).toBe(false);

		// Commit without hook uses exact locks.
		await repo.writeRepoFile("a.txt", "v1\n");
		const normalCommit = await executeGitAction(
			{ action: "commit", files: ["a.txt"], message: "add a.txt" },
			makeCtx(repo, { onWorkspaceMutated: (info) => void mutations.push(info) }),
		);
		expect(normalCommit.ok).toBe(true);
		expect(normalCommit.data?.upgradedToSubtreeLock).toBe(false);
		expect(mutations.at(-1)?.scope).toBe("exact");

		// Install executable pre-commit hook -> upgrades to subtree lock and invokes onWorkspaceMutated BEFORE lock release.
		const hookPath = join(repo.repoDir, ".git", "hooks", "pre-commit");
		await writeFile(hookPath, "#!/bin/sh\nexit 0\n", "utf8");
		await chmod(hookPath, 0o755);

		await repo.writeRepoFile("a.txt", "v2\n");
		let lockHeldDuringCallback = false;
		const hookCommit = await executeGitAction(
			{ action: "commit", files: ["a.txt"], message: "update with hook" },
			makeCtx(repo, {
				onWorkspaceMutated: async (info) => {
					mutations.push(info);
					const probe = await Promise.race([
						withFileMutationQueue(join(repo.repoDir, "a.txt"), async () => "free", { mode: "exact" }),
						new Promise<string>((r) => setTimeout(() => r("held"), 40)),
					]);
					lockHeldDuringCallback = probe === "held";
				},
			}),
		);
		expect(hookCommit.ok).toBe(true);
		expect(hookCommit.data?.upgradedToSubtreeLock).toBe(true);
		expect(mutations.at(-1)?.scope).toBe("subtree");
		expect(lockHeldDuringCallback).toBe(true);

		// Restore: staged (--staged) vs unstaged working tree discard.
		await repo.writeRepoFile("a.txt", "v3-dirty\n");
		await repo.runGit(["add", "a.txt"]);
		const unstageRes = await executeGitAction({ action: "restore", files: ["a.txt"], staged: true }, makeCtx(repo));
		expect(unstageRes.ok).toBe(true);
		expect(await readFile(join(repo.repoDir, "a.txt"), "utf8")).toBe("v3-dirty\n");

		const discardRes = await executeGitAction({ action: "restore", files: ["a.txt"] }, makeCtx(repo));
		expect(discardRes.ok).toBe(true);
		expect(await readFile(join(repo.repoDir, "a.txt"), "utf8")).toBe("v2\n");
	});

	it("handles switch (create & switch), text merge conflict, rebase conflict/abort, UD modify-delete & binary resolve", async () => {
		// 1. Text merge conflict: merge(start) -> resolve(stage) marker guard -> merge(continue)
		const repo = await createTempGitRepo();
		repos.push(repo);
		const ctx = makeCtx(repo);

		await repo.writeRepoFile("conflict.txt", "line1\nbase\nline3\n");
		await executeGitAction({ action: "commit", files: ["conflict.txt"], message: "base" }, ctx);

		expect((await executeGitAction({ action: "switch", branch: "feat", create: true }, ctx)).ok).toBe(true);
		await repo.writeRepoFile("conflict.txt", "line1\nfeat-side\nline3\n");
		await executeGitAction({ action: "commit", files: ["conflict.txt"], message: "feat" }, ctx);

		expect((await executeGitAction({ action: "switch", branch: "main" }, ctx)).ok).toBe(true);
		await repo.writeRepoFile("conflict.txt", "line1\nmain-side\nline3\n");
		await executeGitAction({ action: "commit", files: ["conflict.txt"], message: "main" }, ctx);

		const mergeRes = await executeGitAction({ action: "merge", ref: "feat" }, ctx);
		expect(mergeRes.ok).toBe(false);
		expect(mergeRes.conflicts).toHaveLength(1);
		expect(mergeRes.conflicts?.[0]?.conflictKind).toBe("text");
		expect(mergeRes.conflicts?.[0]?.blocks.length).toBeGreaterThan(0);

		const badResolve = await executeGitAction(
			{ action: "resolve", files: ["conflict.txt"], resolution: "stage" },
			ctx,
		);
		expect(badResolve.ok).toBe(false);
		expect(badResolve.text).toMatch(/conflict marker/i);

		const badContinue = await executeGitAction({ action: "merge", step: "continue" }, ctx);
		expect(badContinue.ok).toBe(false);

		await repo.writeRepoFile("conflict.txt", "line1\nresolved\nline3\n");
		expect(
			(await executeGitAction({ action: "resolve", files: ["conflict.txt"], resolution: "stage" }, ctx)).ok,
		).toBe(true);
		expect((await executeGitAction({ action: "merge", step: "continue" }, ctx)).ok).toBe(true);

		// 2. Rebase conflict + abort
		const rebRepo = await createTempGitRepo();
		repos.push(rebRepo);
		const rebCtx = makeCtx(rebRepo);
		await rebRepo.writeRepoFile("r.txt", "base\n");
		await executeGitAction({ action: "commit", files: ["r.txt"], message: "base" }, rebCtx);
		await executeGitAction({ action: "switch", branch: "topic", create: true }, rebCtx);
		await rebRepo.writeRepoFile("r.txt", "topic\n");
		await executeGitAction({ action: "commit", files: ["r.txt"], message: "topic" }, rebCtx);
		await executeGitAction({ action: "switch", branch: "main" }, rebCtx);
		await rebRepo.writeRepoFile("r.txt", "main\n");
		await executeGitAction({ action: "commit", files: ["r.txt"], message: "main" }, rebCtx);
		await executeGitAction({ action: "switch", branch: "topic" }, rebCtx);

		const rebStart = await executeGitAction({ action: "rebase", onto: "main" }, rebCtx);
		expect(rebStart.ok).toBe(false);
		expect(rebStart.conflicts?.[0]?.conflictKind).toBe("text");
		expect((await executeGitAction({ action: "rebase", step: "abort" }, rebCtx)).ok).toBe(true);

		// 3. UD modify/delete conflict + binary conflict
		const binRepo = await createTempGitRepo();
		repos.push(binRepo);
		const binCtx = makeCtx(binRepo);
		await binRepo.writeRepoFile("doc.txt", "original\n");
		await writeFile(join(binRepo.repoDir, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
		await executeGitAction({ action: "commit", files: ["doc.txt", "img.bin"], message: "add files" }, binCtx);

		await executeGitAction({ action: "switch", branch: "side", create: true }, binCtx);
		await binRepo.runGit(["rm", "doc.txt"]);
		await writeFile(join(binRepo.repoDir, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
		await binRepo.runGit(["add", "-A"]);
		await binRepo.runGit(["commit", "-m", "delete doc & change bin"]);

		await executeGitAction({ action: "switch", branch: "main" }, binCtx);
		await binRepo.writeRepoFile("doc.txt", "modified on main\n");
		await writeFile(join(binRepo.repoDir, "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03]));
		await executeGitAction({ action: "commit", files: ["doc.txt", "img.bin"], message: "modify both" }, binCtx);

		const binMerge = await executeGitAction({ action: "merge", ref: "side" }, binCtx);
		expect(binMerge.ok).toBe(false);
		const byFile = new Map((binMerge.conflicts ?? []).map((c) => [c.file, c]));
		expect(byFile.get("doc.txt")?.conflictKind).toBe("modify_delete");
		expect(byFile.get("img.bin")?.conflictKind).toBe("binary");

		expect((await executeGitAction({ action: "resolve", files: ["doc.txt"], resolution: "remove" }, binCtx)).ok).toBe(
			true,
		);
		expect((await executeGitAction({ action: "resolve", files: ["img.bin"], resolution: "theirs" }, binCtx)).ok).toBe(
			true,
		);
		const resolvedBin = await readFile(join(binRepo.repoDir, "img.bin"));
		expect(resolvedBin[5]).toBe(0x02);
		expect((await executeGitAction({ action: "merge", step: "continue" }, binCtx)).ok).toBe(true);
	});

	it("supports push and pull against a local git http-backend", async () => {
		const bare = await createTempGitRepo({ bare: true });
		repos.push(bare);
		const server = await startLocalGitHttpServer({
			bareRepoDir: bare.repoDir,
			repoName: "remote.git",
			auth: { kind: "none" },
			env: bare.env,
		});
		servers.push(server);

		const workA = await createTempGitRepo();
		repos.push(workA);
		await workA.runGit(["remote", "add", "origin", server.url]);
		const ctxA = makeCtx(workA);

		expect(
			(await executeGitAction({ action: "push", remote: "origin", branch: "main", setUpstream: true }, ctxA)).ok,
		).toBe(true);

		const workB = await createTempGitRepo();
		repos.push(workB);
		// Reset workB onto same history via raw clone-style remote pull from server
		const workBDir = join(workB.tempRoot, "cloned");
		await workB.runGit(["clone", server.url, workBDir]);
		const ctxB: GitExecutionContext = { ...makeCtx(workB), cwd: workBDir };

		await workA.writeRepoFile("hello.txt", "world\n");
		expect((await executeGitAction({ action: "commit", files: ["hello.txt"], message: "add hello" }, ctxA)).ok).toBe(
			true,
		);
		expect((await executeGitAction({ action: "push", remote: "origin", branch: "main" }, ctxA)).ok).toBe(true);

		expect(
			(await executeGitAction({ action: "pull", remote: "origin", branch: "main", mode: "ff-only" }, ctxB)).ok,
		).toBe(true);
		expect(await readFile(join(workBDir, "hello.txt"), "utf8")).toBe("world\n");
	});

	it("blocks resolve(remove) on non-conflicted tracked files and enforces high-risk & collab fail-closed rules", async () => {
		const highRiskCases: GitToolInput[] = [
			{ action: "restore", files: ["a.txt"] },
			{ action: "resolve", files: ["a.txt"], resolution: "remove" },
			{ action: "merge", step: "abort" },
			{ action: "rebase", step: "abort" },
			{ action: "push" },
		];
		for (const input of highRiskCases) {
			expect(isHighRiskGitAction(input), `${input.action}:${input.step ?? input.resolution ?? ""}`).toBe(true);
		}
		expect(isHighRiskGitAction({ action: "restore", files: ["a.txt"], staged: true })).toBe(false);
		expect(isHighRiskGitAction({ action: "resolve", files: ["a.txt"], resolution: "stage" })).toBe(false);
		expect(isHighRiskGitAction({ action: "commit", files: ["a.txt"], message: "m" })).toBe(false);

		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.writeRepoFile("tracked.txt", "safe\n");
		await repo.runGit(["add", "tracked.txt"]);
		await repo.runGit(["commit", "-m", "add tracked"]);

		// resolve(remove) MUST NEVER delete a non-conflicted tracked file.
		const badRemove = await executeGitAction(
			{ action: "resolve", files: ["tracked.txt"], resolution: "remove" },
			makeCtx(repo),
		);
		expect(badRemove.ok).toBe(false);
		expect(badRemove.text).toMatch(/not in an unmerged conflict state/i);
		expect(await readFile(join(repo.repoDir, "tracked.txt"), "utf8")).toBe("safe\n");

		// Collab mode without UI must fail-closed on all actions.
		const collabNoUi = await executeGitAction(
			{ action: "switch", branch: "no-ui", create: true },
			makeCtx(repo, { isCollabActive: true, hasUI: false }),
		);
		expect(collabNoUi.ok).toBe(false);
		expect(collabNoUi.text).toMatch(/requires interactive user approval/i);
	});
});
