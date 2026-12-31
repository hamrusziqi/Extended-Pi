// Frozen shared contracts for @earendil-works/pi-collab hosts, approvals, credentials, and subagents.

import type { Agent, AgentEvent, AgentMessage, AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessageEventStream, ImageContent, Message, Model, Usage } from "@earendil-works/pi-ai";

export const MAX_SINGLE_FILE_HASH_BYTES = 10 * 1024 * 1024;

export interface ProcessExecOptions {
	signal?: AbortSignal;
	timeout?: number;
	cwd?: string;
	maxBuffer?: number;
	env?: NodeJS.ProcessEnv;
	detachControllingTty?: boolean;
	input?: string;
}

export interface ProcessExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
	truncated: boolean;
}

export type ProcessExecutor = (
	command: string,
	args: readonly string[],
	cwd: string,
	options?: ProcessExecOptions,
) => Promise<ProcessExecResult>;

export interface GitCredentialPromptParams {
	readonly host: string;
	readonly protocol: "https" | "http";
	readonly operation: string;
}

export interface GitCredentialInput {
	readonly username: string;
	readonly password: string;
	readonly persistToHelper: boolean;
}

export type GitCredentialProvider = (
	params: GitCredentialPromptParams,
	signal?: AbortSignal,
) => Promise<GitCredentialInput | undefined>;

export type FileFingerprint =
	| { readonly kind: "sha256"; readonly sha256: string }
	| {
			readonly kind: "stat";
			readonly size: number;
			readonly mtimeMs: number;
			readonly ctimeMs: number;
			readonly ino: number;
	  };

export type SeenFileState =
	| { readonly kind: "absent" }
	| {
			readonly kind: "present";
			readonly entryKind: "regular" | "symlink";
			readonly fingerprint: FileFingerprint;
			readonly coverage: "full" | "partial";
			readonly lineCount?: number;
			readonly byteLength: number;
			readonly symlinkTarget?: string;
			readonly isBinary: boolean;
			readonly isBrokenSymlink?: boolean;
	  };

export interface DirectoryTreeSnapshot {
	readonly rootCanonicalKey: string;
	readonly rootIno: number;
	readonly snapshotMode: "full" | "summary_only";
	readonly fileCount: number;
	readonly directoryCount: number;
	readonly symlinkCount: number;
	readonly totalBytes: number;
	readonly usedStatFallback: boolean;
	readonly sampleEntries: readonly string[];
	readonly reparseEntries: readonly string[];
	readonly nestedGitPaths: readonly string[];
	readonly entries: ReadonlyMap<string, string>;
}

export interface WriteFileScopeItem {
	readonly displayPath: string;
	readonly absolutePath: string;
	readonly canonicalKey: string;
	readonly changeKind: "edit" | "create" | "overwrite";
	readonly lineRanges?: readonly { readonly startLine: number; readonly endLine: number }[];
	readonly summary?: string;
	readonly diffPreview?: string;
	readonly totalDiffLines?: number;
	readonly previousLines?: number;
	readonly newLines?: number;
}

export type ApprovalActor =
	| { readonly kind: "main" }
	| { readonly kind: "subagent"; readonly subagentId: string; readonly roleLabel: string };

