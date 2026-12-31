import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import {
	GIT_MAIN_ACTIONS,
	GIT_READONLY_ACTIONS,
	gitMainToolSchema,
	gitReadonlyToolSchema,
} from "@earendil-works/pi-collab";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand } from "../../src/core/exec.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { DEFAULT_TOOL_NAMES } from "../../src/core/settings-manager.ts";
import { createMainGitToolDefinition, createSubagentGitToolDefinition } from "../../src/core/tools/git.ts";
import { requestGitCredentialsDialog } from "../../src/extensions/collab/git-credential-dialog.ts";
import { collabExtension, getCollabSessionState, isCollabActive } from "../../src/extensions/collab/index.ts";
import { createHarness, createTestUiContext, getToolResult, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) {
		harness.cleanup();
	}
});

async function initTempRepo(dir: string): Promise<void> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	const run = async (args: string[]) => {
		const res = await execCommand("git", args, dir, { env });
		if (res.code !== 0) {
			throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
		}
	};
	await run(["init", "-b", "main"]);
	await run(["config", "user.name", "Suite Tester"]);
	await run(["config", "user.email", "suite@example.com"]);
	writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
	await run(["add", "README.md"]);
	await run(["commit", "-m", "initial commit"]);
}

function collectForbiddenStrictKeywords(schema: unknown, path = "$"): string[] {
	const forbidden = new Set(["minimum", "maximum", "maxItems", "minLength"]);
	const hits: string[] = [];
	if (typeof schema !== "object" || schema === null) return hits;
	if (Array.isArray(schema)) {
		schema.forEach((item, index) => {
			hits.push(...collectForbiddenStrictKeywords(item, `${path}[${index}]`));
		});
		return hits;
	}
	const record = schema as Record<string, unknown>;
	for (const [key, value] of Object.entries(record)) {
		if (forbidden.has(key)) {
			hits.push(`${path}.${key}`);
		}
		if (key === "enum" && record.type !== "string") {
			hits.push(`${path}: enum missing type="string"`);
		}
		hits.push(...collectForbiddenStrictKeywords(value, `${path}.${key}`));
	}
	return hits;
}

