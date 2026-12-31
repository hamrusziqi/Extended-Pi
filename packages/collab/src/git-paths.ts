// Pure Node.js Git repository and worktree metadata path discovery.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface GitRepoPaths {
	readonly repoRoot: string;
	readonly gitDir: string;
	readonly commonGitDir: string;
	readonly headPath: string;
}

/** Find repository root, gitdir, commonGitDir, and HEAD path by walking up from cwd. */
export function findGitPaths(cwd: string): GitRepoPaths | null {
	let dir = resolve(cwd);
	while (true) {
		const gitPath = join(dir, ".git");
		if (existsSync(gitPath)) {
			try {
				const stat = statSync(gitPath);
				if (stat.isFile()) {
					const content = readFileSync(gitPath, "utf8").trim();
					if (/^gitdir:\s*/i.test(content)) {
						const rawGitDir = content.replace(/^gitdir:\s*/i, "").trim();
						const gitDir = resolve(dir, rawGitDir);
						const headPath = join(gitDir, "HEAD");
						if (!existsSync(headPath)) return null;
						const commonDirFile = join(gitDir, "commondir");
						const commonGitDir = existsSync(commonDirFile)
							? resolve(gitDir, readFileSync(commonDirFile, "utf8").trim())
							: gitDir;
						return { repoRoot: dir, gitDir, commonGitDir, headPath };
					}
				} else if (stat.isDirectory()) {
					const headPath = join(gitPath, "HEAD");
					if (!existsSync(headPath)) return null;
					return { repoRoot: dir, gitDir: gitPath, commonGitDir: gitPath, headPath };
				}
			} catch {
				return null;
			}
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}
