// Safe atomic 37-action Git engine with anti-injection validation, layered redaction, dual-mode approvals, and zero-disk GIT_ASKPASS.

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import type { JsonSchema } from "@earendil-works/pi-schema";
import {
	type HostPathResolver,
	isCanonicalKeyWithin,
	resolveRealPathWithMissingTail,
	toCanonicalKey,
} from "./canonical-path.ts";
import { withFileMutationQueue, withOrderedFileLocks } from "./file-mutation-queue.ts";
import { findGitPaths, type GitRepoPaths } from "./git-paths.ts";
import { withGitRepoLock } from "./git-repo-lock.ts";
import type {
	ApprovalActor,
	ApprovalGate,
	GitCredentialInput,
	GitCredentialProvider,
	ProcessExecResult,
	ProcessExecutor,
} from "./host.ts";

export const GIT_READONLY_ACTIONS = [
	"status",
	"diff",
	"log",
	"show",
	"branch_list",
	"tag_list",
	"remote_list",
	"blame",
	"conflicts",
] as const;

export const GIT_WRITE_ACTIONS = [
	"init",
	"clone",
	"remote_add",
	"remote_set_url",
	"remote_remove",
	"fetch",
	"pull",
	"push",
	"branch_create",
	"branch_delete",
	"switch",
	"tag_create",
	"tag_delete",
	"stage_and_commit",
	"merge",
	"merge_continue",
	"merge_abort",
	"rebase",
	"rebase_continue",
	"rebase_abort",
	"cherry_pick",
	"cherry_pick_continue",
	"cherry_pick_abort",
	"revert",
	"revert_continue",
	"revert_abort",
	"mark_resolved",
	"restore",
] as const;

export const GIT_MAIN_ACTIONS = [...GIT_READONLY_ACTIONS, ...GIT_WRITE_ACTIONS] as const;

export type GitReadonlyAction = (typeof GIT_READONLY_ACTIONS)[number];
export type GitWriteAction = (typeof GIT_WRITE_ACTIONS)[number];
export type GitMainAction = (typeof GIT_MAIN_ACTIONS)[number];

export type GitAuthErrorKind = "auth_required_https" | "auth_required_ssh" | "ssh_host_untrusted" | "permission_denied";

export interface GitToolInput {
	readonly action: GitMainAction;
	readonly repoPath?: string;
	readonly targetDir?: string;
	readonly initialBranch?: string;
	readonly url?: string;
	readonly name?: string;
	readonly remote?: string;
	readonly ref?: string;
	readonly refs?: readonly string[];
	readonly onto?: string;
	readonly branch?: string;
	readonly startPoint?: string;
	readonly switch?: boolean;
	readonly force?: boolean;
	readonly prune?: boolean;
	readonly mode?: "ff-only" | "merge" | "rebase";
	readonly setUpstream?: boolean;
	readonly depth?: number;
	readonly noFf?: boolean;
	readonly noCommit?: boolean;
	readonly staged?: boolean;
	readonly files?: readonly string[];
	readonly file?: string;
	readonly message?: string;
	readonly resolution?: "stage" | "remove" | "ours" | "theirs";
	readonly contextLines?: number;
	readonly limit?: number;
	readonly statOnly?: boolean;
	readonly includeRemote?: boolean;
	readonly pattern?: string;
	readonly startLine?: number;
	readonly endLine?: number;
}

export type GitReadonlyToolInput = Pick<
	GitToolInput,
	| "repoPath"
	| "staged"
	| "ref"
	| "files"
	| "contextLines"
	| "limit"
	| "statOnly"
	| "includeRemote"
	| "pattern"
	| "file"
	| "startLine"
	| "endLine"
> & {
	readonly action: GitReadonlyAction;
};

export interface GitConflictBlock {
	readonly startLine: number;
	readonly separatorLine: number;
	readonly endLine: number;
	readonly oursRange: { readonly startLine: number; readonly endLine: number };
	readonly theirsRange: { readonly startLine: number; readonly endLine: number };
}

export interface GitConflictEntry {
	readonly file: string;
	readonly conflictKind: "text" | "modify_delete" | "binary";
	readonly xy: string;
	readonly blocks: readonly GitConflictBlock[];
}

export type GitInProgressOperation = "merge" | "rebase" | "cherry-pick" | "revert" | "bisect";

export interface GitStatusUnmergedEntry {
	readonly path: string;
	readonly xy: string;
	readonly stage1Oid: string;
	readonly stage2Oid: string;
	readonly stage3Oid: string;
}

export interface GitStatusSummary {
	readonly branch: string;
	readonly oid: string;
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	readonly inProgress: readonly GitInProgressOperation[];
	readonly staged: readonly string[];
	readonly unstaged: readonly string[];
	readonly untracked: readonly string[];
	readonly unmerged: readonly GitStatusUnmergedEntry[];
}

export interface GitWorkspaceMutationInfo {
	readonly repoRoot: string;
	readonly action: GitWriteAction;
	readonly scope: "exact" | "subtree";
	readonly paths: readonly string[];
	readonly summary: string;
}

export interface GitExecutionContext {
	readonly sessionId: string;
	readonly cwd: string;
	readonly actor: ApprovalActor;
	readonly isCollabActive: boolean;
	readonly hasUI: boolean;
	readonly execProcess: ProcessExecutor;
	readonly resolvePath?: HostPathResolver;
	readonly requestApproval?: ApprovalGate;
	readonly requestGitCredentials?: GitCredentialProvider;
	readonly onMainWriteRejected?: (action: GitWriteAction, summary: string) => void;
	readonly onWorkspaceMutated?: (info: GitWorkspaceMutationInfo) => Promise<void> | void;
	readonly canSubagentExternalRead?: (canonicalKey: string) => boolean;
	readonly grantSubagentExternalRead?: (canonicalKey: string, allowAll: boolean) => void;
	readonly baseEnv?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

export interface GitActionResult {
	readonly ok: boolean;
	readonly action: GitMainAction;
	readonly text: string;
	readonly repoRoot?: string;
	readonly rejectedByUser?: boolean;
	readonly authErrorKind?: GitAuthErrorKind;
	readonly conflicts?: readonly GitConflictEntry[];
	readonly data?: Record<string, unknown>;
}

const LOCAL_TIMEOUT_MS = 30_000;
const LONG_TIMEOUT_MS = 120_000;
const BINARY_SNIFF_BYTES = 8192;
const DEFAULT_LOG_LIMIT = 20;
const MAX_LOG_LIMIT = 100;
const DEFAULT_TAG_LIMIT = 50;
const MAX_TAG_LIMIT = 200;

const READONLY_ACTION_SET: ReadonlySet<string> = new Set(GIT_READONLY_ACTIONS);
const MAIN_ACTION_SET: ReadonlySet<string> = new Set(GIT_MAIN_ACTIONS);

function stringEnum(values: readonly string[], description: string): JsonSchema {
	return {
		type: "string",
		enum: [...values],
		description,
	};
}

/** Flat strict-JSON-Schema-compatible schema for the main-agent 37-action git tool. */
export const gitMainToolSchema: JsonSchema = {
	type: "object",
	properties: {
		action: stringEnum(GIT_MAIN_ACTIONS, "Git action to execute (9 read-only + 28 write actions)."),
		repoPath: { type: "string", description: "Optional repository path within cwd (all actions except init/clone)." },
		targetDir: { type: "string", description: "Target directory within cwd for init (default cwd) or clone." },
		initialBranch: { type: "string", description: "Initial branch name for init." },
		url: { type: "string", description: "Remote repository URL for clone, remote_add, or remote_set_url." },
		name: { type: "string", description: "Branch, tag, or remote name." },
		remote: { type: "string", description: "Configured remote name for fetch, pull, or push." },
		ref: { type: "string", description: "Commit, branch, tag, or <rev>:<path> reference." },
		refs: { type: "array", items: { type: "string" }, description: "Commit references for cherry_pick." },
		onto: { type: "string", description: "Target upstream ref for rebase." },
		branch: { type: "string", description: "Branch name for clone, pull, push, or switch." },
		startPoint: { type: "string", description: "Optional starting ref for branch_create." },
		switch: { type: "boolean", description: "Switch to the new branch after branch_create." },
		force: { type: "boolean", description: "Force delete unmerged branch (-D) in branch_delete." },
		prune: { type: "boolean", description: "Prune deleted remote-tracking refs during fetch." },
		mode: stringEnum(["ff-only", "merge", "rebase"], "Pull strategy (default: ff-only)."),
		setUpstream: { type: "boolean", description: "Set upstream tracking branch (-u) during push." },
		depth: { type: "number", description: "Shallow clone depth (positive integer)." },
		noFf: { type: "boolean", description: "Create a merge commit even on fast-forward (--no-ff)." },
		noCommit: { type: "boolean", description: "Apply changes without committing (-n) for cherry_pick/revert." },
		staged: { type: "boolean", description: "Inspect staged diff or unstage files in restore (--staged)." },
		files: { type: "array", items: { type: "string" }, description: "Explicit file paths within cwd and repoRoot." },
		file: { type: "string", description: "File path within cwd and repoRoot for blame." },
		message: { type: "string", description: "Commit message for stage_and_commit or annotation for tag_create." },
		resolution: stringEnum(["stage", "remove", "ours", "theirs"], "Conflict resolution mode for mark_resolved."),
		contextLines: { type: "number", description: "Unified diff context lines (-U<n>)." },
		limit: { type: "number", description: "Maximum number of entries for log (max 100) or tag_list (max 200)." },
		statOnly: { type: "boolean", description: "Show only diffstat in show." },
		includeRemote: { type: "boolean", description: "Include remote-tracking branches (-a) in branch_list." },
		pattern: { type: "string", description: "Optional glob filter for tag_list." },
		startLine: { type: "number", description: "1-based starting line for blame." },
		endLine: { type: "number", description: "1-based ending line for blame." },
	},
	required: ["action"],
};

/** Flat strict-JSON-Schema-compatible schema for the subagent 9-action read-only git tool. */
export const gitReadonlyToolSchema: JsonSchema = {
	type: "object",
	properties: {
		action: stringEnum(GIT_READONLY_ACTIONS, "Read-only Git action to execute."),
		repoPath: { type: "string", description: "Optional repository path within cwd." },
		staged: { type: "boolean", description: "Inspect staged changes (--cached) in diff." },
		ref: { type: "string", description: "Commit, branch, tag, or <rev>:<path> reference." },
		files: { type: "array", items: { type: "string" }, description: "Optional file paths within cwd and repoRoot." },
		file: { type: "string", description: "File path within cwd and repoRoot for blame." },
		contextLines: { type: "number", description: "Unified diff context lines (-U<n>)." },
		limit: { type: "number", description: "Maximum number of entries for log (max 100) or tag_list (max 200)." },
		statOnly: { type: "boolean", description: "Show only diffstat in show." },
		includeRemote: { type: "boolean", description: "Include remote-tracking branches (-a) in branch_list." },
		pattern: { type: "string", description: "Optional glob filter for tag_list." },
		startLine: { type: "number", description: "1-based starting line for blame." },
		endLine: { type: "number", description: "1-based ending line for blame." },
	},
	required: ["action"],
};

/** Return true iff action is one of the 9 read-only Git actions. */
export function isGitReadonlyAction(action: string): action is GitReadonlyAction {
	return READONLY_ACTION_SET.has(action);
}

/** Return true iff the Git write action belongs to the 8 high-risk single-agent gated write categories. */
export function isSingleAgentGatedGitWrite(params: GitToolInput): boolean {
	switch (params.action) {
		case "restore":
			return params.staged !== true;
		case "branch_delete":
			return params.force === true;
		case "merge_abort":
		case "rebase_abort":
		case "cherry_pick_abort":
		case "revert_abort":
		case "push":
		case "remote_set_url":
			return true;
		default:
			return false;
	}
}

/** Validate a Git remote URL against the strict protocol and SCP-SSH whitelist. */
export function validateGitRemoteUrl(
	rawUrl: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly error: string } {
	const url = rawUrl.trim();
	if (!url) {
		return { ok: false, error: "Remote URL must not be empty." };
	}
	if (url.startsWith("-")) {
		return { ok: false, error: `Invalid remote URL "${url}": must not start with "-".` };
	}
	if (/[\s\x00-\x1f\x7f]/.test(url)) {
		return { ok: false, error: "Remote URL must not contain whitespace or control characters." };
	}
	if (/^file:/i.test(url)) {
		return { ok: false, error: "file:// URLs are forbidden." };
	}
	if (/^[A-Za-z0-9._+-]+::/.test(url)) {
		return { ok: false, error: "Git transport helper prefixes (e.g. ext::, fd::) are forbidden." };
	}

	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return { ok: false, error: `Malformed remote URL: "${redactGitCredentials(url, "full")}".` };
		}
		const protocol = parsed.protocol.toLowerCase();
		if (protocol !== "https:" && protocol !== "http:" && protocol !== "ssh:" && protocol !== "git:") {
			return {
				ok: false,
				error: `Unsupported remote URL protocol "${parsed.protocol}". Allowed: https, http, ssh, git.`,
			};
		}
		if (!parsed.hostname) {
			return { ok: false, error: "Remote URL must include a non-empty hostname." };
		}
		const rawPath = url.slice(url.indexOf("://") + 3);
		let decodedPathname = parsed.pathname;
		try {
			decodedPathname = decodeURIComponent(parsed.pathname);
		} catch {
			// Keep raw pathname for traversal check if percent-encoding is malformed.
		}
		if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPath) || /(?:^|\/)\.\.(?:\/|$)/.test(decodedPathname)) {
			return { ok: false, error: "Remote URL path must not contain '..' traversal segments." };
		}
		return { ok: true, url };
	}

	const scpMatch = /^([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+):([^\s]+)$/.exec(url);
	if (scpMatch) {
		const user = scpMatch[1]!;
		const host = scpMatch[2]!;
		const repoPath = scpMatch[3]!;
		if (user.startsWith("-") || host.startsWith("-")) {
			return { ok: false, error: "SCP SSH user and host must not start with '-'." };
		}
		if (repoPath.startsWith("//")) {
			return { ok: false, error: "SCP SSH path must not start with '//'." };
		}
		if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(repoPath)) {
			return { ok: false, error: "SCP SSH path must not contain '..' traversal segments." };
		}
		return { ok: true, url };
	}

	return {
		ok: false,
		error: `Rejected remote URL "${redactGitCredentials(url, "full")}": only https://, http://, ssh://, git://, and user@host:path are allowed.`,
	};
}

