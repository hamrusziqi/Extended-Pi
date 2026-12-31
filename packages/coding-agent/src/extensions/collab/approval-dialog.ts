// Session-serialized approval dialog with TUI confirmation component and fail-closed RPC select fallback.

import type { ApprovalDecision, ApprovalRequest } from "@earendil-works/pi-collab";
import { type Component, getKeybindings, truncateToWidth } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "../../core/extensions/types.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";

interface ApprovalOption {
	readonly label: string;
	readonly decision: ApprovalDecision;
}

function getApprovalOptions(request: ApprovalRequest): readonly ApprovalOption[] {
	switch (request.scopeOption) {
		case "subagent_read_all":
			return [
				{ label: "1. Yes (allow this external path)", decision: { kind: "allow_target" } },
				{
					label: "2. Allow this subagent read access to all external paths",
					decision: { kind: "allow_subagent_all" },
				},
				{ label: "3. No (stop and wait)", decision: { kind: "reject" } },
			];
		case "subagent_write_all":
			return [
				{ label: "1. Yes (allow listed file(s))", decision: { kind: "allow_target" } },
				{ label: "2. Allow this subagent to edit/create files in cwd", decision: { kind: "allow_subagent_all" } },
				{ label: "3. No (stop and wait)", decision: { kind: "reject" } },
			];
		case "none":
			return [
				{ label: "1. Yes", decision: { kind: "allow_target" } },
				{ label: "2. No", decision: { kind: "reject" } },
			];
	}
}

function describeApprovalRequest(request: ApprovalRequest): {
	readonly title: string;
	readonly detailLines: readonly string[];
} {
	const actorLabel =
		request.actor.kind === "main"
			? "Main Agent"
			: `Subagent ${request.actor.roleLabel} (${request.actor.subagentId})`;

	switch (request.operation.kind) {
		case "git_write":
			return {
				title: `[${actorLabel}] Confirm git ${request.operation.gitAction}`,
				detailLines: [
					`Repository: ${request.operation.repoRoot}`,
					`Action: ${request.operation.summary}`,
					...request.operation.previewLines.slice(0, 12),
				],
			};
		case "external_read":
			return {
				title: `[${actorLabel}] External read access (${request.operation.toolName})`,
				detailLines: [
					`Path: ${request.operation.displayPath}`,
					`Resolved: ${request.operation.absolutePath}`,
					...(request.operation.reason ? [`Reason: ${request.operation.reason}`] : []),
				],
			};
		case "write_files":
			return {
				title: `[${actorLabel}] Confirm file modifications (${request.operation.files.length} file(s))`,
				detailLines: request.operation.files.slice(0, 10).map((item) => `${item.changeKind}: ${item.displayPath}`),
			};
		case "delete":
			return {
				title: `[${actorLabel}] Confirm delete (${request.operation.targetKind})`,
				detailLines: [`Path: ${request.operation.displayPath}`, `Summary: ${request.operation.targetSummary}`],
			};
		case "delete_system_fallback":
			return {
				title: `[${actorLabel}] Confirm system fallback delete (${request.operation.platform})`,
				detailLines: [
					`Path: ${request.operation.displayPath}`,
					`First error: ${request.operation.firstFailureReason}`,
				],
			};
		case "shell_delete":
			return {
				title: `[${actorLabel}] Confirm shell delete (${request.operation.shell})`,
				detailLines: [`Command: ${request.operation.command}`],
			};
		case "shell_git_write":
			return {
				title: `[${actorLabel}] Confirm shell git write (${request.operation.shell})`,
				detailLines: [`Command: ${request.operation.command}`],
			};
		case "shell_exec":
			return {
				title: `[${actorLabel}] Confirm shell command (${request.operation.shell})`,
				detailLines: [`Command: ${request.operation.command}`],
			};
	}
}

class CollabApprovalComponent implements Component {
	private selectedIndex = 0;
	private readonly options: readonly ApprovalOption[];
	private readonly title: string;
	private readonly detailLines: readonly string[];
	private readonly theme: Theme;
	private readonly done: (decision: ApprovalDecision) => void;
	private readonly requestRender: () => void;
	private readonly signal?: AbortSignal;
	private settled = false;

