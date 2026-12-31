// Masked TUI credential prompt for Layer 3 HTTPS GIT_ASKPASS (never falls back to plaintext input in RPC/headless modes).

import type { GitCredentialInput, GitCredentialPromptParams } from "@earendil-works/pi-collab";
import {
	type Component,
	decodePrintableKey,
	type Focusable,
	getKeybindings,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { ExtensionContext } from "../../core/extensions/types.ts";
import type { Theme } from "../../modes/interactive/theme/theme.ts";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Single-line input that masks characters with bullets, strips newlines on bracketed paste, and wipes memory on dispose. */
export class MaskedInput implements Component, Focusable {
	private value = "";
	private cursor = 0;
	private isInPaste = false;
	private pasteBuffer = "";
	private readonly mask: boolean;
	private readonly placeholder: string;
	public focused = false;
	public onSubmit?: (value: string) => void;
	public onCancel?: () => void;

	constructor(options?: { readonly mask?: boolean; readonly placeholder?: string }) {
		this.mask = options?.mask ?? true;
		this.placeholder = options?.placeholder ?? "";
	}

	getValue(): string {
		return this.value;
	}

	dispose(): void {
		this.value = "";
		this.cursor = 0;
		this.pasteBuffer = "";
		this.isInPaste = false;
	}

	handleInput(data: string): void {
		if (data.includes("\x1b[200~")) {
			this.isInPaste = true;
			this.pasteBuffer = "";
			data = data.replace("\x1b[200~", "");
		}

		if (this.isInPaste) {
			this.pasteBuffer += data;
			const endIndex = this.pasteBuffer.indexOf("\x1b[201~");
			if (endIndex !== -1) {
				const pasted = this.pasteBuffer.slice(0, endIndex).replace(/[\r\n]+/g, "");
				this.insertText(pasted);
				this.isInPaste = false;
				const remaining = this.pasteBuffer.slice(endIndex + 6);
				this.pasteBuffer = "";
				if (remaining) this.handleInput(remaining);
			}
			return;
		}

		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel?.();
			return;
		}
		if (kb.matches(data, "tui.input.submit") || data === "\n") {
			this.onSubmit?.(this.value);
			return;
		}
		if (kb.matches(data, "tui.editor.deleteCharBackward")) {
			if (this.cursor > 0) {
				const before = this.value.slice(0, this.cursor);
				const graphemes = [...graphemeSegmenter.segment(before)];
				const last = graphemes[graphemes.length - 1];
				const cut = last ? last.segment.length : 1;
				this.value = this.value.slice(0, this.cursor - cut) + this.value.slice(this.cursor);
				this.cursor -= cut;
			}
			return;
		}
		if (kb.matches(data, "tui.editor.deleteCharForward")) {
			if (this.cursor < this.value.length) {
				const after = this.value.slice(this.cursor);
				const graphemes = [...graphemeSegmenter.segment(after)];
				const first = graphemes[0];
				const cut = first ? first.segment.length : 1;
				this.value = this.value.slice(0, this.cursor) + this.value.slice(this.cursor + cut);
			}
			return;
		}
		if (kb.matches(data, "tui.editor.deleteToLineStart")) {
			this.value = this.value.slice(this.cursor);
			this.cursor = 0;
			return;
		}
		if (kb.matches(data, "tui.editor.deleteToLineEnd")) {
			this.value = this.value.slice(0, this.cursor);
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLeft")) {
			if (this.cursor > 0) {
				const before = this.value.slice(0, this.cursor);
				const graphemes = [...graphemeSegmenter.segment(before)];
				const last = graphemes[graphemes.length - 1];
				this.cursor -= last ? last.segment.length : 1;
			}
			return;
		}
		if (kb.matches(data, "tui.editor.cursorRight")) {
			if (this.cursor < this.value.length) {
				const after = this.value.slice(this.cursor);
				const graphemes = [...graphemeSegmenter.segment(after)];
				const first = graphemes[0];
				this.cursor += first ? first.segment.length : 1;
			}
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLineStart")) {
			this.cursor = 0;
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLineEnd")) {
			this.cursor = this.value.length;
			return;
		}

		const printable = decodePrintableKey(data);
		if (printable !== undefined) {
			this.insertText(printable);
			return;
		}

		const hasControlChars = [...data].some((ch) => {
			const code = ch.charCodeAt(0);
			return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
		});
		if (!hasControlChars) {
			this.insertText(data);
		}
	}

	private insertText(text: string): void {
		if (!text) return;
		this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
		this.cursor += text.length;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const maxWidth = Math.max(10, width);
		if (!this.value && this.placeholder) {
			return [truncateToWidth(`> ${this.placeholder}`, maxWidth)];
		}
		const shown = this.mask ? "•".repeat([...graphemeSegmenter.segment(this.value)].length) : this.value;
		return [truncateToWidth(`> ${shown}`, maxWidth)];
	}
}

type CredentialStep = "username" | "password" | "storage";

const STORAGE_OPTIONS = [
	{ label: "1. Use once (memory only)", persistToHelper: false, cancel: false },
	{ label: "2. Save to system credential helper (after verification)", persistToHelper: true, cancel: false },
	{ label: "3. Cancel", persistToHelper: false, cancel: true },
] as const;