/** Redact embedded URL credentials (always) and heuristic PAT/auth tokens (only in "full" mode). */
export function redactGitCredentials(text: string, mode: "url_only" | "full" = "full"): string {
	let output = text
		.replace(/(https?):\/\/[^/\s@]+@/gi, "$1://***@")
		.replace(/(ssh|git):\/\/[^/\s:@]+:[^/\s@]+@/gi, "$1://***@");
	if (mode === "url_only") {
		return output;
	}
	output = output
		.replace(/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9_]{10,}\b/g, "***")
		.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "***")
		.replace(/\bglpat-[A-Za-z0-9_-]{10,}\b/g, "***")
		.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, "Bearer ***")
		.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic ***");
	return output;
}

/** Classify Git network stderr into one of the four structured Layer 2 authentication error categories. */
export function classifyGitAuthError(stderr: string): GitAuthErrorKind | undefined {
	const text = redactGitCredentials(stderr, "full");
	if (
		/\b403\b|the requested url returned error:\s*403|forbidden|push declined|protected branch|permission to .+ denied|denied to |you are not allowed to/i.test(
			text,
		)
	) {
		return "permission_denied";
	}
	if (
		/host key verification failed|authenticity of host .+ can't be established|remote host identification has changed/i.test(
			text,
		)
	) {
		return "ssh_host_untrusted";
	}
	if (
		/permission denied\s*\(publickey|enter passphrase for key|sign_and_send_pubkey|load key .+: invalid format/i.test(
			text,
		)
	) {
		return "auth_required_ssh";
	}
	if (
		/terminal prompts disabled|could not read (?:username|password)|authentication failed|invalid username or (?:password|token)|\b401\b|the requested url returned error:\s*401|unauthorized|http basic:\s*access denied|anonymous access/i.test(
			text,
		)
	) {
		return "auth_required_https";
	}
	return undefined;
}

function isHeadlessSshSession(env: NodeJS.ProcessEnv): boolean {
	const hasSsh = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
	if (!hasSsh) return false;
	return !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/** Build a sanitized child environment for Git execution without trace leaks or interactive TTY hangs. */
export function buildSafeGitEnv(
	baseEnv: NodeJS.ProcessEnv = process.env,
	options?: { readonly hasUI?: boolean; readonly extraEnv?: NodeJS.ProcessEnv },
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	let sshCommandKey: string | undefined;
	let sshCommandValue: string | undefined;

	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (/^GIT_TRACE/i.test(key) || /^GIT_CURL_VERBOSE$/i.test(key) || /^GPG_TTY$/i.test(key)) {
			continue;
		}
		if (/^GIT_SSH_COMMAND$/i.test(key)) {
			sshCommandKey = key;
			sshCommandValue = value;
			continue;
		}
		env[key] = value;
	}

	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_ALLOW_PROTOCOL = "https:http:ssh:git";
	env.GIT_EDITOR = "true";
	env.GIT_SEQUENCE_EDITOR = "true";
	env.GIT_PAGER = "cat";
	env.LC_ALL = "C";
	env.LANG = "C";

	const trimmedSsh = sshCommandValue?.trim() ?? "";
	if (!trimmedSsh) {
		env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
	} else if (/\bBatchMode\s*=/i.test(trimmedSsh)) {
		env[sshCommandKey ?? "GIT_SSH_COMMAND"] = trimmedSsh;
	} else {
		env[sshCommandKey ?? "GIT_SSH_COMMAND"] = `${trimmedSsh} -o BatchMode=yes`;
	}

	if (!options?.hasUI || isHeadlessSshSession(env)) {
		env.GCM_INTERACTIVE = "never";
	}

	if (options?.extraEnv) {
		for (const [key, value] of Object.entries(options.extraEnv)) {
			if (value === undefined) {
				delete env[key];
			} else {
				env[key] = value;
			}
		}
	}

	return env;
}

function validateRemoteName(name: string): string | undefined {
	if (!name || name.trim() !== name)
		return "Remote name must be a non-empty string without leading/trailing whitespace.";
	if (name.startsWith("-")) return `Invalid remote name "${name}": must not start with "-".`;
	if (
		/[\\/:+*?[\]\s\x00-\x1f\x7f~^]/.test(name) ||
		name.includes("..") ||
		name.includes("@{") ||
		name.endsWith(".lock")
	) {
		return `Invalid remote name "${name}".`;
	}
	return undefined;
}

function validateRefName(ref: string, label: string): string | undefined {
	if (!ref || ref.trim().length === 0) return `${label} must not be empty.`;
	if (ref.startsWith("-")) return `Invalid ${label} "${ref}": must not start with "-".`;
	if (/[\x00-\x1f\x7f]/.test(ref) || /\s/.test(ref)) {
		return `Invalid ${label} "${ref}": must not contain whitespace or control characters.`;
	}
	return undefined;
}

function validateFetchRef(ref: string): string | undefined {
	const baseErr = validateRefName(ref, "fetch ref");
	if (baseErr) return baseErr;
	if (ref.startsWith("+")) return `Invalid fetch ref "${ref}": force refspec '+' is forbidden.`;
	if (ref.includes(":")) return `Invalid fetch ref "${ref}": refspec ':' mapping is forbidden.`;
	if (/[*?[]/.test(ref)) return `Invalid fetch ref "${ref}": wildcard refspec characters are forbidden.`;
	return undefined;
}

function validateTagName(name: string): string | undefined {
	if (!name || name.trim() !== name) return "Tag name must not be empty or contain surrounding whitespace.";
	if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".lock")) {
		return `Invalid tag name "${name}".`;
	}
	if (name.includes("..") || name.includes("@{") || name.includes("//") || /[+:*?[\\\s\x00-\x1f\x7f~^]/.test(name)) {
		return `Invalid tag name "${name}".`;
	}
	return undefined;
}

function validateBranchNameSync(branch: string): string | undefined {
	if (!branch || branch.trim() !== branch) return "Branch name must not be empty or have surrounding whitespace.";
	if (
		branch.startsWith("-") ||
		branch.startsWith("@") ||
		branch.startsWith("/") ||
		branch.endsWith("/") ||
		branch.endsWith(".lock")
	) {
		return `Invalid branch name "${branch}".`;
	}
	if (
		branch.includes("..") ||
		branch.includes("@{") ||
		branch.includes("//") ||
		/[+:*?[\\\s\x00-\x1f\x7f~^]/.test(branch)
	) {
		return `Invalid branch name "${branch}": contains forbidden refspec or control characters.`;
	}
	return undefined;
}

function hasGitSegment(rawOrRelativePath: string): boolean {
	const parts = rawOrRelativePath.split(/[\\/]+/);
	return parts.some((part) => (process.platform === "win32" ? part.toLowerCase() === ".git" : part === ".git"));
}

function detectInProgressOperations(gitDir: string): GitInProgressOperation[] {
	const ops: GitInProgressOperation[] = [];
	if (existsSync(join(gitDir, "MERGE_HEAD"))) ops.push("merge");
	if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) ops.push("rebase");
	if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) ops.push("cherry-pick");
	if (existsSync(join(gitDir, "REVERT_HEAD"))) ops.push("revert");
	if (existsSync(join(gitDir, "BISECT_LOG"))) ops.push("bisect");
	return ops;
}

/** Parse `git status --porcelain=v2 --branch -z` output together with single-worktree gitDir state files. */
export function parsePorcelainV2Status(stdout: string, gitDir: string): GitStatusSummary {
	const tokens = stdout.split("\0");
	let branch = "";
	let oid = "";
	let upstream: string | undefined;
	let ahead = 0;
	let behind = 0;
	const staged: string[] = [];
	const unstaged: string[] = [];
	const untracked: string[] = [];
	const unmerged: GitStatusUnmergedEntry[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (!token) continue;
		if (token.startsWith("# branch.oid ")) {
			oid = token.slice("# branch.oid ".length);
			continue;
		}
		if (token.startsWith("# branch.head ")) {
			branch = token.slice("# branch.head ".length);
			continue;
		}
		if (token.startsWith("# branch.upstream ")) {
			upstream = token.slice("# branch.upstream ".length);
			continue;
		}
		if (token.startsWith("# branch.ab ")) {
			const match = /^\+(\d+)\s+-(\d+)$/.exec(token.slice("# branch.ab ".length).trim());
			if (match) {
				ahead = Number.parseInt(match[1]!, 10);
				behind = Number.parseInt(match[2]!, 10);
			}
			continue;
		}
		if (token.startsWith("1 ")) {
			const xy = token.slice(2, 4);
			const path = extractFieldAfterNthSpace(token, 8);
			if (xy[0] !== ".") staged.push(`${xy[0]} ${path}`);
			if (xy[1] !== ".") unstaged.push(`${xy[1]} ${path}`);
			continue;
		}
		if (token.startsWith("2 ")) {
			const xy = token.slice(2, 4);
			const path = extractFieldAfterNthSpace(token, 9);
			const origPath = tokens[i + 1] ?? "";
			i += 1;
			const display = origPath ? `${origPath} -> ${path}` : path;
			if (xy[0] !== ".") staged.push(`${xy[0]} ${display}`);
			if (xy[1] !== ".") unstaged.push(`${xy[1]} ${display}`);
			continue;
		}
		if (token.startsWith("u ")) {
			const parts = token.split(" ");
			const xy = parts[1] ?? "";
			const stage1Oid = parts[7] ?? "";
			const stage2Oid = parts[8] ?? "";
			const stage3Oid = parts[9] ?? "";
			const path = extractFieldAfterNthSpace(token, 10);
			unmerged.push({ path, xy, stage1Oid, stage2Oid, stage3Oid });
			continue;
		}
		if (token.startsWith("? ")) {
			untracked.push(token.slice(2));
		}
	}

	return {
		branch: branch || "(unknown)",
		oid,
		upstream,
		ahead,
		behind,
		inProgress: detectInProgressOperations(gitDir),
		staged,
		unstaged,
		untracked,
		unmerged,
	};
}

function extractFieldAfterNthSpace(line: string, spaceCount: number): string {
	let pos = -1;
	for (let count = 0; count < spaceCount; count++) {
		pos = line.indexOf(" ", pos + 1);
		if (pos === -1) return "";
	}
	return line.slice(pos + 1);
}

function formatStatusText(status: GitStatusSummary): string {
	const lines: string[] = [];
	const headLine =
		status.upstream !== undefined
			? `On branch ${status.branch} (upstream ${status.upstream}, +${status.ahead}/-${status.behind})`
			: `On branch ${status.branch}${status.oid && status.oid !== "(initial)" ? ` (${status.oid.slice(0, 7)})` : ""}`;
	lines.push(headLine);
	if (status.inProgress.length > 0) {
		lines.push(`In progress: ${status.inProgress.join(", ")}`);
	}
	if (status.unmerged.length > 0) {
		lines.push("Unmerged (conflicts):");
		for (const item of status.unmerged) lines.push(`  ${item.xy} ${item.path}`);
	}
	if (status.staged.length > 0) {
		lines.push("Staged:");
		for (const item of status.staged) lines.push(`  ${item}`);
	}
	if (status.unstaged.length > 0) {
		lines.push("Unstaged:");
		for (const item of status.unstaged) lines.push(`  ${item}`);
	}
	if (status.untracked.length > 0) {
		lines.push("Untracked:");
		for (const item of status.untracked) lines.push(`  ${item}`);
	}
	if (
		status.unmerged.length === 0 &&
		status.staged.length === 0 &&
		status.unstaged.length === 0 &&
		status.untracked.length === 0
	) {
		lines.push("Working tree clean.");
	}
	return lines.join("\n");
}

function scanTextConflictBlocks(content: string): GitConflictBlock[] {
	const lines = content.split(/\r?\n/);
	const blocks: GitConflictBlock[] = [];
	let startLine = -1;
	let separatorLine = -1;

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const lineNo = index + 1;
		if (/^<{7}(?: |$)/.test(line)) {
			startLine = lineNo;
			separatorLine = -1;
		} else if (startLine !== -1 && separatorLine === -1 && /^={7}$/.test(line)) {
			separatorLine = lineNo;
		} else if (startLine !== -1 && separatorLine !== -1 && /^>{7}(?: |$)/.test(line)) {
			blocks.push({
				startLine,
				separatorLine,
				endLine: lineNo,
				oursRange: { startLine: startLine + 1, endLine: Math.max(startLine + 1, separatorLine - 1) },
				theirsRange: { startLine: separatorLine + 1, endLine: Math.max(separatorLine + 1, lineNo - 1) },
			});
			startLine = -1;
			separatorLine = -1;
		}
	}
	return blocks;
}

function findFirstConflictMarkerLine(content: string): number | undefined {
	const lines = content.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		if (/^<{7}(?: |$)/.test(line) || /^>{7}(?: |$)/.test(line)) {
			return index + 1;
		}
	}
	return undefined;
}

function isBinaryBuffer(buffer: Buffer): boolean {
	const len = Math.min(buffer.length, BINARY_SNIFF_BYTES);
	for (let i = 0; i < len; i++) {
		if (buffer[i] === 0) return true;
	}
	return false;
}

