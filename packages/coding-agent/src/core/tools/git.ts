// Main-agent (37-action) and subagent (9-action read-only) Git tool definitions with redacted TUI rendering.

import {
	executeGitAction,
	type GitActionResult,
	type GitAuthErrorKind,
	type GitConflictEntry,
	type GitExecutionContext,
	type GitMainAction,
	type GitReadonlyToolInput,
	type GitToolInput,
	type GitWorkspaceMutationInfo,
	type GitWriteAction,
	gitMainToolSchema,
	gitReadonlyToolSchema,
	redactGitCredentials,
} from "@earendil-works/pi-collab";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { type TSchema, Type } from "typebox";
import { keyHint } from "../../modes/interactive/components/keybinding-hints.ts";
import { VisualLinePreview } from "../../modes/interactive/components/visual-truncate.ts";
import { theme } from "../../modes/interactive/theme/theme.ts";
import { execCommand } from "../exec.ts";
import type { ExtensionToolContext, ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import { resolveToCwd } from "./path-utils.ts";
import { getTextOutput, startToolTimer, toolTimerText } from "./render-utils.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

const GIT_PREVIEW_LINES = 8;

const mainGitTypeBoxSchema = Type.Unsafe<GitToolInput>(gitMainToolSchema);
const readonlyGitTypeBoxSchema = Type.Unsafe<GitReadonlyToolInput>(gitReadonlyToolSchema);

export interface GitToolDetails {
	readonly action: GitMainAction;
	readonly repoRoot?: string;
	readonly rejectedByUser?: boolean;
	readonly authErrorKind?: GitAuthErrorKind;
	readonly conflicts?: readonly GitConflictEntry[];
	readonly truncation?: TruncationResult;
}

export interface GitToolOptions {
	readonly isCollabActive?: (ctx: ExtensionToolContext | undefined) => boolean;
	readonly requestApproval?: (
		ctx: ExtensionToolContext | undefined,
	) => GitExecutionContext["requestApproval"] | undefined;
	readonly requestGitCredentials?: (
		ctx: ExtensionToolContext | undefined,
	) => GitExecutionContext["requestGitCredentials"] | undefined;
	readonly onMainWriteRejected?: (
		ctx: ExtensionToolContext | undefined,
		action: GitWriteAction,
		summary: string,
	) => void;
	readonly onWorkspaceMutated?: (
		ctx: ExtensionToolContext | undefined,
		info: GitWorkspaceMutationInfo,
	) => Promise<void> | void;
	readonly actor?: GitExecutionContext["actor"];
	readonly canSubagentExternalRead?: (canonicalKey: string) => boolean;
	readonly grantSubagentExternalRead?: (canonicalKey: string, allowAll: boolean) => void;
	readonly baseEnv?: NodeJS.ProcessEnv;
}

function summarizeGitCallArgs(args: Partial<GitToolInput> | undefined): string {
	if (!args || !args.action) return "...";
	const parts: string[] = [args.action];
	if (args.remote) parts.push(args.remote);
	if (args.branch) parts.push(args.branch);
	if (args.name) parts.push(args.name);
	if (args.ref) parts.push(args.ref);
	if (args.onto) parts.push(args.onto);
	if (args.url) parts.push(redactGitCredentials(args.url, "full"));
	if (args.targetDir) parts.push(args.targetDir);
	if (args.file) parts.push(args.file);
	if (args.files && args.files.length > 0) {
		const listed = args.files.slice(0, 3).join(", ");
		parts.push(args.files.length > 3 ? `${listed} (+${args.files.length - 3})` : listed);
	}
	if (args.repoPath) parts.push(`@${args.repoPath}`);
	return redactGitCredentials(parts.join(" "), "full");
}

function rebuildGitResultComponent(
	component: Container,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: GitToolDetails;
	},
	options: ToolRenderResultOptions,
	showImages: boolean,
	timerText: string | undefined,
): void {
	component.clear();

	const rawOutput = getTextOutput(result, showImages).trim();
	const output = redactGitCredentials(rawOutput, "url_only");
	const truncation = result.details?.truncation;

	if (output) {
		const styledOutput = output
			.split("\n")
			.map((line) => theme.fg("toolOutput", line))
			.join("\n");

		if (options.expanded) {
			component.addChild(new Text(`\n${styledOutput}`, 0, 0));
		} else {
			component.addChild(new Spacer(1));
			component.addChild(
				new VisualLinePreview({
					text: styledOutput,
					maxVisualLines: GIT_PREVIEW_LINES,
					keep: "start",
					formatHint: (hidden) =>
						theme.fg("muted", `... (${hidden} more lines,`) +
						` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
				}),
			);
		}
	}

	if (truncation?.truncated) {
		const warning =
			truncation.truncatedBy === "lines"
				? `Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines`
				: `Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)`;
		component.addChild(new Text(`\n${theme.fg("warning", `[${warning}]`)}`, 0, 0));
	}

	if (timerText) {
		component.addChild(new Text(`\n${theme.fg("muted", timerText)}`, 0, 0));
	}
}

function createGitRenderers<TParams extends TSchema>(): Pick<
	ToolDefinition<TParams, GitToolDetails>,
	"renderCall" | "renderResult"
> {
	return {
		renderCall(args, _theme, context) {
			startToolTimer(context);
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const summary = summarizeGitCallArgs(args as Partial<GitToolInput> | undefined);
			text.setText(theme.fg("toolTitle", theme.bold(`git ${summary}`)));
			return text;
		},
		renderResult(result, options, _theme, context) {
			const timerText = toolTimerText(context, options.isPartial);
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			rebuildGitResultComponent(component, result, options, context.showImages, timerText);
			component.invalidate();
			return component;
		},
	};
}

function formatTruncatedGitResult(actionResult: GitActionResult): {
	readonly text: string;
	readonly details: GitToolDetails;
} {
	const truncation = truncateHead(actionResult.text, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: DEFAULT_MAX_BYTES,
	});
	let text = truncation.content;
	if (truncation.truncated) {
		const notice =
			truncation.truncatedBy === "lines"
				? `Showing first ${truncation.outputLines} of ${truncation.totalLines} lines (${DEFAULT_MAX_LINES} line limit)`
				: `Showing first ${truncation.outputLines} lines (${formatSize(DEFAULT_MAX_BYTES)} byte limit)`;
		text = `${text}\n\n[Truncated: ${notice}]`;
	}
	return {
		text,
		details: {
			action: actionResult.action,
			repoRoot: actionResult.repoRoot,
			rejectedByUser: actionResult.rejectedByUser,
			authErrorKind: actionResult.authErrorKind,
			conflicts: actionResult.conflicts,
			truncation: truncation.truncated ? truncation : undefined,
		},
	};
}

async function runGitTool(
	cwd: string,
	params: GitToolInput,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext | undefined,
	options: GitToolOptions | undefined,
	actor: GitExecutionContext["actor"],
): Promise<{ content: Array<{ type: "text"; text: string }>; details: GitToolDetails }> {
	const effectiveCwd = ctx?.cwd ?? cwd;
	const sessionId = ctx?.sessionManager.getSessionId() ?? "standalone";
	const execCtx: GitExecutionContext = {
		sessionId,
		cwd: effectiveCwd,
		actor,
		isCollabActive: options?.isCollabActive?.(ctx) ?? false,
		hasUI: ctx?.hasUI ?? false,
		execProcess: (command, args, execCwd, execOptions) => execCommand(command, [...args], execCwd, execOptions),
		resolvePath: async (rawPath, baseDir) => resolveToCwd(rawPath, baseDir),
		requestApproval: options?.requestApproval?.(ctx),
		requestGitCredentials: options?.requestGitCredentials?.(ctx),
		onMainWriteRejected: options?.onMainWriteRejected
			? (action, summary) => options.onMainWriteRejected?.(ctx, action, summary)
			: undefined,
		onWorkspaceMutated: options?.onWorkspaceMutated ? (info) => options.onWorkspaceMutated?.(ctx, info) : undefined,
		canSubagentExternalRead: options?.canSubagentExternalRead,
		grantSubagentExternalRead: options?.grantSubagentExternalRead,
		baseEnv: options?.baseEnv,
		signal,
	};

	const result = await executeGitAction(params, execCtx);
	const formatted = formatTruncatedGitResult(result);
	if (!result.ok) {
		throw new Error(formatted.text);
	}
	return {
		content: [{ type: "text", text: formatted.text }],
		details: formatted.details,
	};
}

/** Create the main-agent 37-action Git tool definition (defaultActive: true, sequential execution). */
export function createMainGitToolDefinition(
	cwd: string,
	options?: GitToolOptions,
): ToolDefinition<typeof mainGitTypeBoxSchema, GitToolDetails> {
	return {
		name: "git",
		label: "git",
		description:
			"Execute safe, atomic Git operations (9 read-only queries + 28 write operations including init, clone, remotes, fetch, pull, push, branches, tags, explicit-file stage_and_commit, merge/rebase/cherry-pick/revert with structured conflicts, mark_resolved, and restore). Destructive whole-repo operations (reset --hard, clean -fd, add -A/., push --force, tag -f) are forbidden.",
		promptSnippet:
			"Run safe atomic Git read and write operations (status, diff, log, commit, branch, merge, conflicts, push, etc.)",
		parameters: mainGitTypeBoxSchema,
		defaultActive: true,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return await runGitTool(cwd, params, signal, ctx, options, options?.actor ?? { kind: "main" });
		},
		...createGitRenderers<typeof mainGitTypeBoxSchema>(),
	};
}

/** Create the wrapped main-agent Git AgentTool. */
export function createMainGitTool(
	cwd: string,
	options?: GitToolOptions,
): TypeBoxAgentTool<typeof mainGitTypeBoxSchema> {
	return wrapToolDefinition(createMainGitToolDefinition(cwd, options));
}

/** Create the subagent 9-action read-only Git tool definition (write actions are physically absent from schema). */
export function createSubagentGitToolDefinition(
	cwd: string,
	options?: GitToolOptions,
): ToolDefinition<typeof readonlyGitTypeBoxSchema, GitToolDetails> {
	const actor = options?.actor ?? { kind: "subagent" as const, subagentId: "subagent", roleLabel: "subagent" };
	return {
		name: "git",
		label: "git (read-only)",
		description:
			"Execute read-only Git operations (status, diff, log, show, branch_list, tag_list, remote_list, blame, conflicts). Write operations are not available.",
		promptSnippet: "Run read-only Git queries (status, diff, log, show, branches, tags, remotes, blame, conflicts)",
		parameters: readonlyGitTypeBoxSchema,
		defaultActive: true,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return await runGitTool(cwd, params, signal, ctx, options, actor);
		},
		...createGitRenderers<typeof readonlyGitTypeBoxSchema>(),
	};
}

/** Create the wrapped subagent read-only Git AgentTool. */
export function createSubagentGitTool(
	cwd: string,
	options?: GitToolOptions,
): TypeBoxAgentTool<typeof readonlyGitTypeBoxSchema> {
	return wrapToolDefinition(createSubagentGitToolDefinition(cwd, options));
}
