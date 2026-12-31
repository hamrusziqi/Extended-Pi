import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyGitAuthError, executeGitAction, type GitExecutionContext } from "../src/git-ops.ts";
import { findGitPaths } from "../src/git-paths.ts";
import { withGitRepoLock } from "../src/git-repo-lock.ts";
import { createTempGitRepo, type TempGitRepo, testExecProcess } from "./helpers/git-fixture.ts";
import {
	createRecordingCredentialHelper,
	type LocalGitHttpServer,
	startLocalGitHttpServer,
} from "./helpers/git-http-server.ts";

const repos: TempGitRepo[] = [];
const servers: LocalGitHttpServer[] = [];

afterEach(async () => {
	await Promise.all(servers.splice(0).map((s) => s.close()));
	await Promise.all(repos.splice(0).map((r) => r.cleanup()));
});

async function listAskpassTempDirs(): Promise<string[]> {
	const entries = await readdir(tmpdir());
	return entries.filter((name) => name.startsWith("pi-git-askpass-"));
}

describe("Git Layer 2 auth classification and Layer 3 zero-disk GIT_ASKPASS", () => {
	it("classifies all 4 Layer 2 authentication error categories accurately", () => {
		expect(
			classifyGitAuthError("fatal: could not read Username for 'https://github.com': terminal prompts disabled"),
		).toBe("auth_required_https");
		expect(classifyGitAuthError("remote: Invalid username or token. Authentication failed for 'https://x'")).toBe(
			"auth_required_https",
		);
		expect(classifyGitAuthError("git@github.com: Permission denied (publickey).")).toBe("auth_required_ssh");
		expect(classifyGitAuthError("Host key verification failed.\nfatal: Could not read from remote repository.")).toBe(
			"ssh_host_untrusted",
		);
		expect(
			classifyGitAuthError(
				"remote: Permission to org/repo.git denied to alice.\nfatal: unable to access '...': The requested URL returned error: 403",
			),
		).toBe("permission_denied");
	});

	it("releases repo lock before prompting, clears both generic and URL-scoped helpers on use-once, and leaves zero temp files", async () => {
		const bare = await createTempGitRepo({ bare: true });
		repos.push(bare);
		const server = await startLocalGitHttpServer({
			bareRepoDir: bare.repoDir,
			repoName: "remote.git",
			auth: { kind: "basic", username: "alice", password: "correct-secret" },
			env: bare.env,
		});
		servers.push(server);

		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.runGit(["remote", "add", "origin", server.url]);

		// Install BOTH generic credential.helper AND URL-scoped credential.<url>.helper in local .git/config.
		const logPath = join(repo.tempRoot, "cred-log.jsonl");
		const genericHelper = await createRecordingCredentialHelper(repo.tempRoot, "generic", logPath);
		const scopedHelper = await createRecordingCredentialHelper(repo.tempRoot, "scoped", logPath);
		await repo.runGit(["config", "credential.helper", genericHelper.configValue]);
		await repo.runGit(["config", `credential.http://${server.host}.helper`, scopedHelper.configValue]);

		const paths = findGitPaths(repo.repoDir)!;
		const beforeDirs = new Set(await listAskpassTempDirs());
		let repoLockWasFreeDuringPrompt = false;

		const ctx: GitExecutionContext = {
			sessionId: "auth-s1",
			cwd: repo.repoDir,
			actor: { kind: "main" },
			isCollabActive: false,
			hasUI: true,
			execProcess: testExecProcess,
			baseEnv: repo.env,
			requestApproval: async () => ({ kind: "allow_target" }),
			requestGitCredentials: async (params) => {
				expect(params.protocol).toBe("http");
				expect(params.host).toBe(server.host);
				// Verify repo lock was released before invoking credential prompt!
				const lockCheck = await Promise.race([
					withGitRepoLock(paths.commonGitDir, async () => "acquired"),
					new Promise<string>((r) => setTimeout(() => r("blocked"), 250)),
				]);
				repoLockWasFreeDuringPrompt = lockCheck === "acquired";
				return { username: "alice", password: "correct-secret", persistToHelper: false };
			},
		};

		const pushRes = await executeGitAction({ action: "push", remote: "origin", branch: "main" }, ctx);
		expect(pushRes.ok, pushRes.text).toBe(true);
		expect(repoLockWasFreeDuringPrompt).toBe(true);
		expect(server.getStats().authSuccesses).toBeGreaterThanOrEqual(1);

		// Neither generic nor URL-scoped helper should have received "store" during use-once retry!
		const records = await genericHelper.readRecords();
		const storeCalls = records.filter((r) => r.action === "store");
		expect(storeCalls).toHaveLength(0);

		// Verify zero leftover pi-git-askpass-* temp directories.
		const afterDirs = (await listAskpassTempDirs()).filter((d) => !beforeDirs.has(d));
		expect(afterDirs).toEqual([]);
	});

	it("never calls git credential approve on wrong password, and calls approve only after verified success", async () => {
		const bare = await createTempGitRepo({ bare: true });
		repos.push(bare);
		const server = await startLocalGitHttpServer({
			bareRepoDir: bare.repoDir,
			repoName: "remote.git",
			auth: { kind: "basic", username: "alice", password: "good-password" },
			env: bare.env,
		});
		servers.push(server);

		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.runGit(["remote", "add", "origin", server.url]);

		const logPath = join(repo.tempRoot, "cred-approve-log.jsonl");
		const genericHelper = await createRecordingCredentialHelper(repo.tempRoot, "generic", logPath);
		await repo.runGit(["config", "credential.helper", genericHelper.configValue]);

		// 1. Wrong password with persistToHelper: true -> must fail AND store count MUST remain 0.
		const badCtx: GitExecutionContext = {
			sessionId: "auth-s2-bad",
			cwd: repo.repoDir,
			actor: { kind: "main" },
			isCollabActive: false,
			hasUI: true,
			execProcess: testExecProcess,
			baseEnv: repo.env,
			requestApproval: async () => ({ kind: "allow_target" }),
			requestGitCredentials: async () => ({
				username: "alice",
				password: "wrong-password",
				persistToHelper: true,
			}),
		};
		const badRes = await executeGitAction({ action: "push", remote: "origin", branch: "main" }, badCtx);
		expect(badRes.ok).toBe(false);
		expect(badRes.authErrorKind).toBe("auth_required_https");
		expect((await genericHelper.readRecords()).filter((r) => r.action === "store")).toHaveLength(0);

		// 2. Correct password with persistToHelper: true -> succeeds AND calls approve (store count === 1).
		const goodCtx: GitExecutionContext = {
			...badCtx,
			sessionId: "auth-s2-good",
			requestGitCredentials: async () => ({
				username: "alice",
				password: "good-password",
				persistToHelper: true,
			}),
		};
		const goodRes = await executeGitAction({ action: "push", remote: "origin", branch: "main" }, goodCtx);
		expect(goodRes.ok, goodRes.text).toBe(true);
		const storeCalls = (await genericHelper.readRecords()).filter((r) => r.action === "store");
		expect(storeCalls).toHaveLength(1);
		expect(storeCalls[0]!.input).toContain("username=alice");
		expect(storeCalls[0]!.input).toContain("password=good-password");
	});

	it("reports clearly when persistToHelper is requested without any configured credential.helper", async () => {
		const bare = await createTempGitRepo({ bare: true });
		repos.push(bare);
		const server = await startLocalGitHttpServer({
			bareRepoDir: bare.repoDir,
			repoName: "remote.git",
			auth: { kind: "basic", username: "bob", password: "secret" },
			env: bare.env,
		});
		servers.push(server);

		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.runGit(["remote", "add", "origin", server.url]);

		const res = await executeGitAction(
			{ action: "push", remote: "origin", branch: "main" },
			{
				sessionId: "auth-s3",
				cwd: repo.repoDir,
				actor: { kind: "main" },
				isCollabActive: false,
				hasUI: true,
				execProcess: testExecProcess,
				baseEnv: repo.env,
				requestApproval: async () => ({ kind: "allow_target" }),
				requestGitCredentials: async () => ({
					username: "bob",
					password: "secret",
					persistToHelper: true,
				}),
			},
		);
		expect(res.ok, res.text).toBe(true);
		expect(res.text).toMatch(/no system git credential\.helper is configured/i);
	});

	it("returns permission_denied on HTTP 403 without triggering interactive credential prompt", async () => {
		const bare = await createTempGitRepo({ bare: true });
		repos.push(bare);
		const server = await startLocalGitHttpServer({
			bareRepoDir: bare.repoDir,
			repoName: "remote.git",
			auth: { kind: "forbidden" },
			env: bare.env,
		});
		servers.push(server);

		const repo = await createTempGitRepo();
		repos.push(repo);
		await repo.runGit(["remote", "add", "origin", server.url]);

		let prompted = false;
		const res = await executeGitAction(
			{ action: "push", remote: "origin", branch: "main" },
			{
				sessionId: "auth-s4",
				cwd: repo.repoDir,
				actor: { kind: "main" },
				isCollabActive: false,
				hasUI: true,
				execProcess: testExecProcess,
				baseEnv: repo.env,
				requestApproval: async () => ({ kind: "allow_target" }),
				requestGitCredentials: async () => {
					prompted = true;
					return undefined;
				},
			},
		);
		expect(res.ok).toBe(false);
		expect(res.authErrorKind).toBe("permission_denied");
		expect(prompted).toBe(false);
	});
});