export type ApprovalOperation =
	| {
			readonly kind: "external_read";
			readonly toolName: "read" | "grep" | "find" | "ls" | "git" | "bash" | "powershell";
			readonly displayPath: string;
			readonly absolutePath: string;
			readonly canonicalKey: string;
			readonly targetKind: "file" | "directory";
			readonly reason?: string;
	  }
	| {
			readonly kind: "write_files";
			readonly source: "declared_plan" | "measured_diff";
			readonly containsProtectedPath: boolean;
			readonly files: readonly WriteFileScopeItem[];
	  }
	| {
			readonly kind: "delete";
			readonly displayPath: string;
			readonly absolutePath: string;
			readonly targetKind: "file" | "symlink" | "directory";
			readonly snapshotMode: "full" | "summary_only";
			readonly targetSummary: string;
			readonly gitRecoverability: "tracked_clean" | "tracked_dirty" | "untracked_or_non_git";
			readonly nestedGitPaths?: readonly string[];
			readonly requestedBySubagent?: {
				readonly subagentId: string;
				readonly roleLabel: string;
				readonly declaredReason: string;
			};
			readonly recentSubagentTouchWarning?: string;
			readonly sampleEntries?: readonly string[];
	  }
	| {
			readonly kind: "delete_system_fallback";
			readonly displayPath: string;
			readonly absolutePath: string;
			readonly targetKind: "file" | "symlink" | "directory";
			readonly platform: NodeJS.Platform;
			readonly firstFailureReason: string;
	  }
	| {
			readonly kind: "git_write";
			readonly gitAction: string;
			readonly repoRoot: string;
			readonly summary: string;
			readonly previewLines: readonly string[];
	  }
	| {
			readonly kind: "shell_delete";
			readonly shell: "bash" | "powershell";
			readonly command: string;
			readonly matchedCommands: readonly string[];
	  }
	| {
			readonly kind: "shell_git_write";
			readonly shell: "bash" | "powershell";
			readonly command: string;
			readonly matchedSubcommands: readonly string[];
	  }
	| {
			readonly kind: "shell_exec";
			readonly shell: "bash" | "powershell";
			readonly command: string;
	  };

export type ApprovalScopeOption = "none" | "subagent_read_all" | "subagent_write_all";

export interface ApprovalRequest {
	readonly requestId: string;
	readonly sessionId: string;
	readonly actor: ApprovalActor;
	readonly operation: ApprovalOperation;
	readonly scopeOption: ApprovalScopeOption;
}

export type ApprovalDecision =
	| { readonly kind: "allow_target" }
	| { readonly kind: "allow_subagent_all" }
	| { readonly kind: "reject" };