class GitCredentialDialogComponent implements Component, Focusable {
	private step: CredentialStep = "username";
	private username = "";
	private password = "";
	private storageIndex = 0;
	private settled = false;
	private readonly usernameInput: MaskedInput;
	private readonly passwordInput: MaskedInput;
	private readonly params: GitCredentialPromptParams;
	private readonly theme: Theme;
	private readonly requestRender: () => void;
	private readonly done: (result: GitCredentialInput | undefined) => void;
	private readonly signal?: AbortSignal;
	public focused = false;

	constructor(
		params: GitCredentialPromptParams,
		theme: Theme,
		requestRender: () => void,
		done: (result: GitCredentialInput | undefined) => void,
		signal?: AbortSignal,
	) {
		this.params = params;
		this.theme = theme;
		this.requestRender = requestRender;
		this.done = done;
		this.signal = signal;

		this.usernameInput = new MaskedInput({ mask: false, placeholder: "Username" });
		this.usernameInput.onSubmit = (val) => {
			this.username = val.trim();
			this.step = "password";
			this.requestRender();
		};
		this.usernameInput.onCancel = () => this.finish(undefined);

		this.passwordInput = new MaskedInput({ mask: true, placeholder: "Password / Personal Access Token" });
		this.passwordInput.onSubmit = (val) => {
			this.password = val;
			this.step = "storage";
			this.requestRender();
		};
		this.passwordInput.onCancel = () => this.finish(undefined);

		if (signal) {
			if (signal.aborted) {
				this.finish(undefined);
			} else {
				signal.addEventListener("abort", this.onAbort, { once: true });
			}
		}
	}

	private readonly onAbort = (): void => {
		this.finish(undefined);
	};

	private finish(result: GitCredentialInput | undefined): void {
		if (this.settled) return;
		this.settled = true;
		this.dispose();
		this.done(result);
	}

	dispose(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
		this.username = "";
		this.password = "";
		this.usernameInput.dispose();
		this.passwordInput.dispose();
	}

	handleInput(data: string): void {
		if (this.settled) return;
		if (this.step === "username") {
			this.usernameInput.handleInput(data);
			this.requestRender();
			return;
		}
		if (this.step === "password") {
			this.passwordInput.handleInput(data);
			this.requestRender();
			return;
		}

		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up")) {
			this.storageIndex = (this.storageIndex - 1 + STORAGE_OPTIONS.length) % STORAGE_OPTIONS.length;
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			this.storageIndex = (this.storageIndex + 1) % STORAGE_OPTIONS.length;
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			this.finish(undefined);
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			const option = STORAGE_OPTIONS[this.storageIndex];
			if (!option || option.cancel) {
				this.finish(undefined);
				return;
			}
			const output: GitCredentialInput = {
				username: this.username,
				password: this.password,
				persistToHelper: option.persistToHelper,
			};
			this.finish(output);
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const maxWidth = Math.max(20, width);
		const lines: string[] = [
			truncateToWidth(
				this.theme.fg(
					"warning",
					this.theme.bold(
						`Git authentication required (${this.params.operation} ${this.params.protocol}://${this.params.host})`,
					),
				),
				maxWidth,
			),
		];

		if (this.step === "username") {
			lines.push(truncateToWidth(this.theme.fg("muted", "Step 1/3 — Enter username:"), maxWidth));
			lines.push(...this.usernameInput.render(maxWidth));
			return lines;
		}

		if (this.step === "password") {
			lines.push(truncateToWidth(this.theme.fg("muted", `Username: ${this.username || "(empty)"}`), maxWidth));
			lines.push(truncateToWidth(this.theme.fg("muted", "Step 2/3 — Enter password or PAT (masked):"), maxWidth));
			lines.push(...this.passwordInput.render(maxWidth));
			return lines;
		}

		lines.push(truncateToWidth(this.theme.fg("muted", `Username: ${this.username || "(empty)"}`), maxWidth));
		lines.push(truncateToWidth(this.theme.fg("muted", "Step 3/3 — Credential persistence:"), maxWidth));
		for (let i = 0; i < STORAGE_OPTIONS.length; i++) {
			const option = STORAGE_OPTIONS[i]!;
			const isSelected = i === this.storageIndex;
			const prefix = isSelected ? "> " : "  ";
			const text = isSelected
				? this.theme.fg("accent", this.theme.bold(`${prefix}${option.label}`))
				: this.theme.fg("text", `${prefix}${option.label}`);
			lines.push(truncateToWidth(text, maxWidth));
		}
		return lines;
	}
}

/** Prompt for masked Git HTTPS credentials in TUI mode; returns undefined in RPC/non-TUI modes without plaintext fallback. */
export async function requestGitCredentialsDialog(
	ctx: ExtensionContext | undefined,
	params: GitCredentialPromptParams,
	signal?: AbortSignal,
): Promise<GitCredentialInput | undefined> {
	if (!ctx || !ctx.hasUI || ctx.mode !== "tui") {
		return undefined;
	}

	const result = await ctx.ui.custom<GitCredentialInput | undefined>(
		(tui, theme, _kb, done) =>
			new GitCredentialDialogComponent(
				params,
				theme,
				() => tui.requestRender(),
				(creds) => done(creds),
				signal,
			),
		{
			overlay: false,
			blocked: { kind: "permission", message: "Git authentication required" },
		},
	);
	return result;
}
