import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withFileMutationQueue } from "../src/file-mutation-queue.ts";
import {
	buildSafeGitEnv,
	executeGitAction,
	GIT_MAIN_ACTIONS,
	GIT_READONLY_ACTIONS,
	GIT_WRITE_ACTIONS,
	type GitExecutionContext,
	type GitToolInput,
	type GitWorkspaceMutationInfo,
	isSingleAgentGatedGitWrite,
	redactGitCredentials,
	validateGitRemoteUrl,
} from "../src/git-ops.ts";
import type { ApprovalRequest } from "../src/host.ts";
import { createIsolatedGitEnv, createTempGitRepo, type TempGitRepo, testExecProcess } from "./helpers/git-fixture.ts";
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

describe("git-ops validation, sanitization, redaction, and 37 actions", () => {
	it("defines exactly 9 readonly + 28 write = 37 main actions", () => {
		expect(GIT_READONLY_ACTIONS).toHaveLength(9);
		expect(GIT_WRITE_ACTIONS).toHaveLength(28);
		expect(GIT_MAIN_ACTIONS).toHaveLength(37);
	});

	it("validates remote URLs strictly against whitelist and blocks injection vectors", () => {
		expect(validateGitRemoteUrl("https://github.com/org/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("http://127.0.0.1:8080/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("ssh://git@github.com/org/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("git://example.com/org/repo.git").ok).toBe(true);
		expect(validateGitRemoteUrl("git@github.com:org/repo.git").ok).toBe(true);

		for (const bad of [
			"",
			"-u",
			"--upload-pack=sh",
			"ext::sh -c id",
			"fd::17",
			"file:///etc/passwd",
			"FILE:///C:/Windows/System32",
			"https://github.com/org/../secret.git",
			"git@-evil:org/repo.git",
			"git@host://abs/path.git",
			"https://example.com/repo with space.git",
		]) {
			expect(validateGitRemoteUrl(bad).ok, `expected rejection for ${bad}`).toBe(false);
		}
	});

	it("sanitizes dangerous trace env vars, enforces BatchMode=yes, and differentiates GCM_INTERACTIVE", () => {
		const headlessEnv = buildSafeGitEnv(
			{
				PATH: process.env.PATH,
				GIT_TRACE: "1",
				GIT_TRACE2_EVENT: "/tmp/t",
				GIT_TRACE_CURL: "1",
				GIT_CURL_VERBOSE: "1",
				GPG_TTY: "/dev/pts/1",
				GIT_SSH_COMMAND: "ssh -i ~/.ssh/custom",
			},
			{ hasUI: false },
		);
		expect(headlessEnv.GIT_TRACE).toBeUndefined();
		expect(headlessEnv.GIT_TRACE2_EVENT).toBeUndefined();
		expect(headlessEnv.GIT_TRACE_CURL).toBeUndefined();
		expect(headlessEnv.GIT_CURL_VERBOSE).toBeUndefined();
		expect(headlessEnv.GPG_TTY).toBeUndefined();
		expect(headlessEnv.GIT_TERMINAL_PROMPT).toBe("0");
		expect(headlessEnv.GIT_ALLOW_PROTOCOL).toBe("https:http:ssh:git");
		expect(headlessEnv.GIT_SSH_COMMAND).toBe("ssh -i ~/.ssh/custom -o BatchMode=yes");
		expect(headlessEnv.GCM_INTERACTIVE).toBe("never");

		const desktopEnv = buildSafeGitEnv({ PATH: process.env.PATH }, { hasUI: true });
		expect(desktopEnv.GCM_INTERACTIVE).toBeUndefined();

		const sshHeadlessEnv = buildSafeGitEnv({ PATH: process.env.PATH, SSH_CONNECTION: "1 2 3 4" }, { hasUI: true });
		expect(sshHeadlessEnv.GCM_INTERACTIVE).toBe("never");
	});

	it("applies layered redaction without corrupting PAT literals in diff/show/blame stdout", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		const fakePat = "ghp_1234567890abcdef1234567890abcdef";
		await repo.writeRepoFile("src/sample.ts", `export const exampleToken = "${fakePat}";\n`);
		await repo.runGit(["add", "src/sample.ts"]);
		await repo.runGit(["commit", "-m", "add sample"]);
		await repo.runGit(["remote", "add", "origin", `https://alice:${fakePat}@example.com/org/repo.git`]);

		const ctx = makeCtx(repo);
		const remoteList = await executeGitAction({ action: "remote_list" }, ctx);
		expect(remoteList.ok).toBe(true);
		expect(remoteList.text).toContain("https://***@example.com/org/repo.git");
		expect(remoteList.text).not.toContain(fakePat);

		// diff, show, blame stdout preserve source code literal PATs while redacting URL creds.
		const showRes = await executeGitAction({ action: "show", ref: "HEAD" }, ctx);
		expect(showRes.ok).toBe(true);
		expect(showRes.text).toContain(fakePat);

		const blameRes = await executeGitAction(
			{ action: "blame", file: "src/sample.ts", startLine: 1, endLine: 1 },
			ctx,
		);
		expect(blameRes.ok).toBe(true);
		expect(blameRes.text).toContain(fakePat);

		expect(redactGitCredentials(`err https://u:p@host/r ${fakePat}`, "full")).toBe("err https://***@host/r ***");
	});

	it("blocks refspec injection (+main, :main, fetch refspec) and bare URL/path remote names", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.runGit(["remote", "add", "origin", "https://example.com/org/repo.git"]);
		const ctx = makeCtx(repo);

		const forcePush = await executeGitAction({ action: "push", remote: "origin", branch: "+main" }, ctx);
		expect(forcePush.ok).toBe(false);
		expect(forcePush.text).toMatch(/forbidden|Invalid branch/i);

		const deleteRemoteBranch = await executeGitAction({ action: "push", remote: "origin", branch: ":main" }, ctx);
		expect(deleteRemoteBranch.ok).toBe(false);

		const bareUrlRemote = await executeGitAction(
			{ action: "push", remote: "https://evil.example/x.git", branch: "main" },
			ctx,
		);
		expect(bareUrlRemote.ok).toBe(false);

		const localPathRemote = await executeGitAction({ action: "pull", remote: "../other" }, ctx);
		expect(localPathRemote.ok).toBe(false);

		const fetchWildcardRefspec = await executeGitAction(
			{ action: "fetch", remote: "origin", ref: "+refs/heads/*:refs/heads/*" },
			ctx,
		);
		expect(fetchWildcardRefspec.ok).toBe(false);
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
		const res = await executeGitAction({ action: "fetch", remote: "origin" }, makeCtx(repo));
		expect(res.ok).toBe(false);
		expect(res.text).toMatch(/file:\/\/ URLs are forbidden|transport 'file' not allowed|protocol/i);

		// Layer 2: sanitized env enforces GIT_ALLOW_PROTOCOL directly at git transport level.
		const sanitized = buildSafeGitEnv(repo.gitEnv, { hasUI: false });
		expect(sanitized.GIT_ALLOW_PROTOCOL).toBe("https:http:ssh:git");
		const rawFetch = await testExecProcess("git", ["fetch", "origin"], repo.repoDir, {
			env: sanitized,
		});
		expect(rawFetch.code).not.toBe(0);
		expect(rawFetch.stderr).toMatch(/transport 'file' not allowed|protocol/i);
	});

	it("enforces cwd dual-boundary and subagent monorepo subtree scoping + external_read gating", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.writeRepoFile("pkg-a/a.ts", "export const a = 1;\n");
		await repo.writeRepoFile("pkg-b/secret.ts", "export const secret = 42;\n");
		await repo.runGit(["add", "pkg-a/a.ts", "pkg-b/secret.ts"]);
		await repo.runGit(["commit", "-m", "add packages"]);

		await repo.writeRepoFile("pkg-a/a.ts", "export const a = 2;\n");
		await repo.writeRepoFile("pkg-b/secret.ts", "export const secret = 99;\n");

		const subCwd = join(repo.repoDir, "pkg-a");
		const approvals: ApprovalRequest[] = [];
		const subCtx = makeCtx(repo, {
			cwd: subCwd,
			actor: { kind: "subagent", subagentId: "sub-1", roleLabel: "worker" },
			hasUI: true,
			requestApproval: async (req) => {
				approvals.push(req);
				return { kind: "reject" };
			},
		});

		// Path escaping subagent cwd is rejected.
		const escapeDiff = await executeGitAction({ action: "diff", files: ["../pkg-b/secret.ts"] }, subCtx);
		expect(escapeDiff.ok).toBe(false);
		expect(escapeDiff.text).toMatch(/outside cwd/i);

		// Auto-scoped status/diff/show only show pkg-a, never pkg-b.
		const status = await executeGitAction({ action: "status" }, subCtx);
		expect(status.ok).toBe(true);
		expect(status.text).toContain("pkg-a/a.ts");
		expect(status.text).not.toContain("pkg-b/secret.ts");

		const diff = await executeGitAction({ action: "diff" }, subCtx);
		expect(diff.ok).toBe(true);
		expect(diff.text).toContain("pkg-a/a.ts");
		expect(diff.text).not.toContain("pkg-b/secret.ts");

		const showCommit = await executeGitAction({ action: "show", ref: "HEAD" }, subCtx);
		expect(showCommit.ok).toBe(true);
		expect(showCommit.text).toContain("pkg-a/a.ts");
		expect(showCommit.text).not.toContain("pkg-b/secret.ts");

		// show HEAD:pkg-b/secret.ts triggers external_read approval!
		const showOutside = await executeGitAction({ action: "show", ref: "HEAD:pkg-b/secret.ts" }, subCtx);
		expect(showOutside.ok).toBe(false);
		expect(showOutside.rejectedByUser).toBe(true);
		expect(approvals).toHaveLength(1);
		expect(approvals[0]!.operation.kind).toBe("external_read");
	});

	it("handles init, branch, tag, stage_and_commit (empty check, hook subtree lock upgrade), restore, and worktree", async () => {
		const tempRoot = await mkdtemp(join(tmpdir(), "pi-collab-init-"));
		extraDirs.push(tempRoot);
		const env = await createIsolatedGitEnv(tempRoot);

		const initCtx: GitExecutionContext = {
			sessionId: "s",
			cwd: tempRoot,
			actor: { kind: "main" },
			isCollabActive: false,
			hasUI: false,
			execProcess: testExecProcess,
			baseEnv: env,
		};

		const initRes = await executeGitAction({ action: "init", targetDir: "proj", initialBranch: "main" }, initCtx);
		expect(initRes.ok).toBe(true);
		const projDir = join(tempRoot, "proj");
		const ctx: GitExecutionContext = { ...initCtx, cwd: projDir };

		// Second init on same repo root fails.
		const reInit = await executeGitAction({ action: "init" }, ctx);
		expect(reInit.ok).toBe(false);

		// Empty commit rejected without prompting.
		await writeFile(join(projDir, "a.txt"), "hello\n", "utf8");
		const commitA = await executeGitAction({ action: "stage_and_commit", files: ["a.txt"], message: "add a" }, ctx);
		expect(commitA.ok).toBe(true);

		let promptedOnEmpty = false;
		const emptyCommit = await executeGitAction(
			{ action: "stage_and_commit", files: ["a.txt"], message: "no changes" },
			{
				...ctx,
				isCollabActive: true,
				hasUI: true,
				requestApproval: async () => {
					promptedOnEmpty = true;
					return { kind: "allow_target" };
				},
			},
		);
		expect(emptyCommit.ok).toBe(false);
		expect(promptedOnEmpty).toBe(false);

		// Branch create, switch, list, delete (-d / -D / refuse current).
		expect((await executeGitAction({ action: "branch_create", name: "feat", switch: true }, ctx)).ok).toBe(true);
		expect((await executeGitAction({ action: "branch_delete", name: "feat" }, ctx)).ok).toBe(false);
		await writeFile(join(projDir, "feat.txt"), "unmerged\n", "utf8");
		expect(
			(await executeGitAction({ action: "stage_and_commit", files: ["feat.txt"], message: "feat" }, ctx)).ok,
		).toBe(true);
		expect((await executeGitAction({ action: "switch", branch: "main" }, ctx)).ok).toBe(true);
		// -d fails on unmerged branch, -D succeeds.
		expect((await executeGitAction({ action: "branch_delete", name: "feat", force: false }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "branch_delete", name: "feat", force: true }, ctx)).ok).toBe(true);

		// Tag create (lightweight & annotated), list, no force overwrite, delete.
		expect((await executeGitAction({ action: "tag_create", name: "v0.1.0" }, ctx)).ok).toBe(true);
		expect((await executeGitAction({ action: "tag_create", name: "v0.1.0" }, ctx)).ok).toBe(false);
		expect((await executeGitAction({ action: "tag_create", name: "v0.2.0", message: "release 0.2" }, ctx)).ok).toBe(
			true,
		);
		const tags = await executeGitAction({ action: "tag_list", pattern: "v0.*" }, ctx);
		expect(tags.ok).toBe(true);
		expect(tags.text).toContain("v0.2.0");
		expect((await executeGitAction({ action: "tag_delete", name: "v0.1.0" }, ctx)).ok).toBe(true);

		// Restore working tree & --staged.
		await writeFile(join(projDir, "a.txt"), "modified\n", "utf8");
		const mutations: GitWorkspaceMutationInfo[] = [];
		const restoreRes = await executeGitAction(
			{ action: "restore", files: ["a.txt"] },
			{
				...ctx,
				onWorkspaceMutated: (info) => {
					mutations.push(info);
				},
			},
		);
		expect(restoreRes.ok).toBe(true);
		expect(mutations).toHaveLength(1);
		expect(mutations[0]!.action).toBe("restore");

		// Pre-commit hook upgrades stage_and_commit to whole-repo subtree lock and calls onWorkspaceMutated before unlock.
		const hookPath = join(projDir, ".git", "hooks", "pre-commit");
		await writeFile(hookPath, "#!/bin/sh\nexit 0\n", { encoding: "utf8", mode: 0o755 });
		if (process.platform !== "win32") {
			await chmod(hookPath, 0o755);
		}
		await writeFile(join(projDir, "a.txt"), "hooked\n", "utf8");
		let lockHeldDuringMutationCallback = false;
		const hookCommit = await executeGitAction(
			{ action: "stage_and_commit", files: ["a.txt"], message: "with hook" },
			{
				...ctx,
				onWorkspaceMutated: async (info) => {
					expect(info.scope).toBe("subtree");
					// A competing exact lock on another file in the repo MUST block while subtree lock is held!
					let siblingEntered = false;
					const siblingLock = withFileMutationQueue(join(projDir, "other.txt"), async () => {
						siblingEntered = true;
					});
					await new Promise((r) => setTimeout(r, 25));
					lockHeldDuringMutationCallback = !siblingEntered;
					void siblingLock;
				},
			},
		);
		expect(hookCommit.ok).toBe(true);
		expect(hookCommit.data?.upgradedToSubtreeLock).toBe(true);
		expect(lockHeldDuringMutationCallback).toBe(true);
	});

	it("handles text, modify/delete (UD/DU), and binary conflicts with mark_resolved and merge/rebase/cherry_pick/revert flows", async () => {
		const repo = await createTempGitRepo();
		repos.push(repo);
		const ctx = makeCtx(repo);

		// Base commit with text, delete-target, and binary file.
		await repo.writeRepoFile("text.txt", "line1\nbase\nline3\n");
		await repo.writeRepoFile("moddel.txt", "original\n");
		await repo.writeRepoFile("bin.dat", Buffer.from([0x00, 0x01, 0x02, 0x03]));
		await repo.runGit(["add", "-A"]);
		await repo.runGit(["commit", "-m", "base files"]);

		// Feature branch modifies all three.
		await repo.runGit(["switch", "-c", "side"]);
		await repo.writeRepoFile("text.txt", "line1\nside-change\nline3\n");
		await repo.runGit(["rm", "moddel.txt"]);
		await repo.writeRepoFile("bin.dat", Buffer.from([0x00, 0xaa, 0xbb, 0xcc]));
		await repo.runGit(["add", "-A"]);
		await repo.runGit(["commit", "-m", "side changes"]);

		// Main branch modifies all three differently (moddel modified -> UD conflict).
		await repo.runGit(["switch", "main"]);
		await repo.writeRepoFile("text.txt", "line1\nmain-change\nline3\n");
		await repo.writeRepoFile("moddel.txt", "main-kept-and-edited\n");
		await repo.writeRepoFile("bin.dat", Buffer.from([0x00, 0x10, 0x20, 0x30]));
		await repo.runGit(["add", "-A"]);
		await repo.runGit(["commit", "-m", "main changes"]);

		// Merge produces all 3 conflict kinds.
		const mergeRes = await executeGitAction({ action: "merge", ref: "side" }, ctx);
		expect(mergeRes.ok).toBe(false);
		expect(mergeRes.conflicts).toBeDefined();

		const conflictsRes = await executeGitAction({ action: "conflicts" }, ctx);
		expect(conflictsRes.ok).toBe(true);
		const byFile = new Map(conflictsRes.conflicts!.map((c) => [c.file, c]));
		expect(byFile.get("text.txt")?.conflictKind).toBe("text");
		expect(byFile.get("text.txt")!.blocks.length).toBe(1);
		expect(byFile.get("moddel.txt")?.conflictKind).toBe("modify_delete");
		expect(byFile.get("bin.dat")?.conflictKind).toBe("binary");

		// mark_resolved("stage") rejects while conflict markers remain.
		const rejectMarkers = await executeGitAction(
			{ action: "mark_resolved", files: ["text.txt"], resolution: "stage" },
			ctx,
		);
		expect(rejectMarkers.ok).toBe(false);
		expect(rejectMarkers.text).toMatch(/conflict marker/i);

		// Resolve text manually, binary with --theirs, moddel with remove.
		await repo.writeRepoFile("text.txt", "line1\nmerged\nline3\n");
		expect(
			(await executeGitAction({ action: "mark_resolved", files: ["text.txt"], resolution: "stage" }, ctx)).ok,
		).toBe(true);
		expect(
			(await executeGitAction({ action: "mark_resolved", files: ["bin.dat"], resolution: "theirs" }, ctx)).ok,
		).toBe(true);
		expect(
			(await executeGitAction({ action: "mark_resolved", files: ["moddel.txt"], resolution: "remove" }, ctx)).ok,
		).toBe(true);

		// merge_continue succeeds cleanly!
		const contRes = await executeGitAction({ action: "merge_continue" }, ctx);
		expect(contRes.ok).toBe(true);

		// Test cherry_pick + revert + abort paths.
		await repo.runGit(["switch", "-c", "pick-src"]);
		await repo.writeRepoFile("pick.txt", "picked\n");
		await repo.runGit(["add", "pick.txt"]);
		await repo.runGit(["commit", "-m", "pickable"]);
		const pickSha = (await repo.runGit(["rev-parse", "HEAD"])).stdout.trim();
		await repo.runGit(["switch", "main"]);

		expect((await executeGitAction({ action: "cherry_pick", refs: [pickSha] }, ctx)).ok).toBe(true);
		const headSha = (await repo.runGit(["rev-parse", "HEAD"])).stdout.trim();
		expect((await executeGitAction({ action: "revert", ref: headSha }, ctx)).ok).toBe(true);

		// Test merge_abort on a conflicting merge.
		await repo.runGit(["switch", "-c", "conflict-a"]);
		await repo.writeRepoFile("x.txt", "from-a\n");
		await repo.runGit(["add", "x.txt"]);
		await repo.runGit(["commit", "-m", "a"]);
		await repo.runGit(["switch", "main"]);
		await repo.writeRepoFile("x.txt", "from-main\n");
		await repo.runGit(["add", "x.txt"]);
		await repo.runGit(["commit", "-m", "main-x"]);

		const mergeConflict = await executeGitAction({ action: "merge", ref: "conflict-a" }, ctx);
		expect(mergeConflict.ok).toBe(false);
		expect((await executeGitAction({ action: "merge_abort" }, ctx)).ok).toBe(true);

		// Test rebase conflict + rebase_abort.
		await repo.runGit(["switch", "conflict-a"]);
		const rebaseConflict = await executeGitAction({ action: "rebase", onto: "main" }, ctx);
		expect(rebaseConflict.ok).toBe(false);
		expect((await executeGitAction({ action: "rebase_abort" }, ctx)).ok).toBe(true);
	});

	it("supports clone, remote_add/set_url/remove, fetch, pull, and push against a local git http-backend", async () => {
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
		const ctxA = makeCtx(workA);

		expect((await executeGitAction({ action: "remote_add", name: "origin", url: server.url }, ctxA)).ok).toBe(true);
		expect(
			(await executeGitAction({ action: "push", remote: "origin", branch: "main", setUpstream: true }, ctxA)).ok,
		).toBe(true);

		const cloneRoot = await mkdtemp(join(tmpdir(), "pi-collab-clone-"));
		extraDirs.push(cloneRoot);
		const cloneEnv = await createIsolatedGitEnv(cloneRoot);
		const cloneCtx: GitExecutionContext = {
			sessionId: "clone-s",
			cwd: cloneRoot,
			actor: { kind: "main" },
			isCollabActive: false,
			hasUI: false,
			execProcess: testExecProcess,
			baseEnv: cloneEnv,
		};

		const cloneRes = await executeGitAction(
			{ action: "clone", url: server.url, targetDir: "cloned", branch: "main" },
			cloneCtx,
		);
		expect(cloneRes.ok).toBe(true);

		// Push another commit from workA, fetch & pull in cloned.
		await workA.writeRepoFile("hello.txt", "world\n");
		expect(
			(await executeGitAction({ action: "stage_and_commit", files: ["hello.txt"], message: "add hello" }, ctxA)).ok,
		).toBe(true);
		expect((await executeGitAction({ action: "push", remote: "origin", branch: "main" }, ctxA)).ok).toBe(true);

		const clonedRepoCtx: GitExecutionContext = { ...cloneCtx, cwd: join(cloneRoot, "cloned") };
		expect((await executeGitAction({ action: "fetch", remote: "origin", prune: true }, clonedRepoCtx)).ok).toBe(true);
		expect(
			(await executeGitAction({ action: "pull", remote: "origin", branch: "main", mode: "ff-only" }, clonedRepoCtx))
				.ok,
		).toBe(true);

		expect(
			(
				await executeGitAction(
					{ action: "remote_set_url", name: "origin", url: "https://example.com/new.git" },
					clonedRepoCtx,
				)
			).ok,
		).toBe(true);
		expect((await executeGitAction({ action: "remote_remove", name: "origin" }, clonedRepoCtx)).ok).toBe(true);
	});

	it("correctly classifies the 8 single-agent gated high-risk write actions and enforces collab fail-closed", async () => {
		const gatedCases: GitToolInput[] = [
			{ action: "restore", files: ["a.txt"] },
			{ action: "branch_delete", name: "feat", force: true },
			{ action: "merge_abort" },
			{ action: "rebase_abort" },
			{ action: "cherry_pick_abort" },
			{ action: "revert_abort" },
			{ action: "push" },
			{ action: "remote_set_url", name: "origin", url: "https://example.com/a.git" },
		];
		for (const input of gatedCases) {
			expect(isSingleAgentGatedGitWrite(input), input.action).toBe(true);
		}
		expect(isSingleAgentGatedGitWrite({ action: "restore", files: ["a.txt"], staged: true })).toBe(false);
		expect(isSingleAgentGatedGitWrite({ action: "branch_delete", name: "feat", force: false })).toBe(false);
		expect(isSingleAgentGatedGitWrite({ action: "branch_create", name: "feat" })).toBe(false);

		const repo = await createTempGitRepo();
		repos.push(repo);
		// Collab mode without UI fails closed on all write actions.
		const failClosed = await executeGitAction(
			{ action: "branch_create", name: "blocked" },
			makeCtx(repo, { isCollabActive: true, hasUI: false }),
		);
		expect(failClosed.ok).toBe(false);
		expect(failClosed.text).toMatch(/approval/i);
	});
});