	constructor(
		request: ApprovalRequest,
		theme: Theme,
		requestRender: () => void,
		done: (decision: ApprovalDecision) => void,
		signal?: AbortSignal,
	) {
		this.options = getApprovalOptions(request);
		const described = describeApprovalRequest(request);
		this.title = described.title;
		this.detailLines = described.detailLines;
		this.theme = theme;
		this.requestRender = requestRender;
		this.done = done;
		this.signal = signal;

		if (signal) {
			if (signal.aborted) {
				this.finish({ kind: "reject" });
			} else {
				signal.addEventListener("abort", this.onAbort, { once: true });
			}
		}
	}

	private readonly onAbort = (): void => {
		this.finish({ kind: "reject" });
	};

	dispose(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
	}

	private finish(decision: ApprovalDecision): void {
		if (this.settled) return;
		this.settled = true;
		this.dispose();
		this.done(decision);
	}

	handleInput(data: string): void {
		if (this.settled) return;
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up")) {
			this.selectedIndex = (this.selectedIndex - 1 + this.options.length) % this.options.length;
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			this.selectedIndex = (this.selectedIndex + 1) % this.options.length;
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			const selected = this.options[this.selectedIndex];
			this.finish(selected ? selected.decision : { kind: "reject" });
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			this.finish({ kind: "reject" });
			return;
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const maxWidth = Math.max(20, width);
		const lines: string[] = [];
		lines.push(truncateToWidth(this.theme.fg("warning", this.theme.bold(this.title)), maxWidth));
		for (const detail of this.detailLines) {
			lines.push(truncateToWidth(this.theme.fg("muted", `  ${detail}`), maxWidth));
		}
		lines.push("");
		for (let index = 0; index < this.options.length; index++) {
			const option = this.options[index]!;
			const isSelected = index === this.selectedIndex;
			const prefix = isSelected ? "> " : "  ";
			const styled = isSelected
				? this.theme.fg("accent", this.theme.bold(`${prefix}${option.label}`))
				: this.theme.fg("text", `${prefix}${option.label}`);
			lines.push(truncateToWidth(styled, maxWidth));
		}
		return lines;
	}
}

export interface ApprovalQueueHolder {
	approvalQueueTail: Promise<void>;
}

/** Serialize approval requests per session and render TUI confirmation or fail-closed RPC select fallback. */
export async function requestCollabApproval(
	ctx: ExtensionContext | undefined,
	holder: ApprovalQueueHolder,
	request: ApprovalRequest,
	signal?: AbortSignal,
): Promise<ApprovalDecision> {
	if (!ctx || !ctx.hasUI) {
		return { kind: "reject" };
	}

	const previous = holder.approvalQueueTail;
	let releaseQueue!: () => void;
	holder.approvalQueueTail = previous.then(
		() =>
			new Promise<void>((resolveRelease) => {
				releaseQueue = resolveRelease;
			}),
	);

	await previous;
	try {
		if (signal?.aborted) {
			return { kind: "reject" };
		}
		return await presentApprovalDialog(ctx, request, signal);
	} finally {
		releaseQueue();
	}
}

async function presentApprovalDialog(
	ctx: ExtensionContext,
	request: ApprovalRequest,
	signal?: AbortSignal,
): Promise<ApprovalDecision> {
	const described = describeApprovalRequest(request);
	const options = getApprovalOptions(request);

	if (ctx.mode === "tui") {
		const decision = await ctx.ui.custom<ApprovalDecision | undefined>(
			(tui, theme, _kb, done) =>
				new CollabApprovalComponent(
					request,
					theme,
					() => tui.requestRender(),
					(choice) => done(choice),
					signal,
				),
			{
				overlay: false,
				blocked: { kind: "permission", message: described.title },
			},
		);
		if (decision !== undefined) {
			return decision;
		}
	}

	// RPC mode or fallback when custom() is unavailable: use ctx.ui.select and fail-closed on undefined.
	const titleBlock = [described.title, ...described.detailLines].join("\n");
	const selectedLabel = await ctx.ui.select(
		titleBlock,
		options.map((option) => option.label),
		{ signal, blockedKind: "permission" },
	);
	if (selectedLabel === undefined) {
		return { kind: "reject" };
	}
	const matched = options.find((option) => option.label === selectedLabel);
	return matched ? matched.decision : { kind: "reject" };
}
