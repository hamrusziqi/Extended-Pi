// Local 127.0.0.1:0 raw-Buffer CGI git http-backend server and recording credential helper for auth tests.

import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";

export type LocalGitHttpAuthMode =
	| { readonly kind: "none" }
	| { readonly kind: "basic"; readonly username: string; readonly password: string }
	| { readonly kind: "forbidden" };

export interface LocalGitHttpServer {
	readonly url: string;
	readonly host: string;
	readonly port: number;
	readonly getStats: () => {
		readonly requests: number;
		readonly authFailures: number;
		readonly authSuccesses: number;
	};
	close(): Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise<Buffer>((resolveBody, rejectBody) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolveBody(Buffer.concat(chunks)));
		req.on("error", rejectBody);
	});
}

function splitCgiHeaderAndBody(raw: Buffer): { readonly headerText: string; readonly body: Buffer } {
	const crlfSep = Buffer.from("\r\n\r\n");
	const crlfIdx = raw.indexOf(crlfSep);
	if (crlfIdx !== -1) {
		return {
			headerText: raw.subarray(0, crlfIdx).toString("latin1"),
			body: raw.subarray(crlfIdx + 4),
		};
	}
	const lfSep = Buffer.from("\n\n");
	const lfIdx = raw.indexOf(lfSep);
	if (lfIdx !== -1) {
		return {
			headerText: raw.subarray(0, lfIdx).toString("latin1"),
			body: raw.subarray(lfIdx + 2),
		};
	}
	return { headerText: "", body: raw };
}

/** Start a local 127.0.0.1:0 HTTP server bridging git http-backend via raw binary Buffers. */
export async function startLocalGitHttpServer(options: {
	readonly bareRepoDir: string;
	readonly repoName?: string;
	readonly auth?: LocalGitHttpAuthMode;
	readonly env?: NodeJS.ProcessEnv;
}): Promise<LocalGitHttpServer> {
	const repoName = options.repoName ?? "repo.git";
	const auth: LocalGitHttpAuthMode = options.auth ?? { kind: "none" };
	const projectRoot = dirname(options.bareRepoDir);
	let requests = 0;
	let authFailures = 0;
	let authSuccesses = 0;

	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		requests += 1;
		try {
			if (auth.kind === "forbidden") {
				authFailures += 1;
				res.statusCode = 403;
				res.setHeader("Content-Type", "text/plain");
				res.end("403 Forbidden: push declined by test server\n");
				return;
			}

			if (auth.kind === "basic") {
				const header = req.headers.authorization;
				const expected = `Basic ${Buffer.from(`${auth.username}:${auth.password}`, "utf8").toString("base64")}`;
				if (header !== expected) {
					authFailures += 1;
					res.statusCode = 401;
					res.setHeader("WWW-Authenticate", 'Basic realm="pi-git-test"');
					res.setHeader("Content-Type", "text/plain");
					res.end("401 Unauthorized\n");
					return;
				}
				authSuccesses += 1;
			}

			const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
			const body = await readRequestBody(req);

			const cgiEnv: NodeJS.ProcessEnv = {
				...(options.env ?? process.env),
				GIT_PROJECT_ROOT: projectRoot,
				GIT_HTTP_EXPORT_ALL: "1",
				PATH_INFO: parsedUrl.pathname,
				QUERY_STRING: parsedUrl.search.startsWith("?") ? parsedUrl.search.slice(1) : "",
				REQUEST_METHOD: req.method ?? "GET",
				CONTENT_TYPE: req.headers["content-type"] ?? "",
				CONTENT_LENGTH: String(body.length),
				REMOTE_USER: auth.kind === "basic" ? auth.username : "anonymous",
				REMOTE_ADDR: "127.0.0.1",
			};
			if (typeof req.headers["git-protocol"] === "string") {
				cgiEnv.HTTP_GIT_PROTOCOL = req.headers["git-protocol"];
			}

			const cgiOut = await new Promise<Buffer>((resolveOut, rejectOut) => {
				const child = spawn("git", ["http-backend"], {
					env: cgiEnv,
					shell: false,
					stdio: ["pipe", "pipe", "pipe"],
					...(process.platform === "win32" ? { windowsHide: true } : {}),
				});
				const stdoutChunks: Buffer[] = [];
				let stderrText = "";
				child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
				child.stderr.setEncoding("utf8");
				child.stderr.on("data", (chunk: string) => {
					stderrText += chunk;
				});
				child.once("error", rejectOut);
				child.once("close", (code) => {
					if (code !== 0 && stdoutChunks.length === 0) {
						rejectOut(new Error(`git http-backend exited ${code}: ${stderrText}`));
						return;
					}
					resolveOut(Buffer.concat(stdoutChunks));
				});
				child.stdin.on("error", () => {});
				child.stdin.end(body);
			});

			const { headerText, body: responseBody } = splitCgiHeaderAndBody(cgiOut);
			let statusCode = 200;
			for (const line of headerText.split(/\r?\n/)) {
				const colon = line.indexOf(":");
				if (colon === -1) continue;
				const key = line.slice(0, colon).trim();
				const value = line.slice(colon + 1).trim();
				if (key.toLowerCase() === "status") {
					const parsed = Number.parseInt(value.split(" ")[0] ?? "200", 10);
					if (Number.isInteger(parsed)) statusCode = parsed;
				} else {
					res.setHeader(key, value);
				}
			}
			res.statusCode = statusCode;
			res.end(responseBody);
		} catch (error) {
			res.statusCode = 500;
			res.end(error instanceof Error ? error.message : String(error));
		}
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
		throw new Error("Failed to bind local git HTTP test server.");
	}
	const port = address.port;
	const host = `127.0.0.1:${port}`;
	const url = `http://${host}/${repoName}`;

	return {
		url,
		host,
		port,
		getStats: () => ({ requests, authFailures, authSuccesses }),
		close: async () => {
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		},
	};
}

export interface CredentialHelperRecord {
	readonly helperName: string;
	readonly action: string;
	readonly input: string;
}

/** Create a recording git credential.helper script that logs every get/store/erase invocation as JSON lines. */
export async function createRecordingCredentialHelper(
	tempRoot: string,
	helperName: string,
	logFilePath: string,
): Promise<{
	readonly configValue: string;
	readonly readRecords: () => Promise<CredentialHelperRecord[]>;
}> {
	const scriptPath = join(tempRoot, `cred-helper-${helperName}.mjs`);
	const source = `import { appendFileSync } from "node:fs";
const helperName = ${JSON.stringify(helperName)};
const logPath = ${JSON.stringify(logFilePath)};
const action = process.argv[2] || "";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	appendFileSync(logPath, JSON.stringify({ helperName, action, input }) + "\\n", "utf8");
});
process.stdin.resume();
`;
	await writeFile(scriptPath, source, "utf8");

	// Use forward slashes so Git's POSIX sh wrapper on Windows executes the helper cleanly.
	const execPosix = process.execPath.replaceAll("\\", "/");
	const scriptPosix = scriptPath.replaceAll("\\", "/");
	const configValue = `!"${execPosix}" "${scriptPosix}"`;

	const readRecords = async (): Promise<CredentialHelperRecord[]> => {
		try {
			const raw = await readFile(logFilePath, "utf8");
			return raw
				.split(/\r?\n/)
				.filter((line) => line.trim().length > 0)
				.map((line) => JSON.parse(line) as CredentialHelperRecord);
		} catch {
			return [];
		}
	};

	return { configValue, readRecords };
}
