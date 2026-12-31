// Built-in collab extension: registers the collab-only 8-action git tool (defaultActive: false), /collab mode toggle, and turn-stop rejection guards.

import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "../../core/extensions/types.ts";
import type { ReadonlySessionManager } from "../../core/session-manager.ts";
import { createMainGitToolDefinition } from "../../core/tools/git.ts";
import { type ApprovalQueueHolder, requestCollabApproval } from "./approval-dialog.ts";
import { requestGitCredentialsDialog } from "./git-credential-dialog.ts";

const COLLAB_MODE_ENTRY_TYPE = "collab-mode-state";

export interface CollabSessionState extends ApprovalQueueHolder {
	collabEnabled: boolean;
	allowDelete: boolean;
	rejectedInCurrentMainTurn: boolean;
}

const sessionStates = new WeakMap<ReadonlySessionManager, CollabSessionState>();

function getOrCreateCollabState(sessionManager: ReadonlySessionManager): CollabSessionState {
	let state = sessionStates.get(sessionManager);
	if (!state) {
		state = {
			collabEnabled: false,
			allowDelete: false,
			rejectedInCurrentMainTurn: false,
			approvalQueueTail: Promise.resolve(),
		};
		sessionStates.set(sessionManager, state);
	}
	return state;
}

/** Read the current WeakMap-backed collaboration state for a session manager (used by tests and diagnostics). */
export function getCollabSessionState(sessionManager: ReadonlySessionManager): CollabSessionState | undefined {
	return sessionStates.get(sessionManager);
}

/** Return true iff collaboration mode is active for the given session manager. */
export function isCollabActive(sessionManager: ReadonlySessionManager): boolean {
	return sessionStates.get(sessionManager)?.collabEnabled === true;
}

function readPersistedCollabEnabled(sessionManager: ReadonlySessionManager): boolean | undefined {
	const branch = sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type === "custom" && entry.customType === COLLAB_MODE_ENTRY_TYPE) {
			const data = entry.data;
			// Validate persisted session JSON at file trust boundary.
			if (typeof data === "object" && data !== null && "collabEnabled" in data) {
				const value = (data as { collabEnabled?: unknown }).collabEnabled;
				if (typeof value === "boolean") {
					return value;
				}
			}
		}
	}
	return undefined;
}

function syncCollabActiveTools(pi: ExtensionAPI, collabEnabled: boolean): void {
	const active = pi.getActiveTools();
	if (collabEnabled) {
		if (!active.includes("git")) {
			pi.setActiveTools([...active, "git"]);
		}
	} else if (active.includes("git")) {
		pi.setActiveTools(active.filter((name) => name !== "git"));
	}
}

function restoreCollabState(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	cliCollabFlag: boolean,
	cliAllowDeleteFlag: boolean,
): void {
	const state = getOrCreateCollabState(ctx.sessionManager);
	const persisted = readPersistedCollabEnabled(ctx.sessionManager);
	if (cliCollabFlag) {
		state.collabEnabled = ctx.hasUI;
	} else if (persisted !== undefined) {
		state.collabEnabled = persisted;
	} else {
		state.collabEnabled = false;
	}
	state.allowDelete = cliAllowDeleteFlag;
	state.rejectedInCurrentMainTurn = false;
	syncCollabActiveTools(pi, state.collabEnabled);
}

/** Create the built-in collab extension factory. */
export const collabExtension: ExtensionFactory = (pi: ExtensionAPI) => {
	pi.registerFlag("collab", {
		type: "boolean",
		default: false,
		description: "Start session with collaboration approval mode enabled",
	});
	pi.registerFlag("allow-delete", {
		type: "boolean",
		default: false,
		description: "Allow delete tool in non-interactive single-agent mode",
	});

	pi.registerTool(
		createMainGitToolDefinition(process.cwd(), {
			isCollabActive: (ctx) => (ctx ? getOrCreateCollabState(ctx.sessionManager).collabEnabled : false),
			requestApproval: (ctx) => {
				if (!ctx) return undefined;
				const state = getOrCreateCollabState(ctx.sessionManager);
				return (request, signal) => requestCollabApproval(ctx, state, request, signal);
			},
			requestGitCredentials: (ctx) => {
				if (!ctx) return undefined;
				return (params, signal) => requestGitCredentialsDialog(ctx, params, signal);
			},
			onMainWriteRejected: (ctx) => {
				if (!ctx) return;
				getOrCreateCollabState(ctx.sessionManager).rejectedInCurrentMainTurn = true;
			},
		}),
	);

	pi.registerCommand("collab", {
		description: "Toggle or inspect collaboration mode (/collab [on|off|status])",
		async handler(args, ctx) {
			const state = getOrCreateCollabState(ctx.sessionManager);
			const subcommand = args.trim().toLowerCase();

			if (subcommand === "status") {
				ctx.ui.notify(`Collaboration mode is ${state.collabEnabled ? "ON" : "OFF"}.`, "info");
				return;
			}

			if (subcommand === "off") {
				state.collabEnabled = false;
				state.rejectedInCurrentMainTurn = false;
				syncCollabActiveTools(pi, false);
				pi.appendEntry(COLLAB_MODE_ENTRY_TYPE, { collabEnabled: false });
				ctx.ui.notify("Collaboration mode disabled (collab git tool deactivated).", "info");
				return;
			}

			if (subcommand === "" || subcommand === "on") {
				if (!ctx.hasUI) {
					ctx.ui.notify("Collaboration mode requires an interactive UI (TUI or RPC).", "error");
					return;
				}
				state.collabEnabled = true;
				syncCollabActiveTools(pi, true);
				pi.appendEntry(COLLAB_MODE_ENTRY_TYPE, { collabEnabled: true });
				ctx.ui.notify(
					"Collaboration mode enabled (8-action collab git tool active, all actions require confirmation).",
					"info",
				);
				return;
			}

			ctx.ui.notify("Usage: /collab [on|off|status]", "warning");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		restoreCollabState(pi, ctx, pi.getFlag("collab") === true, pi.getFlag("allow-delete") === true);
	});

	pi.on("session_tree", (_event, ctx) => {
		restoreCollabState(pi, ctx, false, pi.getFlag("allow-delete") === true);
	});

	pi.on("agent_start", (_event, ctx) => {
		getOrCreateCollabState(ctx.sessionManager).rejectedInCurrentMainTurn = false;
	});

	pi.on("turn_start", (_event, ctx) => {
		getOrCreateCollabState(ctx.sessionManager).rejectedInCurrentMainTurn = false;
	});

	pi.on("tool_call", (_event, ctx) => {
		const state = getOrCreateCollabState(ctx.sessionManager);
		if (state.rejectedInCurrentMainTurn) {
			return {
				block: true,
				terminate: true,
				reason: "Skipped because an earlier action in this turn was rejected by the user.",
			};
		}
		return undefined;
	});

	pi.on("turn_end", (_event, ctx) => {
		const state = getOrCreateCollabState(ctx.sessionManager);
		if (state.rejectedInCurrentMainTurn) {
			state.rejectedInCurrentMainTurn = false;
			return { stop: true };
		}
		return undefined;
	});
};

export default collabExtension;