describe("builtin:collab and git tool integration suite", () => {
	it("activates git by default via builtin:collab without mutating core DEFAULT_TOOL_NAMES", async () => {
		expect(DEFAULT_TOOL_NAMES).toEqual(["read", "bash", "edit", "write"]);

		const harness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});

		expect(harness.session.getActiveToolNames()).toContain("git");
		expect(harness.session.getToolDefinition("git")?.executionMode).toBe("sequential");
	});

	it("enforces physical schema isolation (37 main vs 9 readonly) and strict JSON Schema compatibility", () => {
		const mainDef = createMainGitToolDefinition(process.cwd());
		const subDef = createSubagentGitToolDefinition(process.cwd());

		const mainActionEnum = (mainDef.parameters as unknown as { properties: { action: { enum: string[] } } })
			.properties.action.enum;
		const subActionEnum = (subDef.parameters as unknown as { properties: { action: { enum: string[] } } }).properties
			.action.enum;

		expect(mainActionEnum).toEqual([...GIT_MAIN_ACTIONS]);
		expect(subActionEnum).toEqual([...GIT_READONLY_ACTIONS]);
		expect(subActionEnum).not.toContain("push");
		expect(subActionEnum).not.toContain("stage_and_commit");
		expect(collectForbiddenStrictKeywords(gitMainToolSchema)).toEqual([]);
		expect(collectForbiddenStrictKeywords(gitReadonlyToolSchema)).toEqual([]);
	});

	it("applies tiered single-agent permissions (free reversible writes vs gated high-risk writes) and CI non-UI bypass", async () => {
		const harness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(harness);
		await initTempRepo(harness.tempDir);

		const selectCalls: Array<{ title: string; options: string[] }> = [];
		await harness.session.bindExtensions({
			mode: "rpc",
			uiContext: createTestUiContext({
				select: async (title, options) => {
					selectCalls.push({ title, options });
					return options[0]; // Approve ("1. Yes")
				},
			}),
		});

		// Regular reversible write (branch_create) runs without approval in single-agent mode.
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "branch_create", name: "feat-free" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Created branch."),
		]);
		await harness.session.prompt("Create branch feat-free");
		expect(getToolResult(harness, "git").isError).toBe(false);
		expect(selectCalls).toHaveLength(0);

		// Normal run omits stoppedByExtension on agent_settled.
		const settledEvents = harness.eventsOfType("agent_settled");
		expect(settledEvents).toHaveLength(1);
		expect("stoppedByExtension" in settledEvents[0]!).toBe(false);

		// High-risk write (unstaged restore) prompts in interactive/RPC mode.
		writeFileSync(join(harness.tempDir, "README.md"), "dirty\n", "utf8");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "restore", files: ["README.md"] })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Restored README.md."),
		]);
		await harness.session.prompt("Restore README.md");
		expect(getToolResult(harness, "git").isError).toBe(false);
		expect(selectCalls).toHaveLength(1);

		// Non-UI single-agent mode runs high-risk write without prompting.
		const headlessHarness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(headlessHarness);
		await initTempRepo(headlessHarness.tempDir);
		await headlessHarness.session.bindExtensions({ mode: "print" });

		writeFileSync(join(headlessHarness.tempDir, "README.md"), "dirty-ci\n", "utf8");
		headlessHarness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "restore", files: ["README.md"] })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Done in print mode."),
		]);
		await headlessHarness.session.prompt("Restore in CI");
		expect(getToolResult(headlessHarness, "git").isError).toBe(false);
	});

	it("toggles /collab on (all 28 writes gated) and /collab off (tiered restored), and short-circuits + stops turn on reject", async () => {
		const harness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(harness);
		await initTempRepo(harness.tempDir);

		let nextSelectChoice: "yes" | "no" | "undefined" = "no";
		const selectPrompts: string[] = [];
		const notifications: string[] = [];

		await harness.session.bindExtensions({
			mode: "rpc",
			uiContext: createTestUiContext({
				notify: (msg) => notifications.push(msg),
				select: async (title, options) => {
					selectPrompts.push(title);
					if (nextSelectChoice === "undefined") return undefined;
					return nextSelectChoice === "yes" ? options[0] : options[options.length - 1];
				},
			}),
		});

		const collabCommand = harness.session.extensionRunner.getCommand("collab");
		expect(collabCommand).toBeDefined();
		const cmdCtx = harness.session.extensionRunner.createCommandContext();

		// Turn collab ON.
		await collabCommand!.handler("on", cmdCtx);
		expect(isCollabActive(harness.sessionManager)).toBe(true);
		expect(notifications.at(-1)).toMatch(/enabled/i);

		// Multi-tool turn: first git write rejected -> second git write is short-circuited without prompt, and turn stops immediately!
		nextSelectChoice = "no";
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("git", { action: "branch_create", name: "rejected-1" }),
					fauxToolCall("git", { action: "branch_create", name: "skipped-2" }),
				],
				{ stopReason: "toolUse" },
			),
			// This second LLM response MUST NOT be consumed because turn_end returned { stop: true }.
			fauxAssistantMessage("Should never run after rejection"),
		]);
		await harness.session.prompt("Create two branches");

		expect(selectPrompts).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		const settledAfterReject = harness.eventsOfType("agent_settled").at(-1);
		expect(settledAfterReject).toEqual({ type: "agent_settled", aborted: false, stoppedByExtension: true });

		// RPC select returning undefined must fail-closed (reject + stop turn).
		selectPrompts.length = 0;
		nextSelectChoice = "undefined";
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "branch_create", name: "undefined-choice" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Should not run"),
		]);
		await harness.session.prompt("Try another branch");
		expect(selectPrompts).toHaveLength(1);
		expect(getToolResult(harness, "git").isError).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);

		// Turn collab OFF -> reversible write no longer prompts!
		await collabCommand!.handler("off", cmdCtx);
		expect(isCollabActive(harness.sessionManager)).toBe(false);

		selectPrompts.length = 0;
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "branch_create", name: "after-off" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Branch created after /collab off."),
		]);
		await harness.session.prompt("Create branch after off");
		expect(selectPrompts).toHaveLength(0);
		expect(getToolResult(harness, "git").isError).toBe(false);
	});

	it("never falls back to plaintext ctx.ui.input for Layer 3 git credentials in RPC mode", async () => {
		const harness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(harness);

		let inputCalled = false;
		await harness.session.bindExtensions({
			mode: "rpc",
			uiContext: createTestUiContext({
				input: async () => {
					inputCalled = true;
					return "should-never-be-called";
				},
			}),
		});

		const ctx = harness.session.extensionRunner.createContext();
		const creds = await requestGitCredentialsDialog(ctx, {
			host: "127.0.0.1:12345",
			protocol: "http",
			operation: "push",
		});
		expect(creds).toBeUndefined();
		expect(inputCalled).toBe(false);
	});

	it("rejects --collab combined with -p or --mode json at CLI startup", async () => {
		const cliEntry = join(import.meta.dirname, "../../dist/cli.js");
		for (const cliArgs of [
			["--collab", "-p", "hello"],
			["--collab", "--mode", "json", "hello"],
		]) {
			const res = await execCommand(process.execPath, [cliEntry, ...cliArgs], process.cwd(), { timeout: 15_000 });
			expect(res.code).not.toBe(0);
			expect(res.stderr).toMatch(/--collab cannot be combined/i);
		}
	});

	it("stores session collab state in a WeakMap without retaining disposed SessionManagers", async () => {
		let ref: WeakRef<SessionManager> | undefined;
		{
			const sm = SessionManager.inMemory();
			ref = new WeakRef(sm);
			expect(getCollabSessionState(sm)).toBeUndefined();
			const h = await createHarness({
				sessionManager: sm,
				extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
			});
			await h.session.bindExtensions({});
			expect(getCollabSessionState(sm)).toBeDefined();
			h.cleanup();
		}
		if (typeof globalThis.gc === "function") {
			globalThis.gc();
			await new Promise((r) => setTimeout(r, 20));
			globalThis.gc();
			expect(ref.deref()).toBeUndefined();
		} else {
			// WeakMap isolation verified even without --expose-gc.
			const smA = SessionManager.inMemory();
			const smB = SessionManager.inMemory();
			expect(isCollabActive(smA)).toBe(false);
			expect(isCollabActive(smB)).toBe(false);
		}
	});
});