export type ApprovalGate = (request: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalDecision>;

export interface QueuedSubagentPrompt {
	readonly id: string;
	readonly text: string;
	readonly images?: readonly ImageContent[];
	readonly queuedAt: number;
}

export interface RejectedOperationInfo {
	readonly toolName:
		| "read"
		| "grep"
		| "find"
		| "ls"
		| "git"
		| "request_write_access"
		| "edit"
		| "write"
		| "request_delete"
		| "bash"
		| "powershell";
	readonly summary: string;
	readonly timestamp: number;
}

export type SubagentOwner = "none" | "main_batch" | "direct_user";

export type SubagentCrashKind = "provider_error" | "tool_exception" | "timeout" | "max_turns" | "internal_error";

export interface MutatedFileRecord {
	readonly path: string;
	readonly op: "edit" | "write";
	readonly timestamp: number;
}

export type SubagentStatus =
	| { readonly kind: "queued"; readonly position: number }
	| { readonly kind: "running" }
	| { readonly kind: "waiting_approval"; readonly request: ApprovalRequest }
	| { readonly kind: "waiting_main_delete"; readonly path: string; readonly reason: string }
	| { readonly kind: "paused_rejected"; readonly rejected: RejectedOperationInfo }
	| { readonly kind: "completed"; readonly finalOutput: string }
	| {
			readonly kind: "failed";
			readonly errorKind: SubagentCrashKind;
			readonly errorMessage: string;
			readonly lastCompletedTurn: number;
			readonly mutatedFiles: readonly MutatedFileRecord[];
	  }
	| { readonly kind: "aborted"; readonly mutatedFiles: readonly MutatedFileRecord[] };

export type WriteGrantKind = "edit" | "create" | "overwrite";

export interface SubagentPermissions {
	readonly allowedExternalReadPaths: Set<string>;
	allowAllExternalRead: boolean;
	readonly allowedWriteFiles: Map<string, WriteGrantKind>;
	allowAllWrites: boolean;
}

export interface CoordinatorTurnGuards {
	rejectedInCurrentMainTurn: boolean;
	mainConsecutiveMissingDeletes: number;
}

export interface SubagentEntry {
	readonly subagentId: string;
	readonly providerSessionId: string;
	readonly roleLabel: string;
	readonly initialTask: string;
	readonly cwd: string;
	readonly agent: Agent;
	readonly permissions: SubagentPermissions;
	readonly seenStates: Map<string, SeenFileState>;
	readonly pendingUserPrompts: QueuedSubagentPrompt[];
	readonly pendingSystemNotices: string[];
	readonly mutatedFiles: MutatedFileRecord[];
	status: SubagentStatus;
	activeOwner: SubagentOwner;
	rejectedInCurrentTurn: boolean;
	preemptRequested: boolean;
	contextWarningInjected: boolean;
	consecutiveMissingDeletes: number;
	activeElapsedMs: number;
	lastTerminalAt?: number;
	turns: number;
}

export type CollabEvent =
	| { readonly type: "subagent_spawned"; readonly sessionId: string; readonly subagentId: string }
	| {
			readonly type: "subagent_status_changed";
			readonly sessionId: string;
			readonly subagentId: string;
			readonly status: SubagentStatus;
	  }
	| {
			readonly type: "subagent_agent_event";
			readonly sessionId: string;
			readonly subagentId: string;
			readonly event: AgentEvent;
	  }
	| {
			readonly type: "subagent_queue_updated";
			readonly sessionId: string;
			readonly subagentId: string;
			readonly queuedPrompts: readonly QueuedSubagentPrompt[];
	  }
	| { readonly type: "approval_pending"; readonly sessionId: string; readonly request: ApprovalRequest }
	| {
			readonly type: "approval_resolved";
			readonly sessionId: string;
			readonly requestId: string;
			readonly decision: ApprovalDecision;
	  }
	| { readonly type: "subagent_discarded"; readonly sessionId: string; readonly subagentId: string };

export interface RuntimeEnvInfo {
	readonly platform: NodeJS.Platform;
	readonly osRelease: string;
	readonly arch: string;
	readonly shellKind: "powershell" | "pwsh" | "bash" | "zsh" | "sh";
	readonly pathSeparator: "\\" | "/";
	readonly syntaxHints: readonly string[];
}

export interface SubagentStreamParams {
	readonly model: Model<Api>;
	readonly messages: readonly Message[];
	readonly tools: readonly AgentTool[];
	readonly thinkingLevel: ThinkingLevel;
	readonly providerSessionId: string;
	readonly signal?: AbortSignal;
}

export interface CollabHost {
	readonly sessionId: string;
	readonly cwd: string;
	readonly runtimeEnv: RuntimeEnvInfo;
	resolvePath(rawPath: string, cwd: string, mode: "read" | "write"): Promise<string>;
	execProcess: ProcessExecutor;
	streamSubagent(params: SubagentStreamParams): Promise<AssistantMessageEventStream>;
	convertToLlm(messages: AgentMessage[]): Message[] | Promise<Message[]>;
	getActiveModel(): { readonly model: Model<Api>; readonly thinkingLevel: ThinkingLevel } | undefined;
	createSubagentReadTool(cwd: string, onFileObserved: (canonicalKey: string, state: SeenFileState) => void): AgentTool;
	createSubagentSearchTools(cwd: string): readonly AgentTool[];
	createSubagentShellTool(cwd: string): AgentTool;
	buildSubagentSystemPrompt(params: {
		readonly roleLabel: string;
		readonly cwd: string;
		readonly allowShell: boolean;
	}): string;
	hasUI(): boolean;
	requestApproval: ApprovalGate;
	requestGitCredentials?: GitCredentialProvider;
	appendUsage(record: {
		readonly kind: "subagent";
		readonly provider: string;
		readonly model: string;
		readonly usage: Usage;
		readonly note: string;
	}): void;
	appendMutationAudit(record: {
		readonly actor: ApprovalActor;
		readonly op: "edit" | "write" | "delete" | "git";
		readonly paths: readonly string[];
		readonly summary: string;
		readonly timestamp: number;
	}): void;
	sendMainNextTurnSync(content: string, details: unknown): void;
}