async function scanConflicts(
	repoRoot: string,
	gitDir: string,
	runGit: GitRunner,
	extraPathspecs: readonly string[] = [],
): Promise<GitConflictEntry[]> {
	const args = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z"];
	if (extraPathspecs.length > 0) {
		args.push("--", ...extraPathspecs);
	}
	const result = await runGit(args, { cwd: repoRoot, timeout: LOCAL_TIMEOUT_MS });
	if (result.code !== 0) {
		throw new Error(redactGitCredentials(result.stderr.trim() || "git status failed", "full"));
	}
	const parsed = parsePorcelainV2Status(result.stdout, gitDir);
	const entries: GitConflictEntry[] = [];

	for (const item of parsed.unmerged) {
		const absPath = resolve(repoRoot, item.path);
		if (item.xy === "UD" || item.xy === "DU" || item.xy === "DD") {
			entries.push({ file: item.path, conflictKind: "modify_delete", xy: item.xy, blocks: [] });
			continue;
		}
		if (!existsSync(absPath)) {
			entries.push({ file: item.path, conflictKind: "modify_delete", xy: item.xy, blocks: [] });
			continue;
		}
		let buffer: Buffer;
		try {
			buffer = await readFile(absPath);
		} catch {
			entries.push({ file: item.path, conflictKind: "modify_delete", xy: item.xy, blocks: [] });
			continue;
		}
		if (isBinaryBuffer(buffer)) {
			entries.push({ file: item.path, conflictKind: "binary", xy: item.xy, blocks: [] });
			continue;
		}
		const blocks = scanTextConflictBlocks(buffer.toString("utf8"));
		if (blocks.length > 0) {
			entries.push({ file: item.path, conflictKind: "text", xy: item.xy, blocks });
		} else if (item.xy === "AU" || item.xy === "UA" || item.xy === "AA") {
			entries.push({ file: item.path, conflictKind: "modify_delete", xy: item.xy, blocks: [] });
		} else {
			entries.push({ file: item.path, conflictKind: "text", xy: item.xy, blocks: [] });
		}
	}
	return entries;
}

function formatConflictsText(conflicts: readonly GitConflictEntry[]): string {
	if (conflicts.length === 0) {
		return "No unresolved conflicts.";
	}
	const lines: string[] = [`Unresolved conflicts (${conflicts.length}):`];
	for (const entry of conflicts) {
		if (entry.conflictKind === "text") {
			const summary =
				entry.blocks.length > 0
					? entry.blocks
							.map(
								(b) =>
									`L${b.startLine}-L${b.endLine} (ours L${b.oursRange.startLine}-L${b.oursRange.endLine}, theirs L${b.theirsRange.startLine}-L${b.theirsRange.endLine})`,
							)
							.join(", ")
					: "no markers found";
			lines.push(`- ${entry.file} [text, ${entry.xy}]: ${summary}`);
		} else {
			lines.push(`- ${entry.file} [${entry.conflictKind}, ${entry.xy}]`);
		}
	}
	return lines.join("\n");
}

function formatAuthGuidance(kind: GitAuthErrorKind, detail: string): string {
	const redacted = redactGitCredentials(detail, "full").trim();
	const prefix = redacted ? `${redacted}\n\n` : "";
	switch (kind) {
		case "auth_required_https":
			return `${prefix}[Auth: auth_required_https] HTTPS authentication is required. Do not retry in a loop. Run \`gh auth login\` or configure a system git credential.helper, or retry in interactive TUI mode to enter credentials securely.`;
		case "auth_required_ssh":
			return `${prefix}[Auth: auth_required_ssh] SSH key authentication failed. Do not retry in a loop. Ask the user to unlock their SSH key (for example \`ssh-add\`) and try again.`;
		case "ssh_host_untrusted":
			return `${prefix}[Auth: ssh_host_untrusted] Remote SSH host key is untrusted or changed. Do not retry in a loop. Ask the user to verify the host fingerprint and update ~/.ssh/known_hosts manually.`;
		case "permission_denied":
			return `${prefix}[Auth: permission_denied] Remote rejected access (HTTP 403 / protected branch / insufficient permission). Do not retry in a loop. Verify account permissions or branch protection rules.`;
	}
}

function isSigningFailure(stderr: string): boolean {
	return /gpg failed to sign|error:\s*cannot run gpg|failed to sign the data|signing failed|no secret key|agent refused operation|gpg:\s*signing failed/i.test(
		stderr,
	);
}

type GitRunner = (
	args: readonly string[],
	options: {
		readonly cwd: string;
		readonly timeout: number;
		readonly extraEnv?: NodeJS.ProcessEnv;
		readonly input?: string;
	},
) => Promise<ProcessExecResult>;

function createGitRunner(ctx: GitExecutionContext): GitRunner {
	return async (args, options) => {
		const env = buildSafeGitEnv(ctx.baseEnv, { hasUI: ctx.hasUI, extraEnv: options.extraEnv });
		return await ctx.execProcess("git", args, options.cwd, {
			timeout: options.timeout,
			signal: ctx.signal,
			env,
			detachControllingTty: true,
			input: options.input,
		});
	};
}

async function validateBranchName(repoRoot: string, branch: string, runGit: GitRunner): Promise<string | undefined> {
	const syncError = validateBranchNameSync(branch);
	if (syncError) return syncError;
	// Do NOT pass "--": git check-ref-format --branch treats "--" literally as the branch name.
	const result = await runGit(["--no-optional-locks", "check-ref-format", "--branch", branch], {
		cwd: repoRoot,
		timeout: LOCAL_TIMEOUT_MS,
	});
	if (result.code !== 0 || result.stdout.trim() !== branch) {
		return `Invalid branch name "${branch}".`;
	}
	return undefined;
}

async function listConfiguredRemotes(repoRoot: string, runGit: GitRunner): Promise<string[]> {
	const result = await runGit(["--no-optional-locks", "remote"], { cwd: repoRoot, timeout: LOCAL_TIMEOUT_MS });
	if (result.code !== 0) {
		throw new Error(redactGitCredentials(result.stderr.trim() || "Failed to list git remotes", "full"));
	}
	return result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

async function ensureConfiguredRemote(
	repoRoot: string,
	remoteName: string,
	runGit: GitRunner,
): Promise<string | undefined> {
	const nameError = validateRemoteName(remoteName);
	if (nameError) return nameError;
	const remotes = await listConfiguredRemotes(repoRoot, runGit);
	if (!remotes.includes(remoteName)) {
		return `Remote "${remoteName}" is not a configured remote in this repository. Configured remotes: ${remotes.length > 0 ? remotes.join(", ") : "(none)"}.`;
	}
	return undefined;
}

async function getCurrentBranchName(repoRoot: string, runGit: GitRunner): Promise<string | undefined> {
	const result = await runGit(["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"], {
		cwd: repoRoot,
		timeout: LOCAL_TIMEOUT_MS,
	});
	if (result.code !== 0) return undefined;
	const branch = result.stdout.trim();
	return branch || undefined;
}

async function hasCommitHooksOrCustomHooksPath(
	repoRoot: string,
	commonGitDir: string,
	runGit: GitRunner,
): Promise<boolean> {
	const configRes = await runGit(["--no-optional-locks", "config", "--get", "core.hooksPath"], {
		cwd: repoRoot,
		timeout: LOCAL_TIMEOUT_MS,
	});
	if (configRes.code === 0 && configRes.stdout.trim().length > 0) {
		return true;
	}
	const hooksDir = join(commonGitDir, "hooks");
	for (const hookName of ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]) {
		const hookPath = join(hooksDir, hookName);
		if (!existsSync(hookPath)) continue;
		try {
			const st = statSync(hookPath);
			if (!st.isFile()) continue;
			if (process.platform === "win32" || (st.mode & 0o111) !== 0) {
				return true;
			}
		} catch {
			// Ignore unreadable hook file.
		}
	}
	return false;
}

function getPositiveInt(
	value: number | undefined,
	name: string,
	max?: number,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly error: string } {
	if (value === undefined) return { ok: true, value: undefined };
	if (!Number.isInteger(value) || value < 1) {
		return { ok: false, error: `${name} must be a positive integer.` };
	}
	if (max !== undefined && value > max) {
		return { ok: false, error: `${name} must not exceed ${max}.` };
	}
	return { ok: true, value };
}

function getNonNegativeInt(
	value: number | undefined,
	name: string,
	max?: number,
): { readonly ok: true; readonly value: number | undefined } | { readonly ok: false; readonly error: string } {
	if (value === undefined) return { ok: true, value: undefined };
	if (!Number.isInteger(value) || value < 0) {
		return { ok: false, error: `${name} must be a non-negative integer.` };
	}
	if (max !== undefined && value > max) {
		return { ok: false, error: `${name} must not exceed ${max}.` };
	}
	return { ok: true, value };
}

async function resolveInputPath(
	rawPath: string,
	baseDir: string,
	ctx: GitExecutionContext,
	mode: "read" | "write",
): Promise<string> {
	return ctx.resolvePath ? await ctx.resolvePath(rawPath, baseDir, mode) : resolve(baseDir, rawPath);
}

async function ensureSubagentExternalRead(
	ctx: GitExecutionContext,
	target: {
		readonly displayPath: string;
		readonly absolutePath: string;
		readonly canonicalKey: string;
		readonly targetKind: "file" | "directory";
		readonly reason: string;
	},
): Promise<
	{ readonly allowed: true } | { readonly allowed: false; readonly rejectedByUser: boolean; readonly error: string }
> {
	if (ctx.canSubagentExternalRead?.(target.canonicalKey)) {
		return { allowed: true };
	}
	if (!ctx.hasUI || !ctx.requestApproval) {
		return {
			allowed: false,
			rejectedByUser: false,
			error: `Subagent access outside cwd ("${target.displayPath}") requires interactive external_read approval.`,
		};
	}
	const decision = await ctx.requestApproval(
		{
			requestId: randomUUID(),
			sessionId: ctx.sessionId,
			actor: ctx.actor,
			operation: {
				kind: "external_read",
				toolName: "git",
				displayPath: target.displayPath,
				absolutePath: target.absolutePath,
				canonicalKey: target.canonicalKey,
				targetKind: target.targetKind,
				reason: target.reason,
			},
			scopeOption: "subagent_read_all",
		},
		ctx.signal,
	);
	if (decision.kind === "reject") {
		return {
			allowed: false,
			rejectedByUser: true,
			error: `External read of "${target.displayPath}" was rejected by user.`,
		};
	}
	ctx.grantSubagentExternalRead?.(target.canonicalKey, decision.kind === "allow_subagent_all");
	return { allowed: true };
}

interface ResolvedRepoContext {
	readonly baseDir: string;
	readonly cwdReal: string;
	readonly cwdKey: string;
	readonly gitPaths: GitRepoPaths;
	readonly repoRootReal: string;
	readonly repoRootKey: string;
	readonly subagentSubtreePosix: string | undefined;
}

async function resolveRepoContext(
	ctx: GitExecutionContext,
	repoPath: string | undefined,
): Promise<
	| { readonly ok: true; readonly repo: ResolvedRepoContext }
	| { readonly ok: false; readonly rejectedByUser?: boolean; readonly error: string }
> {
	const cwdReal = await resolveRealPathWithMissingTail(ctx.cwd);
	const cwdKey = toCanonicalKey(cwdReal);

	let baseDir = cwdReal;
	if (repoPath !== undefined && repoPath.trim().length > 0) {
		const absRepoPath = await resolveInputPath(repoPath, ctx.cwd, ctx, "read");
		const realRepoPath = await resolveRealPathWithMissingTail(absRepoPath);
		const repoPathKey = toCanonicalKey(realRepoPath);
		if (!isCanonicalKeyWithin(cwdKey, repoPathKey)) {
			if (ctx.actor.kind === "subagent") {
				const approval = await ensureSubagentExternalRead(ctx, {
					displayPath: repoPath,
					absolutePath: realRepoPath,
					canonicalKey: repoPathKey,
					targetKind: "directory",
					reason: `git repoPath "${repoPath}" outside subagent cwd`,
				});
				if (!approval.allowed) {
					return { ok: false, rejectedByUser: approval.rejectedByUser, error: approval.error };
				}
			} else {
				return { ok: false, error: `repoPath "${repoPath}" resolves outside cwd "${ctx.cwd}".` };
			}
		}
		baseDir = realRepoPath;
	}

	const gitPaths = findGitPaths(baseDir);
	if (!gitPaths) {
		return { ok: false, error: `Not a git repository: ${baseDir}` };
	}
	const repoRootReal = await resolveRealPathWithMissingTail(gitPaths.repoRoot);
	const repoRootKey = toCanonicalKey(repoRootReal);

	let subagentSubtreePosix: string | undefined;
	if (
		ctx.actor.kind === "subagent" &&
		repoRootKey !== cwdKey &&
		isCanonicalKeyWithin(repoRootKey, cwdKey) &&
		!ctx.canSubagentExternalRead?.(repoRootKey)
	) {
		const rel = relative(repoRootReal, cwdReal).split(sep).join("/");
		if (rel && rel !== "." && !rel.startsWith("../")) {
			subagentSubtreePosix = rel;
		}
	}

	return {
		ok: true,
		repo: {
			baseDir,
			cwdReal,
			cwdKey,
			gitPaths,
			repoRootReal,
			repoRootKey,
			subagentSubtreePosix,
		},
	};
}

interface ResolvedFileList {
	readonly absolutePaths: readonly string[];
	readonly repoRelativePosixPaths: readonly string[];
}

async function resolveScopedFiles(
	rawFiles: readonly string[],
	repo: ResolvedRepoContext,
	ctx: GitExecutionContext,
	options: { readonly mode: "read" | "write"; readonly forbidRepoRoot: boolean },
): Promise<
	{ readonly ok: true; readonly resolved: ResolvedFileList } | { readonly ok: false; readonly error: string }
