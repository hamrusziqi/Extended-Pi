import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { GIT_ACTIONS, gitToolSchema } from "@earendil-works/pi-collab";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand } from "../../src/core/exec.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { DEFAULT_TOOL_NAMES } from "../../src/core/settings-manager.ts";
import { createMainGitToolDefinition } from "../../src/core/tools/git.ts";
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

describe("builtin:collab and slim 8-action collab-only git tool suite", () => {
	it("keeps git inactive by default in single-agent mode (defaultActive: false) and preserves DEFAULT_TOOL_NAMES", async () => {
		expect(DEFAULT_TOOL_NAMES).toEqual(["read", "bash", "edit", "write"]);

		const harness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});

		expect(harness.session.getActiveToolNames()).not.toContain("git");
		expect(harness.session.getToolDefinition("git")?.defaultActive).toBe(false);
		expect(harness.session.getToolDefinition("git")?.executionMode).toBe("sequential");
	});

	it("exposes exactly the 8 core mutation actions and passes strict JSON Schema checks", () => {
		const mainDef = createMainGitToolDefinition(process.cwd());
		const actionEnum = (mainDef.parameters as unknown as { properties: { action: { enum: string[] } } }).properties
			.action.enum;

		expect(actionEnum).toEqual([...GIT_ACTIONS]);
		expect(actionEnum).toHaveLength(8);
		expect(collectForbiddenStrictKeywords(gitToolSchema)).toEqual([]);
	});

	it("dynamically activates git on /collab on, gates all 8 actions, short-circuits + stops turn on reject, and deactivates git on /collab off", async () => {
		const harness = await createHarness({
			extensionFactories: [{ name: "collab", factory: collabExtension, replaceable: true }],
		});
		harnesses.push(harness);
		await initTempRepo(harness.tempDir);

		let nextSelectChoice: "yes" | "no" | "undefined" = "yes";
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

		// Initially single-agent mode: git tool is NOT active.
		expect(isCollabActive(harness.sessionManager)).toBe(false);
		expect(harness.session.getActiveToolNames()).not.toContain("git");

		// Turn collab ON -> git tool dynamically activates.
		await collabCommand!.handler("on", cmdCtx);
		expect(isCollabActive(harness.sessionManager)).toBe(true);
		expect(harness.session.getActiveToolNames()).toContain("git");
		expect(notifications.at(-1)).toMatch(/enabled/i);

		// Approved write runs cleanly and omits stoppedByExtension on agent_settled.
		nextSelectChoice = "yes";
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "switch", branch: "feat-collab", create: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Switched to feat-collab."),
		]);
		await harness.session.prompt("Create and switch to feat-collab");
		expect(getToolResult(harness, "git").isError).toBe(false);
		expect(selectPrompts).toHaveLength(1);
		const normalSettled = harness.eventsOfType("agent_settled").at(-1);
		expect(normalSettled).toEqual({ type: "agent_settled", aborted: false });

		// Multi-tool turn: first git write rejected -> second tool short-circuited without prompt, turn stops immediately.
		selectPrompts.length = 0;
		nextSelectChoice = "no";
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("git", { action: "switch", branch: "rejected-1", create: true }),
					fauxToolCall("git", { action: "switch", branch: "skipped-2", create: true }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Should never run after rejection"),
		]);
		await harness.session.prompt("Create two branches");
		expect(selectPrompts).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("agent_settled").at(-1)).toEqual({
			type: "agent_settled",
			aborted: false,
			stoppedByExtension: true,
		});

		// RPC select returning undefined must fail-closed (reject + stop turn).
		selectPrompts.length = 0;
		nextSelectChoice = "undefined";
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("git", { action: "switch", branch: "undefined-choice", create: true })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Should not run"),
		]);
		await harness.session.prompt("Try another branch");
		expect(selectPrompts).toHaveLength(1);
		expect(getToolResult(harness, "git").isError).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);

		// Turn collab OFF -> git tool is dynamically deactivated again.
		await collabCommand!.handler("off", cmdCtx);
		expect(isCollabActive(harness.sessionManager)).toBe(false);
		expect(harness.session.getActiveToolNames()).not.toContain("git");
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
			const smA = SessionManager.inMemory();
			const smB = SessionManager.inMemory();
			expect(isCollabActive(smA)).toBe(false);
			expect(isCollabActive(smB)).toBe(false);
		}
	});
});
