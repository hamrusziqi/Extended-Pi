// Isolated temporary Git repository fixture and ProcessExecutor for packages/collab tests.

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ProcessExecOptions, ProcessExecResult, ProcessExecutor } from "../../src/host.ts";

/** Standalone ProcessExecutor matching coding-agent execCommand semantics for tests. */
export const testExecProcess: ProcessExecutor = async (
	command: string,
	args: readonly string[],
	cwd: string,
	options?: ProcessExecOptions,
): Promise<ProcessExecResult> => {
	return await new Promise<ProcessExecResult>((resolvePromise) => {
		const hasInput = options?.input !== undefined;
		const proc = spawn(command, [...args], {
			cwd,
			env: options?.env,
			shell: false,
			stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
			...(process.platform === "win32" ? { windowsHide: true } : {}),
		});

		if (hasInput && proc.stdin) {
			proc.stdin.on("error", () => {});
			proc.stdin.end(options.input, "utf8");
		}

		let stdout = "";
		let stderr = "";
		let killed = false;
		let timeoutId: NodeJS.Timeout | undefined;

		const killChild = () => {
			if (killed) return;
			killed = true;
			proc.kill("SIGTERM");
		};

		if (options?.timeout && options.timeout > 0) {
			timeoutId = setTimeout(killChild, options.timeout);
		}
		if (options?.signal) {
			if (options.signal.aborted) killChild();
			else options.signal.addEventListener("abort", killChild, { once: true });
		}

		proc.stdout?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		proc.stderr?.setEncoding("utf8");
		proc.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});

		proc.once("error", (error) => {
			clearTimeout(timeoutId);
			options?.signal?.removeEventListener("abort", killChild);
			resolvePromise({ stdout, stderr: stderr || error.message, code: 1, killed, truncated: false });
		});

		proc.once("close", (code) => {
			clearTimeout(timeoutId);
			options?.signal?.removeEventListener("abort", killChild);
			resolvePromise({ stdout, stderr, code: code ?? 1, killed, truncated: false });
		});
	});
};

/** Create an isolated Git environment free of system/global user configs and host HTTP proxies. */
export async function createIsolatedGitEnv(tempRoot: string, extraEnv?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
	const globalConfigPath = join(tempRoot, "isolated-global.gitconfig");
	await writeFile(
		globalConfigPath,
		["[user]", "\tname = Pi Test User", "\temail = pi-test@example.com", "[init]", "\tdefaultBranch = main", ""].join(
			"\n",
		),
		"utf8",
	);

	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (/^(?:https?_proxy|all_proxy|git_config_global|git_config_system|git_askpass|ssh_askpass)$/i.test(key)) {
			continue;
		}
		env[key] = value;
	}

	env.GIT_CONFIG_NOSYSTEM = "1";
	env.GIT_CONFIG_GLOBAL = globalConfigPath;
	env.NO_PROXY = "127.0.0.1,localhost";
	env.no_proxy = "127.0.0.1,localhost";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GCM_INTERACTIVE = "never";

	if (extraEnv) {
		for (const [key, value] of Object.entries(extraEnv)) {
			if (value === undefined) delete env[key];
			else env[key] = value;
		}
	}
	return env;
}

export interface TempGitRepo {
	readonly tempRoot: string;
	readonly repoDir: string;
	readonly env: NodeJS.ProcessEnv;
	runGit(args: readonly string[], cwd?: string): Promise<ProcessExecResult>;
	writeRepoFile(relPath: string, content: string | Buffer): Promise<string>;
	readRepoFile(relPath: string): Promise<string>;
	cleanup(): Promise<void>;
}

/** Create an isolated temporary Git repository with optional initial commit. */
export async function createTempGitRepo(options?: {
	readonly initialCommit?: boolean;
	readonly bare?: boolean;
	readonly extraEnv?: NodeJS.ProcessEnv;
}): Promise<TempGitRepo> {
	const tempRoot = await mkdtemp(join(tmpdir(), "pi-collab-git-"));
	const repoDir = join(tempRoot, options?.bare ? "remote.git" : "repo");
	await mkdir(repoDir, { recursive: true });
	const env = await createIsolatedGitEnv(tempRoot, options?.extraEnv);

	const runGit = async (args: readonly string[], cwd: string = repoDir): Promise<ProcessExecResult> => {
		const res = await testExecProcess("git", args, cwd, { env, timeout: 30_000 });
		return res;
	};

	const initArgs = options?.bare ? ["init", "--bare", "-b", "main"] : ["init", "-b", "main"];
	const initRes = await runGit(initArgs);
	if (initRes.code !== 0) {
		throw new Error(`git init failed: ${initRes.stderr}`);
	}

	const writeRepoFile = async (relPath: string, content: string | Buffer): Promise<string> => {
		const fullPath = join(repoDir, relPath);
		await mkdir(dirname(fullPath), { recursive: true });
		await writeFile(fullPath, content);
		return fullPath;
	};

	const readRepoFile = async (relPath: string): Promise<string> => {
		return await readFile(join(repoDir, relPath), "utf8");
	};

	if (!options?.bare && options?.initialCommit !== false) {
		await writeRepoFile("README.md", "# Test Repo\n");
		await runGit(["add", "README.md"]);
		const commitRes = await runGit(["commit", "-m", "initial commit"]);
		if (commitRes.code !== 0) {
			throw new Error(`initial commit failed: ${commitRes.stderr}`);
		}
	}

	return {
		tempRoot,
		repoDir,
		env,
		runGit,
		writeRepoFile,
		readRepoFile,
		cleanup: async () => {
			await rm(tempRoot, { recursive: true, force: true });
		},
	};
}