> {
	const absolutePaths: string[] = [];
	const repoRelativePosixPaths: string[] = [];

	for (const rawFile of rawFiles) {
		if (!rawFile || rawFile.trim().length === 0) {
			return { ok: false, error: "File paths must not be empty." };
		}
		if (rawFile.startsWith(":")) {
			return { ok: false, error: `Git pathspec magic ("${rawFile}") is forbidden.` };
		}
		if (hasGitSegment(rawFile)) {
			return { ok: false, error: `Path "${rawFile}" must not reference .git metadata.` };
		}

		const absPath = await resolveInputPath(rawFile, repo.baseDir, ctx, options.mode);
		const realPath = await resolveRealPathWithMissingTail(absPath);
		const fileKey = toCanonicalKey(realPath);

		if (hasGitSegment(relative(repo.repoRootReal, realPath))) {
			return { ok: false, error: `Path "${rawFile}" resolves inside .git metadata.` };
		}
		if (!isCanonicalKeyWithin(repo.repoRootKey, fileKey)) {
			return { ok: false, error: `Path "${rawFile}" resolves outside repository root "${repo.repoRootReal}".` };
		}
		if (!isCanonicalKeyWithin(repo.cwdKey, fileKey)) {
			return { ok: false, error: `Path "${rawFile}" resolves outside cwd "${repo.cwdReal}".` };
		}
		if (options.forbidRepoRoot && fileKey === repo.repoRootKey) {
			return { ok: false, error: `Path "${rawFile}" must specify explicit file paths, not the repository root.` };
		}

		const relPosix = relative(repo.repoRootReal, realPath).split(sep).join("/");
		if (!relPosix || relPosix === "." || relPosix.startsWith("../")) {
			if (options.forbidRepoRoot) {
				return { ok: false, error: `Path "${rawFile}" must specify explicit file paths inside the repository.` };
			}
			absolutePaths.push(realPath);
			repoRelativePosixPaths.push(".");
		} else {
			absolutePaths.push(realPath);
			repoRelativePosixPaths.push(relPosix);
		}
	}

	return { ok: true, resolved: { absolutePaths, repoRelativePosixPaths } };
}

function parseShowObjectSyntax(ref: string): { readonly rev: string; readonly objPath: string } | undefined {
	const colonIndex = ref.indexOf(":");
	if (colonIndex <= 0) return undefined;
	// Avoid misclassifying reflog expressions like HEAD@{0} or commit^{/msg}
	if (ref.slice(0, colonIndex).includes("@{")) return undefined;
	const rev = ref.slice(0, colonIndex);
	const objPath = ref.slice(colonIndex + 1);
	if (!objPath) return undefined;
	return { rev, objPath };
}

async function authorizeWriteAction(
	params: GitToolInput,
	ctx: GitExecutionContext,
	repoRoot: string,
	summary: string,
	previewLines: readonly string[],
): Promise<
	{ readonly approved: true } | { readonly approved: false; readonly rejectedByUser: boolean; readonly error: string }
> {
	if (ctx.actor.kind === "subagent") {
		return {
			approved: false,
			rejectedByUser: false,
			error: `Git write action "${params.action}" is not available to subagents.`,
		};
	}
	const action = params.action as GitWriteAction;
	const requiresApproval = ctx.isCollabActive || (ctx.hasUI && isSingleAgentGatedGitWrite(params));
	if (!requiresApproval) {
		return { approved: true };
	}
	if (!ctx.hasUI || !ctx.requestApproval) {
		return {
			approved: false,
			rejectedByUser: false,
			error: `Git write action "${action}" requires interactive user approval (no approval UI available).`,
		};
	}

	const sanitizedSummary = redactGitCredentials(summary, "full");
	const sanitizedPreview = previewLines.map((line) => redactGitCredentials(line, "full"));
	const decision = await ctx.requestApproval(
		{
			requestId: randomUUID(),
			sessionId: ctx.sessionId,
			actor: ctx.actor,
			operation: {
				kind: "git_write",
				gitAction: action,
				repoRoot,
				summary: sanitizedSummary,
				previewLines: sanitizedPreview,
			},
			scopeOption: "none",
		},
		ctx.signal,
	);

	if (decision.kind === "reject") {
		ctx.onMainWriteRejected?.(action, sanitizedSummary);
		return {
			approved: false,
			rejectedByUser: true,
			error: `Git action "${action}" was rejected by user.`,
		};
	}
	return { approved: true };
}

interface CredentialHelperEnumeration {
	readonly resetArgs: readonly string[];
	readonly hasConfiguredHelper: boolean;
}

async function enumerateCredentialHelpers(cwd: string, runGit: GitRunner): Promise<CredentialHelperEnumeration> {
	const result = await runGit(
		["--no-optional-locks", "config", "--null", "--get-regexp", "^credential(\\..+)?\\.helper$"],
		{
			cwd,
			timeout: LOCAL_TIMEOUT_MS,
		},
	);
	const lastValueByKey = new Map<string, string>();

	if (result.code === 0 && result.stdout) {
		for (const entry of result.stdout.split("\0")) {
			if (!entry) continue;
			const newlineIndex = entry.indexOf("\n");
			const key = newlineIndex === -1 ? entry : entry.slice(0, newlineIndex);
			const value = newlineIndex === -1 ? "" : entry.slice(newlineIndex + 1).trim();
			if (key) {
				lastValueByKey.set(key, value);
			}
		}
	}

	const hasConfiguredHelper = [...lastValueByKey.values()].some((value) => value.length > 0);
	const resetArgs: string[] = ["-c", "credential.helper="];
	for (const key of lastValueByKey.keys()) {
		if (key.toLowerCase() === "credential.helper") continue;
		resetArgs.push("-c", `${key}=`);
	}
	return { resetArgs, hasConfiguredHelper };
}

interface EphemeralAskpassSession {
	readonly env: NodeJS.ProcessEnv;
	readonly cleanup: () => Promise<void>;
}

async function createEphemeralAskpassSession(credentials: GitCredentialInput): Promise<EphemeralAskpassSession> {
	let username = credentials.username;
	let password = credentials.password;
	let nonce = randomBytes(32).toString("hex");
	let requestCount = 0;

	const server: Server = createServer((socket) => {
		let received = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			received += chunk;
			const firstNl = received.indexOf("\n");
			if (firstNl === -1) return;
			const secondNl = received.indexOf("\n", firstNl + 1);
			if (secondNl === -1) return;

			const clientNonce = received.slice(0, firstNl);
			const promptText = received.slice(firstNl + 1, secondNl);
			requestCount += 1;

			const expectedBuf = Buffer.from(nonce, "utf8");
			const receivedBuf = Buffer.from(clientNonce, "utf8");
			const validNonce =
				requestCount <= 6 &&
				nonce.length > 0 &&
				expectedBuf.length === receivedBuf.length &&
				timingSafeEqual(expectedBuf, receivedBuf);

			if (!validNonce) {
				socket.destroy();
				return;
			}
			const reply = /username/i.test(promptText) ? username : password;
			socket.end(`${reply}\n`, "utf8");
		});
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("Failed to bind ephemeral GIT_ASKPASS TCP server.");
	}
	const port = address.port;

	const tempDir = await mkdtemp(join(tmpdir(), "pi-git-askpass-"));
	if (process.platform !== "win32") {
		await chmod(tempDir, 0o700);
	}

	const helperPath = join(tempDir, "helper.mjs");
	const helperSource = `import { createConnection } from "node:net";
const port = Number(process.env.PI_GIT_ASKPASS_PORT);
const nonce = process.env.PI_GIT_ASKPASS_NONCE || "";
const promptText = (process.argv[2] || "").replace(/[\\r\\n]+/g, " ");
if (!port || !nonce) process.exit(1);
const socket = createConnection({ host: "127.0.0.1", port }, () => {
	socket.write(nonce + "\\n" + promptText + "\\n");
});
let out = "";
socket.setEncoding("utf8");
socket.on("data", (chunk) => { out += chunk; });
socket.on("end", () => { process.stdout.write(out); });
socket.on("error", () => { process.exit(1); });
`;
	await writeFile(helperPath, helperSource, "utf8");

	const isBunRuntime = "bun" in process.versions;
	let wrapperPath: string;
	if (process.platform === "win32") {
		wrapperPath = join(tempDir, "askpass.cmd");
		const bunLine = isBunRuntime ? 'set "BUN_BE_BUN=1"\r\n' : "";
		const cmdContent = `@echo off\r\nsetlocal\r\n${bunLine}"${process.execPath}" "${helperPath}" "%~1"\r\n`;
		await writeFile(wrapperPath, cmdContent, "utf8");
	} else {
		wrapperPath = join(tempDir, "askpass.sh");
		const escapedExec = process.execPath.replaceAll("'", "'\\''");
		const escapedHelper = helperPath.replaceAll("'", "'\\''");
		const bunPrefix = isBunRuntime ? "BUN_BE_BUN=1 " : "";
		const shContent = `#!/bin/sh\n${bunPrefix}exec '${escapedExec}' '${escapedHelper}' "$1"\n`;
		await writeFile(wrapperPath, shContent, { encoding: "utf8", mode: 0o700 });
		await chmod(wrapperPath, 0o700);
	}

	const env: NodeJS.ProcessEnv = {
		GIT_ASKPASS: wrapperPath,
		SSH_ASKPASS: "",
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "never",
		PI_GIT_ASKPASS_PORT: String(port),
		PI_GIT_ASKPASS_NONCE: nonce,
	};

	const cleanup = async (): Promise<void> => {
		username = "";
		password = "";
		nonce = "";
		await new Promise<void>((resolveClose) => {
			server.close(() => resolveClose());
		});
		await rm(tempDir, { recursive: true, force: true });
	};

	return { env, cleanup };
}

function parseHttpRemoteTarget(
	rawUrl: string,
): { readonly protocol: "https" | "http"; readonly host: string } | undefined {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
		if (!parsed.host) return undefined;
		return {
			protocol: parsed.protocol === "https:" ? "https" : "http",
			host: parsed.host,
		};
	} catch {
		return undefined;
	}
}

async function runWithOptionalAskpassRetry(options: {
	readonly action: "clone" | "fetch" | "pull" | "push";
	readonly ctx: GitExecutionContext;
	readonly runGit: GitRunner;
	readonly configCwd: string;
	readonly remoteUrl: string | undefined;
	readonly executeAttempt: (prefixArgs: readonly string[], extraEnv?: NodeJS.ProcessEnv) => Promise<ProcessExecResult>;
}): Promise<{
	readonly result: ProcessExecResult;
	readonly authErrorKind?: GitAuthErrorKind;
	readonly persistenceNote?: string;
}> {
	const first = await options.executeAttempt([]);
	if (first.code === 0) {
		return { result: first };
	}

	const firstAuthError = classifyGitAuthError(first.stderr);
	if (firstAuthError !== "auth_required_https") {
		return { result: first, authErrorKind: firstAuthError };
	}

	if (!options.ctx.hasUI || !options.ctx.requestGitCredentials || !options.remoteUrl) {
		return { result: first, authErrorKind: "auth_required_https" };
	}

	const httpTarget = parseHttpRemoteTarget(options.remoteUrl);
	if (!httpTarget) {
		return { result: first, authErrorKind: "auth_required_https" };
	}

	// Locks have already been released by executeAttempt returning before prompting the user.
	const creds = await options.ctx.requestGitCredentials(
		{
			host: httpTarget.host,
			protocol: httpTarget.protocol,
			operation: options.action,
		},
		options.ctx.signal,
	);
	if (!creds) {
		return { result: first, authErrorKind: "auth_required_https" };
	}

	const { resetArgs, hasConfiguredHelper } = await enumerateCredentialHelpers(options.configCwd, options.runGit);
	const askpass = await createEphemeralAskpassSession(creds);
	let retryResult: ProcessExecResult;
	let retryAuthError: GitAuthErrorKind | undefined;
	let persistenceNote: string | undefined;

	try {
		retryResult = await options.executeAttempt(resetArgs, askpass.env);
		retryAuthError = retryResult.code === 0 ? undefined : classifyGitAuthError(retryResult.stderr);

		// Only persist to credential.helper AFTER retry authentication actually succeeded (never on wrong password).
		const authVerified =
			retryResult.code === 0 || (retryAuthError !== "auth_required_https" && retryAuthError !== "permission_denied");
		if (creds.persistToHelper && authVerified) {
			if (hasConfiguredHelper) {
				const approveInput = `protocol=${httpTarget.protocol}\nhost=${httpTarget.host}\nusername=${creds.username}\npassword=${creds.password}\n\n`;
				const approveRes = await options.runGit(["credential", "approve"], {
					cwd: options.configCwd,
					timeout: LOCAL_TIMEOUT_MS,
					input: approveInput,
				});
				if (approveRes.code !== 0) {
					persistenceNote = `Note: git credential approve exited with code ${approveRes.code}; credentials were not persisted.`;
				}
			} else {
				persistenceNote =
					"Note: no system git credential.helper is configured; credentials were used in memory for this operation only and were not persisted.";
			}
		}
	} finally {
		await askpass.cleanup();
	}

	return {
		result: retryResult,
		authErrorKind: retryAuthError,
		persistenceNote,
	};
}

async function resolveDefaultRemote(
	repoRoot: string,
	explicitRemote: string | undefined,
	runGit: GitRunner,
): Promise<{ readonly ok: true; readonly remote: string } | { readonly ok: false; readonly error: string }> {
	if (explicitRemote !== undefined) {
		const err = await ensureConfiguredRemote(repoRoot, explicitRemote, runGit);
		if (err) return { ok: false, error: err };
		return { ok: true, remote: explicitRemote };
	}

	const branch = await getCurrentBranchName(repoRoot, runGit);
	if (branch) {
		const upstreamRemote = await runGit(["--no-optional-locks", "config", "--get", `branch.${branch}.remote`], {
			cwd: repoRoot,
			timeout: LOCAL_TIMEOUT_MS,
		});
		const configured = upstreamRemote.code === 0 ? upstreamRemote.stdout.trim() : "";
		if (configured) {
			const err = await ensureConfiguredRemote(repoRoot, configured, runGit);
			if (!err) return { ok: true, remote: configured };
		}
	}

	const remotes = await listConfiguredRemotes(repoRoot, runGit);
	if (remotes.includes("origin")) return { ok: true, remote: "origin" };
	if (remotes.length === 1) return { ok: true, remote: remotes[0]! };
	return {
		ok: false,
		error:
			remotes.length === 0
				? "No git remotes configured in this repository."
				: `Multiple remotes configured (${remotes.join(", ")}); specify 'remote' explicitly.`,
	};
}

async function getRemoteUrl(repoRoot: string, remote: string, runGit: GitRunner): Promise<string | undefined> {
	const res = await runGit(["--no-optional-locks", "remote", "get-url", "--", remote], {
		cwd: repoRoot,
		timeout: LOCAL_TIMEOUT_MS,
	});
	return res.code === 0 ? res.stdout.trim() || undefined : undefined;
}

function formatExecOutput(result: ProcessExecResult, stdoutRedaction: "url_only" | "full"): string {
	const out = redactGitCredentials(result.stdout, stdoutRedaction).trimEnd();
	const err = redactGitCredentials(result.stderr, "full").trimEnd();
	if (out && err) return `${out}\n${err}`;
	return out || err || "(no output)";
}

/** Execute one of the 37 Git actions with validation, dual-mode approvals, lock ordering, and credential protection. */
export async function executeGitAction(params: GitToolInput, ctx: GitExecutionContext): Promise<GitActionResult> {
	const action = params.action;
	// Trust-boundary check for runtime action string from model/tool call arguments.
	if (!MAIN_ACTION_SET.has(action)) {
		return { ok: false, action, text: `Unknown git action "${String(action)}".` };
	}

	const runGit = createGitRunner(ctx);

	if (action === "init") {
		return await handleInit(params, ctx, runGit);
	}
	if (action === "clone") {
		return await handleClone(params, ctx, runGit);
	}

	const repoRes = await resolveRepoContext(ctx, params.repoPath);
	if (!repoRes.ok) {
		return { ok: false, action, rejectedByUser: repoRes.rejectedByUser, text: repoRes.error };
	}
	const repo = repoRes.repo;

	switch (action) {
		// ======================== 9 Read-only Actions ========================
		case "status": {
			const args = ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z"];
			if (repo.subagentSubtreePosix) args.push("--", repo.subagentSubtreePosix);
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			const parsed = parsePorcelainV2Status(res.stdout, repo.gitPaths.gitDir);
			return {
				ok: true,
				action,
				repoRoot: repo.repoRootReal,
				text: formatStatusText(parsed),
				data: { status: parsed },
			};
		}

		case "diff": {
			const contextLinesRes = getNonNegativeInt(params.contextLines, "contextLines", 100);
			if (!contextLinesRes.ok)
				return { ok: false, action, repoRoot: repo.repoRootReal, text: contextLinesRes.error };
			if (params.ref !== undefined) {
				const refErr = validateRefName(params.ref, "ref");
				if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };
			}
			const args = ["--no-optional-locks", "diff"];
			if (params.staged) args.push("--cached");
			if (contextLinesRes.value !== undefined) args.push(`-U${contextLinesRes.value}`);
			if (params.ref !== undefined) args.push(params.ref);
			if (params.files && params.files.length > 0) {
				const scoped = await resolveScopedFiles(params.files, repo, ctx, { mode: "read", forbidRepoRoot: false });
				if (!scoped.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: scoped.error };
				args.push("--", ...scoped.resolved.repoRelativePosixPaths);
			} else if (repo.subagentSubtreePosix) {
				args.push("--", repo.subagentSubtreePosix);
			}
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			const output = redactGitCredentials(res.stdout, "url_only").trimEnd();
			return { ok: true, action, repoRoot: repo.repoRootReal, text: output || "(no diff)" };
		}

		case "log": {
			const limitRes = getPositiveInt(params.limit, "limit", MAX_LOG_LIMIT);
			if (!limitRes.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: limitRes.error };
			const limit = limitRes.value ?? DEFAULT_LOG_LIMIT;
			if (params.ref !== undefined) {
				const refErr = validateRefName(params.ref, "ref");
				if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };
			}
			const args = [
				"--no-optional-locks",
				"log",
				"-n",
				String(limit),
				"--pretty=format:%h %ad %an | %s",
				"--date=short",
			];
			if (params.ref !== undefined) args.push(params.ref);
			if (params.files && params.files.length > 0) {
				const scoped = await resolveScopedFiles(params.files, repo, ctx, { mode: "read", forbidRepoRoot: false });
				if (!scoped.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: scoped.error };
				args.push("--", ...scoped.resolved.repoRelativePosixPaths);
			} else if (repo.subagentSubtreePosix) {
				args.push("--", repo.subagentSubtreePosix);
			}
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			return { ok: true, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "url_only") };
		}

		case "show": {
			if (!params.ref) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "show requires 'ref'." };
			}
			const refErr = validateRefName(params.ref, "ref");
			if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };

			const objectSpec = parseShowObjectSyntax(params.ref);
			if (objectSpec && ctx.actor.kind === "subagent") {
				const baseForObj =
					objectSpec.objPath.startsWith("./") || objectSpec.objPath.startsWith("../")
						? repo.baseDir
						: repo.repoRootReal;
				const absObj = resolve(baseForObj, objectSpec.objPath);
				const realObj = await resolveRealPathWithMissingTail(absObj);
				const objKey = toCanonicalKey(realObj);
				if (!isCanonicalKeyWithin(repo.cwdKey, objKey)) {
					const approval = await ensureSubagentExternalRead(ctx, {
						displayPath: objectSpec.objPath,
						absolutePath: realObj,
						canonicalKey: objKey,
						targetKind: "file",
						reason: `git show ${params.ref} outside subagent cwd`,
					});
					if (!approval.allowed) {
						return {
							ok: false,
							action,
							repoRoot: repo.repoRootReal,
							rejectedByUser: approval.rejectedByUser,
							text: approval.error,
						};
					}
				}
			}

			const args = ["--no-optional-locks", "show"];
			if (params.statOnly) args.push("--stat");
			args.push(params.ref);
			if (!objectSpec && repo.subagentSubtreePosix) {
				args.push("--", repo.subagentSubtreePosix);
			}
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			const output = redactGitCredentials(res.stdout, "url_only").trimEnd();
			return { ok: true, action, repoRoot: repo.repoRootReal, text: output || "(no output)" };
		}

		case "branch_list": {
			const args = [
				"--no-optional-locks",
				"branch",
				"--format=%(HEAD) %(refname:short) %(objectname:short) %(upstream:short)",
			];
			if (params.includeRemote) args.push("-a");
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			return { ok: true, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "url_only") };
		}

		case "tag_list": {
			const limitRes = getPositiveInt(params.limit, "limit", MAX_TAG_LIMIT);
			if (!limitRes.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: limitRes.error };
			const limit = limitRes.value ?? DEFAULT_TAG_LIMIT;
			const args = ["--no-optional-locks", "tag", "--list", "--sort=-creatordate"];
			if (params.pattern !== undefined) {
				if (params.pattern.startsWith("-") || /[\x00-\x1f\x7f]/.test(params.pattern)) {
					return {
						ok: false,
						action,
						repoRoot: repo.repoRootReal,
						text: `Invalid tag pattern "${params.pattern}".`,
					};
				}
				args.push("--", params.pattern);
			}
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			const tags = res.stdout
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0);
			const sliced = tags.slice(0, limit);
			const suffix = tags.length > limit ? `\n... (${tags.length - limit} more tags omitted)` : "";
			return {
				ok: true,
				action,
				repoRoot: repo.repoRootReal,
				text: sliced.length > 0 ? `${sliced.join("\n")}${suffix}` : "(no tags)",
			};
		}

		case "remote_list": {
			const res = await runGit(["--no-optional-locks", "remote", "-v"], {
				cwd: repo.repoRootReal,
				timeout: LOCAL_TIMEOUT_MS,
			});
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			const output = redactGitCredentials(res.stdout, "full").trimEnd();
			return { ok: true, action, repoRoot: repo.repoRootReal, text: output || "(no remotes)" };
		}

		case "blame": {
			if (!params.file) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "blame requires 'file'." };
			}
			const startRes = getPositiveInt(params.startLine, "startLine");
			if (!startRes.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: startRes.error };
			const endRes = getPositiveInt(params.endLine, "endLine");
			if (!endRes.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: endRes.error };
			if (startRes.value !== undefined && endRes.value !== undefined && endRes.value < startRes.value) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "endLine must be >= startLine." };
			}
			const scoped = await resolveScopedFiles([params.file], repo, ctx, { mode: "read", forbidRepoRoot: true });
			if (!scoped.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: scoped.error };
			const args = ["--no-optional-locks", "blame"];
			if (startRes.value !== undefined || endRes.value !== undefined) {
				const start = startRes.value ?? 1;
				const end = endRes.value ?? start;
				args.push("-L", `${start},${end}`);
			}
			args.push("--", scoped.resolved.repoRelativePosixPaths[0]!);
			const res = await runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			if (res.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}
			const output = redactGitCredentials(res.stdout, "url_only").trimEnd();
			return { ok: true, action, repoRoot: repo.repoRootReal, text: output || "(empty blame)" };
		}

		case "conflicts": {
			const extra = repo.subagentSubtreePosix ? [repo.subagentSubtreePosix] : [];
			const conflicts = await scanConflicts(repo.repoRootReal, repo.gitPaths.gitDir, runGit, extra);
			return {
				ok: true,
				action,
				repoRoot: repo.repoRootReal,
				text: formatConflictsText(conflicts),
				conflicts,
				data: { conflicts },
			};
		}

		// ======================== 26 In-Repo Write Actions ========================
		case "remote_add": {
			if (!params.name || !params.url) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "remote_add requires 'name' and 'url'." };
			}
			const nameErr = validateRemoteName(params.name);
			if (nameErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: nameErr };
			const urlCheck = validateGitRemoteUrl(params.url);
			if (!urlCheck.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: urlCheck.error };

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Add remote ${params.name} -> ${redactGitCredentials(urlCheck.url, "full")}`,
				[`remote: ${params.name}`, `url: ${redactGitCredentials(urlCheck.url, "full")}`],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(["remote", "add", "--", params.name!, urlCheck.url], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				}),
			);
			return {
				ok: res.code === 0,
				action,
				repoRoot: repo.repoRootReal,
				text:
					res.code === 0
						? `Added remote "${params.name}" -> ${redactGitCredentials(urlCheck.url, "full")}`
						: formatExecOutput(res, "full"),
			};
		}

		case "remote_set_url": {
			if (!params.name || !params.url) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: "remote_set_url requires 'name' and 'url'.",
				};
			}
			const remoteErr = await ensureConfiguredRemote(repo.repoRootReal, params.name, runGit);
			if (remoteErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: remoteErr };
			const urlCheck = validateGitRemoteUrl(params.url);
			if (!urlCheck.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: urlCheck.error };

			const oldUrl = (await getRemoteUrl(repo.repoRootReal, params.name, runGit)) ?? "(unknown)";
			const auth = await authorizeWriteAction(params, ctx, repo.repoRootReal, `Change remote "${params.name}" URL`, [
				`remote: ${params.name}`,
				`old: ${redactGitCredentials(oldUrl, "full")}`,
				`new: ${redactGitCredentials(urlCheck.url, "full")}`,
			]);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(["remote", "set-url", "--", params.name!, urlCheck.url], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				}),
			);
			return {
				ok: res.code === 0,
				action,
				repoRoot: repo.repoRootReal,
				text:
					res.code === 0
						? `Updated remote "${params.name}" URL to ${redactGitCredentials(urlCheck.url, "full")}`
						: formatExecOutput(res, "full"),
			};
		}

		case "remote_remove": {
			if (!params.name) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "remote_remove requires 'name'." };
			}
			const remoteErr = await ensureConfiguredRemote(repo.repoRootReal, params.name, runGit);
			if (remoteErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: remoteErr };

			const oldUrl = (await getRemoteUrl(repo.repoRootReal, params.name, runGit)) ?? "(unknown)";
			const auth = await authorizeWriteAction(params, ctx, repo.repoRootReal, `Remove remote "${params.name}"`, [
				`remote: ${params.name}`,
				`url: ${redactGitCredentials(oldUrl, "full")}`,
			]);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(["remote", "remove", params.name!], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				}),
			);
			return {
				ok: res.code === 0,
				action,
				repoRoot: repo.repoRootReal,
				text: res.code === 0 ? `Removed remote "${params.name}".` : formatExecOutput(res, "full"),
			};
		}

		case "fetch": {
			const resolvedRemote = await resolveDefaultRemote(repo.repoRootReal, params.remote, runGit);
			if (!resolvedRemote.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: resolvedRemote.error };
			if (params.ref !== undefined) {
				const fetchRefErr = validateFetchRef(params.ref);
				if (fetchRefErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: fetchRefErr };
			}
			const remoteUrl = await getRemoteUrl(repo.repoRootReal, resolvedRemote.remote, runGit);
			if (remoteUrl) {
				const urlCheck = validateGitRemoteUrl(remoteUrl);
				if (!urlCheck.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: urlCheck.error };
			}

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Fetch from ${resolvedRemote.remote}${params.ref ? ` (${params.ref})` : ""}`,
				[
					`remote: ${resolvedRemote.remote}`,
					...(remoteUrl ? [`url: ${redactGitCredentials(remoteUrl, "full")}`] : []),
					...(params.ref ? [`ref: ${params.ref}`] : []),
					...(params.prune ? ["prune: true"] : []),
				],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const baseArgs = ["fetch"];
			if (params.prune) baseArgs.push("--prune");
			baseArgs.push("--", resolvedRemote.remote);
			if (params.ref !== undefined) baseArgs.push(params.ref);

			const outcome = await runWithOptionalAskpassRetry({
				action: "fetch",
				ctx,
				runGit,
				configCwd: repo.repoRootReal,
				remoteUrl,
				executeAttempt: (prefixArgs, extraEnv) =>
					withGitRepoLock(repo.gitPaths.commonGitDir, () =>
						runGit([...prefixArgs, ...baseArgs], {
							cwd: repo.repoRootReal,
							timeout: LONG_TIMEOUT_MS,
							extraEnv,
						}),
					),
			});

			if (outcome.result.code !== 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					authErrorKind: outcome.authErrorKind,
					text: outcome.authErrorKind
						? formatAuthGuidance(outcome.authErrorKind, outcome.result.stderr)
						: formatExecOutput(outcome.result, "full"),
				};
			}
			const baseText = formatExecOutput(outcome.result, "full");
			const text = outcome.persistenceNote ? `${baseText}\n${outcome.persistenceNote}` : baseText;
			return { ok: true, action, repoRoot: repo.repoRootReal, text };
		}

		case "pull": {
			const resolvedRemote = await resolveDefaultRemote(repo.repoRootReal, params.remote, runGit);
			if (!resolvedRemote.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: resolvedRemote.error };
			if (params.branch !== undefined) {
				const branchErr = await validateBranchName(repo.repoRootReal, params.branch, runGit);
				if (branchErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: branchErr };
			}
			const pullMode = params.mode ?? "ff-only";
			if (pullMode !== "ff-only" && pullMode !== "merge" && pullMode !== "rebase") {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: `Invalid pull mode "${String(pullMode)}".` };
			}
			const remoteUrl = await getRemoteUrl(repo.repoRootReal, resolvedRemote.remote, runGit);
			if (remoteUrl) {
				const urlCheck = validateGitRemoteUrl(remoteUrl);
				if (!urlCheck.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: urlCheck.error };
			}

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Pull from ${resolvedRemote.remote}${params.branch ? ` ${params.branch}` : ""} (${pullMode})`,
				[
					`remote: ${resolvedRemote.remote}`,
					...(remoteUrl ? [`url: ${redactGitCredentials(remoteUrl, "full")}`] : []),
					...(params.branch ? [`branch: ${params.branch}`] : []),
					`mode: ${pullMode}`,
				],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const baseArgs = ["pull"];
			if (pullMode === "ff-only") baseArgs.push("--ff-only");
			else if (pullMode === "rebase") baseArgs.push("--rebase");
			else baseArgs.push("--no-rebase");
			baseArgs.push("--", resolvedRemote.remote);
			if (params.branch !== undefined) baseArgs.push(params.branch);

			const outcome = await runWithOptionalAskpassRetry({
				action: "pull",
				ctx,
				runGit,
				configCwd: repo.repoRootReal,
				remoteUrl,
				executeAttempt: (prefixArgs, extraEnv) =>
					withGitRepoLock(repo.gitPaths.commonGitDir, () =>
						withFileMutationQueue(
							repo.repoRootReal,
							async () => {
								const res = await runGit([...prefixArgs, ...baseArgs], {
									cwd: repo.repoRootReal,
									timeout: LONG_TIMEOUT_MS,
									extraEnv,
								});
								await ctx.onWorkspaceMutated?.({
									repoRoot: repo.repoRootReal,
									action: "pull",
									scope: "subtree",
									paths: [repo.repoRootReal],
									summary: `git pull ${resolvedRemote.remote}${params.branch ? ` ${params.branch}` : ""}`,
								});
								return res;
							},
							{ mode: "subtree" },
						),
					),
			});

			if (outcome.result.code !== 0) {
				const conflicts = await scanConflicts(repo.repoRootReal, repo.gitPaths.gitDir, runGit);
				const baseText = outcome.authErrorKind
					? formatAuthGuidance(outcome.authErrorKind, outcome.result.stderr)
					: formatExecOutput(outcome.result, "full");
				const text = conflicts.length > 0 ? `${baseText}\n\n${formatConflictsText(conflicts)}` : baseText;
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					authErrorKind: outcome.authErrorKind,
					conflicts: conflicts.length > 0 ? conflicts : undefined,
					text,
				};
			}
			const baseText = formatExecOutput(outcome.result, "full");
			const text = outcome.persistenceNote ? `${baseText}\n${outcome.persistenceNote}` : baseText;
			return { ok: true, action, repoRoot: repo.repoRootReal, text };
		}

		case "push": {
			const resolvedRemote = await resolveDefaultRemote(repo.repoRootReal, params.remote, runGit);
			if (!resolvedRemote.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: resolvedRemote.error };
			const targetBranch = params.branch ?? (await getCurrentBranchName(repo.repoRootReal, runGit));
			if (!targetBranch) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: "HEAD is detached; specify 'branch' explicitly for push.",
				};
			}
			const branchErr = await validateBranchName(repo.repoRootReal, targetBranch, runGit);
			if (branchErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: branchErr };

			const remoteUrl = await getRemoteUrl(repo.repoRootReal, resolvedRemote.remote, runGit);
			if (remoteUrl) {
				const urlCheck = validateGitRemoteUrl(remoteUrl);
				if (!urlCheck.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: urlCheck.error };
			}

			// Collect read-only outgoing commits preview outside locks.
			const previewLines: string[] = [
				`remote: ${resolvedRemote.remote}`,
				...(remoteUrl ? [`url: ${redactGitCredentials(remoteUrl, "full")}`] : []),
				`branch: ${targetBranch}`,
				...(params.setUpstream ? ["setUpstream: true"] : []),
			];
			const remoteRef = `refs/remotes/${resolvedRemote.remote}/${targetBranch}`;
			const logRangeRes = await runGit(
				["--no-optional-locks", "log", "-n", "10", "--oneline", `${remoteRef}..HEAD`],
				{ cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS },
			);
			if (logRangeRes.code === 0 && logRangeRes.stdout.trim()) {
				previewLines.push("commits to push:", ...logRangeRes.stdout.trim().split(/\r?\n/));
			} else {
				const headRes = await runGit(["--no-optional-locks", "log", "-n", "5", "--oneline", targetBranch], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				});
				if (headRes.code === 0 && headRes.stdout.trim()) {
					previewLines.push("recent commits on branch:", ...headRes.stdout.trim().split(/\r?\n/));
				}
			}

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Push ${targetBranch} to ${resolvedRemote.remote}`,
				previewLines,
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const baseArgs = ["push"];
			if (params.setUpstream) baseArgs.push("-u");
			baseArgs.push("--", resolvedRemote.remote, targetBranch);

			const outcome = await runWithOptionalAskpassRetry({
				action: "push",
				ctx,
				runGit,
				configCwd: repo.repoRootReal,
				remoteUrl,
				executeAttempt: (prefixArgs, extraEnv) =>
					withGitRepoLock(repo.gitPaths.commonGitDir, () =>
						runGit([...prefixArgs, ...baseArgs], {
							cwd: repo.repoRootReal,
							timeout: LONG_TIMEOUT_MS,
							extraEnv,
						}),
					),
			});

			if (outcome.result.code !== 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					authErrorKind: outcome.authErrorKind,
					text: outcome.authErrorKind
						? formatAuthGuidance(outcome.authErrorKind, outcome.result.stderr)
						: formatExecOutput(outcome.result, "full"),
				};
			}
			const baseText = formatExecOutput(outcome.result, "full");
			const text = outcome.persistenceNote ? `${baseText}\n${outcome.persistenceNote}` : baseText;
			return { ok: true, action, repoRoot: repo.repoRootReal, text };
		}

		case "branch_create": {
			if (!params.name) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "branch_create requires 'name'." };
			}
			const branchErr = await validateBranchName(repo.repoRootReal, params.name, runGit);
			if (branchErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: branchErr };
			if (params.startPoint !== undefined) {
				const spErr = validateRefName(params.startPoint, "startPoint");
				if (spErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: spErr };
			}

			const doSwitch = params.switch === true;
			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`${doSwitch ? "Create and switch to" : "Create"} branch "${params.name}"`,
				[
					`branch: ${params.name}`,
					...(params.startPoint ? [`startPoint: ${params.startPoint}`] : []),
					`switch: ${doSwitch}`,
				],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			if (doSwitch) {
				const args = ["switch", "-c", params.name];
				if (params.startPoint !== undefined) args.push(params.startPoint);
				const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
					withFileMutationQueue(
						repo.repoRootReal,
						async () => {
							const out = await runGit(args, { cwd: repo.repoRootReal, timeout: LONG_TIMEOUT_MS });
							if (out.code === 0) {
								await ctx.onWorkspaceMutated?.({
									repoRoot: repo.repoRootReal,
									action: "branch_create",
									scope: "subtree",
									paths: [repo.repoRootReal],
									summary: `git switch -c ${params.name}`,
								});
							}
							return out;
						},
						{ mode: "subtree" },
					),
				);
				return { ok: res.code === 0, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
			}

			const args = ["branch", "--", params.name];
			if (params.startPoint !== undefined) args.push(params.startPoint);
			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS }),
			);
			return {
				ok: res.code === 0,
				action,
				repoRoot: repo.repoRootReal,
				text: res.code === 0 ? `Created branch "${params.name}".` : formatExecOutput(res, "full"),
			};
		}

		case "branch_delete": {
			if (!params.name) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "branch_delete requires 'name'." };
			}
			const branchErr = await validateBranchName(repo.repoRootReal, params.name, runGit);
			if (branchErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: branchErr };

			const current = await getCurrentBranchName(repo.repoRootReal, runGit);
			if (current === params.name) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: `Cannot delete the currently checked-out branch "${params.name}".`,
				};
			}

			const force = params.force === true;
			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				force
					? `Force delete branch "${params.name}" (-D) — WARNING: may discard unmerged commits`
					: `Delete merged branch "${params.name}" (-d)`,
				[
					`branch: ${params.name}`,
					`flag: ${force ? "-D (force delete, may discard unmerged commits)" : "-d (merged only)"}`,
				],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(["branch", force ? "-D" : "-d", "--", params.name!], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				}),
			);
			return { ok: res.code === 0, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
		}

		case "switch": {
			if (!params.branch) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "switch requires 'branch'." };
			}
			const branchErr = await validateBranchName(repo.repoRootReal, params.branch, runGit);
			if (branchErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: branchErr };

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Switch to branch "${params.branch}"`,
				[`branch: ${params.branch}`],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				withFileMutationQueue(
					repo.repoRootReal,
					async () => {
						const out = await runGit(["switch", "--", params.branch!], {
							cwd: repo.repoRootReal,
							timeout: LONG_TIMEOUT_MS,
						});
						if (out.code === 0) {
							await ctx.onWorkspaceMutated?.({
								repoRoot: repo.repoRootReal,
								action: "switch",
								scope: "subtree",
								paths: [repo.repoRootReal],
								summary: `git switch ${params.branch}`,
							});
						}
						return out;
					},
					{ mode: "subtree" },
				),
			);
			return { ok: res.code === 0, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
		}

		case "tag_create": {
			if (!params.name) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "tag_create requires 'name'." };
			}
			const tagErr = validateTagName(params.name);
			if (tagErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: tagErr };
			if (params.ref !== undefined) {
				const refErr = validateRefName(params.ref, "ref");
				if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };
			}

			const args = ["tag"];
			if (params.message !== undefined && params.message.trim().length > 0) {
				args.push("-a", "-m", params.message);
			}
			args.push("--", params.name);
			if (params.ref !== undefined) args.push(params.ref);

			const auth = await authorizeWriteAction(params, ctx, repo.repoRootReal, `Create tag "${params.name}"`, [
				`tag: ${params.name}`,
				...(params.ref ? [`ref: ${params.ref}`] : []),
				...(params.message ? [`message: ${params.message}`] : []),
			]);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(args, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS }),
			);
			return {
				ok: res.code === 0,
				action,
				repoRoot: repo.repoRootReal,
				text: res.code === 0 ? `Created tag "${params.name}".` : formatExecOutput(res, "full"),
			};
		}

		case "tag_delete": {
			if (!params.name) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: "tag_delete requires 'name'." };
			}
			const tagErr = validateTagName(params.name);
			if (tagErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: tagErr };

			const auth = await authorizeWriteAction(params, ctx, repo.repoRootReal, `Delete local tag "${params.name}"`, [
				`tag: ${params.name}`,
			]);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				runGit(["tag", "-d", "--", params.name!], { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS }),
			);
			return { ok: res.code === 0, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
		}

		case "stage_and_commit": {
			if (!params.files || params.files.length === 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: "stage_and_commit requires a non-empty explicit 'files' array.",
				};
			}
			if (!params.message || params.message.trim().length === 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: "stage_and_commit requires a non-empty 'message'.",
				};
			}
			const scoped = await resolveScopedFiles(params.files, repo, ctx, { mode: "write", forbidRepoRoot: true });
			if (!scoped.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: scoped.error };

			// Pre-check changes outside locks so empty commits fail fast without prompting the user.
			const statusCheck = await runGit(
				[
					"--no-optional-locks",
					"status",
					"--porcelain=v2",
					"--branch",
					"-z",
					"--",
					...scoped.resolved.repoRelativePosixPaths,
				],
				{ cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS },
			);
			if (statusCheck.code !== 0) {
				return { ok: false, action, repoRoot: repo.repoRootReal, text: formatExecOutput(statusCheck, "full") };
			}
			const parsedStatus = parsePorcelainV2Status(statusCheck.stdout, repo.gitPaths.gitDir);
			const totalChanges =
				parsedStatus.staged.length +
				parsedStatus.unstaged.length +
				parsedStatus.untracked.length +
				parsedStatus.unmerged.length;
			if (totalChanges === 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: `No changes to commit for specified files: ${scoped.resolved.repoRelativePosixPaths.join(", ")}`,
				};
			}

			const diffStatRes = await runGit(
				["--no-optional-locks", "diff", "--stat", "HEAD", "--", ...scoped.resolved.repoRelativePosixPaths],
				{ cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS },
			);
			const previewLines: string[] = [
				`message: ${params.message.trim()}`,
				`files (${scoped.resolved.repoRelativePosixPaths.length}): ${scoped.resolved.repoRelativePosixPaths.join(", ")}`,
			];
			if (diffStatRes.code === 0 && diffStatRes.stdout.trim()) {
				previewLines.push(...diffStatRes.stdout.trim().split(/\r?\n/));
			}
			if (parsedStatus.untracked.length > 0) {
				previewLines.push(`untracked: ${parsedStatus.untracked.join(", ")}`);
			}

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Stage and commit ${scoped.resolved.repoRelativePosixPaths.length} file(s)`,
				previewLines,
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const upgradeToSubtree = await hasCommitHooksOrCustomHooksPath(
				repo.repoRootReal,
				repo.gitPaths.commonGitDir,
				runGit,
			);
			const runCommit = async (): Promise<ProcessExecResult> => {
				const addRes = await runGit(["add", "-A", "--", ...scoped.resolved.repoRelativePosixPaths], {
					cwd: repo.repoRootReal,
					timeout: LONG_TIMEOUT_MS,
				});
				if (addRes.code !== 0) return addRes;

				const commitRes = await runGit(
					["commit", "-m", params.message!, "--", ...scoped.resolved.repoRelativePosixPaths],
					{
						cwd: repo.repoRootReal,
						timeout: LONG_TIMEOUT_MS,
					},
				);
				await ctx.onWorkspaceMutated?.({
					repoRoot: repo.repoRootReal,
					action: "stage_and_commit",
					scope: upgradeToSubtree ? "subtree" : "exact",
					paths: upgradeToSubtree ? [repo.repoRootReal] : scoped.resolved.absolutePaths,
					summary: `git commit (${scoped.resolved.repoRelativePosixPaths.join(", ")})`,
				});
				return commitRes;
			};

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				upgradeToSubtree
					? withFileMutationQueue(repo.repoRootReal, runCommit, { mode: "subtree" })
					: withOrderedFileLocks(scoped.resolved.absolutePaths, "exact", runCommit),
			);
			if (res.code !== 0) {
				const baseErr = formatExecOutput(res, "full");
				const signingHint = isSigningFailure(res.stderr)
					? "\n\n[Signing Error] Git commit signing failed. Ask the user to unlock their GPG/SSH signing agent; pi will not silently pass --no-gpg-sign."
					: "";
				return { ok: false, action, repoRoot: repo.repoRootReal, text: `${baseErr}${signingHint}` };
			}
			return {
				ok: true,
				action,
				repoRoot: repo.repoRootReal,
				text: formatExecOutput(res, "full"),
				data: { upgradedToSubtreeLock: upgradeToSubtree },
			};
		}

		case "merge": {
			if (!params.ref) return { ok: false, action, repoRoot: repo.repoRootReal, text: "merge requires 'ref'." };
			const refErr = validateRefName(params.ref, "ref");
			if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Merge "${params.ref}"${params.noFf ? " (--no-ff)" : ""}`,
				[`ref: ${params.ref}`, ...(params.noFf ? ["noFf: true"] : [])],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const args = ["merge"];
			if (params.noFf) args.push("--no-ff");
			args.push("--", params.ref);
			return await runWholeRepoOperation("merge", args, LONG_TIMEOUT_MS, repo, ctx, runGit, true);
		}

		case "merge_continue": {
			return await runContinueOperation("merge_continue", ["merge", "--continue"], repo, ctx, runGit);
		}

		case "merge_abort": {
			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				"Abort in-progress merge (discards conflict resolutions)",
				["operation: git merge --abort"],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}
			return await runWholeRepoOperation(
				"merge_abort",
				["merge", "--abort"],
				LOCAL_TIMEOUT_MS,
				repo,
				ctx,
				runGit,
				false,
			);
		}

		case "rebase": {
			if (!params.onto) return { ok: false, action, repoRoot: repo.repoRootReal, text: "rebase requires 'onto'." };
			const refErr = validateRefName(params.onto, "onto");
			if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };

			const auth = await authorizeWriteAction(params, ctx, repo.repoRootReal, `Rebase onto "${params.onto}"`, [
				`onto: ${params.onto}`,
			]);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}
			return await runWholeRepoOperation(
				"rebase",
				["rebase", "--", params.onto],
				LONG_TIMEOUT_MS,
				repo,
				ctx,
				runGit,
				true,
			);
		}

		case "rebase_continue": {
			return await runContinueOperation("rebase_continue", ["rebase", "--continue"], repo, ctx, runGit);
		}

		case "rebase_abort": {
			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				"Abort in-progress rebase (discards conflict resolutions)",
				["operation: git rebase --abort"],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}
			return await runWholeRepoOperation(
				"rebase_abort",
				["rebase", "--abort"],
				LOCAL_TIMEOUT_MS,
				repo,
				ctx,
				runGit,
				false,
			);
		}

		case "cherry_pick": {
			if (!params.refs || params.refs.length === 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: "cherry_pick requires a non-empty 'refs' array.",
				};
			}
			for (const ref of params.refs) {
				const refErr = validateRefName(ref, "cherry_pick ref");
				if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };
			}

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				`Cherry-pick ${params.refs.length} commit(s)`,
				[`refs: ${params.refs.join(", ")}`, ...(params.noCommit ? ["noCommit: true"] : [])],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const args = ["cherry-pick"];
			if (params.noCommit) args.push("-n");
			args.push("--", ...params.refs);
			return await runWholeRepoOperation("cherry_pick", args, LONG_TIMEOUT_MS, repo, ctx, runGit, true);
		}

		case "cherry_pick_continue": {
			return await runContinueOperation("cherry_pick_continue", ["cherry-pick", "--continue"], repo, ctx, runGit);
		}

		case "cherry_pick_abort": {
			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				"Abort in-progress cherry-pick (discards conflict resolutions)",
				["operation: git cherry-pick --abort"],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}
			return await runWholeRepoOperation(
				"cherry_pick_abort",
				["cherry-pick", "--abort"],
				LOCAL_TIMEOUT_MS,
				repo,
				ctx,
				runGit,
				false,
			);
		}

		case "revert": {
			if (!params.ref) return { ok: false, action, repoRoot: repo.repoRootReal, text: "revert requires 'ref'." };
			const refErr = validateRefName(params.ref, "ref");
			if (refErr) return { ok: false, action, repoRoot: repo.repoRootReal, text: refErr };

			const auth = await authorizeWriteAction(params, ctx, repo.repoRootReal, `Revert commit "${params.ref}"`, [
				`ref: ${params.ref}`,
				...(params.noCommit ? ["noCommit: true"] : []),
			]);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const args = ["revert", "--no-edit"];
			if (params.noCommit) args.push("-n");
			args.push("--", params.ref);
			return await runWholeRepoOperation("revert", args, LONG_TIMEOUT_MS, repo, ctx, runGit, true);
		}

		case "revert_continue": {
			return await runContinueOperation("revert_continue", ["revert", "--continue"], repo, ctx, runGit);
		}

		case "revert_abort": {
			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				"Abort in-progress revert (discards conflict resolutions)",
				["operation: git revert --abort"],
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}
			return await runWholeRepoOperation(
				"revert_abort",
				["revert", "--abort"],
				LOCAL_TIMEOUT_MS,
				repo,
				ctx,
				runGit,
				false,
			);
		}

		case "mark_resolved": {
			return await handleMarkResolved(params, repo, ctx, runGit);
		}

		case "restore": {
			if (!params.files || params.files.length === 0) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					text: "restore requires a non-empty explicit 'files' array.",
				};
			}
			const scoped = await resolveScopedFiles(params.files, repo, ctx, { mode: "write", forbidRepoRoot: true });
			if (!scoped.ok) return { ok: false, action, repoRoot: repo.repoRootReal, text: scoped.error };

			const staged = params.staged === true;
			const diffArgs = ["--no-optional-locks", "diff", "--stat"];
			if (staged) diffArgs.push("--cached");
			diffArgs.push("--", ...scoped.resolved.repoRelativePosixPaths);
			const diffStatRes = await runGit(diffArgs, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
			const previewLines: string[] = [
				`mode: ${staged ? "unstage (--staged, keeps working tree)" : "discard working-tree modifications (IRREVERSIBLE)"}`,
				`files: ${scoped.resolved.repoRelativePosixPaths.join(", ")}`,
			];
			if (diffStatRes.code === 0 && diffStatRes.stdout.trim()) {
				previewLines.push(...diffStatRes.stdout.trim().split(/\r?\n/));
			}

			const auth = await authorizeWriteAction(
				params,
				ctx,
				repo.repoRootReal,
				staged
					? `Unstage ${scoped.resolved.repoRelativePosixPaths.length} file(s)`
					: `Discard uncommitted changes in ${scoped.resolved.repoRelativePosixPaths.length} file(s)`,
				previewLines,
			);
			if (!auth.approved) {
				return {
					ok: false,
					action,
					repoRoot: repo.repoRootReal,
					rejectedByUser: auth.rejectedByUser,
					text: auth.error,
				};
			}

			const restoreArgs = ["restore"];
			if (staged) restoreArgs.push("--staged");
			restoreArgs.push("--", ...scoped.resolved.repoRelativePosixPaths);

			const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
				withOrderedFileLocks(scoped.resolved.absolutePaths, "exact", async () => {
					const out = await runGit(restoreArgs, { cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS });
					if (out.code === 0 && !staged) {
						await ctx.onWorkspaceMutated?.({
							repoRoot: repo.repoRootReal,
							action: "restore",
							scope: "exact",
							paths: scoped.resolved.absolutePaths,
							summary: `git restore ${scoped.resolved.repoRelativePosixPaths.join(", ")}`,
						});
					}
					return out;
				}),
			);
			return {
				ok: res.code === 0,
				action,
				repoRoot: repo.repoRootReal,
				text:
					res.code === 0
						? `${staged ? "Unstaged" : "Restored"}: ${scoped.resolved.repoRelativePosixPaths.join(", ")}`
						: formatExecOutput(res, "full"),
			};
		}
	}
}

async function handleInit(params: GitToolInput, ctx: GitExecutionContext, runGit: GitRunner): Promise<GitActionResult> {
	const cwdReal = await resolveRealPathWithMissingTail(ctx.cwd);
	const cwdKey = toCanonicalKey(cwdReal);

	const rawTarget = params.targetDir && params.targetDir.trim().length > 0 ? params.targetDir : ".";
	if (hasGitSegment(rawTarget)) {
		return { ok: false, action: "init", text: `targetDir "${rawTarget}" must not point inside .git.` };
	}
	const absTarget = await resolveInputPath(rawTarget, ctx.cwd, ctx, "write");
	const realTarget = await resolveRealPathWithMissingTail(absTarget);
	const targetKey = toCanonicalKey(realTarget);
	if (!isCanonicalKeyWithin(cwdKey, targetKey)) {
		return { ok: false, action: "init", text: `targetDir "${rawTarget}" resolves outside cwd "${ctx.cwd}".` };
	}
	if (hasGitSegment(relative(cwdReal, realTarget))) {
		return { ok: false, action: "init", text: `targetDir "${rawTarget}" must not resolve inside .git.` };
	}
	if (existsSync(join(realTarget, ".git"))) {
		return { ok: false, action: "init", text: `Target directory "${realTarget}" is already a Git repository root.` };
	}

	if (params.initialBranch !== undefined) {
		const syncErr = validateBranchNameSync(params.initialBranch);
		if (syncErr) return { ok: false, action: "init", text: syncErr };
		const checkRes = await runGit(["check-ref-format", `refs/heads/${params.initialBranch}`], {
			cwd: cwdReal,
			timeout: LOCAL_TIMEOUT_MS,
		});
		if (checkRes.code !== 0) {
			return { ok: false, action: "init", text: `Invalid initialBranch "${params.initialBranch}".` };
		}
	}

	const auth = await authorizeWriteAction(
		params,
		ctx,
		realTarget,
		`Initialize git repository in ${relative(cwdReal, realTarget) || "."}`,
		[`targetDir: ${realTarget}`, ...(params.initialBranch ? [`initialBranch: ${params.initialBranch}`] : [])],
	);
	if (!auth.approved) {
		return { ok: false, action: "init", rejectedByUser: auth.rejectedByUser, text: auth.error };
	}

	const args = ["init"];
	if (params.initialBranch !== undefined) args.push("-b", params.initialBranch);
	args.push("--", realTarget);

	const res = await withFileMutationQueue(
		realTarget,
		async () => {
			const out = await runGit(args, { cwd: cwdReal, timeout: LOCAL_TIMEOUT_MS });
			if (out.code === 0) {
				await ctx.onWorkspaceMutated?.({
					repoRoot: realTarget,
					action: "init",
					scope: "subtree",
					paths: [realTarget],
					summary: `git init ${relative(cwdReal, realTarget) || "."}`,
				});
			}
			return out;
		},
		{ mode: "subtree" },
	);

	return {
		ok: res.code === 0,
		action: "init",
		repoRoot: realTarget,
		text: formatExecOutput(res, "full"),
	};
}

async function handleClone(
	params: GitToolInput,
	ctx: GitExecutionContext,
	runGit: GitRunner,
): Promise<GitActionResult> {
	if (!params.url || !params.targetDir) {
		return { ok: false, action: "clone", text: "clone requires 'url' and 'targetDir'." };
	}
	const urlCheck = validateGitRemoteUrl(params.url);
	if (!urlCheck.ok) return { ok: false, action: "clone", text: urlCheck.error };

	if (params.branch !== undefined) {
		const branchErr = validateBranchNameSync(params.branch);
		if (branchErr) return { ok: false, action: "clone", text: branchErr };
	}
	const depthRes = getPositiveInt(params.depth, "depth");
	if (!depthRes.ok) return { ok: false, action: "clone", text: depthRes.error };

	const cwdReal = await resolveRealPathWithMissingTail(ctx.cwd);
	const cwdKey = toCanonicalKey(cwdReal);
	if (hasGitSegment(params.targetDir)) {
		return { ok: false, action: "clone", text: `targetDir "${params.targetDir}" must not reference .git.` };
	}
	const absTarget = await resolveInputPath(params.targetDir, ctx.cwd, ctx, "write");
	const realTarget = await resolveRealPathWithMissingTail(absTarget);
	const targetKey = toCanonicalKey(realTarget);
	if (!isCanonicalKeyWithin(cwdKey, targetKey)) {
		return { ok: false, action: "clone", text: `targetDir "${params.targetDir}" resolves outside cwd "${ctx.cwd}".` };
	}
	if (hasGitSegment(relative(cwdReal, realTarget))) {
		return { ok: false, action: "clone", text: `targetDir "${params.targetDir}" resolves inside .git.` };
	}
	if (existsSync(realTarget)) {
		const st = await lstat(realTarget);
		if (!st.isDirectory()) {
			return {
				ok: false,
				action: "clone",
				text: `targetDir "${params.targetDir}" already exists and is not a directory.`,
			};
		}
		const entries = await readdir(realTarget);
		if (entries.length > 0) {
			return {
				ok: false,
				action: "clone",
				text: `targetDir "${params.targetDir}" already exists and is not empty.`,
			};
		}
	}

	const displayTarget = relative(cwdReal, realTarget) || ".";
	const auth = await authorizeWriteAction(
		params,
		ctx,
		realTarget,
		`Clone ${redactGitCredentials(urlCheck.url, "full")} into ${displayTarget}`,
		[
			`url: ${redactGitCredentials(urlCheck.url, "full")}`,
			`targetDir: ${displayTarget}`,
			...(params.branch ? [`branch: ${params.branch}`] : []),
			...(depthRes.value !== undefined ? [`depth: ${depthRes.value}`] : []),
		],
	);
	if (!auth.approved) {
		return { ok: false, action: "clone", rejectedByUser: auth.rejectedByUser, text: auth.error };
	}

	const baseArgs = ["clone"];
	if (params.branch !== undefined) baseArgs.push("--branch", params.branch);
	if (depthRes.value !== undefined) baseArgs.push("--depth", String(depthRes.value));
	baseArgs.push("--", urlCheck.url, realTarget);

	const outcome = await runWithOptionalAskpassRetry({
		action: "clone",
		ctx,
		runGit,
		configCwd: cwdReal,
		remoteUrl: urlCheck.url,
		executeAttempt: (prefixArgs, extraEnv) =>
			withFileMutationQueue(
				realTarget,
				async () => {
					const out = await runGit([...prefixArgs, ...baseArgs], {
						cwd: cwdReal,
						timeout: LONG_TIMEOUT_MS,
						extraEnv,
					});
					if (out.code === 0) {
						await ctx.onWorkspaceMutated?.({
							repoRoot: realTarget,
							action: "clone",
							scope: "subtree",
							paths: [realTarget],
							summary: `git clone -> ${displayTarget}`,
						});
					}
					return out;
				},
				{ mode: "subtree" },
			),
	});

	if (outcome.result.code !== 0) {
		return {
			ok: false,
			action: "clone",
			repoRoot: realTarget,
			authErrorKind: outcome.authErrorKind,
			text: outcome.authErrorKind
				? formatAuthGuidance(outcome.authErrorKind, outcome.result.stderr)
				: formatExecOutput(outcome.result, "full"),
		};
	}
	const baseText = formatExecOutput(outcome.result, "full");
	const text = outcome.persistenceNote ? `${baseText}\n${outcome.persistenceNote}` : baseText;
	return { ok: true, action: "clone", repoRoot: realTarget, text };
}

async function runWholeRepoOperation(
	action: GitWriteAction,
	args: readonly string[],
	timeout: number,
	repo: ResolvedRepoContext,
	ctx: GitExecutionContext,
	runGit: GitRunner,
	includeConflictsOnFailure: boolean,
): Promise<GitActionResult> {
	const res = await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
		withFileMutationQueue(
			repo.repoRootReal,
			async () => {
				const out = await runGit(args, { cwd: repo.repoRootReal, timeout });
				await ctx.onWorkspaceMutated?.({
					repoRoot: repo.repoRootReal,
					action,
					scope: "subtree",
					paths: [repo.repoRootReal],
					summary: `git ${args.join(" ")}`,
				});
				return out;
			},
			{ mode: "subtree" },
		),
	);
	if (res.code !== 0) {
		const conflicts = includeConflictsOnFailure
			? await scanConflicts(repo.repoRootReal, repo.gitPaths.gitDir, runGit)
			: [];
		const baseText = formatExecOutput(res, "full");
		const text = conflicts.length > 0 ? `${baseText}\n\n${formatConflictsText(conflicts)}` : baseText;
		return {
			ok: false,
			action,
			repoRoot: repo.repoRootReal,
			conflicts: conflicts.length > 0 ? conflicts : undefined,
			text,
		};
	}
	return { ok: true, action, repoRoot: repo.repoRootReal, text: formatExecOutput(res, "full") };
}

async function runContinueOperation(
	action: "merge_continue" | "rebase_continue" | "cherry_pick_continue" | "revert_continue",
	args: readonly string[],
	repo: ResolvedRepoContext,
	ctx: GitExecutionContext,
	runGit: GitRunner,
): Promise<GitActionResult> {
	const unresolved = await scanConflicts(repo.repoRootReal, repo.gitPaths.gitDir, runGit);
	if (unresolved.length > 0) {
		return {
			ok: false,
			action,
			repoRoot: repo.repoRootReal,
			conflicts: unresolved,
			text: `Cannot run ${action}: unresolved conflicts remain.\n\n${formatConflictsText(unresolved)}`,
		};
	}

	const auth = await authorizeWriteAction(
		{ action },
		ctx,
		repo.repoRootReal,
		`Continue ${action.replace("_continue", "")}`,
		[`operation: git ${args.join(" ")}`],
	);
	if (!auth.approved) {
		return { ok: false, action, repoRoot: repo.repoRootReal, rejectedByUser: auth.rejectedByUser, text: auth.error };
	}

	return await runWholeRepoOperation(action, args, LONG_TIMEOUT_MS, repo, ctx, runGit, true);
}

async function getUnmergedStagesForFiles(
	repoRoot: string,
	relFiles: readonly string[],
	runGit: GitRunner,
): Promise<Map<string, Set<number>>> {
	const res = await runGit(["--no-optional-locks", "ls-files", "-u", "-z", "--", ...relFiles], {
		cwd: repoRoot,
		timeout: LOCAL_TIMEOUT_MS,
	});
	const stagesByFile = new Map<string, Set<number>>();
	if (res.code !== 0) return stagesByFile;

	for (const entry of res.stdout.split("\0")) {
		if (!entry) continue;
		const tabIndex = entry.indexOf("\t");
		if (tabIndex === -1) continue;
		const meta = entry.slice(0, tabIndex).split(" ");
		const filePath = entry.slice(tabIndex + 1);
		const stage = Number.parseInt(meta[2] ?? "", 10);
		if (!Number.isInteger(stage)) continue;
		const set = stagesByFile.get(filePath) ?? new Set<number>();
		set.add(stage);
		stagesByFile.set(filePath, set);
	}
	return stagesByFile;
}

async function handleMarkResolved(
	params: GitToolInput,
	repo: ResolvedRepoContext,
	ctx: GitExecutionContext,
	runGit: GitRunner,
): Promise<GitActionResult> {
	if (!params.files || params.files.length === 0) {
		return {
			ok: false,
			action: "mark_resolved",
			repoRoot: repo.repoRootReal,
			text: "mark_resolved requires a non-empty explicit 'files' array.",
		};
	}
	const resolution = params.resolution ?? "stage";
	if (resolution !== "stage" && resolution !== "remove" && resolution !== "ours" && resolution !== "theirs") {
		return {
			ok: false,
			action: "mark_resolved",
			repoRoot: repo.repoRootReal,
			text: `Invalid mark_resolved resolution "${String(resolution)}".`,
		};
	}

	const scoped = await resolveScopedFiles(params.files, repo, ctx, { mode: "write", forbidRepoRoot: true });
	if (!scoped.ok) return { ok: false, action: "mark_resolved", repoRoot: repo.repoRootReal, text: scoped.error };

	const inProgress = detectInProgressOperations(repo.gitPaths.gitDir);
	const isRebaseLike = inProgress.includes("rebase") || inProgress.includes("cherry-pick");
	const previewLines: string[] = [
		`resolution: ${resolution}`,
		`files: ${scoped.resolved.repoRelativePosixPaths.join(", ")}`,
	];
	if (resolution === "ours" || resolution === "theirs") {
		const opLabel = inProgress.length > 0 ? inProgress.join("/") : "conflict";
		const meaning = isRebaseLike
			? `In ${opLabel}, --ours is the target/upstream base and --theirs is the commit being replayed.`
			: `In ${opLabel}, --ours is the current HEAD branch and --theirs is the incoming branch.`;
		previewLines.push(meaning);
	}

	const auth = await authorizeWriteAction(
		params,
		ctx,
		repo.repoRootReal,
		`Mark ${scoped.resolved.repoRelativePosixPaths.length} file(s) resolved (${resolution})`,
		previewLines,
	);
	if (!auth.approved) {
		return {
			ok: false,
			action: "mark_resolved",
			repoRoot: repo.repoRootReal,
			rejectedByUser: auth.rejectedByUser,
			text: auth.error,
		};
	}

	return await withGitRepoLock(repo.gitPaths.commonGitDir, () =>
		withOrderedFileLocks(scoped.resolved.absolutePaths, "exact", async () => {
			if (resolution === "stage") {
				for (let i = 0; i < scoped.resolved.absolutePaths.length; i++) {
					const absPath = scoped.resolved.absolutePaths[i]!;
					const relPath = scoped.resolved.repoRelativePosixPaths[i]!;
					if (!existsSync(absPath)) {
						return {
							ok: false,
							action: "mark_resolved",
							repoRoot: repo.repoRootReal,
							text: `Cannot stage "${relPath}": file does not exist. Use resolution="remove" to delete it.`,
						};
					}
					const st = await stat(absPath);
					if (st.isFile()) {
						const buffer = await readFile(absPath);
						if (!isBinaryBuffer(buffer)) {
							const markerLine = findFirstConflictMarkerLine(buffer.toString("utf8"));
							if (markerLine !== undefined) {
								return {
									ok: false,
									action: "mark_resolved",
									repoRoot: repo.repoRootReal,
									text: `Cannot mark "${relPath}" resolved: conflict marker still present at line ${markerLine}.`,
								};
							}
						}
					}
				}
				const addRes = await runGit(["add", "--", ...scoped.resolved.repoRelativePosixPaths], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				});
				return {
					ok: addRes.code === 0,
					action: "mark_resolved",
					repoRoot: repo.repoRootReal,
					text:
						addRes.code === 0
							? `Marked resolved (staged): ${scoped.resolved.repoRelativePosixPaths.join(", ")}`
							: formatExecOutput(addRes, "full"),
				};
			}

			if (resolution === "remove") {
				const rmRes = await runGit(["rm", "-f", "--", ...scoped.resolved.repoRelativePosixPaths], {
					cwd: repo.repoRootReal,
					timeout: LOCAL_TIMEOUT_MS,
				});
				if (rmRes.code === 0) {
					await ctx.onWorkspaceMutated?.({
						repoRoot: repo.repoRootReal,
						action: "mark_resolved",
						scope: "exact",
						paths: scoped.resolved.absolutePaths,
						summary: `git rm ${scoped.resolved.repoRelativePosixPaths.join(", ")}`,
					});
				}
				return {
					ok: rmRes.code === 0,
					action: "mark_resolved",
					repoRoot: repo.repoRootReal,
					text:
						rmRes.code === 0
							? `Marked resolved (removed): ${scoped.resolved.repoRelativePosixPaths.join(", ")}`
							: formatExecOutput(rmRes, "full"),
				};
			}

			// resolution === "ours" | "theirs"
			const requiredStage = resolution === "ours" ? 2 : 3;
			const stagesByFile = await getUnmergedStagesForFiles(
				repo.repoRootReal,
				scoped.resolved.repoRelativePosixPaths,
				runGit,
			);
			for (const relPath of scoped.resolved.repoRelativePosixPaths) {
				const stages = stagesByFile.get(relPath);
				if (!stages || stages.size === 0) {
					return {
						ok: false,
						action: "mark_resolved",
						repoRoot: repo.repoRootReal,
						text: `Cannot apply --${resolution} to "${relPath}": file is not in an unmerged conflict state.`,
					};
				}
				if (!stages.has(requiredStage)) {
					return {
						ok: false,
						action: "mark_resolved",
						repoRoot: repo.repoRootReal,
						text: `Cannot apply --${resolution} to "${relPath}": stage ${requiredStage} does not exist (file was deleted on that side; use resolution="remove" or the other side).`,
					};
				}
			}

			const checkoutRes = await runGit(
				[
					"checkout",
					resolution === "ours" ? "--ours" : "--theirs",
					"--",
					...scoped.resolved.repoRelativePosixPaths,
				],
				{ cwd: repo.repoRootReal, timeout: LOCAL_TIMEOUT_MS },
			);
			if (checkoutRes.code !== 0) {
				return {
					ok: false,
					action: "mark_resolved",
					repoRoot: repo.repoRootReal,
					text: formatExecOutput(checkoutRes, "full"),
				};
			}
			const addRes = await runGit(["add", "--", ...scoped.resolved.repoRelativePosixPaths], {
				cwd: repo.repoRootReal,
				timeout: LOCAL_TIMEOUT_MS,
			});
			await ctx.onWorkspaceMutated?.({
				repoRoot: repo.repoRootReal,
				action: "mark_resolved",
				scope: "exact",
				paths: scoped.resolved.absolutePaths,
				summary: `git checkout --${resolution} + add (${scoped.resolved.repoRelativePosixPaths.join(", ")})`,
			});
			return {
				ok: addRes.code === 0,
				action: "mark_resolved",
				repoRoot: repo.repoRootReal,
				text:
					addRes.code === 0
						? `Marked resolved (--${resolution}): ${scoped.resolved.repoRelativePosixPaths.join(", ")}`
						: formatExecOutput(addRes, "full"),
			};
		}),
	);
}

/** Return basename helper for display summaries. */
export function formatRepoLabel(repoRoot: string): string {
	return basename(repoRoot) || repoRoot;
}
