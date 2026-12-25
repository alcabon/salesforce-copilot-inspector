import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as os from 'os';
import * as child_process from 'child_process';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CheckResult {
	id: string;
	category: string;
	name: string;
	status: 'ok' | 'warn' | 'missing' | 'info';
	message: string;
	path?: string;
	scope?: 'personal' | 'workspace';
}

interface CreatorDef {
	type: string;
	icon: string;
	label: string;
	description: string;
	target: string;
	needsName: boolean;
	namePrompt?: string;
	namePlaceholder?: string;
	section?: string;
}

interface McpServerEntry {
	name: string;
	orgs: string[];
	toolsets: string[];
	tools: string[];
	allowNonGa: boolean;
}

interface McpFileResult {
	relPath: string;
	fullPath: string;
	exists: boolean;
	scope: 'workspace' | 'personal';
	hasSalesforceMcp: boolean;
	servers: McpServerEntry[];
}

interface McpToolset {
	name: string;
	label: string;
	description: string;
	alwaysOn: boolean;
	tools: string[];
	nonGaTools: string[];
}

interface CreatorItem extends CreatorDef {
	exists: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function workspacePath(rel: string): string | undefined {
	const folders = vscode.workspace.workspaceFolders;
	if (!folders?.length) { return undefined; }
	return path.join(folders[0].uri.fsPath, rel);
}

function fileExists(p: string | undefined): boolean {
	if (!p) { return false; }
	try { return fs.existsSync(p); } catch { return false; }
}

// Strip line (//) and block (/* */) comments from JSONC so JSON.parse accepts it.
function stripJsonComments(raw: string): string {
	let result = '';
	let inString = false;
	let i = 0;
	while (i < raw.length) {
		if (inString) {
			if (raw[i] === '\\') { result += raw[i++]; result += raw[i++]; continue; }
			if (raw[i] === '"') { inString = false; }
			result += raw[i++];
		} else {
			if (raw[i] === '"') { inString = true; result += raw[i++]; continue; }
			if (raw[i] === '/' && raw[i + 1] === '/') {
				while (i < raw.length && raw[i] !== '\n') { i++; }
				continue;
			}
			if (raw[i] === '/' && raw[i + 1] === '*') {
				i += 2;
				while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) { i++; }
				i += 2;
				continue;
			}
			result += raw[i++];
		}
	}
	return result;
}

export function getNonce(): string {
	const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
	let nonce = '';
	for (let i = 0; i < 32; i++) {
		nonce += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return nonce;
}

const FETCH_TIMEOUT_MS = 20000;
const FETCH_MAX_REDIRECTS = 5;

/**
 * GET a URL and return the raw bytes. Follows redirects (bounded) and aborts when
 * the server stays silent for FETCH_TIMEOUT_MS, so a stalled connection can never
 * leave a caller awaiting forever.
 */
function fetchBuffer(url: string, headers: Record<string, string> = {}, redirectsLeft = FETCH_MAX_REDIRECTS): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const req = https.get(url, {
			headers: { 'User-Agent': 'salesforce-copilot-inspector-vscode/1.0', ...headers },
		}, (res) => {
			const status = res.statusCode ?? 0;
			if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
				res.resume();
				if (redirectsLeft <= 0) { reject(new Error(`Too many redirects: ${url}`)); return; }
				const next = new URL(res.headers.location, url).toString();
				fetchBuffer(next, headers, redirectsLeft - 1).then(resolve, reject);
				return;
			}
			if (status >= 400) {
				res.resume();
				const rateLimited = status === 403 && res.headers['x-ratelimit-remaining'] === '0';
				reject(new Error(rateLimited ? 'GitHub API rate limit reached — try again later' : `HTTP ${status}`));
				return;
			}
			const chunks: Buffer[] = [];
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.on('end', () => resolve(Buffer.concat(chunks)));
			res.on('error', reject);
		});
		req.setTimeout(FETCH_TIMEOUT_MS, () => {
			req.destroy(new Error(`Request timed out after ${FETCH_TIMEOUT_MS / 1000}s: ${url}`));
		});
		req.on('error', reject);
	});
}

async function fetchUrl(url: string, headers: Record<string, string> = {}): Promise<string> {
	return (await fetchBuffer(url, headers)).toString('utf8');
}

// ---------------------------------------------------------------------------
// Skill validation (ported from validate-skills.ts — no external deps)
// ---------------------------------------------------------------------------

export interface SkillValidationResult {
	errors: string[];
	warnings: string[];
}

/** Raw YAML between the opening and closing `---` lines (no delimiters), or null. */
export function parseFrontmatterBlockLocal(content: string): { raw: string; fullMatchLen: number } | null {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	if (!match) { return null; }
	return { raw: match[1], fullMatchLen: match[0].length };
}

/**
 * Extracts nested key-value pairs from the `metadata:` block in raw frontmatter.
 * Returns `null` (no block), `"scalar"` (inline), `"list"` (YAML list), or a Record.
 */
export function parseMetadataBlockLocal(rawFrontmatter: string): Record<string, string> | 'scalar' | 'list' | null {
	const lines = rawFrontmatter.split(/\r?\n/);
	const metaIdx = lines.findIndex(l => /^metadata\s*:/.test(l));
	if (metaIdx === -1) { return null; }
	const metaLine = lines[metaIdx];
	const inlineValue = metaLine.slice(metaLine.indexOf(':') + 1).trim();
	if (inlineValue && !inlineValue.startsWith('#')) { return 'scalar'; }
	const result: Record<string, string> = {};
	// Only the direct children of `metadata:` decide its shape. They all share the
	// indentation of the first child; deeper lines are nested values (e.g. a
	// `relatedSkills:` list inside the map) and must not turn the map into a list.
	let childIndent = -1;
	for (let i = metaIdx + 1; i < lines.length; i++) {
		const line = lines[i];
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) { continue; }
		const indent = line.length - line.trimStart().length;
		const isListItem = trimmed === '-' || trimmed.startsWith('- ');
		if (childIndent === -1) {
			// YAML allows a sequence under a key at the key's own indentation ("metadata:\n- a").
			if (indent === 0 && isListItem) { return 'list'; }
			if (indent === 0) { break; }
			childIndent = indent;
		}
		if (indent < childIndent) { break; }
		if (indent > childIndent) { continue; }
		if (isListItem) { return 'list'; }
		const colonIdx = trimmed.indexOf(':');
		if (colonIdx === -1) { continue; }
		const key = trimmed.slice(0, colonIdx).trim();
		const raw = trimmed.slice(colonIdx + 1).trim();
		result[key] = raw.replace(/^(['"])([\s\S]*)\1$/, '$2');
	}
	return result;
}

/** Parses a SKILL.md string into frontmatter map and body. */
export function parseSkillMdContent(content: string): {
	rawFrontmatter: string | null;
	frontmatter: Record<string, string> | null;
	body: string;
} {
	const block = parseFrontmatterBlockLocal(content);
	if (!block) { return { rawFrontmatter: null, frontmatter: null, body: content }; }
	const frontmatter: Record<string, string> = {};
	for (const line of block.raw.split(/\r?\n/)) {
		const colonIdx = line.indexOf(':');
		if (colonIdx === -1) { continue; }
		const key = line.slice(0, colonIdx).trim();
		const raw = line.slice(colonIdx + 1).trim();
		frontmatter[key] = raw.replace(/^(['"])([\s\S]*)\1$/, '$2');
	}
	return { rawFrontmatter: block.raw, frontmatter, body: content.slice(block.fullMatchLen) };
}

/**
 * Runs all structure + content validation checks against a locally installed skill directory.
 * Mirrors the checks from validate-skills.ts (no js-yaml — uses string-level YAML analysis).
 */
export function validateSkillLocal(skillName: string, dirPath: string): SkillValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];

	if (!fs.existsSync(dirPath)) {
		return { errors: [`${skillName}: directory not found at ${dirPath}`], warnings: [] };
	}
	try {
		if (!fs.statSync(dirPath).isDirectory()) {
			return { errors: [`${skillName}: expected a directory, found a file`], warnings: [] };
		}
	} catch (e) { return { errors: [`${skillName}: cannot stat path — ${String(e)}`], warnings: [] }; }

	const skillMdPath = path.join(dirPath, 'SKILL.md');
	if (!fs.existsSync(skillMdPath)) {
		return { errors: [`${skillName}: SKILL.md not found in ${dirPath}`], warnings: [] };
	}

	// Name format checks
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(skillName)) {
		errors.push(`${skillName}: name must be kebab-case (lowercase letters, digits, hyphens only)`);
	}
	if (skillName.length > 64) {
		errors.push(`${skillName}: name is ${skillName.length} characters (maximum 64)`);
	}
	if (!skillName.split('-')[0].endsWith('ing')) {
		warnings.push(`${skillName}: name should use gerund form (e.g. generating-apex-tests)`);
	}

	let content: string;
	try { content = fs.readFileSync(skillMdPath, 'utf8'); }
	catch (e) { return { errors: [`${skillName}: cannot read SKILL.md — ${String(e)}`], warnings }; }

	const { rawFrontmatter, frontmatter, body } = parseSkillMdContent(content);

	if (!frontmatter) {
		errors.push(`${skillName}/SKILL.md: missing or malformed YAML frontmatter (expected --- … --- block)`);
		return { errors, warnings };
	}

	// Detect unquoted colon-space patterns in frontmatter values (simplified YAML strictness check)
	for (const line of (rawFrontmatter ?? '').split(/\r?\n/)) {
		const ci = line.indexOf(':');
		if (ci === -1) { continue; }
		const val = line.slice(ci + 1).trim();
		if (!val.startsWith('"') && !val.startsWith("'") && val.includes(': ') && !val.startsWith('{') && !val.startsWith('[')) {
			errors.push(`${skillName}/SKILL.md: frontmatter line contains unquoted ': ' — wrap value in quotes: ${line.slice(0, 80)}`);
		}
	}

	// name field
	if (!frontmatter.name) {
		errors.push(`${skillName}/SKILL.md: missing "name" field in frontmatter`);
	} else if (frontmatter.name !== skillName) {
		errors.push(`${skillName}/SKILL.md: "name" value ("${frontmatter.name}") does not match directory name ("${skillName}")`);
	}

	// description field
	if (!frontmatter.description?.trim()) {
		errors.push(`${skillName}/SKILL.md: missing or empty "description" field`);
	} else {
		const descLine = (rawFrontmatter ?? '').split(/\r?\n/).find(l => l.startsWith('description:'));
		if (descLine) {
			const rawVal = descLine.slice(descLine.indexOf(':') + 1).trim();
			if (!rawVal.startsWith('"') || !rawVal.endsWith('"')) {
				errors.push(`${skillName}/SKILL.md: description value must be wrapped in double quotes`);
			} else {
				const inner = rawVal.slice(1, -1);
				const stripped = inner.replace(/\\\\|\\"/g, '');
				if (stripped.includes('"')) { errors.push(`${skillName}/SKILL.md: description contains unescaped " (use \\")`); }
				if (stripped.includes('\\')) { errors.push(`${skillName}/SKILL.md: description contains unescaped \\ (use \\\\)`); }
			}
		}
		const words = frontmatter.description.trim().split(/\s+/);
		if (words.length < 20) {
			warnings.push(`${skillName}/SKILL.md: description too short (${words.length} word(s), minimum 20)`);
		}
		if (frontmatter.description.length > 1024) {
			errors.push(`${skillName}/SKILL.md: description is ${frontmatter.description.length} characters (maximum 1024)`);
		}
		if (!frontmatter.description.toLowerCase().includes('use')) {
			warnings.push(`${skillName}/SKILL.md: description should include trigger language (e.g. "Use this skill when…")`);
		}
	}

	// body
	if (!body.trim()) {
		errors.push(`${skillName}/SKILL.md: body (instructions after frontmatter) is empty`);
	} else {
		const lineCount = body.split('\n').length;
		if (lineCount > 500) {
			warnings.push(`${skillName}/SKILL.md: body is ${lineCount} lines (recommended maximum 500)`);
		}
	}

	// metadata block
	const meta = parseMetadataBlockLocal(rawFrontmatter ?? '');
	if (meta === null) {
		errors.push(`${skillName}/SKILL.md: frontmatter must include a "metadata:" block with a "version" field`);
	} else if (meta === 'scalar') {
		errors.push(`${skillName}/SKILL.md: "metadata" must be a key-value map, not an inline scalar`);
	} else if (meta === 'list') {
		errors.push(`${skillName}/SKILL.md: "metadata" must be a key-value map, not a YAML list`);
	} else {
		if (!meta.version) {
			errors.push(`${skillName}/SKILL.md: metadata missing required "version" field (e.g. version: "1.0")`);
		} else if (!/^\d+\.\d+$/.test(meta.version)) {
			errors.push(`${skillName}/SKILL.md: version must follow x.y format — got "${meta.version}"`);
		}
	}

	return { errors, warnings };
}

/**
 * Returns all installed copies of a skill (multiple locations possible).
 * Searches workspace .github/skills/, .claude/skills/, .agents/skills/ and user home equivalents.
 */
function findInstalledSkillPaths(skillName: string, workspaceRoot?: string): string[] {
	const candidates: string[] = [];
	if (workspaceRoot) {
		candidates.push(path.join(workspaceRoot, '.github', 'skills', skillName));
		candidates.push(path.join(workspaceRoot, '.claude', 'skills', skillName));
		candidates.push(path.join(workspaceRoot, '.agents', 'skills', skillName));
	}
	candidates.push(path.join(os.homedir(), '.copilot', 'skills', skillName));
	candidates.push(path.join(os.homedir(), '.claude', 'skills', skillName));
	candidates.push(path.join(os.homedir(), '.agents', 'skills', skillName));
	return candidates.filter(p => fileExists(path.join(p, 'SKILL.md')));
}

/**
 * Returns what the Inspector's delete button should remove for a check path.
 * A skill is a folder ({skills}/{name}/SKILL.md + references/ + assets/), so deleting
 * a SKILL.md removes the whole skill folder; any other file is removed on its own.
 */
export function deleteTargetFor(filePath: string): string {
	const skillDir = path.dirname(filePath);
	const isSkillMd = path.basename(filePath) === 'SKILL.md'
		&& path.basename(path.dirname(skillDir)) === 'skills';
	return isSkillMd ? skillDir : filePath;
}

// ---------------------------------------------------------------------------
// Awesome-Copilot Salesforce skills metadata
// ---------------------------------------------------------------------------

const AWESOME_COPILOT_SALESFORCE_SKILLS = [
	{
		name: 'salesforce-apex-quality',
		label: 'Apex Quality Guardrails',
		rawUrl: 'https://raw.githubusercontent.com/github/awesome-copilot/main/skills/salesforce-apex-quality/SKILL.md',
	},
	{
		name: 'salesforce-component-standards',
		label: 'Component Quality Standards',
		rawUrl: 'https://raw.githubusercontent.com/github/awesome-copilot/main/skills/salesforce-component-standards/SKILL.md',
	},
	{
		name: 'salesforce-flow-design',
		label: 'Flow Design & Validation',
		rawUrl: 'https://raw.githubusercontent.com/github/awesome-copilot/main/skills/salesforce-flow-design/SKILL.md',
	},
];

// ---------------------------------------------------------------------------
// Creator definitions
// ---------------------------------------------------------------------------

const CREATORS: CreatorDef[] = [
	{
		type: 'salesforce-awesome-skills',
		icon: '⚡',
		label: 'Salesforce Skills Pack',
		description: 'Install 3 Salesforce quality skills (Apex, Components, Flow) from awesome-copilot',
		target: '.github/skills/',
		needsName: false,
	},
	{
		type: 'sf-skills-library',
		icon: '☁',
		label: 'Salesforce Skills Library',
		description: 'Browse & install all Salesforce skills from forcedotcom/sf-skills',
		target: 'forcedotcom/sf-skills',
		needsName: false,
	},
	{
		type: 'copilot-instructions',
		icon: '≡',
		label: 'Copilot Instructions',
		description: 'Global repo instructions for Copilot',
		target: '.github/copilot-instructions.md',
		needsName: false,
	},
	{
		type: 'instructions',
		icon: '✎',
		label: 'Instructions File',
		description: 'Scoped instructions (.instructions.md)',
		target: '.github/instructions/{name}.instructions.md',
		needsName: true,
		namePrompt: 'Instructions file name (without extension)',
		namePlaceholder: 'my-feature',
	},
	{
		type: 'prompt',
		icon: '▷',
		label: 'Prompt File',
		description: 'Reusable prompt template (.prompt.md)',
		target: '.github/prompts/{name}.prompt.md',
		needsName: true,
		namePrompt: 'Prompt file name (without extension)',
		namePlaceholder: 'my-prompt',
	},
	{
		type: 'agent',
		icon: '◈',
		label: 'Agent File',
		description: 'Custom Copilot agent (.agent.md)',
		target: '.vscode/{name}.agent.md',
		needsName: true,
		namePrompt: 'Agent name',
		namePlaceholder: 'my-agent',
	},
	{
		type: 'agents-md',
		icon: '☰',
		label: 'AGENTS.md',
		description: 'Agent registry at workspace root',
		target: 'AGENTS.md',
		needsName: false,
	},
	{
		type: 'claude-rules',
		icon: '✎',
		label: 'Claude Rules File',
		description: 'Workspace-scoped rules for Claude agents (.claude/rules)',
		target: '.claude/rules/{name}.md',
		needsName: true,
		namePrompt: 'Rules file name (without extension)',
		namePlaceholder: 'my-rules',
	},
	{
		type: 'claude-agent',
		icon: '◈',
		label: 'Agent File (Claude)',
		description: 'Workspace-scoped Claude agent (.claude/agents)',
		target: '.claude/agents/{name}.agent.md',
		needsName: true,
		namePrompt: 'Agent name',
		namePlaceholder: 'my-agent',
	},
	{
		type: 'hook',
		icon: '↻',
		label: 'Hook File',
		description: 'Copilot lifecycle hook — PreToolUse, SessionStart, …',
		target: '.github/hooks/{name}.json',
		needsName: true,
		namePrompt: 'Hook file name (without extension)',
		namePlaceholder: 'validate-edits',
	},
];

// Personal creators — files written to the user profile (~/.copilot/, ~/.claude/, ~/.agents/)
const PERSONAL_CREATORS: CreatorDef[] = [
	{
		type: 'salesforce-awesome-skills',
		icon: '⚡',
		label: 'Salesforce Skills Pack',
		description: 'Install 3 Salesforce quality skills (Apex, Components, Flow) from awesome-copilot',
		target: '~/.copilot/skills/',
		needsName: false,
	},
	{
		type: 'sf-skills-library',
		icon: '☁',
		label: 'Salesforce Skills Library',
		description: 'Browse & install all Salesforce skills from forcedotcom/sf-skills',
		target: '~/.copilot/skills/',
		needsName: false,
	},
	{
		type: 'personal-instructions',
		icon: '✎',
		label: 'Personal Instructions',
		description: 'User-scoped instructions — active in every workspace',
		target: '~/.copilot/instructions/{name}.instructions.md',
		needsName: true,
		namePrompt: 'Instructions file name (without extension)',
		namePlaceholder: 'my-standards',
	},
	{
		type: 'personal-claude-rules',
		icon: '✎',
		label: 'Personal Rules (Claude)',
		description: 'User-scoped Claude rules — active in every workspace',
		target: '~/.claude/rules/{name}.md',
		needsName: true,
		namePrompt: 'Rules file name (without extension)',
		namePlaceholder: 'my-rules',
	},
	{
		type: 'personal-skill',
		icon: '⚙',
		label: 'Personal Skill',
		description: 'User-scoped skill (SKILL.md) — available in every workspace',
		target: '~/.copilot/skills/{name}/SKILL.md',
		needsName: true,
		namePrompt: 'Skill name (lowercase, hyphens)',
		namePlaceholder: 'my-skill',
	},
	{
		type: 'personal-prompt',
		icon: '▷',
		label: 'Personal Prompt',
		description: 'User-scoped reusable prompt (.prompt.md) — available in every workspace',
		target: '~/.copilot/prompts/{name}.prompt.md',
		needsName: true,
		namePrompt: 'Prompt file name (without extension)',
		namePlaceholder: 'my-prompt',
	},
	{
		type: 'personal-agent',
		icon: '◈',
		label: 'Personal Agent',
		description: 'User-scoped custom agent (.agent.md) — available in every workspace',
		target: '~/.copilot/agents/{name}.agent.md',
		needsName: true,
		namePrompt: 'Agent name',
		namePlaceholder: 'my-agent',
	},
	{
		type: 'personal-hook',
		icon: '↻',
		label: 'Personal Hook',
		description: 'User-scoped Copilot lifecycle hook — applies to every workspace',
		target: '~/.copilot/hooks/{name}.json',
		needsName: true,
		namePrompt: 'Hook file name (without extension)',
		namePlaceholder: 'validate-edits',
	},
];

// ---------------------------------------------------------------------------
// Salesforce MCP toolsets (from github.com/salesforcecli/mcp)
// ---------------------------------------------------------------------------

export const MCP_TOOLSETS: McpToolset[] = [
	{ name: 'core',               alwaysOn: true,  label: 'Core',               description: 'Core DX tools — always enabled.',                                                                                       nonGaTools: [],                                                                                                                                                         tools: ['get_username', 'resume_tool_operation'] },
	{ name: 'orgs',               alwaysOn: false, label: 'Orgs',               description: 'Org management: list all orgs, plus create/delete/open scratch orgs and snapshots (non-GA).',                           nonGaTools: ['create_scratch_org', 'delete_org', 'open_org', 'create_org_snapshot'],                                                                                    tools: ['list_all_orgs', 'create_scratch_org', 'delete_org', 'open_org', 'create_org_snapshot'] },
	{ name: 'metadata',           alwaysOn: false, label: 'Metadata',           description: 'Deploy and retrieve metadata between the local project and the Salesforce org.',                                         nonGaTools: [],                                                                                                                                                         tools: ['deploy_metadata', 'retrieve_metadata'] },
	{ name: 'data',               alwaysOn: false, label: 'Data',               description: 'Run SOQL queries against the connected org.',                                                                            nonGaTools: [],                                                                                                                                                         tools: ['run_soql_query'] },
	{ name: 'users',              alwaysOn: false, label: 'Users',              description: 'User management: assign permission sets to org users.',                                                                   nonGaTools: [],                                                                                                                                                         tools: ['assign_permission_set'] },
	{ name: 'testing',            alwaysOn: false, label: 'Testing',            description: 'Run Apex unit tests and Agent (bot) tests against the org.',                                                             nonGaTools: [],                                                                                                                                                         tools: ['run_apex_test', 'run_agent_test'] },
	{ name: 'code-analysis',      alwaysOn: false, label: 'Code Analysis',      description: 'Static analysis with Salesforce Code Analyzer: run rules, list/describe rules, query results, create custom rules (non-GA) and XPath generation (non-GA).', nonGaTools: ['create_custom_rule', 'get_ast_nodes_to_generate_xpath'],                                                       tools: ['run_code_analyzer', 'list_code_analyzer_rules', 'describe_code_analyzer_rule', 'query_code_analyzer_results', 'create_custom_rule', 'get_ast_nodes_to_generate_xpath'] },
	{ name: 'aura-experts',       alwaysOn: false, label: 'Aura Experts',       description: 'Aura component analysis and guided Aura→LWC migration.',                                                                 nonGaTools: [],                                                                                                                                                         tools: ['create_aura_blueprint_draft', 'enhance_aura_blueprint_draft', 'orchestrate_aura_migration', 'transition_prd_to_lwc'] },
	{ name: 'lwc-experts',        alwaysOn: false, label: 'LWC Experts',        description: '40+ tools for LWC component authoring, design, LDS guidance, SLDS v2 uplift and migration. Several tools are non-GA.',  nonGaTools: ['explore_slds_blueprints', 'guide_slds_blueprints', 'guide_utam_generation', 'guide_slds_styling', 'explore_slds_styling', 'orchestrate_lwc_slds2_uplift'], tools: ['create_lwc_component', 'enhance_lwc_component', 'apply_lds_guidelines', 'orchestrate_lwc_workflow', 'explore_slds_blueprints', 'guide_slds_blueprints', 'guide_utam_generation', 'guide_slds_styling', 'explore_slds_styling', 'orchestrate_lwc_slds2_uplift', '…36 more GA tools'] },
	{ name: 'mobile',             alwaysOn: false, label: 'Mobile',             description: 'Mobile development: 13+ device-feature tools (barcode, biometrics, calendar, contacts, document scanner, geofencing, location, NFC, payments, AR, offline analysis).', nonGaTools: [],                                                                                                    tools: ['barcode_scanner', 'biometrics', 'calendar', 'contacts', 'document_scanner', 'geofencing', 'location', 'nfc', 'payments', 'offline_analysis', '…3 more'] },
	{ name: 'mobile-core',        alwaysOn: false, label: 'Mobile Core',        description: 'Subset of Mobile: barcode scanner, biometrics, location and offline analysis.',                                          nonGaTools: [],                                                                                                                                                         tools: ['barcode_scanner', 'biometrics', 'location', 'offline_analysis'] },
	{ name: 'devops',             alwaysOn: false, label: 'DevOps',             description: 'DevOps Center integration (11 tools): commit status, checkout, merge-conflict detection/resolution, work item management and branch promotion.', nonGaTools: [],                                                                                                                        tools: ['get_commit_status', 'checkout_branch', 'detect_merge_conflicts', 'resolve_merge_conflicts', 'list_work_items', 'promote_branch', '…5 more'] },
	{ name: 'enrichment',         alwaysOn: false, label: 'Enrichment',         description: 'Metadata enrichment — adds richer semantic context to org metadata for better LLM responses. Tool is non-GA.',          nonGaTools: ['enrich_metadata'],                                                                                                                                tools: ['enrich_metadata'] },
	{ name: 'experts-validation', alwaysOn: false, label: 'Experts Validation', description: 'Production-readiness scoring: validate implementations and score issues against best-practice rubrics.',                 nonGaTools: [],                                                                                                                                                         tools: ['validate_and_optimize', 'score_issues'] },
	{ name: 'scale-products',     alwaysOn: false, label: 'Scale Products',     description: 'Apex performance analysis: scan Apex classes for known antipatterns affecting scalability.',                              nonGaTools: [],                                                                                                                                                         tools: ['scan_apex_class_for_antipatterns'] },
];

const MCP_NONGA_INFO: Record<string, string> = {
	'create_scratch_org':           'Create a new scratch org from a definition file.',
	'delete_org':                   'Permanently delete a scratch org or sandbox.',
	'open_org':                     'Open the default or specified Salesforce org in a browser.',
	'create_org_snapshot':          'Create a snapshot of an existing org configuration for reuse.',
	'create_custom_rule':           'Create a custom static-analysis rule for Code Analyzer using XPath expressions.',
	'get_ast_nodes_to_generate_xpath': 'Get AST nodes to help author the XPath for a custom Code Analyzer rule.',
	'enrich_metadata':              'Enrich Salesforce metadata with deeper semantic context to improve LLM response quality.',
	'explore_slds_blueprints':      'Explore SLDS (Salesforce Lightning Design System) component blueprints and guidelines.',
	'guide_slds_blueprints':        'Receive LLM-guided walkthroughs for implementing SLDS component blueprints.',
	'guide_utam_generation':        'Generate UTAM (UI Test Automation Model) page-object structure and guidance.',
	'guide_slds_styling':           'Get best-practice guidance for SLDS design tokens and styling approaches.',
	'explore_slds_styling':         'Explore available SLDS styling options, design tokens and their values.',
	'orchestrate_lwc_slds2_uplift': 'Orchestrate the full SLDS v2 uplift migration workflow for LWC components.',
};

// ---------------------------------------------------------------------------
// Live MCP toolset discovery (Option C)
//
// Query the user's actually-installed @salesforce/mcp server over the MCP
// stdio protocol, then reconcile the result against the built-in MCP_TOOLSETS
// catalog above. The catalog remains the fallback whenever discovery cannot
// run (no org, npx/network failure, timeout). Two protocol facts shape this:
//   • `tools/list` is FLAT — it carries no toolset grouping, so membership is
//     learned by probing one `--toolsets <name>` at a time.
//   • GA vs non-GA is not exposed per tool, so it is derived by diffing the
//     full `--toolsets all` run against the same run WITHOUT non-GA tools.
// ---------------------------------------------------------------------------

interface JsonRpcMessage {
	jsonrpc: '2.0';
	id?: number;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: unknown;
}

/** Progress and result shown under the Toolsets heading of the MCP tab. */
interface McpDiscoverStatus {
	state: 'progress' | 'done' | 'error';
	message: string;
	checks: McpPrerequisite[];
}

interface McpDiscoveryResult {
	toolsets: McpToolset[];
	nonGaInfo: Record<string, string>;
	probedToolsets: number;
	failedToolsets: string[];
}

/** Why a temporary @salesforce/mcp server gave no tool list, in words the user can act on. */
export function explainMcpServerFailure(failure: {
	kind: 'timeout' | 'exit' | 'spawn' | 'protocol';
	stderr?: string;
	code?: number | null;
	seconds?: number;
}): string {
	const stderr = redactAccessTokens(failure.stderr ?? '');
	if (/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ERR_SOCKET_TIMEOUT)\b/.test(stderr)) {
		return 'npx could not reach the npm registry to download @salesforce/mcp. Check the network, VPN or proxy.';
	}
	if (/\bE40[134]\b/.test(stderr)) {
		return 'the npm registry refused @salesforce/mcp. Check the registry and login in your .npmrc.';
	}
	if (failure.kind === 'timeout') {
		return `the server did not answer within ${failure.seconds ?? '?'} s. The first start is slow (npx download, VS Code just started): try again in a minute.`;
	}
	const lines = stderr.split('\n').map(l => l.trim()).filter(Boolean);
	const detail = lines.find(l => /\berror\b/i.test(l) && !/Warning/.test(l)) ?? lines.pop() ?? '';
	const what = failure.kind === 'spawn' ? 'npx could not be started'
		: failure.kind === 'protocol' ? 'the server refused the MCP handshake'
		: `the server stopped before answering (exit code ${failure.code ?? '?'})`;
	return detail ? `${what}: ${detail.slice(0, 300)}` : `${what}.`;
}

/** @salesforce/mcp needs Node.js ≥20.19.0 or ≥22.12.0. */
export function isSupportedNodeVersion(version: string): boolean {
	const m = version.match(/^v?(\d+)\.(\d+)/);
	if (!m) { return false; }
	const [major, minor] = [Number(m[1]), Number(m[2])];
	return (major === 20 && minor >= 19) || major === 21 || (major === 22 && minor >= 12) || major > 22;
}

/** First line printed by `command`, or null when it cannot be run. */
function readCommandOutput(command: string, cwd: string): Promise<string | null> {
	return new Promise((resolve) => {
		child_process.exec(command, { cwd, timeout: 20000, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout.trim().split('\n')[0]));
	});
}

export interface McpPrerequisite {
	id: 'node' | 'npx' | 'server' | 'org';
	label: string;
	/** Only `error` prevents reading the toolsets. */
	state: 'running' | 'ok' | 'warn' | 'error' | 'skipped';
	detail: string;
}

type McpToolList = { tools: string[] } | { error: string };

/**
 * Checks what "⟳ from server" needs: Node.js, npx, and a server that starts and lists its
 * tools. The default org is optional: listing tools does not contact any org, only using them does.
 * Returns the GA tool names read from the server, or null when a prerequisite failed.
 */
export async function checkMcpPrerequisites(
	cwd: string,
	report: (checks: McpPrerequisite[]) => void,
	withOrg: boolean,
	deps: {
		read: (command: string, cwd: string) => Promise<string | null>;
		list: () => Promise<McpToolList>;
		sf: SfRunner;
	} = {
		read: readCommandOutput,
		list: () => listMcpServerTools('all', false, cwd, MCP_FIRST_START_TIMEOUT_MS),
		sf: runSf,
	},
): Promise<{ gaTools: string[] | null; checks: McpPrerequisite[] }> {
	const checks: McpPrerequisite[] = [
		{ id: 'node',   label: 'Node.js',          state: 'running', detail: 'checking…' },
		{ id: 'npx',    label: 'npx',              state: 'running', detail: 'checking…' },
		{ id: 'server', label: 'Temporary server', state: 'running', detail: 'waiting for Node.js and npx…' },
	];
	if (withOrg) { checks.push({ id: 'org', label: 'Default org', state: 'running', detail: 'checking…' }); }
	const set = (id: McpPrerequisite['id'], state: McpPrerequisite['state'], detail: string): void => {
		Object.assign(checks.find(c => c.id === id) ?? {}, { state, detail });
		report(checks);
	};
	report(checks);

	const orgCheck = async (): Promise<void> => {
		const org = await getConfiguredOrg(cwd, 'target-org', deps.sf);
		if (!org) {
			set('org', 'warn', 'not found with the Salesforce CLI (sf). The list can be read without it, but the tools need one: run "sf config set target-org <alias>".');
			return;
		}
		const access = await checkOrgAccess(org.username, cwd, deps.sf);
		if (access.state === 'valid') { set('org', 'ok', `${org.username}, access token valid`); }
		else { set('org', 'warn', `${org.username}: ${access.message}. The list can be read anyway, but the tools need this access.`); }
	};
	const serverCheck = async (): Promise<string[] | null> => {
		const [node, npx] = await Promise.all([deps.read('node --version', cwd), deps.read('npx --version', cwd)]);
		if (!node) { set('node', 'error', 'not found on the PATH. Install Node.js, then restart VS Code.'); }
		else if (!isSupportedNodeVersion(node)) { set('node', 'error', `${node} is too old: 20.19.0 or 22.12.0 minimum.`); }
		else { set('node', 'ok', node); }
		if (!npx) { set('npx', 'error', 'not found on the PATH. It is installed with Node.js.'); }
		else { set('npx', 'ok', npx); }
		if (checks.some(c => c.state === 'error')) {
			set('server', 'skipped', 'not tested: fix the errors above first.');
			return null;
		}
		set('server', 'running', 'starting @salesforce/mcp… 10 to 30 s, longer the first time.');
		const started = Date.now();
		const result = await deps.list();
		if ('error' in result) { set('server', 'error', result.error); return null; }
		set('server', 'ok', `started and listed ${result.tools.length} tools in ${Math.round((Date.now() - started) / 1000)} s`);
		return result.tools;
	};
	const [gaTools] = await Promise.all([serverCheck(), withOrg ? orgCheck() : undefined]);
	return { gaTools, checks };
}

// The first start may include the npx download, or follow a VS Code restart.
const MCP_FIRST_START_TIMEOUT_MS = 120000;

// Speak just enough of the MCP stdio protocol to call tools/list once and
// return the exposed tool names for the given --toolsets selection, or the
// reason why the server could not be started or queried within the timeout.
// Listing tools contacts no org, so no real org name is needed.
function listMcpServerTools(
	toolsets: string,
	allowNonGa: boolean,
	cwd: string,
	timeoutMs = 60000,
): Promise<McpToolList> {
	return new Promise((resolve) => {
		const args = ['-y', '@salesforce/mcp', '--orgs', 'DEFAULT_TARGET_ORG', '--toolsets', toolsets];
		if (allowNonGa) { args.push('--allow-non-ga-tools'); }

		const isWin = process.platform === 'win32';
		let child: child_process.ChildProcess;
		try {
			// Node refuses to spawn a .cmd shim without a shell on Windows.
			child = isWin
				? child_process.spawn(`npx.cmd ${args.join(' ')}`, { cwd, windowsHide: true, shell: true })
				: child_process.spawn('npx', args, { cwd, windowsHide: true });
		} catch (e) {
			resolve({ error: explainMcpServerFailure({ kind: 'spawn', stderr: String(e) }) });
			return;
		}
		if (!child.stdin || !child.stdout) { resolve({ error: explainMcpServerFailure({ kind: 'spawn' }) }); return; }
		const stdin = child.stdin;

		let settled = false;
		const tools: string[] = [];
		let buf = '';
		let stderr = '';

		const finish = (result: McpToolList) => {
			if (settled) { return; }
			settled = true;
			clearTimeout(timer);
			try { child.kill(); } catch { /* ignore */ }
			resolve(result);
		};
		const timer = setTimeout(
			() => finish({ error: explainMcpServerFailure({ kind: 'timeout', stderr, seconds: timeoutMs / 1000 }) }),
			timeoutMs,
		);

		const send = (msg: JsonRpcMessage) => {
			try { stdin.write(JSON.stringify(msg) + '\n'); } catch { /* ignore */ }
		};

		const handle = (msg: JsonRpcMessage) => {
			if (msg.id === 1) {                       // initialize response
				if (msg.error) { finish({ error: explainMcpServerFailure({ kind: 'protocol', stderr: JSON.stringify(msg.error) }) }); return; }
				send({ jsonrpc: '2.0', method: 'notifications/initialized' });
				send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
			} else if (msg.id === 2 && msg.result) {  // tools/list response (paginated)
				const r = msg.result as { tools?: Array<{ name?: string }>; nextCursor?: string };
				for (const t of r.tools ?? []) { if (t.name) { tools.push(t.name); } }
				if (r.nextCursor) {
					send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: r.nextCursor } });
				} else {
					finish({ tools });
				}
			}
		};

		child.on('error', (e) => finish({ error: explainMcpServerFailure({ kind: 'spawn', stderr: e.message }) }));
		// 'close' rather than 'exit': the last stderr lines carry the reason.
		child.on('close', (code) => finish(tools.length ? { tools } : { error: explainMcpServerFailure({ kind: 'exit', stderr, code }) }));
		stdin.on('error', () => { /* the server is gone: 'close' reports it */ });
		child.stderr?.setEncoding('utf8');
		child.stderr?.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			// MCP stdio framing is newline-delimited JSON; tolerate noise lines.
			buf += chunk;
			let nl: number;
			while ((nl = buf.indexOf('\n')) !== -1) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) { continue; }
				try { handle(JSON.parse(line) as JsonRpcMessage); } catch { /* not a JSON-RPC line */ }
			}
		});

		send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2024-11-05',
				capabilities: {},
				clientInfo: { name: 'salesforce-copilot-inspector', version: '1.0.0' },
			},
		});
	});
}

// Run an async mapper over items with a bounded number of in-flight calls.
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const idx = next++;
			results[idx] = await fn(items[idx]);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

// Discover toolsets/tools/GA-status from the installed server. Returns null on
// total failure (caller then keeps the built-in catalog); on partial failure
// the toolsets that could not be probed keep their built-in definition.
// `gaTools` is the tool list of a server started with every toolset and no non-GA tool.
async function discoverMcpToolsets(gaTools: string[], cwd: string, onProgress: (done: number, total: number) => void): Promise<McpDiscoveryResult | null> {
	// Per-toolset membership (non-GA tools included so we can classify them).
	const names = MCP_TOOLSETS.map(t => t.name);
	let done = 0;
	const probed = await mapWithConcurrency(names, 4, async (name) => {
		const result = await listMcpServerTools(name, true, cwd);
		onProgress(++done, names.length);
		return { name, tools: 'tools' in result ? result.tools : null };
	});
	return buildLiveToolsets(probed, gaTools);
}

/**
 * Turns the tool list of each probed toolset into the live catalog, or null when none could be read.
 * Every server also registers the always-on core tools, so they are listed under `core` only.
 */
export function buildLiveToolsets(
	probed: Array<{ name: string; tools: string[] | null }>,
	gaTools: string[],
): McpDiscoveryResult | null {
	const gaSet = new Set(gaTools);
	const toolsOf = (name: string): string[] => probed.find(p => p.name === name)?.tools ?? [];
	const builtInCore = MCP_TOOLSETS.find(t => t.alwaysOn)?.tools ?? [];
	const coreTools = new Set(toolsOf('core').length > 0 ? toolsOf('core') : builtInCore);

	const failed: string[] = [];
	const discoveredNonGa: Record<string, string> = {};
	const toolsets: McpToolset[] = MCP_TOOLSETS.map((base) => {
		const tools = toolsOf(base.name).filter(t => base.alwaysOn || !coreTools.has(t)).sort();
		if (tools.length === 0) {
			failed.push(base.name);
			return base; // keep the built-in definition for this toolset
		}
		const nonGaTools = tools.filter(t => !gaSet.has(t));
		for (const t of nonGaTools) { discoveredNonGa[t] = MCP_NONGA_INFO[t] ?? ''; }
		return { ...base, tools, nonGaTools };
	});

	if (failed.length === MCP_TOOLSETS.length) { return null; }

	return {
		toolsets,
		nonGaInfo: { ...MCP_NONGA_INFO, ...discoveredNonGa },
		probedToolsets: MCP_TOOLSETS.length - failed.length,
		failedToolsets: failed,
	};
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

export function getTemplate(type: string, name: string): string {
	switch (type) {
		case 'copilot-instructions':
			return [
				'# Copilot Instructions',
				'',
				'Guidelines for GitHub Copilot in this repository.',
				'',
				'## General Guidelines',
				'',
				'- Follow existing code conventions and patterns',
				'- Write clean, readable, and maintainable code',
				'- Prefer explicit over implicit when possible',
				'- Add comments for non-obvious logic',
				'',
				'## Code Style',
				'',
				'- Use meaningful names for variables, functions, and types',
				'- Keep functions small and focused on a single task',
				'- Handle errors gracefully',
				'',
				'## Project Context',
				'',
				'<!-- Add specific context about your project here -->',
			].join('\n');

		case 'instructions':
			return [
				'---',
				'applyTo: "**"',
				'---',
				'',
				`# ${name}`,
				'',
				'<!-- Describe the context and rules for these instructions -->',
				'',
				'## Rules',
				'',
				'- Rule 1',
				'- Rule 2',
				'',
				'## Examples',
				'',
				'<!-- Add examples if helpful -->',
			].join('\n');

		case 'prompt':
			return [
				'---',
				'mode: "ask"',
				`description: "A reusable prompt for ${name}"`,
				'---',
				'',
				`# ${name}`,
				'',
				'<!-- Describe what this prompt does and when to use it -->',
				'',
				'## Instructions',
				'',
				'1. Step one',
				'2. Step two',
				'',
				'## Expected Output',
				'',
				'<!-- Describe the expected result -->',
			].join('\n');

		case 'agent':
			return [
				'---',
				`name: "${name}"`,
				`description: "A custom agent for ${name} tasks"`,
				'tools:',
				'  - editFiles',
				'  - runCommands',
				'  - readFiles',
				'---',
				'',
				`# ${name}`,
				'',
				"<!-- Describe this agent's purpose and capabilities -->",
				'',
				'## Responsibilities',
				'',
				'- Responsibility 1',
				'- Responsibility 2',
				'',
				'## Behavior',
				'',
				'<!-- Define how this agent should behave -->',
			].join('\n');

		case 'agents-md':
			return [
				'# Agents',
				'',
				'This file documents the AI agents configured for this repository.',
				'',
				'## Available Agents',
				'',
				'| Agent | File | Description |',
				'|-------|------|-------------|',
				'| Example | `.vscode/example.agent.md` | An example agent |',
				'',
				'## Usage',
				'',
				'Reference agents in GitHub Copilot Chat using `@agent-name`.',
				'',
				'## Creating a New Agent',
				'',
				'Add a `.agent.md` file in `.vscode/` with the appropriate frontmatter.',
			].join('\n');

		case 'hook': {
			// Lifecycle events: PreToolUse (blocking), PostToolUse, SessionStart,
			// UserPromptSubmit, PreCompact, SubagentStart, SubagentStop, Stop.
			// Only PreToolUse can deny tool calls; all others are observational.
			const hookJson = {
				hooks: {
					PreToolUse: [
						{
							type: 'command',
							command: `./scripts/${name}.sh`,
							timeout: 15,
							windows: `.\\scripts\\${name}.ps1`,
						},
					],
					// Observational — add commands to these arrays as needed:
					PostToolUse:      [] as unknown[],
					SessionStart:     [] as unknown[],
					UserPromptSubmit: [] as unknown[],
					PreCompact:       [] as unknown[],
					SubagentStart:    [] as unknown[],
					SubagentStop:     [] as unknown[],
					Stop:             [] as unknown[],
				},
			};
			// JSON.stringify produces valid JSON; the comment above is TypeScript-only.
			return JSON.stringify(hookJson, null, 2);
		}

		default:
			// personal-agent / claude-agent → same structure as agent
			if (type === 'personal-agent' || type === 'claude-agent') {
				return getTemplate('agent', name);
			}
			// personal-hook → same JSON structure as hook
			if (type === 'personal-hook') {
				return getTemplate('hook', name);
			}
			// personal-instructions, personal-claude-rules → reuse the instructions template
			if (type.startsWith('personal-instructions') || type === 'claude-rules') {
				return [
					'---',
					type === 'personal-claude-rules' || type === 'claude-rules'
						? "paths:\n  - '**'"
						: 'applyTo: "**"',
					'---',
					'',
					`# ${name}`,
					'',
					'<!-- Describe the context and rules for these instructions -->',
					'',
					'## Rules',
					'',
					'- Rule 1',
					'- Rule 2',
				].join('\n');
			}
			// personal-skill → SKILL.md frontmatter
			if (type === 'personal-skill') {
				return [
					'---',
					`name: ${name}`,
					`description: 'Describe what this skill does and when to use it — this is what Copilot matches against'`,
					'---',
					'',
					`## Overview`,
					'',
					`Guidelines for ${name}.`,
					'',
					'## When to use',
					'',
					'<!-- Describe when Copilot should auto-load this skill -->',
				].join('\n');
			}
			// personal-prompt → reuse prompt template
			if (type === 'personal-prompt') {
				return [
					'---',
					'mode: "ask"',
					`description: "A reusable prompt for ${name}"`,
					'---',
					'',
					`# ${name}`,
					'',
					'## Instructions',
					'',
					'1. Step one',
					'2. Step two',
				].join('\n');
			}
			return '';
	}
}

// ---------------------------------------------------------------------------
// Creator items builder
// ---------------------------------------------------------------------------

function getCreatorItems(): CreatorItem[] {
	return CREATORS.map(def => {
		if (!def.needsName) {
			if (def.type === 'salesforce-awesome-skills') {
				const allInstalled = AWESOME_COPILOT_SALESFORCE_SKILLS.every(s =>
					fileExists(workspacePath(`.github/skills/${s.name}/SKILL.md`))
					|| fileExists(workspacePath(`.claude/skills/${s.name}/SKILL.md`))
					|| fileExists(workspacePath(`.agents/skills/${s.name}/SKILL.md`))
				);
				return { ...def, exists: allInstalled };
			}
			if (def.type === 'sf-skills-library') {
				return { ...def, exists: false };
			}
			const p = workspacePath(def.target);
			return { ...def, exists: fileExists(p) };
		}
		return { ...def, exists: false };
	});
}

function getPersonalCreatorItems(): CreatorItem[] {
	return PERSONAL_CREATORS.map(def => {
		if (def.type === 'salesforce-awesome-skills') {
			const personalInstalled = AWESOME_COPILOT_SALESFORCE_SKILLS.every(s =>
				fileExists(path.join(os.homedir(), '.copilot', 'skills', s.name, 'SKILL.md'))
				|| fileExists(path.join(os.homedir(), '.claude', 'skills', s.name, 'SKILL.md'))
				|| fileExists(path.join(os.homedir(), '.agents', 'skills', s.name, 'SKILL.md'))
			);
			return { ...def, exists: personalInstalled };
		}
		if (def.type === 'sf-skills-library') {
			return { ...def, exists: false };
		}
		return { ...def, exists: false };
	});
}

// ---------------------------------------------------------------------------
// Checks runner
// ---------------------------------------------------------------------------
// MCP configuration checker
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Salesforce CLI helpers (MCP tab)
//
// Since `sf org display` redacts the access token, org access is verified with
// `sf org auth show-access-token`. That command returns ONLY the token, so the
// username comes from the CLI's local configuration (target-org + aliases).
// The token itself is never logged, stored or sent to a webview.
// ---------------------------------------------------------------------------

export interface SfRunResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}
export type SfRunner = (args: string, cwd: string) => Promise<SfRunResult>;

/** Runs `sf <args>`. A shell is used on every platform, so Windows resolves sf.cmd by itself. */
const runSf: SfRunner = (args, cwd) => new Promise((resolve) => {
	child_process.exec(`sf ${args}`, { cwd, timeout: 45000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
		resolve({ ok: !err, stdout, stderr: stderr || (err ? err.message : '') });
	});
});

/** Masks anything that looks like a Salesforce access token (<org id>!<secret>). */
export function redactAccessTokens(text: string): string {
	return text.replace(/\b00D[A-Za-z0-9]{12,15}![^\s"',\\]+/g, '[access token hidden]');
}

/** True when an org username/alias can be placed between double quotes in a shell command. */
export function isSafeOrgName(org: string): boolean {
	return /^[\w.@+][\w.@+ -]*$/.test(org);
}

function parseSfJson(stdout: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(stdout) as unknown;
		return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
	} catch { return null; }
}

/** Reads the username behind the configured default org from `sf config get` + `sf alias list` output. */
export function resolveOrgFromCliOutput(configStdout: string, aliasStdout: string): { username: string; alias?: string } | null {
	const config = parseSfJson(configStdout)?.result as Array<{ value?: string }> | undefined;
	const value = Array.isArray(config) ? config[0]?.value : undefined;
	if (!value) { return null; }
	const aliases = parseSfJson(aliasStdout)?.result as Array<{ alias?: string; value?: string }> | undefined;
	const match = Array.isArray(aliases) ? aliases.find(a => a.alias === value) : undefined;
	return match?.value ? { username: match.value, alias: value } : { username: value };
}

async function getConfiguredOrg(
	cwd: string,
	key: 'target-org' | 'target-dev-hub' = 'target-org',
	run: SfRunner = runSf,
): Promise<{ username: string; alias?: string } | null> {
	const [config, aliases] = await Promise.all([run(`config get ${key} --json`, cwd), run('alias list --json', cwd)]);
	return resolveOrgFromCliOutput(config.stdout, aliases.stdout);
}

export interface OrgAccess {
	/** valid: token refreshed · stale: session could not be refreshed · unsupported: CLI too old · error: no usable authorization */
	state: 'valid' | 'stale' | 'unsupported' | 'error';
	message: string;
}

/**
 * Interprets `sf org auth show-access-token --json`. The command exits 0 even when the
 * session could not be refreshed and only adds a warning, so the warnings must be read.
 */
export function readOrgAccess(result: SfRunResult): OrgAccess {
	const json = parseSfJson(result.stdout);
	const token = (json?.result as { accessToken?: string } | undefined)?.accessToken;
	if (result.ok && json?.status === 0 && token) {
		const warnings = Array.isArray(json.warnings) ? json.warnings.map(String) : [];
		return warnings.some(w => /unable to refresh|may be stale/i.test(w))
			? { state: 'stale', message: 'the org session could not be refreshed (expired login or no network)' }
			: { state: 'valid', message: 'access token valid' };
	}
	const raw = typeof json?.message === 'string' ? json.message : result.stderr;
	if (/not a sf command|command .*not found/i.test(raw) && /show-access-token|org[ :]auth/i.test(raw)) {
		return { state: 'unsupported', message: 'this Salesforce CLI has no "sf org auth show-access-token" command, run "sf update"' };
	}
	const text = redactAccessTokens(raw)
		.split('\n').map(l => l.trim())
		.filter(l => l && !/^(Parsing --|See more help|Command failed:|\(node:|\(Use `node|»?\s*Warning:)/i.test(l))
		.join(' ');
	return { state: 'error', message: text || 'the Salesforce CLI returned no answer' };
}

async function checkOrgAccess(org: string, cwd: string, run: SfRunner = runSf): Promise<OrgAccess> {
	if (!isSafeOrgName(org)) { return { state: 'error', message: `invalid org name: ${org}` }; }
	return readOrgAccess(await run(`org auth show-access-token --target-org "${org}" --json`, cwd));
}

// ---------------------------------------------------------------------------
// "Install for Workspace" (MCP tab)
// ---------------------------------------------------------------------------

export type McpInstallTarget = 'vscode' | 'claudecode';

export interface McpInstallLogEntry {
	time: number;
	level: 'title' | 'info' | 'cmd' | 'ok' | 'warn' | 'error';
	text: string;
}

const MCP_INSTALL_TARGETS: Record<McpInstallTarget, { label: string; rel: string; key: 'servers' | 'mcpServers'; next: string }> = {
	vscode: {
		label: 'Install for Workspace (VS Code)', rel: '.vscode/mcp.json', key: 'servers',
		next: 'Next: click Start above the server in .vscode/mcp.json, or run "MCP: List Servers" from the Command Palette.',
	},
	claudecode: {
		label: 'Install for Workspace (Claude Code)', rel: '.mcp.json', key: 'mcpServers',
		next: 'Next: start "claude" in this folder and approve the server, then check it with /mcp.',
	},
};

const MCP_SERVER_NAME = 'Salesforce DX';

/**
 * Adds or replaces the "Salesforce DX" entry in an existing config text (null = no file yet).
 * Throws when the existing text is not valid, so a broken file is never overwritten.
 */
export function mergeMcpConfig(
	target: McpInstallTarget,
	existingText: string | null,
	args: string[],
): { text: string; replaced: boolean; otherServers: string[]; commentsLost: boolean } {
	const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
	const key = MCP_INSTALL_TARGETS[target].key;
	const source = (existingText ?? '').replace(/^\uFEFF/, '');
	const stripped = stripJsonComments(source);
	const existing: unknown = stripped.trim() ? JSON.parse(stripped) : {};
	if (!isObject(existing)) { throw new Error('the file does not contain a JSON object'); }
	const servers = existing[key] ?? {};
	if (!isObject(servers)) { throw new Error(`"${key}" is not a JSON object`); }

	const entry = target === 'vscode' ? { type: 'stdio', command: 'npx', args } : { command: 'npx', args };
	return {
		text: JSON.stringify({ ...existing, [key]: { ...servers, [MCP_SERVER_NAME]: entry } }, null, 2),
		replaced: MCP_SERVER_NAME in servers,
		otherServers: Object.keys(servers).filter(n => n !== MCP_SERVER_NAME),
		commentsLost: stripped !== source,
	};
}

/** Whole treatment behind the two install buttons. Every step is reported through `log`. */
export async function installMcpServer(
	root: string,
	options: { target: McpInstallTarget; toolsets: string[]; tools: string[]; allowNonGa: boolean },
	log: (level: McpInstallLogEntry['level'], text: string) => void,
	run: SfRunner = runSf,
): Promise<{ ok: true; file: string; username: string } | { ok: false; message: string }> {
	const { target, toolsets, tools, allowNonGa } = options;
	const { label, rel, key, next } = MCP_INSTALL_TARGETS[target];
	const fail = (message: string): { ok: false; message: string } => {
		log('error', `${message} Nothing was written.`);
		return { ok: false, message };
	};

	log('title', label);
	if (toolsets.length === 0 && tools.length === 0) {
		return fail('Select at least one toolset or tool before installing.');
	}
	log('info', `Selection: toolsets ${toolsets.join(', ') || 'none'} · tools ${tools.join(', ') || 'none'} · non-GA tools ${allowNonGa ? 'allowed' : 'not allowed'}`);

	log('cmd', 'sf config get target-org --json');
	log('cmd', 'sf alias list --json');
	const org = await getConfiguredOrg(root, 'target-org', run);
	if (!org) {
		return fail('No default org found. Set one with "sf config set target-org <alias>", or log in with "sf org login web --set-default".');
	}
	log('ok', `Default org: ${org.username}${org.alias ? ` (alias ${org.alias})` : ''}`);

	log('cmd', `sf org auth show-access-token --target-org "${org.username}" --json`);
	const access = await checkOrgAccess(org.username, root, run);
	if (access.state === 'error') {
		return fail(`No access to ${org.username}: ${access.message}${/[.?!]$/.test(access.message) ? '' : '.'}`);
	}
	if (access.state === 'valid') {
		log('ok', 'Access token valid. Its value is not displayed and not written to any file.');
	} else {
		log('warn', `Org access not confirmed: ${access.message}. The configuration is written anyway${access.state === 'stale' ? '; if the server cannot connect, run "sf org login web"' : ''}.`);
	}

	const args = ['-y', '@salesforce/mcp', '--orgs', org.username];
	if (toolsets.length > 0) { args.push('--toolsets', toolsets.join(',')); }
	if (tools.length > 0)    { args.push('--tools',    tools.join(',')); }
	if (allowNonGa)          { args.push('--allow-non-ga-tools'); }

	const file = path.join(root, ...rel.split('/'));
	try {
		const existingText = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
		let merged: ReturnType<typeof mergeMcpConfig>;
		try {
			merged = mergeMcpConfig(target, existingText, args);
		} catch (e) {
			return fail(`${rel} could not be read as JSON (${(e as Error).message}). Fix or delete it, then try again.`);
		}
		log('info', existingText === null
			? `${rel} does not exist: creating it`
			: `${rel} exists: ${merged.replaced ? 'replacing' : 'adding'} "${MCP_SERVER_NAME}" under "${key}"` +
			  (merged.otherServers.length ? `, keeping ${merged.otherServers.join(', ')}` : ''));
		if (merged.commentsLost) { log('warn', `The comments of ${rel} are not preserved.`); }
		log('info', `Server command: npx ${args.join(' ')}`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, merged.text, 'utf8');
	} catch (e) {
		return fail(`Failed to write ${rel}: ${(e as Error).message}.`);
	}
	log('ok', `${rel} written`);
	log('info', next);
	return { ok: true, file, username: org.username };
}

function checkMcpConfig(workspaceRoot?: string): McpFileResult[] {
	const home = os.homedir();
	const candidates: Array<{ rel: string; full: string; scope: 'workspace' | 'personal' }> = [];

	if (workspaceRoot) {
		candidates.push({ rel: '.mcp.json',        full: path.join(workspaceRoot, '.mcp.json'),               scope: 'workspace' });
		candidates.push({ rel: '.vscode/mcp.json', full: path.join(workspaceRoot, '.vscode', 'mcp.json'),     scope: 'workspace' });
	}
	candidates.push({ rel: '~/.claude/mcp.json',   full: path.join(home, '.claude', 'mcp.json'),              scope: 'personal' });

	return candidates.map(c => {
		if (!fileExists(c.full)) {
			return { relPath: c.rel, fullPath: c.full, exists: false, scope: c.scope, hasSalesforceMcp: false, servers: [] };
		}
		try {
			const raw = fs.readFileSync(c.full, 'utf8');
			const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
			// Claude Code: { mcpServers: { name: { command, args[] } } }
			// VS Code:     { servers:    { name: { type, command, args[] } } }
			const serverMap = (parsed.mcpServers ?? parsed.servers ?? {}) as Record<string, { command?: string; args?: string[] }>;
			const servers: McpServerEntry[] = [];
			let hasSalesforceMcp = false;

			for (const [name, cfg] of Object.entries(serverMap)) {
				const args: string[] = cfg.args ?? [];
				if (!args.some(a => a.includes('@salesforce/mcp'))) { continue; }
				hasSalesforceMcp = true;

				const orgs: string[] = [];
				const orgsIdx = args.indexOf('--orgs');
				if (orgsIdx !== -1 && orgsIdx + 1 < args.length) { orgs.push(args[orgsIdx + 1]); }

				const toolsets: string[] = [];
				const tsIdx = args.indexOf('--toolsets');
				if (tsIdx !== -1 && tsIdx + 1 < args.length) {
					toolsets.push(...args[tsIdx + 1].split(',').map(s => s.trim()).filter(Boolean));
				}

				const tools: string[] = [];
				const toolsIdx = args.indexOf('--tools');
				if (toolsIdx !== -1 && toolsIdx + 1 < args.length) {
					tools.push(...args[toolsIdx + 1].split(',').map(s => s.trim()).filter(Boolean));
				}

				const allowNonGa = args.includes('--allow-non-ga-tools');
				servers.push({ name, orgs, toolsets, tools, allowNonGa });
			}
			return { relPath: c.rel, fullPath: c.full, exists: true, scope: c.scope, hasSalesforceMcp, servers };
		} catch {
			return { relPath: c.rel, fullPath: c.full, exists: true, scope: c.scope, hasSalesforceMcp: false, servers: [] };
		}
	});
}

// Extract the launch command/args for the @salesforce/mcp entry in a config
// file, so we can spawn the exact server the user configured (not a
// reconstructed one) for the "Run Server" feature.
function readMcpServerLaunchSpec(filePath: string): { command: string; args: string[] } | null {
	if (!fileExists(filePath)) { return null; }
	try {
		const raw = fs.readFileSync(filePath, 'utf8');
		const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
		const serverMap = (parsed.mcpServers ?? parsed.servers ?? {}) as Record<string, { command?: string; args?: string[] }>;
		for (const cfg of Object.values(serverMap)) {
			const args = cfg.args ?? [];
			if (args.some(a => a.includes('@salesforce/mcp'))) {
				return { command: cfg.command ?? 'npx', args };
			}
		}
	} catch { /* fall through */ }
	return null;
}

// ---------------------------------------------------------------------------

async function runAllChecks(): Promise<CheckResult[]> {
	const results: CheckResult[] = [];

	// --- Instructions ---
	const githubInstr = workspacePath('.github/copilot-instructions.md');
	const githubInstrExists = fileExists(githubInstr);
	results.push({
		id: 'github-instructions',
		category: 'Instructions',
		name: '.github/copilot-instructions.md',
		status: githubInstrExists ? 'ok' : 'missing',
		message: githubInstrExists
			? 'GitHub Copilot instructions found'
			: 'No .github/copilot-instructions.md — primary instructions file missing',
		path: githubInstrExists ? githubInstr : undefined,
	});

	const rootInstr = workspacePath('copilot-instructions.md');
	if (fileExists(rootInstr)) {
		results.push({
			id: 'root-instructions',
			category: 'Instructions',
			name: 'copilot-instructions.md (root)',
			status: 'ok',
			message: 'Root-level Copilot instructions found',
			path: rootInstr,
		});
	}

	// --- SKILL.md files in all workspace skill locations (.github/skills/, .claude/skills/, .agents/skills/) ---
	let totalSkillFiles = 0;
	for (const skillsPath of ['.github/skills', '.claude/skills', '.agents/skills']) {
		const skillFiles = await vscode.workspace.findFiles(`${skillsPath}/**/SKILL.md`, '**/node_modules/**', 100);
		for (const f of skillFiles) {
			totalSkillFiles++;
			results.push({
				id: `skill-${f.fsPath}`,
				category: 'Skills',
				name: path.basename(path.dirname(f.fsPath)),
				status: 'ok',
				message: vscode.workspace.asRelativePath(f),
				path: f.fsPath,
			});
		}
	}
	if (totalSkillFiles === 0) {
		results.push({
			id: 'no-skill-files',
			category: 'Skills',
			name: 'SKILL.md files',
			status: 'info',
			message: 'No project skills found in .github/skills/, .claude/skills/, or .agents/skills/ — install via the Create tab',
		});
	}

	// --- Personal skills (~/.copilot/skills/, ~/.claude/skills/, ~/.agents/skills/) ---
	for (const skillsDir of ['.copilot/skills', '.claude/skills', '.agents/skills'].map(d => path.join(os.homedir(), d))) {
		if (fileExists(skillsDir)) {
			try {
				const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
				for (const entry of entries) {
					if (entry.isDirectory()) {
						const skillMd = path.join(skillsDir, entry.name, 'SKILL.md');
						if (fileExists(skillMd)) {
							results.push({
								id: `skill-personal-${skillMd}`,
								category: 'Skills',
								name: entry.name,
								status: 'ok',
								message: `~/${path.relative(os.homedir(), skillMd).replace(/\\/g, '/')}`,
								path: skillMd,
							});
						}
					}
				}
			} catch { /* unreadable */ }
		}
	}

	// --- .instructions.md files ---
	const instrFiles = await vscode.workspace.findFiles('**/*.instructions.md', '**/node_modules/**', 50);
	if (instrFiles.length > 0) {
		for (const f of instrFiles) {
			results.push({
				id: `instr-${f.fsPath}`,
				category: 'Instructions',
				name: path.basename(f.fsPath),
				status: 'ok',
				message: vscode.workspace.asRelativePath(f),
				path: f.fsPath,
			});
		}
	} else {
		results.push({
			id: 'no-instructions-files',
			category: 'Instructions',
			name: '*.instructions.md files',
			status: 'info',
			message: 'No .instructions.md files found in workspace',
		});
	}

	// --- .prompt.md files ---
	const promptFiles = await vscode.workspace.findFiles('**/*.prompt.md', '**/node_modules/**', 50);
	if (promptFiles.length > 0) {
		for (const f of promptFiles) {
			results.push({
				id: `prompt-${f.fsPath}`,
				category: 'Prompts',
				name: path.basename(f.fsPath),
				status: 'ok',
				message: vscode.workspace.asRelativePath(f),
				path: f.fsPath,
			});
		}
	} else {
		results.push({
			id: 'no-prompt-files',
			category: 'Prompts',
			name: '*.prompt.md files',
			status: 'info',
			message: 'No .prompt.md files found in workspace',
		});
	}

	// --- .agent.md files ---
	const agentFiles = await vscode.workspace.findFiles('**/*.agent.md', '**/node_modules/**', 50);
	if (agentFiles.length > 0) {
		for (const f of agentFiles) {
			results.push({
				id: `agent-${f.fsPath}`,
				category: 'Agents',
				name: path.basename(f.fsPath),
				status: 'ok',
				message: vscode.workspace.asRelativePath(f),
				path: f.fsPath,
			});
		}
	} else {
		results.push({
			id: 'no-agent-files',
			category: 'Agents',
			name: '*.agent.md files',
			status: 'info',
			message: 'No .agent.md files found in workspace',
		});
	}

	const agentsMd = workspacePath('AGENTS.md');
	const agentsMdExists = fileExists(agentsMd);
	results.push({
		id: 'agents-md',
		category: 'Agents',
		name: 'AGENTS.md',
		status: agentsMdExists ? 'ok' : 'info',
		message: agentsMdExists ? 'AGENTS.md found in workspace root' : 'No AGENTS.md in workspace root',
		path: agentsMdExists ? agentsMd : undefined,
	});

	// --- Copilot Hooks ---
	const copilotHookFiles = await vscode.workspace.findFiles('.github/hooks/*.json', '**/node_modules/**', 20);
	const claudeSettings  = workspacePath('.claude/settings.json');
	const claudeLocal     = workspacePath('.claude/settings.local.json');
	const hookSources: { label: string; p: string | undefined; isFile: boolean }[] = [
		...copilotHookFiles.map(f => ({ label: vscode.workspace.asRelativePath(f), p: f.fsPath, isFile: true })),
		{ label: '.claude/settings.json',       p: claudeSettings, isFile: false },
		{ label: '.claude/settings.local.json', p: claudeLocal,    isFile: false },
	];
	let copilotHooksFound = 0;
	for (const src of hookSources) {
		if (!src.p || !fileExists(src.p)) { continue; }
		try {
			const raw = fs.readFileSync(src.p, 'utf8');
			const parsed = JSON.parse(raw) as { hooks?: Record<string, unknown[]> };
			if (!parsed.hooks || Object.keys(parsed.hooks).length === 0) {
				if (!src.isFile) { continue; }   // skip empty claude settings silently
			}
			const events = Object.keys(parsed.hooks ?? {});
			const activeEvents = events.filter(ev => Array.isArray(parsed.hooks![ev]) && (parsed.hooks![ev] as unknown[]).length > 0);
			copilotHooksFound++;
			results.push({
				id: `copilot-hook-${src.p}`,
				category: 'Copilot Hooks',
				name: path.basename(src.p),
				status: activeEvents.length > 0 ? 'ok' : 'info',
				message: activeEvents.length > 0
					? `Active events: ${activeEvents.join(', ')}`
					: `Defined but no active commands — events: ${events.join(', ')}`,
				path: src.p,
			});
		} catch {
			copilotHooksFound++;
			results.push({
				id: `copilot-hook-err-${src.p}`,
				category: 'Copilot Hooks',
				name: path.basename(src.p),
				status: 'warn',
				message: 'Hook file exists but could not be parsed as JSON',
				path: src.p,
			});
		}
	}
	if (copilotHooksFound === 0) {
		results.push({
			id: 'no-copilot-hooks',
			category: 'Copilot Hooks',
			name: 'Hook files',
			status: 'info',
			message: 'No hook files found — add .github/hooks/*.json or configure .claude/settings.json',
		});
	}

	// --- Extensions ---
	// Use getExtension() first; fall back to searching vscode.extensions.all
	// because VS Code ≥1.99 ships Copilot as a built-in extension that may not
	// be found by getExtension() even though it appears "installed" in the UI.
	const copilotExt = vscode.extensions.getExtension('GitHub.copilot')
		?? vscode.extensions.all.find(e => e.id.toLowerCase() === 'github.copilot');
	const chatExt = vscode.extensions.getExtension('GitHub.copilot-chat')
		?? vscode.extensions.all.find(e => e.id.toLowerCase() === 'github.copilot-chat');

	// GitHub.copilot is officially deprecated by Microsoft:
	// "This extension is deprecated. Use the GitHub Copilot Chat extension instead."
	// In VS Code ≥1.99 it is bundled as a built-in and may show as green in the
	// Extensions panel while being undetectable via the marketplace extension API.
	results.push({
		id: 'copilot-ext',
		category: 'Extensions',
		name: 'GitHub Copilot',
		status: copilotExt ? 'warn' : 'ok',
		message: copilotExt
			? `v${(copilotExt.packageJSON as { version?: string }).version ?? '—'} — deprecated by Microsoft: "Use the GitHub Copilot Chat extension instead." Safe to uninstall.`
			: chatExt
				? 'Deprecated — not needed. In VS Code ≥1.99 Copilot is built into the editor; GitHub Copilot Chat provides all features.'
				: 'Deprecated extension — not installed. Install GitHub Copilot Chat instead.',
	});

	results.push({
		id: 'copilot-chat-ext',
		category: 'Extensions',
		name: 'GitHub Copilot Chat',
		status: chatExt ? 'ok' : 'warn',
		message: chatExt
			? `Installed — v${(chatExt.packageJSON as { version?: string }).version ?? '—'}. Provides inline completions, chat, agent mode, and slash commands.`
			: 'Not installed — install GitHub Copilot Chat from the VS Code Marketplace (replaces the deprecated GitHub Copilot extension).',
	});

	// --- Settings ---
	const vscodeSettings = workspacePath('.vscode/settings.json');
	if (fileExists(vscodeSettings)) {
		try {
			const raw = fs.readFileSync(vscodeSettings!, 'utf8');
			const parsed = JSON.parse(stripJsonComments(raw));
			const hasCopilot = Object.keys(parsed).some(k =>
				k.startsWith('github.copilot') || k.startsWith('copilot'));
			results.push({
				id: 'workspace-settings',
				category: 'Settings',
				name: '.vscode/settings.json',
				status: hasCopilot ? 'ok' : 'info',
				message: hasCopilot
					? 'Workspace settings contain Copilot configuration'
					: 'Workspace settings exist — no Copilot keys detected',
				path: vscodeSettings,
			});
		} catch {
			results.push({
				id: 'workspace-settings-error',
				category: 'Settings',
				name: '.vscode/settings.json',
				status: 'warn',
				message: 'Settings file exists but could not be parsed',
				path: vscodeSettings,
			});
		}
	} else {
		results.push({
			id: 'no-workspace-settings',
			category: 'Settings',
			name: '.vscode/settings.json',
			status: 'info',
			message: 'No workspace settings.json found',
		});
	}

	// Compute scope badge for each result
	const home = os.homedir();
	for (const r of results) {
		if (r.path) {
			r.scope = r.path.startsWith(home) ? 'personal' : 'workspace';
		} else if (r.category !== 'Extensions') {
			r.scope = 'workspace';
		}
	}

	return results;
}

// ---------------------------------------------------------------------------
// WebviewView Provider
// ---------------------------------------------------------------------------

class CopilotChecksViewProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'copilotChecksView';

	private _view?: vscode.WebviewView;
	private _lastChecks: CheckResult[] = [];
	// Live toolset discovery (Option C). Cached in memory for the session;
	// falls back to the built-in MCP_TOOLSETS catalog until a discovery runs.
	private _liveToolsets?: McpToolset[];
	private _liveNonGaInfo?: Record<string, string>;
	private _toolsetSource: 'live' | 'builtin' = 'builtin';
	private _discoveredAt?: number;
	private _discovering = false;
	private _discoverStatus: McpDiscoverStatus | null = null;
	// "Run Server" — manually-launched, long-lived test instances of a
	// configured @salesforce/mcp server, keyed by the config file's full path.
	private _runningServers: Map<string, { child: child_process.ChildProcess; intentionalStop: boolean }> = new Map();
	private _mcpOutput?: vscode.OutputChannel;
	// "Install for Workspace" log, kept here so it survives a webview reload.
	private _mcpInstallLog: McpInstallLogEntry[] = [];
	private _mcpInstalling = false;
	// Config file written by the last install: the tab restores its selection from it.
	private _mcpLastInstalled?: string;

	constructor(private readonly _extensionUri: vscode.Uri) {}

	private get mcpOutput(): vscode.OutputChannel {
		if (!this._mcpOutput) {
			this._mcpOutput = vscode.window.createOutputChannel('Salesforce MCP — Run Server');
		}
		return this._mcpOutput;
	}

	// Kill any manually-launched servers when the extension deactivates.
	public disposeRunningServers(): void {
		for (const { child } of this._runningServers.values()) {
			try { child.kill(); } catch { /* ignore */ }
		}
		this._runningServers.clear();
		this._mcpOutput?.dispose();
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	) {
		this._view = webviewView;

		webviewView.webview.options = {
			enableScripts: true,
			localResourceRoots: [this._extensionUri],
		};

		webviewView.webview.html = this._getHtml(webviewView.webview);

		webviewView.webview.onDidReceiveMessage(async (data) => {
			switch (data.type) {
				case 'refresh':
					await this._sendAll(webviewView.webview);
					break;
				case 'openFile': {
					const check = this._lastChecks[data.index as number];
					if (check?.path) {
						vscode.window.showTextDocument(vscode.Uri.file(check.path));
					}
					break;
				}
				case 'deleteFile': {
					const check = this._lastChecks[data.index as number];
					if (!check?.path) { break; }
					const target = deleteTargetFor(check.path);
					const label = target === check.path
						? path.basename(target)
						: `${path.basename(target)}/ (skill folder with SKILL.md, references/, assets/)`;
					const answer = await vscode.window.showWarningMessage(
						`Delete "${label}"? This cannot be undone.`,
						{ modal: true },
						'Delete'
					);
					if (answer === 'Delete') {
						try {
							fs.rmSync(target, { recursive: true, force: true });
							await this._sendAll(webviewView.webview);
						} catch (e) {
							vscode.window.showErrorMessage(`Failed to delete: ${(e as Error).message}`);
						}
					}
					break;
				}
				case 'createFile':
					await this._handleCreate(webviewView.webview, data.fileType as string);
					break;
				case 'initProjectPreview': {
					const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
					if (!root) {
						webviewView.webview.postMessage({ type: 'initProjectPreview', error: 'No workspace folder open.' });
						break;
					}
					const info = readSfdxProjectInfo(root);
					webviewView.webview.postMessage({
						type: 'initProjectPreview',
						workspace: path.basename(root),
						isSfdxProject: info.isSfdxProject,
						apiVersion: info.apiVersion,
						packageDir: info.packageDir,
						files: previewProjectInit(root, getProjectInitFiles(info)),
					});
					break;
				}
				case 'initProjectCreate': {
					const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
					if (!root) { break; }
					const result = createProjectInitFiles(root, getProjectInitFiles(readSfdxProjectInfo(root)), (data.paths as string[]) ?? []);
					webviewView.webview.postMessage({ type: 'initProjectResult', ...result });
					if (result.failed.length > 0) {
						vscode.window.showErrorMessage(`Project configuration: ${result.failed.length} file(s) could not be created — ${result.failed.map(f => f.path).join(', ')}`);
					}
					if (result.created.includes('AGENTS.md')) {
						const open = await vscode.window.showInformationMessage(
							`Project configuration: ${result.created.length} file(s) created. Complete the TODO line in AGENTS.md.`,
							'Open AGENTS.md',
						);
						if (open) { await vscode.window.showTextDocument(vscode.Uri.file(path.join(root, 'AGENTS.md'))); }
					}
					await this._sendAll(webviewView.webview);
					break;
				}
				case 'checkSkill': {
					const idx = data.index as number;
					const skillName = data.skillName as string;
					const check = this._lastChecks[idx];
					if (!check?.path) { break; }
					const dirPath = path.dirname(check.path);
					const result = validateSkillLocal(skillName, dirPath);
					const status = result.errors.length > 0 ? 'err' : result.warnings.length > 0 ? 'warn' : 'ok';
					// Open the dedicated report panel in the editor
					const report = SkillValidationReportPanel.createOrShow(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
					await report.checkSkill(skillName);
					// Send inline result back to the sidebar for badge update
					webviewView.webview.postMessage({ type: 'checkSkillResult', skillName, status, errors: result.errors, warnings: result.warnings });
					break;
				}
				case 'openSummary':
					SummaryPanel.createOrShow(this._lastChecks, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
					break;
				case 'openSkillUsage':
					SkillUsagePanel.createOrShow(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
					break;
				case 'showMcpFile': {
					const filePath = data.path as string;
					if (filePath) {
						try {
							const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
							await vscode.window.showTextDocument(doc);
						} catch {
							vscode.window.showErrorMessage(`Could not open: ${filePath}`);
						}
					}
					break;
				}
				case 'checkMcpServer':
					this._checkMcpServer(webviewView.webview, data.path as string);
					break;
				case 'runMcpServer':
					await this._runMcpServer(webviewView.webview, data.path as string);
					break;
				case 'stopMcpServer':
					this._stopMcpServer(webviewView.webview, data.path as string);
					break;
				case 'installMcp':
					await this._handleInstallMcp(
						webviewView.webview,
						data.target as McpInstallTarget,
						data.toolsets as string[],
						data.tools as string[],
						!!data.allowNonGa,
					);
					break;
				case 'clearMcpInstallLog':
					this._mcpInstallLog = [];
					this._postMcpInstallLog(webviewView.webview);
					break;
				case 'discoverMcpToolsets':
					await this._handleDiscoverMcp(webviewView.webview, false);
					break;
				case 'testMcpDiscovery':
					await this._handleDiscoverMcp(webviewView.webview, true);
					break;
				case 'ready':
					await this._sendAll(webviewView.webview);
					break;
			}
		});
		// Do NOT call _sendAll here — the webview posts 'ready' when its JS is
		// loaded, which triggers _sendAll. Calling it here races with HTML load.
	}

	public refresh() {
		if (this._view) {
			this._sendAll(this._view.webview);
		}
	}

	private async _sendAll(webview: vscode.Webview) {
		webview.postMessage({ type: 'loading' });
		try {
			this._lastChecks = await runAllChecks();
		} catch (e) {
			console.error('[copilot-checks] runAllChecks failed:', e);
			this._lastChecks = [];
		}
		const creators = getCreatorItems();
		const personalCreators = getPersonalCreatorItems();
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		const mcpFiles = checkMcpConfig(root);
		webview.postMessage({
			type: 'data', checks: this._lastChecks, creators, personalCreators, homeDir: os.homedir(), mcpFiles,
			mcpToolsets: this._liveToolsets ?? MCP_TOOLSETS,
			mcpNonGaInfo: this._liveNonGaInfo ?? MCP_NONGA_INFO,
			mcpToolsetSource: this._toolsetSource,
			mcpDiscoveredAt: this._discoveredAt,
			mcpRunningPaths: Array.from(this._runningServers.keys()),
			mcpDiscover: this._discoverStatus,
			mcpInstallLog: this._mcpInstallLog,
			mcpInstalling: this._mcpInstalling,
			mcpLastInstalled: this._mcpLastInstalled,
		});
	}

	private async _handleCreate(webview: vscode.Webview, fileType: string) {
		if (fileType === 'salesforce-awesome-skills') {
			await this._installAwesomeCopilotSkills(webview);
			return;
		}
		if (fileType === 'sf-skills-library') {
			this._openSfSkillsLibrary();
			return;
		}

		const def = CREATORS.find(c => c.type === fileType) ?? PERSONAL_CREATORS.find(c => c.type === fileType);
		if (!def) { return; }

		const isPersonal = def.target.startsWith('~/');
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		if (!isPersonal && !root) {
			vscode.window.showErrorMessage('No workspace folder open.');
			return;
		}

		let name = '';
		if (def.needsName) {
			const input = await vscode.window.showInputBox({
				prompt: def.namePrompt,
				placeHolder: def.namePlaceholder,
				validateInput: v => (v.trim() ? undefined : 'Name cannot be empty'),
			});
			if (input === undefined) { return; }   // user cancelled
			name = input.trim().replace(/[^a-zA-Z0-9_-]/g, '-');
		}

		const relativePath = def.target.replace('{name}', name);
		const fullPath = isPersonal
			? path.join(os.homedir(), relativePath.slice(2))   // strip leading ~/
			: path.join(root!, relativePath);
		const uri = vscode.Uri.file(fullPath);

		if (!fileExists(fullPath)) {
			try {
				fs.mkdirSync(path.dirname(fullPath), { recursive: true });
				fs.writeFileSync(fullPath, getTemplate(fileType, name), 'utf8');
			} catch (e) {
				vscode.window.showErrorMessage(`Failed to create file: ${String(e)}`);
				return;
			}
		}

		await vscode.window.showTextDocument(uri);
		await this._sendAll(webview);   // refresh all tabs
	}

	private async _installAwesomeCopilotSkills(webview: vscode.Webview) {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

		const location = await vscode.window.showQuickPick([
			{ label: '$(root-folder) Project', description: '.github/skills/  — team-shared in repository', value: 'project' as const },
			{ label: '$(home) Personal',        description: '~/.copilot/skills/  — available in every workspace', value: 'personal' as const },
		], { title: 'Where to install Salesforce skills?', placeHolder: 'Choose installation location' });
		if (!location) { return; }

		const baseSkillsDir = location.value === 'personal'
			? path.join(os.homedir(), '.copilot', 'skills')
			: root ? path.join(root, '.github', 'skills') : null;

		if (!baseSkillsDir) {
			vscode.window.showErrorMessage('No workspace folder open (required for project install).');
			return;
		}

		let installed = 0;
		let failed = 0;

		await vscode.window.withProgress({
			location: vscode.ProgressLocation.Notification,
			title: 'Installing Salesforce Skills',
			cancellable: false,
		}, async (progress) => {
			const step = Math.floor(100 / AWESOME_COPILOT_SALESFORCE_SKILLS.length);
			for (const skill of AWESOME_COPILOT_SALESFORCE_SKILLS) {
				progress.report({ message: `Downloading ${skill.label}…`, increment: step });
				try {
					const content = await fetchUrl(skill.rawUrl);
					// Skills go in {location}/{name}/SKILL.md (open agentskills.io spec).
					// The SKILL.md already contains its own name/description frontmatter — do NOT wrap it.
					const targetPath = path.join(baseSkillsDir, skill.name, 'SKILL.md');
					fs.mkdirSync(path.dirname(targetPath), { recursive: true });
					fs.writeFileSync(targetPath, content, 'utf8');
					installed++;
				} catch (e) {
					failed++;
					console.error(`Failed to download ${skill.name}:`, e);
				}
			}
		});

		const dest = location.value === 'personal' ? '~/.copilot/skills/' : '.github/skills/';
		if (installed > 0) {
			vscode.window.showInformationMessage(
				`✓ Installed ${installed} Salesforce skill${installed > 1 ? 's' : ''} in ${dest}`
			);
			await this._sendAll(webview);
		}
		if (failed > 0) {
			vscode.window.showWarningMessage(`Failed to install ${failed} skill(s). Check your internet connection.`);
		}
	}

	private _openSfSkillsLibrary() {
		const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
		SfSkillsPanel.createOrShow(root);
	}

	private async _checkMcpServer(webview: vscode.Webview, filePath: string): Promise<void> {
		const reply = (ok: boolean, message: string): void => {
			webview.postMessage({ type: 'mcpServerStatus', path: filePath, ok, message });
		};

		if (!filePath || !fileExists(filePath)) {
			return reply(false, 'config file not found');
		}

		// Extract the first org from the config
		let orgArg: string | undefined;
		try {
			const raw = fs.readFileSync(filePath, 'utf8');
			const parsed = JSON.parse(stripJsonComments(raw)) as Record<string, unknown>;
			const servers = (parsed['servers'] ?? parsed['mcpServers']) as Record<string, { args?: string[] }> | undefined;
			if (servers) {
				for (const srv of Object.values(servers)) {
					const args = srv.args ?? [];
					const idx = args.indexOf('--orgs');
					if (idx !== -1 && args[idx + 1]) { orgArg = args[idx + 1].split(',')[0].trim(); break; }
				}
			}
		} catch {
			return reply(false, 'could not parse config file');
		}

		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();

		// The Node.js that runs the server is the one npx finds on the PATH, not the
		// one embedded in VS Code (process.version).
		const nodeVersion = readCommandOutput('node --version', cwd);

		// 1. Check org access. @salesforce/mcp also accepts keywords instead of an org name.
		if (!orgArg || orgArg === 'DEFAULT_TARGET_ORG' || orgArg === 'ALLOW_ALL_ORGS' || orgArg === 'DEFAULT_TARGET_DEV_HUB') {
			const key = orgArg === 'DEFAULT_TARGET_DEV_HUB' ? 'target-dev-hub' : 'target-org';
			const configured = await getConfiguredOrg(cwd, key);
			if (!configured) { return reply(false, `no default org: run "sf config set ${key} <alias>"`); }
			orgArg = configured.username;
		}
		const access = await checkOrgAccess(orgArg, cwd);
		if (access.state !== 'valid') { return reply(false, `org ${orgArg}: ${access.message}`); }

		// 2. Check Node.js version meets @salesforce/mcp engine requirement (≥20.19.0 or ≥22.12.0).
		const nodeVer = await nodeVersion; // e.g. "v22.12.0"
		if (!nodeVer) { return reply(false, 'Node.js not found on the PATH: npx cannot start @salesforce/mcp'); }
		if (!isSupportedNodeVersion(nodeVer)) {
			return reply(false, `Node.js ${nodeVer} — upgrade to ≥20.19.0 or ≥22.12.0 for @salesforce/mcp`);
		}

		reply(true, `org ${orgArg}: connected · Node.js ${nodeVer} ✓`);
	}

	// Launch the exact @salesforce/mcp server configured in `filePath` as a
	// long-lived foreground process, do the MCP initialize handshake to
	// confirm it actually came up, then leave it running until stopped (or
	// the extension deactivates).
	private async _runMcpServer(webview: vscode.Webview, filePath: string): Promise<void> {
		// Combined diagnostic log (launch line + stderr + non-JSON stdout), capped,
		// echoed both to the Output channel and — on failure — into the webview.
		let logBuf = '';
		const appendLog = (s: string): void => { logBuf = (logBuf + s).slice(-8000); };
		const reply = (state: 'starting' | 'running' | 'stopped' | 'error', message: string, withLog = false): void => {
			webview.postMessage({ type: 'mcpServerRunStatus', path: filePath, state, message, log: withLog ? logBuf : undefined });
		};

		if (!filePath) { return; }
		if (this._runningServers.has(filePath)) {
			reply('running', 'Already running.');
			return;
		}

		const spec = readMcpServerLaunchSpec(filePath);
		if (!spec) {
			reply('error', 'Could not find a @salesforce/mcp server entry in this config file.');
			return;
		}

		reply('starting', 'Launching @salesforce/mcp… first run can take ~30s while npx downloads it.');

		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
		const isWin = process.platform === 'win32';
		const cmd = isWin && spec.command === 'npx' ? 'npx.cmd' : spec.command;

		const out = this.mcpOutput;
		const launchLine = `$ ${cmd} ${spec.args.join(' ')}`;
		out.appendLine(`\n[${new Date().toLocaleTimeString()}] launching: ${cmd} ${spec.args.join(' ')}`);
		out.appendLine(`  cwd: ${cwd}`);
		appendLog(`${launchLine}\n`);

		let child: child_process.ChildProcess;
		try {
			// shell:true on Windows so the npx.cmd shim resolves. Pass the args as
			// one pre-joined string so cmd.exe doesn't re-tokenize comma-separated
			// values (e.g. `--toolsets users,testing`) into separate arguments.
			child = isWin
				? child_process.spawn(`${cmd} ${spec.args.join(' ')}`, { cwd, windowsHide: true, shell: true })
				: child_process.spawn(cmd, spec.args, { cwd, windowsHide: true });
		} catch (e) {
			out.appendLine(`  spawn failed: ${String(e)}`);
			appendLog(`spawn failed: ${String(e)}\n`);
			reply('error', `Failed to launch: ${String(e)}`, true);
			return;
		}
		if (!child.stdin || !child.stdout || !child.stderr) {
			reply('error', 'Failed to attach to server stdio.');
			try { child.kill(); } catch { /* ignore */ }
			return;
		}

		this._runningServers.set(filePath, { child, intentionalStop: false });

		let settled = false;
		let live = false;   // once running, stream subsequent output to the webview
		let buf = '';
		let stderrTail = '';
		const streamLog = (chunk: string): void => {
			appendLog(chunk);
			if (live) { webview.postMessage({ type: 'mcpServerLog', path: filePath, chunk }); }
		};
		const handshakeTimer = setTimeout(() => {
			if (settled) { return; }
			settled = true;
			reply('error', 'Server did not respond to the MCP handshake within 45s.', true);
			out.show(true);
		}, 45000);

		const send = (msg: JsonRpcMessage) => {
			try { child.stdin?.write(JSON.stringify(msg) + '\n'); } catch { /* ignore */ }
		};

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderrTail = (stderrTail + chunk).slice(-4000);
			streamLog(chunk);
			out.append(chunk);
		});

		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			buf += chunk;
			let nl: number;
			while ((nl = buf.indexOf('\n')) !== -1) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) { continue; }
				let msg: JsonRpcMessage;
				try { msg = JSON.parse(line) as JsonRpcMessage; } catch { streamLog(line + '\n'); out.appendLine(line); continue; }
				if (msg.id === 1 && !settled) {
					settled = true;
					clearTimeout(handshakeTimer);
					if (msg.error) {
						reply('error', `Handshake failed — ${JSON.stringify(msg.error)}`, true);
						out.show(true);
						try { child.kill(); } catch { /* ignore */ }
						continue;
					}
					send({ jsonrpc: '2.0', method: 'notifications/initialized' });
					out.appendLine(`  ✓ MCP handshake complete (pid ${child.pid ?? '?'})`);
					appendLog(`✓ MCP handshake complete (pid ${child.pid ?? '?'})\n`);
					reply('running', `Running (pid ${child.pid ?? '?'}).`, true);
					live = true;
				}
			}
		});

		// First meaningful (non-blank) line of stderr, for the inline message.
		const firstErrLine = (): string => {
			const line = stderrTail.split('\n').map(s => s.trim()).filter(Boolean).pop();
			return line ? ` — ${line}` : '';
		};

		child.on('error', (err) => {
			clearTimeout(handshakeTimer);
			this._runningServers.delete(filePath);
			out.appendLine(`  process error: ${err.message}`);
			appendLog(`process error: ${err.message}\n`);
			reply('error', `Process error: ${err.message}`, true);
		});
		child.on('exit', (code) => {
			clearTimeout(handshakeTimer);
			const wasIntentional = this._runningServers.get(filePath)?.intentionalStop ?? false;
			this._runningServers.delete(filePath);
			out.appendLine(`  process exited (code ${code ?? '?'})`);
			if (wasIntentional) {
				reply('stopped', 'Stopped.');
			} else if (!settled) {
				reply('error', `Server exited before the handshake (code ${code ?? '?'})${firstErrLine()}`, true);
				out.show(true);
			} else {
				reply('stopped', `Server exited (code ${code ?? '?'}).`);
			}
		});

		send({
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2024-11-05',
				capabilities: {},
				clientInfo: { name: 'salesforce-copilot-inspector', version: '1.0.0' },
			},
		});
	}

	private _stopMcpServer(webview: vscode.Webview, filePath: string): void {
		const entry = this._runningServers.get(filePath);
		if (!entry) {
			webview.postMessage({ type: 'mcpServerRunStatus', path: filePath, state: 'stopped', message: 'Not running.' });
			return;
		}
		entry.intentionalStop = true;
		try { entry.child.kill(); } catch { /* ignore */ }
	}

	private _postMcpInstallLog(webview: vscode.Webview): void {
		webview.postMessage({ type: 'mcpInstallLog', entries: this._mcpInstallLog, installing: this._mcpInstalling });
	}

	private async _handleInstallMcp(
		webview: vscode.Webview,
		target: McpInstallTarget,
		toolsets: string[],
		tools: string[],
		allowNonGa: boolean,
	) {
		if (this._mcpInstalling) { return; }
		this._mcpInstalling = true;
		const log = (level: McpInstallLogEntry['level'], text: string): void => {
			this._mcpInstallLog = [...this._mcpInstallLog, { time: Date.now(), level, text: redactAccessTokens(text) }].slice(-200);
			this._postMcpInstallLog(webview);
		};
		try {
			const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			if (!root) {
				log('error', 'No workspace folder open. Nothing was written.');
				vscode.window.showErrorMessage('No workspace folder open.');
				return;
			}
			const result = await installMcpServer(root, { target, toolsets, tools, allowNonGa }, log);
			if (!result.ok) {
				vscode.window.showErrorMessage(result.message);
				return;
			}
			this._mcpLastInstalled = result.file;
			vscode.window.showInformationMessage(`✓ Salesforce DX MCP server written to ${path.relative(root, result.file)} (org: ${result.username})`);
			await vscode.window.showTextDocument(vscode.Uri.file(result.file));
			await this._sendAll(webview);
		} catch (e) {
			log('error', `Unexpected error: ${String(e)}`);
			vscode.window.showErrorMessage(`MCP installation: ${redactAccessTokens(String(e))}`);
		} finally {
			this._mcpInstalling = false;
			this._postMcpInstallLog(webview);
		}
	}

	// Option C — query the installed @salesforce/mcp server for the live
	// toolset list, caching the result for the session. Any failure leaves the
	// built-in MCP_TOOLSETS catalog in place and says which prerequisite failed.
	// With `testOnly`, only the prerequisites (and the default org) are checked.
	private async _handleDiscoverMcp(webview: vscode.Webview, testOnly: boolean): Promise<void> {
		if (this._discovering) { return; }
		this._discovering = true;
		let checks: McpPrerequisite[] = [];
		const status = (state: McpDiscoverStatus['state'], message: string): void => {
			this._discoverStatus = { state, message, checks };
			webview.postMessage({ type: 'mcpDiscoverStatus', ...this._discoverStatus });
		};
		try {
			const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
			if (!root) { status('error', 'No workspace folder open.'); return; }

			const testing = testOnly ? 'Testing the prerequisites…' : 'Checking the prerequisites and starting a temporary server…';
			const result = await checkMcpPrerequisites(root, (c) => { checks = c; status('progress', testing); }, testOnly);
			if (!result.gaTools) {
				const failed = checks.filter(c => c.state === 'error').map(c => c.label).join(', ');
				status('error', testOnly
					? `Prerequisite failed: ${failed}.`
					: `Could not read the toolsets, the built-in list is kept. Prerequisite failed: ${failed}.`);
				return;
			}
			if (testOnly) {
				status('done', checks.some(c => c.state === 'warn')
					? 'Ready: "⟳ from server" can be used. See the warning about the org.'
					: 'Ready: "⟳ from server" can be used.');
				return;
			}

			const reading = (done: number, total: number): void => status('progress', `Reading the toolsets… ${done}/${total}`);
			reading(0, MCP_TOOLSETS.length);
			const discovered = await discoverMcpToolsets(result.gaTools, root, reading);
			if (!discovered) {
				status('error', 'The server starts, but none of its toolsets could be read in time. The built-in list is kept: try again.');
				return;
			}
			this._liveToolsets = discovered.toolsets;
			this._liveNonGaInfo = discovered.nonGaInfo;
			this._toolsetSource = 'live';
			this._discoveredAt = Date.now();
			const note = discovered.failedToolsets.length
				? ` (${discovered.failedToolsets.length} kept from built-in: ${discovered.failedToolsets.join(', ')})`
				: '';
			checks = [];
			status('done', `Read ${discovered.probedToolsets} toolset(s) from your installed server.${note}`);
			await this._sendAll(webview);
		} catch (e) {
			status('error', `Could not read the toolsets, the built-in list is kept: ${redactAccessTokens(String(e))}`);
		} finally {
			this._discovering = false;
		}
	}

	private _getHtml(webview: vscode.Webview): string {
		const nonce = getNonce();
		return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0; padding: 0;
      font-family: var(--vscode-font-family);
      font-size: calc(var(--vscode-font-size) + 2px);
      color: var(--vscode-foreground);
      min-width: 260px;
    }
    /* ── tabs ─────────────────────────────────────────────── */
    .tab-bar {
      display: flex;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      padding: 0 4px;
      overflow-x: auto; scrollbar-width: none;
    }
    .tab-bar::-webkit-scrollbar { display: none; }
    .tab {
      padding: 7px 9px 6px 9px;
      font-size: 13px; font-weight: 500;
      cursor: pointer;
      border-bottom: 2px solid transparent;
      color: var(--vscode-foreground);
      opacity: 0.6; user-select: none; white-space: nowrap;
    }
    .tab:hover { opacity: 0.85; }
    .tab.active { opacity: 1; border-bottom-color: var(--vscode-focusBorder, #007acc); }
    /* ── panels ───────────────────────────────────────────── */
    .panel { display: none; padding: 0 8px 16px 8px; }
    .panel.active { display: block; }
    /* ── toolbar (checks) ─────────────────────────────────── */
    .toolbar {
      display: flex; align-items: center;
      justify-content: space-between;
      padding: 7px 0 4px 0;
    }
    .summary { display: flex; gap: 10px; font-size: 13px; }
    .sum-num { font-weight: 700; }
    .sum-ok   { color: #4ec9b0; }
    .sum-warn { color: #f0c040; }
    .sum-miss { color: #f14c4c; }
    .sum-info { color: var(--vscode-descriptionForeground); }
    .btn-icon {
      background: none; border: none;
      color: var(--vscode-icon-foreground);
      cursor: pointer; padding: 2px 4px;
      border-radius: 3px; font-size: 17px; line-height: 1;
    }
    .btn-icon:hover { background: var(--vscode-toolbar-hoverBackground); }
    /* ── category headers ─────────────────────────────────── */
    .cat-header {
      font-size: 12px; font-weight: 700;
      text-transform: uppercase; letter-spacing: 0.08em;
      color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
      margin: 12px 0 3px 0; padding-bottom: 3px;
      border-bottom: 1px solid var(--vscode-panel-border, #444);
      opacity: 0.85;
    }
    #checks-root .cat-header { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .btn-help {
      flex-shrink: 0; font-size: 11px; font-weight: 600; line-height: 1.4;
      text-transform: none; letter-spacing: 0;
      padding: 0 7px; border-radius: 3px; cursor: pointer;
      border: 1px solid rgba(128,128,128,0.35); background: transparent;
      color: var(--vscode-textLink-foreground);
    }
    .btn-help:hover { background: var(--vscode-list-hoverBackground); border-color: var(--vscode-focusBorder, #007acc); }
    .btn-help:focus-visible, .help-close:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007acc); outline-offset: 1px; }
    /* ── category help popup ──────────────────────────────── */
    .help-overlay {
      position: fixed; inset: 0; z-index: 100; display: none;
      background: rgba(0,0,0,0.45); padding: 10px 8px; overflow-y: auto;
    }
    .help-overlay.open { display: block; }
    .help-dialog {
      max-width: 560px; margin: 0 auto; padding: 10px 12px 12px;
      background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, #252526));
      color: var(--vscode-editorWidget-foreground, var(--vscode-foreground));
      border: 1px solid var(--vscode-editorWidget-border, var(--vscode-panel-border, #454545));
      border-radius: 6px; box-shadow: 0 4px 16px rgba(0,0,0,0.35);
    }
    .help-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
    .help-title { margin: 0; font-size: 15px; font-weight: 700; }
    .help-close {
      flex-shrink: 0; background: none; border: none; cursor: pointer;
      color: var(--vscode-icon-foreground, var(--vscode-foreground));
      font-size: 18px; line-height: 1; padding: 0 4px; border-radius: 3px;
    }
    .help-close:hover { background: var(--vscode-toolbar-hoverBackground); }
    .help-summary { margin: 6px 0 2px; font-size: 13px; line-height: 1.5; color: var(--vscode-descriptionForeground); }
    .help-sec { margin-top: 10px; }
    .help-sec h3 {
      margin: 0 0 3px; font-size: 11px; font-weight: 700;
      text-transform: uppercase; letter-spacing: 0.06em;
      color: var(--vscode-textLink-foreground);
    }
    .help-sec p, .help-sec ul { margin: 0; font-size: 13px; line-height: 1.5; }
    .help-sec ul { padding-left: 18px; }
    .help-sec li + li { margin-top: 2px; }
    .help-sec code {
      font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.15));
      padding: 0 3px; border-radius: 3px; overflow-wrap: anywhere;
    }
    .help-sec pre {
      margin: 0; padding: 6px 8px; overflow-x: auto; white-space: pre;
      font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; line-height: 1.45;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.15));
      border-radius: 4px;
    }
    /* ── initialize project configuration ─────────────────── */
    .init-card {
      margin-top: 8px; padding: 8px 6px; border-radius: 4px;
      border: 1px dashed var(--vscode-focusBorder, #007acc);
    }
    .init-btn { width: 100%; white-space: normal; padding: 5px 10px; }
    .init-desc { margin-top: 6px; white-space: normal; }
    .init-note { margin: 8px 0 0; font-size: 12px; line-height: 1.5; color: var(--vscode-descriptionForeground); }
    .init-warn { color: #f0c040; }
    .init-counts { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 8px; font-size: 13px; }
    .init-counts .n-new { color: #4ec9b0; font-weight: 600; }
    .init-counts .n-old { color: var(--vscode-descriptionForeground); }
    .init-group {
      margin: 10px 0 2px; font-size: 11px; font-weight: 700;
      text-transform: uppercase; letter-spacing: 0.06em;
      color: var(--vscode-textLink-foreground);
    }
    .init-row { display: flex; align-items: flex-start; gap: 6px; padding: 3px 2px; border-radius: 3px; }
    .init-row:hover { background: var(--vscode-list-hoverBackground); }
    .init-row input { margin: 2px 0 0; flex-shrink: 0; }
    .init-row.exists { opacity: 0.6; }
    .init-row-body { flex: 1; min-width: 0; }
    .init-path {
      font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
      overflow-wrap: anywhere;
    }
    .init-path, .init-row-desc { display: block; }
    .init-row-desc { font-size: 12px; color: var(--vscode-descriptionForeground); line-height: 1.4; }
    .init-tag { flex-shrink: 0; font-size: 10px; font-weight: 700; padding: 0 5px; border-radius: 3px; text-transform: uppercase; letter-spacing: 0.03em; margin-top: 1px; }
    .init-tag.new  { color: #4ec9b0; border: 1px solid rgba(78,201,176,.5); }
    .init-tag.kept { color: var(--vscode-descriptionForeground); border: 1px solid rgba(128,128,128,.4); }
    .init-tag.fail { color: #f14c4c; border: 1px solid rgba(241,76,76,.5); }
    .init-actions {
      display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px;
      position: sticky; bottom: 0; padding: 8px 0 2px;
      background: var(--vscode-editorWidget-background, var(--vscode-sideBar-background, #252526));
    }
    .init-actions .btn-create:disabled { opacity: .5; cursor: not-allowed; }
    /* ── check rows ───────────────────────────────────────── */
    .check {
      display: flex; align-items: flex-start;
      padding: 4px 4px; gap: 7px; border-radius: 3px;
    }
    .check.link { cursor: pointer; }
    .check.link:hover { background: var(--vscode-list-hoverBackground); }
    .check.link:hover .check-name { color: var(--vscode-textLink-foreground); }
    .dot { flex-shrink: 0; width: 14px; text-align: center; margin-top: 1px; font-size: 15px; line-height: 1.2; }
    .s-ok      { color: #4ec9b0; }
    .s-warn    { color: #f0c040; }
    .s-missing { color: #f14c4c; }
    .s-info    { color: var(--vscode-descriptionForeground); }
    .check-body { flex: 1; min-width: 0; }
    .check-name { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .check-msg  { font-size: 13px; color: var(--vscode-descriptionForeground); margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .scope-badge { flex-shrink: 0; font-size: 11px; font-weight: 700; padding: 1px 5px; border-radius: 3px; letter-spacing: 0.03em; text-transform: uppercase; vertical-align: middle; margin-left: 5px; }
    .scope-ws   { background: rgba(0,122,204,0.15); color: #4fc1ff; border: 1px solid rgba(0,122,204,0.3); }
    .scope-home { background: rgba(180,100,220,0.15); color: #d7a0f7; border: 1px solid rgba(180,100,220,0.3); }
    .btn-delete { flex-shrink: 0; font-size: 12px; padding: 1px 6px; border-radius: 3px; border: 1px solid rgba(241,76,76,0.4); background: rgba(241,76,76,0.1); color: #f14c4c; cursor: pointer; margin-left: 5px; vertical-align: middle; line-height: 1.4; }
    .btn-delete:hover { background: rgba(241,76,76,0.25); border-color: #f14c4c; }
    .btn-check { flex-shrink: 0; font-size: 12px; padding: 1px 6px; border-radius: 3px; border: 1px solid rgba(128,128,128,0.35); background: transparent; color: var(--vscode-descriptionForeground); cursor: pointer; margin-left: 5px; vertical-align: middle; line-height: 1.4; }
    .btn-check:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }
    .btn-check:disabled { opacity: .5; cursor: not-allowed; }
    .btn-check.ok   { border-color: rgba(78,201,176,.55);  color: #4ec9b0; }
    .btn-check.warn { border-color: rgba(240,192,64,.55);  color: #f0c040; }
    .btn-check.err  { border-color: rgba(241,76,76,.55);   color: #f14c4c; }
    /* ── creator cards (create tab) ───────────────────────── */
    .create-intro {
      font-size: 13px;
      color: var(--vscode-descriptionForeground);
      padding: 8px 0 4px 0; line-height: 1.5; margin: 0;
    }
    .creator-card {
      display: flex; align-items: center; gap: 10px;
      padding: 8px 6px; border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, #333);
      margin-top: 8px;
    }
    .creator-card:hover {
      border-color: var(--vscode-focusBorder, #007acc);
      background: var(--vscode-list-hoverBackground);
    }
    .creator-icon {
      flex-shrink: 0; font-size: 20px; width: 26px;
      text-align: center; font-style: normal;
      color: var(--vscode-textLink-foreground, #3794ff);
    }
    .creator-body { flex: 1; min-width: 0; }
    .creator-label { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .creator-desc  { font-size: 13px; color: var(--vscode-descriptionForeground); margin-top: 1px; }
    .creator-target {
      font-size: 12px; color: var(--vscode-descriptionForeground);
      margin-top: 2px; font-family: var(--vscode-editor-font-family, monospace);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .creator-target a {
      color: var(--vscode-textLink-foreground, #3794ff);
      text-decoration: none;
    }
    .creator-target a:hover { text-decoration: underline; }
    .btn-create {
      flex-shrink: 0; font-size: 13px; font-weight: 600;
      padding: 3px 10px; border-radius: 3px; cursor: pointer;
      border: 1px solid var(--vscode-button-border, transparent);
      white-space: nowrap;
    }
    .btn-create.new {
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .btn-create.new:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
    .btn-create.open {
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ccc);
    }
    .btn-create.open:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
    /* ── creator section header ───────────────────────────── */
    .creator-section-hdr {
      font-size: 12px; font-weight: 700;
      text-transform: uppercase; letter-spacing: 0.08em;
      color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
      margin: 16px 0 4px 0; padding-bottom: 3px;
      border-bottom: 1px solid var(--vscode-panel-border, #444);
      opacity: 0.85;
    }
    /* ── loading ──────────────────────────────────────────── */
    .loading {
      padding: 24px 0; text-align: center;
      color: var(--vscode-descriptionForeground); font-size: 14px;
    }
    .spin { display: inline-block; animation: rotate 1s linear infinite; }
    @keyframes rotate { to { transform: rotate(360deg); } }
    /* ── summary toolbar ──────────────────────────────────── */
    .summary-bar {
      padding: 6px 8px 0 8px;
      display: flex; gap: 6px;
    }
    .btn-summary {
      flex: 1; min-width: 0; padding: 5px 10px;
      font-size: 14px; font-weight: 600;
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #fff);
      border: none;
      border-radius: 3px; cursor: pointer;
      text-align: center; display: flex; align-items: center; justify-content: center; gap: 5px;
    }
    .btn-summary:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
    /* ── MCP tab ──────────────────────────────────────────── */
    .mcp-file-row {
      display: flex; align-items: flex-start;
      gap: 7px; padding: 4px 4px; border-radius: 3px;
    }
    .mcp-file-row .check-name, .mcp-file-row .check-msg { white-space: normal; overflow: visible; overflow-wrap: anywhere; }
    .btn-show-file {
      font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 3px;
      background: transparent; border: 1px solid var(--vscode-button-border, rgba(128,128,128,.4));
      color: var(--vscode-foreground); cursor: pointer; vertical-align: middle;
      letter-spacing: 0.04em; opacity: 0.7; margin-left: 4px;
    }
    .btn-show-file:hover { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
    .btn-check-mcp {
      font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 3px;
      background: transparent; border: 1px solid rgba(0,122,204,.55);
      color: var(--vscode-textLink-foreground, #4fc1ff); cursor: pointer; vertical-align: middle;
      letter-spacing: 0.04em; margin-left: 4px;
    }
    .btn-check-mcp:hover { background: rgba(0,122,204,.12); }
    .btn-check-mcp:disabled { opacity: 0.5; cursor: default; }
    .mcp-check-status { margin-top: 2px; }
    .mcp-status-ok  { color: var(--vscode-testing-iconPassed, #4ec9b0); }
    .mcp-status-err { color: var(--vscode-testing-iconFailed, #f48771); }
    /* ── MCP "Run Server" ─────────────────────────────── */
    .mcp-run-badge {
      font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 8px;
      text-transform: uppercase; letter-spacing: 0.03em; margin-left: 4px;
    }
    .mcp-run-badge.idle     { background: rgba(128,128,128,.12); color: var(--vscode-descriptionForeground); border: 1px solid rgba(128,128,128,.25); }
    .mcp-run-badge.starting { background: rgba(0,122,204,.12);   color: #4fc1ff; border: 1px solid rgba(0,122,204,.3); }
    .mcp-run-badge.running  { background: rgba(78,201,176,.15);  color: #4ec9b0; border: 1px solid rgba(78,201,176,.35); }
    .mcp-run-badge.error    { background: rgba(244,135,113,.12); color: #f48771; border: 1px solid rgba(244,135,113,.35); }
    .btn-run-mcp {
      font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 3px;
      background: transparent; border: 1px solid rgba(78,201,176,.55);
      color: #4ec9b0; cursor: pointer; vertical-align: middle;
      letter-spacing: 0.04em; margin-left: 4px;
    }
    .btn-run-mcp:hover { background: rgba(78,201,176,.12); }
    .btn-run-mcp:disabled { opacity: 0.5; cursor: default; }
    .mcp-run-msg { margin-top: 2px; }
    .mcp-run-log { margin-top: 4px; }
    .mcp-run-log summary {
      font-size: 12px; cursor: pointer; color: var(--vscode-textLink-foreground, #4fc1ff);
      user-select: none; margin-bottom: 3px;
    }
    .mcp-run-log-pre {
      margin: 0; padding: 6px 8px; max-height: 220px; overflow: auto;
      font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
      line-height: 1.4; white-space: pre-wrap; word-break: break-word;
      background: var(--vscode-textCodeBlock-background, rgba(0,0,0,.25));
      border: 1px solid var(--vscode-panel-border, #333); border-radius: 4px;
      color: var(--vscode-foreground);
    }
    .mcp-quickstart {
      margin: 10px 0 4px 0; padding: 8px 10px;
      background: rgba(0,122,204,0.08);
      border: 1px solid rgba(0,122,204,0.25);
      border-radius: 4px; font-size: 13px; line-height: 1.6;
      color: var(--vscode-foreground);
    }
    .mcp-quickstart code {
      font-family: var(--vscode-editor-font-family, monospace);
      background: rgba(0,0,0,0.25); padding: 1px 4px; border-radius: 3px; font-size: 12px;
    }
    .mcp-toolset {
      margin-top: 8px; padding: 7px 8px; border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, #333);
    }
    .mcp-ts-header {
      display: flex; align-items: center; gap: 6px; margin-bottom: 3px;
    }
    .mcp-ts-name {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 13px; font-weight: 700;
      color: var(--vscode-textLink-foreground, #3794ff);
    }
    .mcp-ts-label { font-size: 14px; font-weight: 600; }
    .mcp-ts-badge {
      font-size: 11px; font-weight: 700; padding: 1px 5px;
      border-radius: 3px; text-transform: uppercase; letter-spacing: 0.04em;
    }
    .mcp-ts-badge.always { background: rgba(78,201,176,.15); color: #4ec9b0; border: 1px solid rgba(78,201,176,.35); }
    .mcp-ts-desc { font-size: 13px; color: var(--vscode-descriptionForeground); margin-bottom: 4px; }
    .mcp-ts-tools { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
    .mcp-tool {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px; padding: 1px 5px; border-radius: 3px;
      background: rgba(128,128,128,0.12);
      border: 1px solid rgba(128,128,128,0.2);
      color: var(--vscode-foreground); white-space: nowrap;
    }
    /* ── MCP checkboxes ───────────────────────────────── */
    .mcp-ts-chk, .mcp-tool-chk {
      width: 13px; height: 13px; cursor: pointer; flex-shrink: 0;
      accent-color: var(--vscode-focusBorder, #007acc);
    }
    .mcp-ts-chk { margin-right: 4px; }
    .mcp-ts-check-wrap {
      display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
    }
    .mcp-tool-label {
      display: inline-flex; align-items: center; gap: 3px; cursor: pointer;
    }
    .mcp-tool-label .mcp-tool { cursor: pointer; }
    .mcp-tool-chk:disabled + .mcp-tool { opacity: 0.45; }
    /* ── MCP install bar ──────────────────────────────── */
    .mcp-install-bar {
      display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap;
    }
    .btn-mcp-install {
      font-size: 13px; font-weight: 600; padding: 4px 12px;
      border-radius: 3px; cursor: pointer; white-space: nowrap;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
      border: 1px solid var(--vscode-button-border, transparent);
    }
    .btn-mcp-install:hover:not(:disabled) { background: var(--vscode-button-hoverBackground, #026ec1); }
    .btn-mcp-install:disabled { opacity: .5; cursor: not-allowed; }
    .mcp-install-item { display: inline-flex; align-items: center; gap: 4px; }
    .mcp-install-log {
      margin-top: 8px; border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, #333);
      background: var(--vscode-textCodeBlock-background, rgba(0,0,0,.25));
    }
    .mcp-install-log-hdr {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      padding: 3px 8px; font-size: 12px; font-weight: 600;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
    }
    .mcp-install-log-body {
      max-height: 240px; overflow-y: auto; padding: 5px 8px;
      font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; line-height: 1.5;
    }
    .mcp-log-line { overflow-wrap: anywhere; }
    .mcp-log-time { opacity: .6; }
    .mcp-log-line.title { font-weight: 700; }
    .mcp-log-line.title:not(:first-child) { margin-top: 6px; padding-top: 5px; border-top: 1px dashed var(--vscode-panel-border, #333); }
    .mcp-log-line.cmd   { color: var(--vscode-textLink-foreground, #4fc1ff); }
    .mcp-log-line.ok    { color: var(--vscode-testing-iconPassed, #4ec9b0); }
    .mcp-log-line.warn  { color: var(--vscode-editorWarning-foreground, #cca700); }
    .mcp-log-line.error { color: var(--vscode-testing-iconFailed, #f48771); }
    .mcp-warn-msg {
      margin-top: 6px; padding: 5px 8px; font-size: 13px; border-radius: 4px;
      background: rgba(240,192,64,.1); border: 1px solid rgba(240,192,64,.35);
      color: #f0c040; display: none;
    }
    /* ── MCP non-GA tools section ─────────────────────── */
    .mcp-nonga-hdr {
      display: flex; align-items: center; justify-content: space-between;
    }
    .mcp-ts-badge.non-ga {
      background: rgba(240,192,64,.12); color: #f0c040;
      border: 1px solid rgba(240,192,64,.35);
    }
    .mcp-tool.non-ga {
      border-color: rgba(240,192,64,.4); color: #f0c040;
      background: rgba(240,192,64,.08);
    }
    .mcp-nonga-tool {
      margin-top: 6px; padding: 5px 8px; border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, #333);
    }
    .mcp-nonga-tool-name {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 13px; font-weight: 700; color: #f0c040;
      display: inline-flex; align-items: center; gap: 6px;
    }
    .mcp-nonga-tool-ts {
      font-size: 11px; font-weight: 400; opacity: .7;
    }
    .mcp-nonga-tool-desc {
      font-size: 13px; color: var(--vscode-descriptionForeground); margin-top: 2px;
    }
    /* ── MCP allow-non-ga checkbox ────────────────────── */
    .mcp-option-row {
      display: flex; align-items: center; gap: 6px;
      margin-top: 8px; font-size: 13px;
    }
    .mcp-option-chk {
      accent-color: var(--vscode-focusBorder, #007acc); cursor: pointer;
    }
    .mcp-option-label {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 13px; cursor: pointer; user-select: none;
    }
    .mcp-option-hint {
      font-size: 12px; color: var(--vscode-descriptionForeground); margin-left: 2px;
    }
    /* ── MCP config toolbar ────────────────────────────── */
    .mcp-section-hdr {
      display: flex; align-items: center; justify-content: space-between;
    }
    /* ── MCP live toolset discovery (Option C) ─────────── */
    .mcp-src-note {
      font-size: 12px; line-height: 1.5; margin: 4px 0 2px 0;
      color: var(--vscode-descriptionForeground);
    }
    .mcp-src-note.live { color: #4ec9b0; }
    .mcp-discover-status {
      margin: 4px 0; padding: 4px 8px; font-size: 12px; border-radius: 4px;
      border: 1px solid var(--vscode-panel-border, #333);
    }
    .mcp-toolset-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 4px 8px; }
    .mcp-toolset-actions .btn-icon:disabled, .mcp-toolset-actions .btn-help:disabled { opacity: .5; cursor: default; }
    .mcp-prereq { margin-top: 3px; color: var(--vscode-foreground); overflow-wrap: anywhere; }
    .mcp-prereq.ok .mcp-prereq-icon    { color: var(--vscode-testing-iconPassed, #4ec9b0); }
    .mcp-prereq.warn .mcp-prereq-icon  { color: var(--vscode-editorWarning-foreground, #cca700); }
    .mcp-prereq.error .mcp-prereq-icon { color: var(--vscode-testing-iconFailed, #f48771); }
    .mcp-discover-status.progress { color: var(--vscode-descriptionForeground); }
    .mcp-discover-status.done {
      color: #4ec9b0; background: rgba(78,201,176,.08); border-color: rgba(78,201,176,.35);
    }
    .mcp-discover-status.error {
      color: #f0c040; background: rgba(240,192,64,.08); border-color: rgba(240,192,64,.35);
    }
  </style>
</head>
<body>

  <div class="summary-bar">
    <button class="btn-summary" id="btnSummary" title="Open a full summary of all installed Copilot files"><span>📋</span><span>Summary</span></button>
    <button class="btn-summary" id="btnSkillUsage" title="Monitor how often Copilot and Claude Code use each skill"><span>📈</span><span>Usage</span></button>
  </div>

  <div class="tab-bar">
    <div class="tab active" data-tab="checks">Checks</div>
    <div class="tab"        data-tab="workspace">Workspace</div>
    <div class="tab"        data-tab="personal">Personal</div>
    <div class="tab"        data-tab="mcp">MCP</div>
  </div>

  <!-- Tab 1: Checks -->
  <div class="panel active" id="panel-checks">
    <div id="checks-root">
      <div class="loading"><span class="spin">↻</span>&nbsp;Running checks…</div>
    </div>
  </div>

  <!-- Tab 2: Create (Workspace) -->
  <div class="panel" id="panel-workspace">
    <p class="create-intro">Create Copilot files committed to the workspace — shared with the whole team.</p>
    <div class="init-card">
      <button class="btn-create new init-btn" id="btnInitProject">Initialize Project Configuration</button>
      <div class="creator-desc init-desc">Standard Salesforce setup in one go: AGENTS.md, instructions, prompts, agents, hooks, MCP and settings (no skills). Existing files are kept.</div>
    </div>
    <div id="creator-list">
      <div class="loading"><span class="spin">↻</span>&nbsp;Loading…</div>
    </div>
  </div>

  <!-- Tab 3: Create (Personal) -->
  <div class="panel" id="panel-personal">
    <p class="create-intro">Create Copilot files in your user profile — available in every workspace on this machine.</p>
    <div id="personal-creator-list">
      <div class="loading"><span class="spin">↻</span>&nbsp;Loading…</div>
    </div>
  </div>

  <!-- Tab 4: MCP -->
  <div class="panel" id="panel-mcp">
    <div id="mcp-root">
      <div class="loading"><span class="spin">↻</span>&nbsp;Loading…</div>
    </div>
  </div>

  <!-- Category help popup (Checks tab) -->
  <div class="help-overlay" id="helpOverlay">
    <div class="help-dialog" role="dialog" aria-modal="true" aria-labelledby="helpTitle">
      <div class="help-head">
        <h2 class="help-title" id="helpTitle"></h2>
        <button class="help-close" id="helpClose" title="Close (Esc)" aria-label="Close help">×</button>
      </div>
      <div id="helpBody"></div>
    </div>
  </div>

  <!-- Initialize Project Configuration popup (Workspace tab) -->
  <div class="help-overlay" id="initOverlay">
    <div class="help-dialog" role="dialog" aria-modal="true" aria-labelledby="initTitle">
      <div class="help-head">
        <h2 class="help-title" id="initTitle">Initialize Project Configuration</h2>
        <button class="help-close" id="initClose" title="Close (Esc)" aria-label="Close">×</button>
      </div>
      <div id="initBody"></div>
      <div class="init-actions" id="initActions"></div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let skillCheckCache = {};   // skillName -> { cls, lbl }
    const CATEGORY_HELP = ${JSON.stringify(CATEGORY_HELP).replace(/</g, '\\u003c')};
    const MCP_DISCOVER_HELP = ${JSON.stringify(MCP_DISCOVER_HELP).replace(/</g, '\\u003c')};
    const MCP_INSTALL_HELP = ${JSON.stringify(MCP_INSTALL_HELP).replace(/</g, '\\u003c')};

    // ── category help popup ───────────────────────────────
    let _helpOpener = null;
    function helpInline(s) {
      return esc(s).replace(/\`([^\`]+)\`/g, '<code>$1</code>');
    }
    function openHelp(title, help, opener) {
      if (!help) { return; }
      _helpOpener = opener || null;
      document.getElementById('helpTitle').textContent = title;
      let h = '<p class="help-summary">' + helpInline(help.summary) + '</p>';
      for (const sec of help.sections) {
        h += '<div class="help-sec"><h3>' + esc(sec.title) + '</h3>';
        if (sec.text)  { h += '<p>' + helpInline(sec.text) + '</p>'; }
        if (sec.items) { h += '<ul>' + sec.items.map(i => '<li>' + helpInline(i) + '</li>').join('') + '</ul>'; }
        if (sec.code)  { h += '<pre><code>' + esc(sec.code) + '</code></pre>'; }
        h += '</div>';
      }
      document.getElementById('helpBody').innerHTML = h;
      const overlay = document.getElementById('helpOverlay');
      overlay.classList.add('open');
      overlay.scrollTop = 0;
      document.getElementById('helpClose').focus();
    }
    function closeHelp() {
      const overlay = document.getElementById('helpOverlay');
      if (!overlay.classList.contains('open')) { return; }
      overlay.classList.remove('open');
      if (_helpOpener && document.body.contains(_helpOpener)) { _helpOpener.focus(); }
      _helpOpener = null;
    }
    document.getElementById('helpClose').addEventListener('click', closeHelp);
    document.getElementById('helpOverlay').addEventListener('click', e => {
      if (e.target.id === 'helpOverlay') { closeHelp(); }
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') { closeHelp(); closeInit(); }
    });

    // ── initialize project configuration popup ────────────
    let _initFiles = [];
    let _initBusy = false;
    function openInit() {
      _initFiles = [];
      document.getElementById('initBody').innerHTML =
        '<div class="loading"><span class="spin">↻</span>&nbsp;Checking existing files…</div>';
      document.getElementById('initActions').innerHTML = '';
      const overlay = document.getElementById('initOverlay');
      overlay.classList.add('open');
      overlay.scrollTop = 0;
      document.getElementById('initClose').focus();
      vscode.postMessage({ type: 'initProjectPreview' });
    }
    function closeInit() {
      const overlay = document.getElementById('initOverlay');
      if (!overlay.classList.contains('open') || _initBusy) { return; }
      overlay.classList.remove('open');
      const btn = document.getElementById('btnInitProject');
      if (btn) { btn.focus(); }
    }
    function initSelected() {
      return [...document.querySelectorAll('#initBody .init-cb')].filter(cb => cb.checked && !cb.disabled).map(cb => cb.dataset.path);
    }
    function updateInitCreateBtn() {
      const btn = document.getElementById('initCreate');
      if (!btn) { return; }
      const n = initSelected().length;
      btn.disabled = n === 0;
      btn.textContent = n === 0 ? 'Create' : 'Create (' + n + ')';
    }
    function renderInitPreview(d) {
      const body = document.getElementById('initBody');
      const actions = document.getElementById('initActions');
      if (d.error) {
        body.innerHTML = '<p class="init-note init-warn">⚠ ' + esc(d.error) + '</p>';
        actions.innerHTML = '<button class="btn-create open" id="initCancel">Close</button>';
        document.getElementById('initCancel').addEventListener('click', closeInit);
        return;
      }
      _initFiles = d.files;
      const nNew = d.files.filter(f => !f.exists).length;
      const nOld = d.files.length - nNew;
      let h = '<p class="help-summary">Creates the standard Copilot configuration for <strong>' + esc(d.workspace) +
        '</strong> described in BEST_PRACTICES.md. Skills are not included: install them from the Salesforce Skills Library.</p>';
      h += '<p class="init-note">' + (d.isSfdxProject
        ? 'sfdx-project.json found: API version <strong>' + esc(d.apiVersion || '—') + '</strong>, package directory <strong>' + esc(d.packageDir || 'force-app') + '</strong> are written into the files.'
        : '<span class="init-warn">⚠ No sfdx-project.json in this workspace: the files assume a Salesforce DX project with force-app/.</span>') + '</p>';
      h += '<div class="init-counts"><span class="n-new">' + nNew + ' to create</span><span class="n-old">' + nOld + ' already exist — kept, never overwritten</span></div>';
      let group = null;
      for (const f of d.files) {
        if (f.group !== group) { group = f.group; h += '<div class="init-group">' + esc(group) + '</div>'; }
        const id = 'init-' + f.path.replace(/[^a-zA-Z0-9]/g, '-');
        h += '<label class="init-row' + (f.exists ? ' exists' : '') + '" for="' + id + '">';
        h += '<input type="checkbox" class="init-cb" id="' + id + '" data-path="' + esc(f.path) + '"' +
          (f.exists ? ' disabled' : (f.optional ? '' : ' checked')) + '>';
        h += '<span class="init-row-body"><span class="init-path">' + esc(f.path) + '</span>' +
          '<span class="init-row-desc">' + esc(f.description) + (f.optional && !f.exists ? ' (optional)' : '') + '</span></span>';
        h += '<span class="init-tag ' + (f.exists ? 'kept' : 'new') + '">' + (f.exists ? 'exists' : 'new') + '</span>';
        h += '</label>';
      }
      body.innerHTML = h;
      actions.innerHTML = '<button class="btn-create open" id="initCancel">Cancel</button>' +
        '<button class="btn-create new" id="initCreate">Create</button>';
      document.getElementById('initCancel').addEventListener('click', closeInit);
      document.getElementById('initCreate').addEventListener('click', () => {
        const paths = initSelected();
        if (!paths.length) { return; }
        _initBusy = true;
        const btn = document.getElementById('initCreate');
        btn.disabled = true;
        btn.textContent = 'Creating…';
        document.getElementById('initCancel').disabled = true;
        vscode.postMessage({ type: 'initProjectCreate', paths });
      });
      body.querySelectorAll('.init-cb').forEach(cb => cb.addEventListener('change', updateInitCreateBtn));
      updateInitCreateBtn();
    }
    function renderInitResult(d) {
      _initBusy = false;
      let h = '<div class="init-counts"><span class="n-new">' + d.created.length + ' created</span>' +
        (d.skipped.length ? '<span class="n-old">' + d.skipped.length + ' skipped (already existed)</span>' : '') +
        (d.failed.length ? '<span class="init-warn">' + d.failed.length + ' failed</span>' : '') + '</div>';
      const row = (p, cls, tag, note) => '<div class="init-row"><span class="init-row-body"><span class="init-path">' + esc(p) + '</span>' +
        (note ? '<span class="init-row-desc">' + esc(note) + '</span>' : '') + '</span><span class="init-tag ' + cls + '">' + tag + '</span></div>';
      for (const p of d.created) { h += row(p, 'new', 'created'); }
      for (const p of d.skipped) { h += row(p, 'kept', 'kept'); }
      for (const f of d.failed)  { h += row(f.path, 'fail', 'failed', f.error); }
      h += '<p class="init-note">Next: complete the TODO line in AGENTS.md, set PROTECTED_ORGS in the hook scripts, ' +
        'install skills from the Salesforce Skills Library, and commit the files.</p>';
      document.getElementById('initBody').innerHTML = h;
      document.getElementById('initActions').innerHTML = '<button class="btn-create new" id="initDone">Close</button>';
      document.getElementById('initDone').addEventListener('click', closeInit);
      document.getElementById('initDone').focus();
    }
    document.getElementById('btnInitProject').addEventListener('click', openInit);
    document.getElementById('initClose').addEventListener('click', closeInit);
    document.getElementById('initOverlay').addEventListener('click', e => {
      if (e.target.id === 'initOverlay') { closeInit(); }
    });

    // ── summary button ────────────────────────────────────
    document.getElementById('btnSummary').addEventListener('click', () =>
      vscode.postMessage({ type: 'openSummary' })
    );
    document.getElementById('btnSkillUsage').addEventListener('click', () =>
      vscode.postMessage({ type: 'openSkillUsage' })
    );

    // ── tab switching ─────────────────────────────────────
    document.querySelectorAll('.tab').forEach(tab => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
        tab.classList.add('active');
        document.getElementById('panel-' + tab.dataset.tab).classList.add('active');
      });
    });

    // ── message handler ───────────────────────────────────
    let _checks = [];

    window.addEventListener('message', ({ data }) => {
      if (data.type === 'initProjectPreview') {
        renderInitPreview(data);
        return;
      }
      if (data.type === 'initProjectResult') {
        renderInitResult(data);
        return;
      }
      if (data.type === 'loading') {
        document.getElementById('checks-root').innerHTML =
          '<div class="loading"><span class="spin">↻</span>&nbsp;Running checks\u2026</div>';
        document.getElementById('creator-list').innerHTML =
          '<div class="loading"><span class="spin">↻</span>&nbsp;Loading\u2026</div>';
        document.getElementById('personal-creator-list').innerHTML =
          '<div class="loading"><span class="spin">↻</span>&nbsp;Loading\u2026</div>';
        document.getElementById('mcp-root').innerHTML =
          '<div class="loading"><span class="spin">↻</span>&nbsp;Loading\u2026</div>';
      } else if (data.type === 'data') {
        _checks = data.checks;
        if (data.homeDir) _homeDir = data.homeDir;
        renderChecks(data.checks);
        renderCreators(data.creators, 'creator-list');
        renderCreators(data.personalCreators, 'personal-creator-list');
        _mcpSource = data.mcpToolsetSource || 'builtin';
        _mcpDiscoveredAt = data.mcpDiscoveredAt || null;
        // Rehydrate "Running" badges after a webview reload — the provider's
        // child processes outlive the view, the JS-side cache does not.
        (data.mcpRunningPaths || []).forEach(p => {
          _mcpRunCache[p] = { state: 'running', message: _mcpRunCache[p] && _mcpRunCache[p].message || 'Running.' };
        });
        _mcpInstall = { entries: data.mcpInstallLog || [], installing: !!data.mcpInstalling };
        _mcpLastInstalled = data.mcpLastInstalled || null;
        _mcpDiscover = data.mcpDiscover || null;
        renderMcp(data.mcpFiles, data.mcpToolsets, data.mcpNonGaInfo);
      } else if (data.type === 'checkSkillResult') {
        const icon = data.status === 'ok' ? '✓' : data.status === 'warn' ? '⚠' : '✗';
        const detail = data.status === 'ok' ? 'ok' : (data.errors.length + data.warnings.length) + ' issue' + ((data.errors.length + data.warnings.length) !== 1 ? 's' : '');
        skillCheckCache[data.skillName] = { cls: data.status, lbl: icon + ' ' + detail };
        const btn = document.querySelector('.btn-check[data-skill="' + data.skillName + '"]');
        if (btn) {
          btn.disabled = false;
          btn.className = 'btn-check ' + data.status;
          btn.textContent = icon + ' ' + detail;
          btn.title = data.errors.length + ' error(s), ' + data.warnings.length + ' warning(s) — click to re-run';
        }
      } else if (data.type === 'mcpServerStatus') {
        const row = Array.from(document.querySelectorAll('.mcp-file-row')).find(r => r.dataset.path === data.path);
        if (row) {
          const btn = row.querySelector('.btn-check-mcp');
          if (btn) { btn.textContent = 'CHECK'; btn.disabled = false; }
          const statusDiv = document.createElement('div');
          statusDiv.className = 'mcp-check-status check-msg ' + (data.ok ? 'mcp-status-ok' : 'mcp-status-err');
          statusDiv.textContent = (data.ok ? '✓ ' : '✗ ') + data.message;
          const body = row.querySelector('.check-body');
          if (body) { body.appendChild(statusDiv); }
        }
      } else if (data.type === 'mcpServerRunStatus') {
        const prevLog = _mcpRunCache[data.path] && _mcpRunCache[data.path].log;
        const keepPrev = data.state === 'error' || data.state === 'running';
        _mcpRunCache[data.path] = { state: data.state, message: data.message, log: data.log != null ? data.log : (keepPrev ? prevLog : undefined) };
        updateMcpRunUi(data.path);
      } else if (data.type === 'mcpServerLog') {
        const info = _mcpRunCache[data.path];
        if (info) { info.log = (info.log || '') + data.chunk; }
        appendMcpRunLog(data.path, data.chunk);
      } else if (data.type === 'mcpInstallLog') {
        _mcpInstall = { entries: data.entries, installing: data.installing };
        updateMcpInstallUi();
      } else if (data.type === 'mcpDiscoverStatus') {
        _mcpDiscover = { state: data.state, message: data.message, checks: data.checks };
        updateMcpDiscoverUi();
      }
    });

    // ── helpers ────────────────────────────────────────────
    const ICONS = { ok: '✓', warn: '⚠', missing: '✗', info: '·' };
    function esc(s) {
      return String(s)
        .replace(/&/g,'&amp;').replace(/</g,'&lt;')
        .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    // ── render checks tab ─────────────────────────────────
    let _homeDir = '';
    function renderChecks(checks) {
      const ok   = checks.filter(c => c.status === 'ok').length;
      const warn = checks.filter(c => c.status === 'warn').length;
      const miss = checks.filter(c => c.status === 'missing').length;
      const info = checks.filter(c => c.status === 'info').length;

      let html = '<div class="toolbar"><div class="summary">';
      html += '<span class="sum-ok"><span class="sum-num">'   + ok   + '</span> ok</span>';
      if (warn) html += '<span class="sum-warn"><span class="sum-num">' + warn + '</span> warn</span>';
      if (miss) html += '<span class="sum-miss"><span class="sum-num">' + miss + '</span> missing</span>';
      html += '<span class="sum-info"><span class="sum-num">' + info + '</span> info</span>';
      html += '</div>';
      html += '<button class="btn-icon" id="btnRefresh" title="Refresh checks">↻</button>';
      html += '</div>';

      const order = [], cats = {};
      for (const c of checks) {
        if (!cats[c.category]) { order.push(c.category); cats[c.category] = []; }
        cats[c.category].push(c);
      }
      for (const cat of order) {
        html += '<div class="cat-header"><span>' + esc(cat) + '</span>';
        if (CATEGORY_HELP[cat]) {
          html += '<button class="btn-help" data-cat="' + esc(cat) + '" title="What are ' + esc(cat) + '? When they apply, format, location, common use">Help</button>';
        }
        html += '</div>';
        for (const c of cats[cat]) {
          const idx = checks.indexOf(c);
          const isLink = !!c.path;
          html += '<div class="check' + (isLink ? ' link' : '') + '" data-idx="' + idx + '">';
          html += '<span class="dot s-' + c.status + '">' + (ICONS[c.status]||'·') + '</span>';
          html += '<div class="check-body">';
          html += '<div class="check-name">' + esc(c.name);
          if (c.scope === 'personal') html += ' <span class="scope-badge scope-home">' + esc(_homeDir || '~') + '</span>';
          else if (c.scope === 'workspace') html += ' <span class="scope-badge scope-ws">workspace</span>';
          if (isLink) html += ' <button class="btn-delete" data-idx="' + idx + '">delete</button>';
          if (c.category === 'Skills' && isLink) {
            const cr = skillCheckCache[c.name];
            const chkCls = cr ? ' ' + cr.cls : '';
            const chkLbl = cr ? cr.lbl : 'check';
            html += ' <button class="btn-check' + chkCls + '" data-idx="' + idx + '" data-skill="' + esc(c.name) + '" title="Validate SKILL.md against spec">' + chkLbl + '</button>';
          }
          html += '</div>';
          html += '<div class="check-msg">'  + esc(c.message) + '</div>';
          html += '</div></div>';
        }
      }

      const root = document.getElementById('checks-root');
      root.innerHTML = html;
      root.querySelector('#btnRefresh').addEventListener('click', () =>
        vscode.postMessage({ type: 'refresh' })
      );
      root.querySelectorAll('.check.link').forEach(el => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('.btn-delete')) { return; }
          if (e.target.closest('.btn-check')) { return; }
          vscode.postMessage({ type: 'openFile', index: parseInt(el.dataset.idx, 10) });
        });
      });
      root.querySelectorAll('.btn-delete').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          vscode.postMessage({ type: 'deleteFile', index: parseInt(btn.dataset.idx, 10) });
        });
      });
      root.querySelectorAll('.btn-help').forEach(btn => {
        btn.addEventListener('click', () => openHelp(btn.dataset.cat, CATEGORY_HELP[btn.dataset.cat], btn));
      });
      root.querySelectorAll('.btn-check').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          btn.disabled = true;
          btn.textContent = '…';
          vscode.postMessage({ type: 'checkSkill', index: parseInt(btn.dataset.idx, 10), skillName: btn.dataset.skill });
        });
      });
    }

    // ── render create tab ─────────────────────────────────
    function renderCreators(creators, listId) {
      let html = '';
      let lastSection = null;
      for (const c of creators) {
        const section = c.section || '';
        if (section && section !== lastSection) {
          lastSection = section;
          html += '<div class="creator-section-hdr">' + esc(section) + '</div>';
        }

        let btnCls, btnLbl;
        if (c.type === 'salesforce-awesome-skills') {
          btnCls = c.exists ? 'open' : 'new';
          btnLbl = c.exists ? 'Reinstall' : 'Install Pack';
        } else if (c.type === 'sf-skills-library') {
          btnCls = 'new';
          btnLbl = 'Browse';
        } else {
          btnCls = c.exists ? 'open' : 'new';
          btnLbl = c.exists ? 'Open' : 'Create';
        }

        html += '<div class="creator-card">';
        html += '<span class="creator-icon">' + esc(c.icon) + '</span>';
        html += '<div class="creator-body">';
        html += '<div class="creator-label">'  + esc(c.label) + '</div>';
        html += '<div class="creator-desc">'   + esc(c.description) + '</div>';
        if (c.type === 'salesforce-awesome-skills') {
          html += '<div class="creator-target"><a href="https://awesome-copilot.github.com/skills/">awesome-copilot.github.com/skills/</a></div>';
        } else {
          html += '<div class="creator-target">' + esc(c.target) + '</div>';
        }
        html += '</div>';
        html += '<button class="btn-create ' + btnCls + '" data-type="' + esc(c.type) + '">' + btnLbl + '</button>';
        html += '</div>';
      }
      const list = document.getElementById(listId);
      list.innerHTML = html;
      list.querySelectorAll('.btn-create').forEach(btn => {
        btn.addEventListener('click', () =>
          vscode.postMessage({ type: 'createFile', fileType: btn.dataset.type })
        );
      });
    }

    // ── render MCP tab ────────────────────────────────────
    let _mcpNonGaInfo = {};
    let _mcpSource = 'builtin';
    let _mcpDiscoveredAt = null;
    let _mcpRunCache = {};   // fullPath -> { state: 'idle'|'starting'|'running'|'stopped'|'error', message }

    let _mcpDiscover = null;   // { state, message, checks } of the last "from server" / "Test"

    // Redraws the status under the Toolsets heading and locks its buttons during a run.
    function updateMcpDiscoverUi() {
      const st = document.getElementById('mcp-discover-status');
      if (!st) { return; }
      const d = _mcpDiscover;
      const busy = !!d && d.state === 'progress';
      document.getElementById('btnMcpDiscover').disabled = busy;
      document.getElementById('btnMcpTest').disabled = busy;
      st.style.display = d ? '' : 'none';
      if (!d) { return; }
      const ICON = { running: '…', ok: '✓', warn: '⚠', error: '✗', skipped: '–' };
      st.className = 'mcp-discover-status ' + d.state;
      st.innerHTML = '<div>' + esc(d.message) + '</div>' + (d.checks || []).map(c =>
        '<div class="mcp-prereq ' + esc(c.state) + '"><span class="mcp-prereq-icon">' + (ICON[c.state] || '') + '</span> <strong>' +
        esc(c.label) + '</strong>: ' + esc(c.detail) + '</div>').join('');
    }

    let _mcpInstall = { entries: [], installing: false };   // "Install for Workspace" log
    let _mcpLastInstalled = null;   // config file written by the last install

    // Redraws the installation log and locks the install buttons while one is running.
    function updateMcpInstallUi() {
      document.querySelectorAll('.btn-mcp-install').forEach(b => { b.disabled = _mcpInstall.installing; });
      const box = document.getElementById('mcp-install-log');
      if (!box) { return; }
      const entries = _mcpInstall.entries;
      box.style.display = entries.length ? '' : 'none';
      document.getElementById('mcpInstallLogTitle').textContent = 'Installation log' + (_mcpInstall.installing ? ' (running…)' : '');
      document.getElementById('btnMcpLogClear').disabled = _mcpInstall.installing;
      const ICON = { title: '▶ ', info: '', cmd: '$ ', ok: '✓ ', warn: '⚠ ', error: '✗ ' };
      const body = document.getElementById('mcpInstallLogBody');
      body.innerHTML = entries.map(e =>
        '<div class="mcp-log-line ' + esc(e.level) + '"><span class="mcp-log-time">' + esc(new Date(e.time).toLocaleTimeString()) + '</span> ' +
        (ICON[e.level] || '') + esc(e.text) + '</div>').join('');
      body.scrollTop = body.scrollHeight;
    }

    function mcpRunBadgeParts(info) {
      if (info.state === 'starting') { return { cls: 'starting', icon: '◐', label: 'Starting…' }; }
      if (info.state === 'running')  { return { cls: 'running',  icon: '●', label: 'Running' }; }
      if (info.state === 'error')    { return { cls: 'error',    icon: '✗', label: 'Error' }; }
      if (info.state === 'stopped')  { return { cls: 'idle',     icon: '○', label: 'Stopped' }; }
      return { cls: 'idle', icon: '○', label: 'Not running' };
    }

    // Collapsible "Server log" panel — auto-expanded on error, collapsed (but
    // present) while running so it stays available without cluttering the view.
    function mcpLogDetailsHtml(info) {
      const open = info.state === 'error' ? ' open' : '';
      const label = info.state === 'running' ? 'Server log (live)' : 'Server log';
      return '<details' + open + '><summary>' + label + '</summary><pre class="mcp-run-log-pre">' + esc(info.log || '') + '</pre></details>';
    }

    // Live-append a stdout/stderr chunk to a running server's log panel.
    function appendMcpRunLog(filePath, chunk) {
      const logWrap = Array.from(document.querySelectorAll('.mcp-run-log')).find(e => e.dataset.runPath === filePath);
      if (!logWrap) { return; }
      const pre = logWrap.querySelector('.mcp-run-log-pre');
      if (!pre) {
        // Panel not built yet — rebuild from cache (which already includes chunk).
        const info = _mcpRunCache[filePath];
        if (info && info.log) { logWrap.style.display = ''; logWrap.innerHTML = mcpLogDetailsHtml(info); }
        return;
      }
      const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
      pre.appendChild(document.createTextNode(chunk));
      if (nearBottom) { pre.scrollTop = pre.scrollHeight; }
    }

    // Patch the badge/button/message for one server row in place, without a
    // full re-render — keeps focus/scroll stable while a server is starting.
    function updateMcpRunUi(filePath) {
      const info = _mcpRunCache[filePath] || { state: 'idle' };
      const parts = mcpRunBadgeParts(info);
      const badge = Array.from(document.querySelectorAll('.mcp-run-badge')).find(e => e.dataset.runPath === filePath);
      if (badge) {
        badge.className = 'mcp-run-badge ' + parts.cls;
        badge.textContent = parts.icon + ' ' + parts.label;
      }
      const btn = Array.from(document.querySelectorAll('.btn-run-mcp')).find(e => e.dataset.path === filePath);
      if (btn) {
        btn.textContent = info.state === 'running' ? 'Stop Server' : (info.state === 'starting' ? 'Starting…' : 'Run Server');
        btn.disabled = info.state === 'starting';
      }
      const msgDiv = Array.from(document.querySelectorAll('.mcp-run-msg')).find(e => e.dataset.runPath === filePath);
      if (msgDiv) {
        msgDiv.textContent = info.message || '';
        msgDiv.className = 'mcp-run-msg check-msg' + (info.state === 'error' ? ' mcp-status-err' : info.state === 'running' ? ' mcp-status-ok' : '');
      }
      const logWrap = Array.from(document.querySelectorAll('.mcp-run-log')).find(e => e.dataset.runPath === filePath);
      if (logWrap) {
        if (info.log) {
          logWrap.style.display = '';
          logWrap.innerHTML = mcpLogDetailsHtml(info);
        } else {
          logWrap.style.display = 'none';
          logWrap.innerHTML = '';
        }
      }
    }

    function renderMcp(files, toolsets, nonGaInfo) {
      if (!files || !toolsets) { return; }
      if (nonGaInfo) { _mcpNonGaInfo = nonGaInfo; }
      let html = '';

      // ── Configuration section ─────────────────────────
      html += '<div class="mcp-section-hdr">';
      html += '<div class="cat-header" style="margin-top:8px;margin-bottom:0">Configuration</div>';
      html += '<button class="btn-icon" id="btnMcpRefresh" title="Refresh MCP configuration" style="margin-top:6px">↻</button>';
      html += '</div>';
      const anyConfigured = files.some(f => f.hasSalesforceMcp);

      for (const f of files) {
        const dotCls  = !f.exists ? 's-info' : f.hasSalesforceMcp ? 's-ok' : 's-warn';
        const dotIcon = !f.exists ? '·'      : f.hasSalesforceMcp ? '✓'    : '○';
        const scopeCls = f.scope === 'personal' ? 'scope-home' : 'scope-ws';
        const showRun = f.exists && f.hasSalesforceMcp;
        const runInfo = _mcpRunCache[f.fullPath] || { state: 'idle' };
        const runParts = mcpRunBadgeParts(runInfo);
        html += '<div class="mcp-file-row" data-path="' + esc(f.fullPath || '') + '">';
        html += '<span class="dot ' + dotCls + '">' + dotIcon + '</span>';
        html += '<div class="check-body">';
        html += '<div class="check-name">' + esc(f.relPath) +
                ' <span class="scope-badge ' + scopeCls + '">' + esc(f.scope) + '</span>' +
                (showRun ? ' <span class="mcp-run-badge ' + runParts.cls + '" data-run-path="' + esc(f.fullPath) + '">' + runParts.icon + ' ' + esc(runParts.label) + '</span>' : '') +
                (f.exists ? ' <button class="btn-show-file" data-path="' + esc(f.fullPath) + '">SHOW</button>' : '') +
                (f.exists && f.hasSalesforceMcp ? ' <button class="btn-check-mcp" data-path="' + esc(f.fullPath) + '">CHECK</button>' : '') +
                (showRun ? ' <button class="btn-run-mcp" data-path="' + esc(f.fullPath) + '"' + (runInfo.state === 'starting' ? ' disabled' : '') + '>' + esc(runInfo.state === 'running' ? 'Stop Server' : (runInfo.state === 'starting' ? 'Starting…' : 'Run Server')) + '</button>' : '') +
                '</div>';
        if (!f.exists) {
          html += '<div class="check-msg">not found</div>';
        } else if (!f.hasSalesforceMcp) {
          html += '<div class="check-msg">file exists — @salesforce/mcp not configured</div>';
        } else {
          for (const srv of f.servers) {
            let detail = 'server: <strong>' + esc(srv.name) + '</strong>';
            if (srv.orgs.length)     { detail += ' &nbsp;&middot;&nbsp; orgs: '     + esc(srv.orgs.join(', ')); }
            if (srv.toolsets.length) { detail += ' &nbsp;&middot;&nbsp; toolsets: ' + esc(srv.toolsets.join(', ')); }
            else                     { detail += ' &nbsp;&middot;&nbsp; toolsets: <em>all</em>'; }
            if (srv.tools && srv.tools.length) { detail += ' &nbsp;&middot;&nbsp; tools: ' + esc(srv.tools.join(', ')); }
            html += '<div class="check-msg">' + detail + '</div>';
          }
        }
        if (showRun) {
          const runMsgCls = runInfo.state === 'error' ? ' mcp-status-err' : runInfo.state === 'running' ? ' mcp-status-ok' : '';
          html += '<div class="mcp-run-msg check-msg' + runMsgCls + '" data-run-path="' + esc(f.fullPath) + '">' + esc(runInfo.message || '') + '</div>';
          const logStyle = runInfo.log ? '' : 'display:none';
          html += '<div class="mcp-run-log" data-run-path="' + esc(f.fullPath) + '" style="' + logStyle + '">';
          if (runInfo.log) { html += mcpLogDetailsHtml(runInfo); }
          html += '</div>';
        }
        html += '</div></div>';
      }

      // ── --allow-non-ga-tools checkbox ─────────────────
      html += '<div class="mcp-option-row">';
      html += '<input type="checkbox" class="mcp-option-chk" id="chk-allow-non-ga">';
      html += '<label for="chk-allow-non-ga" class="mcp-option-label">--allow-non-ga-tools</label>';
      html += '<span class="mcp-option-hint">include non-GA (pilot/beta) tools</span>';
      html += '</div>';

      // ── Install buttons ────────────────────────────────
      html += '<div class="mcp-install-bar">';
      for (const target of ['vscode', 'claudecode']) {
        const label = MCP_INSTALL_HELP[target].title;
        html += '<span class="mcp-install-item">';
        html += '<button class="btn-mcp-install" data-target="' + target + '" title="Create or update ' + (target === 'vscode' ? '.vscode/mcp.json' : '.mcp.json') + '">' + esc(label) + '</button>';
        html += '<button class="btn-help" data-mcp-help="' + target + '" title="What does this button do?" aria-label="Help: ' + esc(label) + '">Help</button>';
        html += '</span>';
      }
      html += '</div>';
      html += '<div class="mcp-warn-msg" id="mcp-warn-msg"></div>';
      html += '<div class="mcp-install-log" id="mcp-install-log" style="display:none">';
      html += '<div class="mcp-install-log-hdr"><span id="mcpInstallLogTitle">Installation log</span>' +
              '<button class="btn-help" id="btnMcpLogClear" title="Clear the installation log">Clear</button></div>';
      html += '<div class="mcp-install-log-body" id="mcpInstallLogBody" role="log" aria-live="polite"></div>';
      html += '</div>';

      if (!anyConfigured) {
        html += '<div class="mcp-quickstart">';
        html += 'Check toolsets or individual tools below, then click <em>Install</em>. ';
        html += 'Requires an active default org (<code>sf config get target-org</code>). ';
        html += 'See <a href="https://github.com/salesforcecli/mcp#mcp-client-configurations">MCP Client Configurations</a> for other clients. ';
        html += '<a href="https://developer.salesforce.com/docs/platform/lwc/guide/mcp-reference.html">MCP Reference ↗</a>';
        html += '</div>';
      }

      // ── Toolsets with checkboxes ──────────────────────
      html += '<div class="mcp-section-hdr" style="margin-top:16px">';
      html += '<div class="cat-header" style="margin-top:0;margin-bottom:0">Toolsets</div>';
      html += '<span class="mcp-toolset-actions">';
      html += '<a href="https://developer.salesforce.com/docs/platform/lwc/guide/mcp-reference.html" style="font-size:12px;opacity:0.7;text-decoration:none" title="Salesforce MCP Reference">Tools Reference ↗</a>';
      html += '<button class="btn-icon" id="btnMcpDiscover" title="Query your installed @salesforce/mcp server for the live toolset list and GA/non-GA status">⟳ from server</button>';
      html += '<button class="btn-help" id="btnMcpTest" title="Check what the from server button needs: Node.js, npx, a server that starts, default org">Test</button>';
      html += '<button class="btn-help" id="btnMcpDiscoverHelp" title="What does from server do, and what does it need?" aria-label="Help: from server">Help</button>';
      html += '</span>';
      html += '</div>';
      // Source indicator — built-in catalog vs. live discovery.
      if (_mcpSource === 'live') {
        const when = _mcpDiscoveredAt ? new Date(_mcpDiscoveredAt).toLocaleTimeString() : '';
        html += '<div class="mcp-src-note live">● Live — read from your installed @salesforce/mcp' + (when ? ' at ' + esc(when) : '') + '</div>';
      } else {
        html += '<div class="mcp-src-note">○ Built-in list — click <strong>⟳ from server</strong> to read the live toolsets &amp; GA/non-GA status from your installed @salesforce/mcp. It starts its own temporary server: <strong>Run Server</strong> is not needed.</div>';
      }
      html += '<div class="mcp-discover-status" id="mcp-discover-status" style="display:none"></div>';
      html += '<p class="create-intro" style="margin-bottom:4px">Check a <strong>toolset</strong> to enable all its tools, or check individual tools for <code style="font-size:12px;background:rgba(0,0,0,.2);padding:1px 4px;border-radius:2px">--tools</code>. Badges mark non-GA tools.</p>';

      for (const ts of toolsets) {
        const hasNonGa = ts.nonGaTools && ts.nonGaTools.length > 0;
        html += '<div class="mcp-toolset">';
        html += '<div class="mcp-ts-header">';
        if (ts.alwaysOn) {
          html += '<span class="mcp-ts-name">' + esc(ts.name) + '</span>';
          html += '<span class="mcp-ts-badge always">always on</span>';
          html += '<span class="mcp-ts-label">' + esc(ts.label) + '</span>';
        } else {
          html += '<input type="checkbox" class="mcp-ts-chk" id="ts-' + esc(ts.name) + '" data-ts="' + esc(ts.name) + '">';
          html += '<label for="ts-' + esc(ts.name) + '" class="mcp-ts-check-wrap">';
          html += '<span class="mcp-ts-name">' + esc(ts.name) + '</span>';
          if (hasNonGa) { html += '<span class="mcp-ts-badge non-ga">non-GA</span>'; }
          html += '<span class="mcp-ts-label">' + esc(ts.label) + '</span>';
          html += '</label>';
        }
        html += '</div>';
        html += '<div class="mcp-ts-desc">' + esc(ts.description) + '</div>';
        html += '<div class="mcp-ts-tools">';
        for (const t of ts.tools) {
          const isNonGa = ts.nonGaTools && ts.nonGaTools.includes(t);
          if (ts.alwaysOn) {
            html += '<code class="mcp-tool">' + esc(t) + '</code>';
          } else {
            html += '<label class="mcp-tool-label">';
            html += '<input type="checkbox" class="mcp-tool-chk" data-ts="' + esc(ts.name) + '" data-tool="' + esc(t) + '"' + (isNonGa ? ' data-non-ga="1"' : '') + '>';
            html += '<code class="mcp-tool' + (isNonGa ? ' non-ga' : '') + '">' + esc(t) + '</code>';
            html += '</label>';
          }
        }
        html += '</div></div>';
      }

      // ── Non-GA tools reference ────────────────────────
      const nonGaToolsets = toolsets.filter(ts => ts.nonGaTools && ts.nonGaTools.length > 0);
      if (nonGaToolsets.length > 0) {
        html += '<div class="mcp-section-hdr" style="margin-top:20px">';
        html += '<div class="cat-header" style="margin-top:0;margin-bottom:0">Non-GA Tools (Pilot / Beta)</div>';
        html += '<a href="https://developer.salesforce.com/docs/platform/lwc/guide/mcp-reference.html" style="font-size:12px;opacity:0.7;text-decoration:none" title="Salesforce MCP Reference">Tools Reference ↗</a>';
        html += '</div>';
        html += '<p class="create-intro" style="margin-bottom:4px">These tools are not yet generally available. Enable them by checking <strong>--allow-non-ga-tools</strong> above before installing. Subject to <a href="https://www.salesforce.com/company/legal/">Beta Services Terms</a>.</p>';
        for (const ts of nonGaToolsets) {
          for (const toolName of ts.nonGaTools) {
            const desc = nonGaInfo && nonGaInfo[toolName] ? nonGaInfo[toolName] : '';
            html += '<div class="mcp-nonga-tool">';
            html += '<div class="mcp-nonga-tool-name">';
            html += esc(toolName);
            html += ' <span class="mcp-nonga-tool-ts">(' + esc(ts.name) + ')</span>';
            html += '</div>';
            if (desc) { html += '<div class="mcp-nonga-tool-desc">' + esc(desc) + '</div>'; }
            html += '</div>';
          }
        }
      }

      const root = document.getElementById('mcp-root');
      root.innerHTML = html;

      // Refresh button
      root.querySelector('#btnMcpRefresh').addEventListener('click', () =>
        vscode.postMessage({ type: 'refresh' })
      );

      // Discover-from-server button (Option C)
      const startDiscover = (type) => {
        _mcpDiscover = { state: 'progress', message: 'Starting…', checks: [] };
        updateMcpDiscoverUi();
        vscode.postMessage({ type });
      };
      root.querySelector('#btnMcpDiscover').addEventListener('click', () => startDiscover('discoverMcpToolsets'));
      root.querySelector('#btnMcpTest').addEventListener('click', () => startDiscover('testMcpDiscovery'));
      const discHelp = root.querySelector('#btnMcpDiscoverHelp');
      discHelp.addEventListener('click', () => openHelp(MCP_DISCOVER_HELP.title, MCP_DISCOVER_HELP, discHelp));
      updateMcpDiscoverUi();

      // SHOW buttons — open file in editor
      root.querySelectorAll('.btn-show-file').forEach(btn => {
        btn.addEventListener('click', () =>
          vscode.postMessage({ type: 'showMcpFile', path: btn.dataset.path })
        );
      });

      // CHECK buttons — probe org + Node.js version
      root.querySelectorAll('.btn-check-mcp').forEach(btn => {
        btn.addEventListener('click', () => {
          const row = btn.closest('.mcp-file-row');
          const prev = row && row.querySelector('.mcp-check-status');
          if (prev) { prev.remove(); }
          btn.textContent = '…';
          btn.disabled = true;
          vscode.postMessage({ type: 'checkMcpServer', path: btn.dataset.path });
        });
      });

      // Run Server / Stop Server buttons
      root.querySelectorAll('.btn-run-mcp').forEach(btn => {
        btn.addEventListener('click', () => {
          const p = btn.dataset.path;
          const info = _mcpRunCache[p] || { state: 'idle' };
          if (info.state === 'running') {
            vscode.postMessage({ type: 'stopMcpServer', path: p });
          } else if (info.state !== 'starting') {
            _mcpRunCache[p] = { state: 'starting', message: 'Starting…' };
            updateMcpRunUi(p);
            vscode.postMessage({ type: 'runMcpServer', path: p });
          }
        });
      });

      // Toolset checkbox → disable/enable individual tool checkboxes
      root.querySelectorAll('.mcp-ts-chk').forEach(chk => {
        chk.addEventListener('change', () => {
          root.querySelectorAll('.mcp-tool-chk[data-ts="' + chk.dataset.ts + '"]').forEach(tc => {
            tc.disabled = chk.checked;
            if (chk.checked) { tc.checked = false; }
          });
        });
      });

      // Pre-check toolsets/tools from first configured workspace file
      // (the file written by the last install wins, so both buttons install the same selection)
      const wsFiles = files.filter(f => f.hasSalesforceMcp && f.scope === 'workspace');
      const configured = wsFiles.find(f => f.fullPath === _mcpLastInstalled) || wsFiles[0];
      if (configured && configured.servers.length > 0) {
        const srv = configured.servers[0];
        srv.toolsets.forEach(tsName => {
          const chk = root.querySelector('.mcp-ts-chk[data-ts="' + tsName + '"]');
          if (chk) {
            chk.checked = true;
            root.querySelectorAll('.mcp-tool-chk[data-ts="' + tsName + '"]').forEach(tc => { tc.disabled = true; });
          }
        });
        if (srv.tools) {
          srv.tools.forEach(toolName => {
            const chk = root.querySelector('.mcp-tool-chk[data-tool="' + toolName + '"]');
            if (chk && !chk.disabled) { chk.checked = true; }
          });
        }
        // Restore --allow-non-ga-tools checkbox from config
        if (srv.allowNonGa) {
          const ngaChk = document.getElementById('chk-allow-non-ga');
          if (ngaChk) { ngaChk.checked = true; }
        }
      }

      // --allow-non-ga-tools checkbox → check/uncheck non-GA tool checkboxes
      document.getElementById('chk-allow-non-ga').addEventListener('change', function() {
        if (this.checked) {
          root.querySelectorAll('.mcp-tool-chk[data-non-ga="1"]').forEach(tc => {
            if (!tc.disabled) { tc.checked = true; }
          });
        } else {
          root.querySelectorAll('.mcp-tool-chk[data-non-ga="1"]').forEach(tc => { tc.checked = false; });
        }
      });

      // Install buttons
      root.querySelectorAll('.btn-mcp-install').forEach(btn => {
        btn.addEventListener('click', () => {
          const checkedToolsets = [...root.querySelectorAll('.mcp-ts-chk:checked')].map(c => c.dataset.ts).filter(Boolean);
          const checkedTools    = [...root.querySelectorAll('.mcp-tool-chk:checked')].map(c => c.dataset.tool).filter(Boolean);
          const allowNonGa      = document.getElementById('chk-allow-non-ga').checked;
          const warnEl = document.getElementById('mcp-warn-msg');
          if (checkedToolsets.length === 0 && checkedTools.length === 0) {
            warnEl.textContent = 'Select at least one toolset or tool before installing.';
            warnEl.style.display = 'block';
            return;
          }
          warnEl.style.display = 'none';
          vscode.postMessage({ type: 'installMcp', target: btn.dataset.target, toolsets: checkedToolsets, tools: checkedTools, allowNonGa });
        });
      });
      root.querySelectorAll('[data-mcp-help]').forEach(btn => {
        const help = MCP_INSTALL_HELP[btn.dataset.mcpHelp];
        btn.addEventListener('click', () => openHelp(help.title, help, btn));
      });
      document.getElementById('btnMcpLogClear').addEventListener('click', () => vscode.postMessage({ type: 'clearMcpInstallLog' }));
      updateMcpInstallUi();
    }

    // Signal host that the message listener is registered and ready
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
	}
}

// ---------------------------------------------------------------------------
// SfSkillsPanel — editor-area webview for browsing forcedotcom/sf-skills
// ---------------------------------------------------------------------------

interface SfSkillFileRef { name: string; url: string; }

interface SfSkillDetail {
	skillName: string;
	description: string;
	hasAssets: boolean;
	hasReferences: boolean;
	references: SfSkillFileRef[];
	assets: SfSkillFileRef[];
	isInstalled: boolean;
}

class SfSkillsPanel {
	public static currentPanel: SfSkillsPanel | undefined;
	private static readonly viewType = 'sfSkillsLibrary';

	private readonly _panel: vscode.WebviewPanel;
	private readonly _workspaceRoot: string | undefined;
	private readonly _disposables: vscode.Disposable[] = [];

	public static createOrShow(workspaceRoot?: string) {
		if (SfSkillsPanel.currentPanel) {
			SfSkillsPanel.currentPanel._panel.reveal(vscode.ViewColumn.One);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			SfSkillsPanel.viewType,
			'Salesforce Skills Library',
			vscode.ViewColumn.One,
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		SfSkillsPanel.currentPanel = new SfSkillsPanel(panel, workspaceRoot);
	}

	private constructor(panel: vscode.WebviewPanel, workspaceRoot?: string) {
		this._panel = panel;
		this._workspaceRoot = workspaceRoot;
		this._panel.webview.html = this._getHtml();
		this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
		this._panel.webview.onDidReceiveMessage(async (msg) => {
			switch (msg.type) {
				case 'getSkillsList':    await this._sendSkillsList(); break;
				case 'getSkillDetail':  await this._sendSkillDetail(msg.skillName as string); break;
				case 'installSkill':    await this._installSkills([msg.skillName as string]); break;
				case 'installSkills':   await this._installSkills(msg.skillNames as string[]); break;
				case 'openGitHub':
					await vscode.env.openExternal(vscode.Uri.parse(msg.url as string));
					break;
				case 'checkSkill': {
					const skillName = msg.skillName as string;
					const report = SkillValidationReportPanel.createOrShow(this._workspaceRoot);
					await report.checkSkill(skillName);
					// Also post inline result back to the SfSkillsPanel webview for badge update
					const paths = findInstalledSkillPaths(skillName, this._workspaceRoot);
					const merged: SkillValidationResult = { errors: [], warnings: [] };
					if (paths.length === 0) {
						merged.errors.push(`${skillName}: not installed`);
					} else {
						for (const p of paths) {
							const r = validateSkillLocal(skillName, p);
							merged.errors.push(...r.errors);
							merged.warnings.push(...r.warnings);
						}
					}
					const status = paths.length === 0 ? 'not-installed' : merged.errors.length > 0 ? 'error' : merged.warnings.length > 0 ? 'warn' : 'ok';
					this._panel.webview.postMessage({ type: 'checkResult', skillName, status, errors: merged.errors, warnings: merged.warnings });
					break;
				}
				case 'validateAllInstalled': {
					const names = msg.skillNames as string[];
					const report = SkillValidationReportPanel.createOrShow(this._workspaceRoot);
					await report.checkSkills(names);
					break;
				}
			}
		}, null, this._disposables);
	}

	private _isSkillInstalled(skillName: string): boolean {
		return (this._workspaceRoot
			? fileExists(path.join(this._workspaceRoot, '.github', 'skills', skillName, 'SKILL.md'))
			|| fileExists(path.join(this._workspaceRoot, '.claude', 'skills', skillName, 'SKILL.md'))
			|| fileExists(path.join(this._workspaceRoot, '.agents', 'skills', skillName, 'SKILL.md'))
			: false)
			|| fileExists(path.join(os.homedir(), '.copilot', 'skills', skillName, 'SKILL.md'))
			|| fileExists(path.join(os.homedir(), '.claude', 'skills', skillName, 'SKILL.md'))
			|| fileExists(path.join(os.homedir(), '.agents', 'skills', skillName, 'SKILL.md'));
	}

	private async _sendSkillsList() {
		try {
			const json = await fetchUrl(
				'https://api.github.com/repos/forcedotcom/sf-skills/contents/skills',
				{ 'Accept': 'application/vnd.github.v3+json' },
			);
			const items = JSON.parse(json) as Array<{ name: string; type: string; html_url: string }>;
			const skills = items
				.filter(i => i.type === 'dir')
				.map(i => ({ name: i.name, githubUrl: i.html_url, isInstalled: this._isSkillInstalled(i.name) }));
			this._panel.webview.postMessage({ type: 'skillsList', skills });
		} catch (e) {
			this._panel.webview.postMessage({ type: 'error', message: `Failed to load skill list: ${String(e)}` });
		}
	}

	private async _sendSkillDetail(skillName: string) {
		try {
			// Fetch SKILL.md
			const rawUrl = `https://raw.githubusercontent.com/forcedotcom/sf-skills/main/skills/${skillName}/SKILL.md`;
			const content = await fetchUrl(rawUrl);

			// Extract description from YAML-table frontmatter or first paragraph
			let description = '';
			const tblMatch = content.match(/\|\s*description\s*\|\s*([^|\r\n]+)/i);
			if (tblMatch) {
				description = tblMatch[1].trim();
			} else {
				const lines = content.split('\n').filter(l =>
					l.trim() && !l.startsWith('#') && !l.startsWith('|') && !l.startsWith('-') && !l.startsWith('---')
				);
				description = lines.slice(0, 2).join(' ').substring(0, 250);
			}

			// Fetch directory listing to detect assets/ and references/
			const dirJson = await fetchUrl(
				`https://api.github.com/repos/forcedotcom/sf-skills/contents/skills/${skillName}`,
				{ 'Accept': 'application/vnd.github.v3+json' },
			);
			const dirItems = JSON.parse(dirJson) as Array<{ name: string; type: string; html_url: string }>;
			const hasAssets     = dirItems.some(i => i.name === 'assets'     && i.type === 'dir');
			const hasReferences = dirItems.some(i => i.name === 'references' && i.type === 'dir');

			const fetchSubdir = async (sub: string): Promise<SfSkillFileRef[]> => {
				const sJson = await fetchUrl(
					`https://api.github.com/repos/forcedotcom/sf-skills/contents/skills/${skillName}/${sub}`,
					{ 'Accept': 'application/vnd.github.v3+json' },
				);
				const sItems = JSON.parse(sJson) as Array<{ name: string; html_url: string }>;
				return sItems.map(i => ({ name: i.name, url: i.html_url }));
			};

			const [references, assets] = await Promise.all([
				hasReferences ? fetchSubdir('references') : Promise.resolve([]),
				hasAssets     ? fetchSubdir('assets')     : Promise.resolve([]),
			]);

			const isInstalled = this._isSkillInstalled(skillName);

			const detail: SfSkillDetail = { skillName, description, hasAssets, hasReferences, references, assets, isInstalled };
			this._panel.webview.postMessage({ type: 'skillDetail', ...detail });
		} catch (e) {
			this._panel.webview.postMessage({ type: 'skillDetailError', skillName, message: String(e) });
		}
	}

	private _installBusy = false;

	/**
	 * Installs one or more skills. The location is asked once for the whole batch,
	 * then the skills are downloaded one after another behind a cancellable progress
	 * notification. Every requested skill always gets exactly one `installResult`, and
	 * the batch always ends with `installBatchDone`, so the webview can never be left
	 * waiting on a skill that will not answer.
	 */
	private async _installSkills(skillNames: string[]) {
		const names = [...new Set((skillNames ?? []).filter(n => typeof n === 'string' && n))];
		const post = (m: Record<string, unknown>) => { void this._panel.webview.postMessage(m); };
		const failAll = (message: string) => {
			for (const skillName of names) { post({ type: 'installResult', skillName, success: false, message }); }
			post({ type: 'installBatchDone' });
		};
		if (!names.length) { post({ type: 'installBatchDone' }); return; }
		if (this._installBusy) { failAll('Another installation is already running.'); return; }
		this._installBusy = true;

		try {
			const what = names.length === 1 ? `"${names[0]}"` : `${names.length} skills`;
			const location = await vscode.window.showQuickPick([
				{ label: '$(root-folder) Project', description: '.github/skills/  — team-shared in repository', value: 'project' as const },
				{ label: '$(home) Personal',        description: '~/.copilot/skills/  — available in every workspace', value: 'personal' as const },
			], { title: `Where to install ${what}?`, placeHolder: 'Choose installation location', ignoreFocusOut: true });
			if (!location) { failAll('Cancelled.'); return; }

			const baseDir = location.value === 'personal'
				? path.join(os.homedir(), '.copilot', 'skills')
				: this._workspaceRoot ? path.join(this._workspaceRoot, '.github', 'skills') : null;
			if (!baseDir) { failAll('No workspace folder open (required for project install).'); return; }

			await vscode.window.withProgress({
				location: vscode.ProgressLocation.Notification,
				title: names.length === 1 ? `Installing ${names[0]}` : `Installing ${names.length} Salesforce skills`,
				cancellable: true,
			}, async (progress, token) => {
				let ok = 0;
				for (let i = 0; i < names.length; i++) {
					const skillName = names[i];
					if (token.isCancellationRequested) {
						post({ type: 'installResult', skillName, success: false, message: 'Cancelled.' });
						continue;
					}
					progress.report({ message: `${i + 1}/${names.length} — ${skillName}`, increment: i === 0 ? 0 : 100 / names.length });
					post({ type: 'installStarted', skillName, index: i + 1, total: names.length });
					try {
						const { targetPath, warning } = await this._downloadSkill(skillName, path.join(baseDir, skillName), token);
						const filePath = location.value === 'personal'
							? `~/.copilot/skills/${skillName}/SKILL.md`
							: path.relative(this._workspaceRoot!, targetPath);
						post({ type: 'installResult', skillName, success: true, filePath, warning });
						ok++;
					} catch (e) {
						post({ type: 'installResult', skillName, success: false, message: e instanceof Error ? e.message : String(e) });
					}
				}
				if (names.length > 1) {
					const failed = names.length - ok;
					const msg = `Salesforce skills: ${ok} installed${failed ? `, ${failed} failed or cancelled` : ''}.`;
					if (failed) { void vscode.window.showWarningMessage(msg); } else { void vscode.window.showInformationMessage(msg); }
				}
			});
			post({ type: 'installBatchDone' });
		} catch (e) {
			failAll(e instanceof Error ? e.message : String(e));
		} finally {
			this._installBusy = false;
		}
	}

	/** Downloads SKILL.md plus its references/ and assets/ into targetDir. */
	private async _downloadSkill(skillName: string, targetDir: string, token: vscode.CancellationToken): Promise<{ targetPath: string; warning?: string }> {
		const raw = `https://raw.githubusercontent.com/forcedotcom/sf-skills/main/skills/${encodeURIComponent(skillName)}`;
		const api = `https://api.github.com/repos/forcedotcom/sf-skills/contents/skills/${encodeURIComponent(skillName)}`;
		const apiHeaders = { 'Accept': 'application/vnd.github.v3+json' };

		// Skills go in {location}/{name}/SKILL.md — preserve the original SKILL.md content as-is.
		const content = await fetchBuffer(`${raw}/SKILL.md`);
		const targetPath = path.join(targetDir, 'SKILL.md');
		await fs.promises.mkdir(targetDir, { recursive: true });
		await fs.promises.writeFile(targetPath, content);

		// references/ and assets/ are optional: a failure there keeps SKILL.md and is reported as a warning.
		try {
			const dirItems = JSON.parse(await fetchUrl(api, apiHeaders)) as Array<{ name: string; type: string }>;
			for (const sub of ['references', 'assets'] as const) {
				if (!dirItems.some(i => i.name === sub && i.type === 'dir')) { continue; }
				const subItems = JSON.parse(await fetchUrl(`${api}/${sub}`, apiHeaders)) as Array<{ name: string; type: string; download_url: string | null }>;
				const files = subItems.filter(i => i.type === 'file' && i.download_url);
				if (!files.length) { continue; }
				await fs.promises.mkdir(path.join(targetDir, sub), { recursive: true });
				for (const item of files) {
					if (token.isCancellationRequested) { return { targetPath, warning: 'Cancelled before all references/assets were downloaded.' }; }
					// Written as raw bytes so binary assets (images, zips) are not corrupted.
					const bytes = await fetchBuffer(item.download_url!);
					await fs.promises.writeFile(path.join(targetDir, sub, path.basename(item.name)), bytes);
				}
			}
		} catch (e) {
			return { targetPath, warning: `SKILL.md installed, but references/assets could not be downloaded: ${e instanceof Error ? e.message : String(e)}` };
		}
		return { targetPath };
	}

	public dispose() {
		SfSkillsPanel.currentPanel = undefined;
		this._panel.dispose();
		while (this._disposables.length) { this._disposables.pop()?.dispose(); }
	}

	private _getHtml(): string {
		const nonce = getNonce();
		return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0; padding: 0 24px 40px 24px;
      font-family: var(--vscode-font-family);
      font-size: calc(var(--vscode-font-size) + 2px);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }
    /* header */
    .sf-header {
      padding: 20px 0 14px 0;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      margin-bottom: 16px;
      display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap;
    }
    .sf-title { margin: 0; font-size: 19px; font-weight: 700; }
    .sf-subtitle {
      font-size: 14px; color: var(--vscode-descriptionForeground);
    }
    .sf-subtitle a { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; }
    .sf-subtitle a:hover { text-decoration: underline; }
    /* toolbar */
    .sf-toolbar { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; }
    .sf-search {
      flex: 1; padding: 5px 10px; font-size: 14px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-input-border, #3c3c3c);
      border-radius: 4px; outline: none;
    }
    .sf-search:focus { border-color: var(--vscode-focusBorder, #007acc); }
    /* All / Installed toggle */
    .sf-view-toggle {
      display: inline-flex; flex-shrink: 0; overflow: hidden;
      border: 1px solid var(--vscode-panel-border, #3c3c3c); border-radius: 4px;
    }
    .sf-view-btn {
      font-size: 14px; padding: 4px 12px; border: none; cursor: pointer;
      background: transparent; color: var(--vscode-descriptionForeground);
    }
    .sf-view-btn:hover:not(.active) { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }
    .sf-view-btn:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007acc); outline-offset: -2px; }
    .sf-view-btn.active {
      font-weight: 600;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .sf-btn-icon {
      background: none; border: none; color: var(--vscode-icon-foreground);
      cursor: pointer; padding: 3px 6px; border-radius: 3px; font-size: 17px;
    }
    .sf-btn-icon:hover { background: var(--vscode-toolbar-hoverBackground); }
    /* stats */
    .sf-stats { font-size: 13px; color: var(--vscode-descriptionForeground); margin-bottom: 14px; }
    .sf-stats strong { color: var(--vscode-foreground); }
    .sf-stats-sel { color: var(--vscode-charts-blue, #3794ff); }
    /* selection checkboxes */
    .sf-check { cursor: pointer; vertical-align: middle; margin: 0; }
    .sf-check:disabled { cursor: not-allowed; opacity: .5; }
    .sf-table thead th.sf-th-check { padding-right: 0; }
    /* table */
    #sfContent { overflow-x: auto; }
    .sf-table { width: 100%; min-width: 640px; border-collapse: collapse; table-layout: fixed; }
    .sf-table thead th {
      position: relative;
      text-align: left; font-size: 13px; font-weight: 700;
      text-transform: uppercase; letter-spacing: 0.06em;
      color: var(--vscode-descriptionForeground);
      padding: 6px 8px; border-bottom: 2px solid var(--vscode-panel-border, #333);
      overflow: hidden;
    }
    .sf-col-resizer {
      position: absolute; top: 0; right: 0; width: 6px; height: 100%;
      cursor: col-resize; user-select: none; z-index: 2;
      border-right: 2px solid var(--vscode-panel-border, #3c3c3c);
    }
    .sf-col-resizer:hover, .sf-col-resizer.active {
      border-right-color: var(--vscode-focusBorder, #007acc);
      background: rgba(0,122,204,.15);
    }
    body.sf-col-resizing { cursor: col-resize !important; }
    body.sf-col-resizing * { user-select: none !important; }
    .sf-skill-row {
      border-bottom: 1px solid var(--vscode-panel-border, #2a2a2a);
      cursor: pointer;
    }
    .sf-skill-row:hover > td { background: var(--vscode-list-hoverBackground); }
    .sf-skill-row td { padding: 7px 8px; vertical-align: top; overflow: hidden; }
    .sf-arrow { font-size: 11px; width: 16px; display: inline-block; transition: transform 0.15s; flex-shrink: 0; }
    .sf-arrow.open { transform: rotate(90deg); }
    .sf-skill-name {
      display: block; font-weight: 600; font-size: 14px;
      font-family: var(--vscode-editor-font-family, monospace);
      color: var(--vscode-textLink-foreground);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .sf-skill-desc {
      font-size: 13px; color: var(--vscode-descriptionForeground);
      white-space: normal; word-break: break-word; line-height: 1.45;
    }
    .sf-badge {
      display: inline-flex; align-items: center;
      font-size: 12px; font-weight: 600;
      padding: 2px 7px; border-radius: 10px; margin-right: 3px;
    }
    .sf-badge-ref  { background: rgba(0,122,204,.15); color: #3794ff; }
    .sf-badge-asset{ background: rgba(78,201,176,.15); color: #4ec9b0; }
    .sf-badge-ok   { background: rgba(78,201,176,.22); color: #4ec9b0; }
    .sf-actions { white-space: nowrap; text-align: right; }
    .sf-btn-install {
      font-size: 13px; font-weight: 600;
      padding: 3px 10px; border-radius: 3px; cursor: pointer;
      border: 1px solid transparent;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .sf-btn-install:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
    .sf-btn-install.installed {
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ccc);
    }
    .sf-btn-install:disabled { opacity: .65; cursor: not-allowed; }
    .sf-btn-gh {
      font-size: 13px; padding: 3px 7px; border-radius: 3px; cursor: pointer;
      border: 1px solid var(--vscode-panel-border, #3c3c3c);
      background: transparent; color: var(--vscode-descriptionForeground);
      margin-left: 4px;
    }
    .sf-btn-gh:hover { background: var(--vscode-list-hoverBackground); color: var(--vscode-foreground); }
    .sf-btn-check {
      font-size: 13px; font-weight: 600; padding: 3px 8px; border-radius: 3px; cursor: pointer;
      border: 1px solid transparent; margin-left: 4px;
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ccc);
    }
    .sf-btn-check:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
    .sf-btn-check:disabled { opacity: .45; cursor: not-allowed; }
    .sf-btn-check.ok    { color: #4ec9b0; border-color: rgba(78,201,176,.4); }
    .sf-btn-check.warn  { color: #f0c040; border-color: rgba(240,192,64,.4); }
    .sf-btn-check.error { color: #f14c4c; border-color: rgba(241,76,76,.4); }
    /* validate-all button in toolbar */
    .sf-btn-validate {
      font-size: 14px; font-weight: 600; padding: 4px 10px; border-radius: 3px; cursor: pointer;
      border: 1px solid transparent;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .sf-btn-validate:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
    /* install-selected button in toolbar */
    .sf-btn-install-sel {
      font-size: 14px; font-weight: 600; padding: 4px 10px; border-radius: 3px; cursor: pointer;
      white-space: nowrap;
      border: 1px solid var(--vscode-button-border, transparent);
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .sf-btn-install-sel:hover:not(:disabled) { background: var(--vscode-button-hoverBackground, #026ec1); }
    .sf-btn-install-sel:disabled { opacity: .5; cursor: not-allowed; }
    /* inline validation badge in detail row */
    .sf-val-badge {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: 13px; padding: 3px 8px; border-radius: 10px; font-weight: 600;
    }
    .sf-val-ok    { background: rgba(78,201,176,.18);  color: #4ec9b0; }
    .sf-val-warn  { background: rgba(240,192,64,.18);  color: #f0c040; }
    .sf-val-error { background: rgba(241,76,76,.15);   color: #f14c4c; }
    .sf-val-ns    { background: rgba(128,128,128,.18); color: var(--vscode-descriptionForeground); }
    .sf-val-issues { margin-top: 6px; font-size: 13px; }
    .sf-val-issue-e { color: #f14c4c; padding-left: 14px; position: relative; }
    .sf-val-issue-e::before { content:'✗ '; position: absolute; left:0; }
    .sf-val-issue-w { color: #f0c040; padding-left: 14px; position: relative; }
    .sf-val-issue-w::before { content:'⚠ '; position: absolute; left:0; }
    /* detail rows */
    .sf-detail-row { display: none; }
    .sf-detail-row.visible { display: table-row; }
    .sf-detail-row td { padding: 0 8px 14px 28px; }
    .sf-detail-box {
      padding: 12px 14px;
      background: var(--vscode-sideBar-background, rgba(0,0,0,.12));
      border: 1px solid var(--vscode-panel-border, #333);
      border-radius: 6px;
    }
    .sf-detail-sec { margin-bottom: 10px; }
    .sf-detail-sec:last-child { margin-bottom: 0; }
    .sf-detail-sec h4 {
      margin: 0 0 5px 0; font-size: 12px; text-transform: uppercase;
      letter-spacing: .06em; font-weight: 700;
      color: var(--vscode-descriptionForeground);
    }
    .sf-detail-desc { font-size: 14px; line-height: 1.6; }
    .sf-file-list { list-style: none; margin: 0; padding: 0; }
    .sf-file-list li {
      display: flex; align-items: center; gap: 7px;
      padding: 3px 0; font-size: 13px;
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .sf-file-list a { color: var(--vscode-textLink-foreground); text-decoration: none; }
    .sf-file-list a:hover { text-decoration: underline; }
    .sf-installed-note { margin-top: 6px; font-size: 13px; color: #4ec9b0; }
    /* loading / error */
    .sf-loading {
      text-align: center; padding: 60px 0;
      color: var(--vscode-descriptionForeground); font-size: 15px;
    }
    .sf-error { text-align: center; padding: 40px; color: var(--vscode-errorForeground, #f14c4c); }
    .sf-spin { display: inline-block; animation: sfspin 1s linear infinite; }
    @keyframes sfspin { to { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div class="sf-header">
    <h1 class="sf-title">☁ Salesforce Skills Library</h1>
    <span class="sf-subtitle">Powered by <a id="sfLinkGH">forcedotcom/sf-skills</a> on GitHub</span>
  </div>

  <div class="sf-toolbar">
    <input class="sf-search" id="sfSearch" type="text" placeholder="Search skills by name or description…">
    <div class="sf-view-toggle" role="group" aria-label="Skills to show">
      <button class="sf-view-btn active" data-view="all" aria-pressed="true" title="Show all the skills of the library">All</button>
      <button class="sf-view-btn" data-view="installed" aria-pressed="false" title="Show only the installed skills">Installed</button>
    </div>
    <button class="sf-btn-icon" id="sfRefresh" title="Refresh list from GitHub">↻</button>
    <button class="sf-btn-install-sel" id="sfInstallSelected" disabled title="Select skills with the checkboxes first">⬇ Install Selected</button>
    <button class="sf-btn-validate" id="sfValidateAll" title="Validate all installed skills in one report">✓ Validate Installed</button>
  </div>

  <div class="sf-stats" id="sfStats"></div>

  <div id="sfContent">
    <div class="sf-loading"><span class="sf-spin">↻</span>&nbsp;Loading Salesforce skills from GitHub…</div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    let allSkills = [];
    let detailCache = {};
    let installedSet = new Set();
    let checkCache = {};   // skillName -> { status, errors, warnings }
    let selectedSet = new Set();   // skill names ticked for bulk install (survives filtering/re-render)
    let viewMode = 'all';          // 'all' | 'installed' (toolbar toggle, combined with the search)
    let shownSkills = [];          // skills currently rendered (after toggle + search filter)
    let pendingSet = new Set();    // skills sent to the host and still awaiting their installResult
    let bulkRunning = false;       // an "Install Selected" batch is in progress
    let colWidths = [22, 20, 190, null, 120, 185];   // px per <th>, null = flexible

    document.getElementById('sfLinkGH').addEventListener('click', () =>
      vscode.postMessage({ type: 'openGitHub', url: 'https://github.com/forcedotcom/sf-skills' })
    );
    document.getElementById('sfRefresh').addEventListener('click', () => {
      detailCache = {};
      document.getElementById('sfContent').innerHTML = '<div class="sf-loading"><span class="sf-spin">↻</span>&nbsp;Refreshing…</div>';
      vscode.postMessage({ type: 'getSkillsList' });
    });
    document.getElementById('sfValidateAll').addEventListener('click', () => {
      const installed = [...installedSet];
      if (!installed.length) { return; }
      vscode.postMessage({ type: 'validateAllInstalled', skillNames: installed });
    });
    document.getElementById('sfSearch').addEventListener('input', () => applyFilters());
    document.querySelectorAll('.sf-view-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.view === viewMode) { return; }
        viewMode = btn.dataset.view;
        document.querySelectorAll('.sf-view-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
        // Nothing loaded yet: keep the loading / error message, skillsList will apply the view.
        if (allSkills.length) { applyFilters(); }
      });
    });
    document.getElementById('sfInstallSelected').addEventListener('click', () => installSelected());

    window.addEventListener('message', ({ data }) => {
      switch (data.type) {
        case 'skillsList':
          allSkills = data.skills;
          // Rebuild from disk state so skills deleted since the last load drop their "installed" state.
          installedSet = new Set(allSkills.filter(s => s.isInstalled).map(s => s.name));
          for (const name of Object.keys(checkCache)) {
            if (!installedSet.has(name)) { delete checkCache[name]; }
          }
          applyFilters();
          break;
        case 'skillDetail':
          detailCache[data.skillName] = data;
          updateDetailRow(data);
          break;
        case 'skillDetailError':
          showDetailError(data.skillName, data.message);
          break;
        case 'checkResult':
          handleCheckResult(data);
          break;
        case 'installStarted':
          handleInstallStarted(data);
          break;
        case 'installResult':
          handleInstallResult(data);
          break;
        case 'installBatchDone':
          bulkRunning = false;
          updateSelectionUi();
          break;
        case 'error':
          document.getElementById('sfContent').innerHTML =
            '<div class="sf-error">⚠ ' + esc(data.message) + '</div>';
          break;
      }
    });

    function esc(s) {
      return String(s)
        .replace(/&/g,'&amp;').replace(/</g,'&lt;')
        .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    // Renders the skills matching both the All / Installed toggle and the search box.
    function applyFilters() {
      renderTable(filterSkills(document.getElementById('sfSearch').value));
    }

    function filterSkills(q) {
      const inView = viewMode === 'installed' ? allSkills.filter(s => installedSet.has(s.name)) : allSkills;
      if (!q.trim()) return inView;
      const lq = q.toLowerCase();
      return inView.filter(s => {
        if (s.name.toLowerCase().includes(lq)) return true;
        const d = detailCache[s.name];
        return d && d.description && d.description.toLowerCase().includes(lq);
      });
    }

    function renderTable(skills) {
      shownSkills = skills;
      updateStats();

      if (!skills.length) {
        const noneInstalled = viewMode === 'installed' && !installedSet.size;
        document.getElementById('sfContent').innerHTML =
          '<div class="sf-error" style="color:var(--vscode-descriptionForeground)">' +
          (noneInstalled ? 'No Salesforce skills installed yet.' : 'No skills match your search.') + '</div>';
        updateSelectionUi();
        return;
      }

      const cw = i => colWidths[i] ? 'width:' + colWidths[i] + 'px;' : '';
      let html = '<table class="sf-table"><thead><tr>';
      html += '<th class="sf-th-check" style="' + cw(0) + '">' +
              '<input type="checkbox" class="sf-check" id="sfCheckAll" title="Select / unselect all listed skills"></th>';
      html += '<th style="' + cw(1) + '"></th>';
      html += '<th style="' + cw(2) + '">Skill<span class="sf-col-resizer" data-col="2"></span></th>';
      html += '<th style="' + cw(3) + '">Description<span class="sf-col-resizer" data-col="3"></span></th>';
      html += '<th style="' + cw(4) + '">Resources<span class="sf-col-resizer" data-col="4"></span></th>';
      html += '<th style="' + cw(5) + 'text-align:right">Actions<span class="sf-col-resizer" data-col="5"></span></th>';
      html += '</tr></thead><tbody>';

      for (const s of skills) {
        const d = detailCache[s.name];
        const isIns = installedSet.has(s.name);
        const desc = d ? d.description : '';
        const hasRef = d ? d.hasReferences : false;
        const hasAss = d ? d.hasAssets    : false;

        html += '<tr class="sf-skill-row" data-skill="' + esc(s.name) + '">';
        html += '<td><input type="checkbox" class="sf-check sf-check-row" data-skill="' + esc(s.name) + '"' +
                (selectedSet.has(s.name) ? ' checked' : '') + '></td>';
        html += '<td><span class="sf-arrow">▶</span></td>';
        html += '<td><span class="sf-skill-name">' + esc(s.name) + '</span></td>';
        html += '<td><span class="sf-skill-desc">' + esc(desc || '—') + '</span></td>';
        html += '<td>';
        if (hasRef) html += '<span class="sf-badge sf-badge-ref">📎 refs</span>';
        if (hasAss) html += '<span class="sf-badge sf-badge-asset">🖼 assets</span>';
        if (isIns)  html += '<span class="sf-badge sf-badge-ok">✓ installed</span>';
        html += '</td>';
        html += '<td class="sf-actions">';
        const isPending = pendingSet.has(s.name);
        html += '<button class="sf-btn-install' + (isIns ? ' installed' : '') + '" data-skill="' + esc(s.name) + '"' + (isPending ? ' disabled' : '') + '>' +
                (isPending ? 'Installing…' : isIns ? 'Reinstall' : 'Install') + '</button>';
        const chkData = checkCache[s.name];
        const chkCls  = chkData ? ' ' + chkData.status : '';
        const chkLbl  = chkData ? (chkData.status === 'ok' ? '✓' : chkData.status === 'warn' ? '⚠' : chkData.status === 'error' ? '✗' : '…') + ' Check' : 'Check';
        html += '<button class="sf-btn-check' + chkCls + '" data-skill="' + esc(s.name) + '"' + (!isIns ? ' disabled title="Install first to validate"' : ' title="Validate locally installed copy"') + '>' + chkLbl + '</button>';
        html += '<button class="sf-btn-gh" data-url="' + esc(s.githubUrl) + '" title="View on GitHub">↗</button>';
        html += '</td></tr>';

        // Detail row
        html += '<tr class="sf-detail-row" id="sfdr-' + esc(s.name) + '">';
        html += '<td colspan="6"><div class="sf-detail-box" id="sfdb-' + esc(s.name) + '">';
        if (d) { html += buildDetailHtml(d); }
        else   { html += '<div class="sf-loading" style="padding:8px 0"><span class="sf-spin">↻</span>&nbsp;Loading…</div>'; }
        if (checkCache[s.name]) { html += buildCheckHtml(s.name, checkCache[s.name]); }
        html += '</div></td></tr>';
      }
      html += '</tbody></table>';

      const cnt = document.getElementById('sfContent');
      cnt.innerHTML = html;

      cnt.querySelectorAll('.sf-skill-row').forEach(row => {
        row.addEventListener('click', e => {
          if (e.target.closest('.sf-btn-install') || e.target.closest('.sf-btn-gh') || e.target.closest('.sf-btn-check') || e.target.closest('.sf-check')) { return; }
          toggleRow(row.dataset.skill);
        });
      });
      cnt.querySelectorAll('.sf-check-row').forEach(cb => {
        cb.addEventListener('click', e => e.stopPropagation());
        cb.addEventListener('change', () => {
          if (cb.checked) { selectedSet.add(cb.dataset.skill); }
          else            { selectedSet.delete(cb.dataset.skill); }
          updateSelectionUi();
        });
      });
      const allCb = cnt.querySelector('#sfCheckAll');
      if (allCb) {
        allCb.addEventListener('click', e => e.stopPropagation());
        allCb.addEventListener('change', () => {
          // Only the currently listed (filtered) skills are affected; selections
          // made outside the active filter are left untouched.
          for (const s of shownSkills) {
            if (allCb.checked) { selectedSet.add(s.name); }
            else               { selectedSet.delete(s.name); }
          }
          cnt.querySelectorAll('.sf-check-row').forEach(rb => { rb.checked = allCb.checked; });
          updateSelectionUi();
        });
      }
      cnt.querySelectorAll('.sf-btn-install').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); installSkill(btn.dataset.skill, btn); });
      });
      cnt.querySelectorAll('.sf-btn-check').forEach(btn => {
        btn.addEventListener('click', e => { e.stopPropagation(); checkSkill(btn.dataset.skill, btn); });
      });
      cnt.querySelectorAll('.sf-btn-gh').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          vscode.postMessage({ type: 'openGitHub', url: btn.dataset.url });
        });
      });
      bindDetailLinks(cnt);
      attachColResize(cnt);
      updateSelectionUi();
    }

    function updateStats() {
      const total = allSkills.length;
      const shown = shownSkills.length;
      const sel   = selectedSet.size;
      let h = '<strong>' + shown + '</strong> skill' + (shown !== 1 ? 's' : '') +
              (shown < total ? ' (filtered from ' + total + ')' : '');
      h += ' · <strong class="sf-stats-sel">' + sel + '</strong> selected';
      document.getElementById('sfStats').innerHTML = h;
    }

    // Keeps the header checkbox, the "N selected" counter and the Install Selected
    // button in sync with selectedSet. The header checkbox reflects only the rows
    // currently listed, so it stays meaningful while a search filter is active.
    function updateSelectionUi() {
      updateStats();

      const allCb = document.getElementById('sfCheckAll');
      if (allCb) {
        const shownSel = shownSkills.filter(s => selectedSet.has(s.name)).length;
        allCb.checked = shownSel > 0 && shownSel === shownSkills.length;
        allCb.indeterminate = shownSel > 0 && shownSel < shownSkills.length;
      }

      const btn = document.getElementById('sfInstallSelected');
      if (btn && !bulkRunning) {
        const n = selectedSet.size;
        btn.disabled = n === 0;
        btn.textContent = n ? '⬇ Install Selected (' + n + ')' : '⬇ Install Selected';
        btn.title = n ? 'Install the ' + n + ' selected skill' + (n !== 1 ? 's' : '')
                      : 'Select skills with the checkboxes first';
      }
    }

    // The whole selection goes to the host in ONE message: the host asks for the
    // install location once and then downloads the skills sequentially, answering
    // with installStarted / installResult per skill and installBatchDone at the end.
    function installSelected() {
      if (bulkRunning) { return; }
      const names = [...selectedSet];
      if (!names.length) { return; }
      bulkRunning = true;
      const btn = document.getElementById('sfInstallSelected');
      btn.disabled = true;
      btn.textContent = '⬇ Waiting for location…';
      for (const name of names) {
        pendingSet.add(name);
        const rowBtn = rowInstallBtn(name);
        if (rowBtn) { rowBtn.disabled = true; rowBtn.textContent = 'Queued…'; }
      }
      vscode.postMessage({ type: 'installSkills', skillNames: names });
    }

    function rowInstallBtn(name) {
      return document.querySelector('.sf-btn-install[data-skill="' + CSS.escape(name) + '"]');
    }

    function handleInstallStarted(data) {
      const rowBtn = rowInstallBtn(data.skillName);
      if (rowBtn) { rowBtn.disabled = true; rowBtn.textContent = 'Installing…'; }
      if (bulkRunning && data.total > 1) {
        const btn = document.getElementById('sfInstallSelected');
        btn.textContent = '⬇ Installing ' + data.index + '/' + data.total + '…';
      }
    }

    function attachColResize(cnt) {
      cnt.querySelectorAll('.sf-col-resizer').forEach(handle => {
        handle.addEventListener('mousedown', e => {
          e.preventDefault();
          e.stopPropagation();
          const th = handle.parentElement;
          const col = Number(handle.dataset.col);
          const startX = e.pageX;
          const startWidth = th.offsetWidth;
          handle.classList.add('active');
          document.body.classList.add('sf-col-resizing');
          const onMove = ev => {
            const newWidth = Math.max(40, startWidth + (ev.pageX - startX));
            colWidths[col] = newWidth;
            th.style.width = newWidth + 'px';
          };
          const onUp = () => {
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
            handle.classList.remove('active');
            document.body.classList.remove('sf-col-resizing');
          };
          document.addEventListener('mousemove', onMove);
          document.addEventListener('mouseup', onUp);
        });
      });
    }

    function toggleRow(skillName) {
      const detRow = document.getElementById('sfdr-' + skillName);
      if (!detRow) { return; }
      const mainRow = document.querySelector('.sf-skill-row[data-skill="' + skillName + '"]');
      const arrow = mainRow.querySelector('.sf-arrow');
      if (detRow.classList.contains('visible')) {
        detRow.classList.remove('visible');
        arrow.classList.remove('open');
      } else {
        detRow.classList.add('visible');
        arrow.classList.add('open');
        if (!detailCache[skillName]) {
          vscode.postMessage({ type: 'getSkillDetail', skillName });
        }
      }
    }

    function buildDetailHtml(d) {
      let h = '';
      if (d.description) {
        h += '<div class="sf-detail-sec"><h4>Description</h4>';
        h += '<div class="sf-detail-desc">' + esc(d.description) + '</div></div>';
      }
      if (d.references && d.references.length) {
        h += '<div class="sf-detail-sec"><h4>📎 References (' + d.references.length + ')</h4>';
        h += '<ul class="sf-file-list">';
        for (const r of d.references) {
          h += '<li>📄 <a href="#" data-url="' + esc(r.url) + '">' + esc(r.name) + '</a></li>';
        }
        h += '</ul></div>';
      }
      if (d.assets && d.assets.length) {
        h += '<div class="sf-detail-sec"><h4>🖼 Assets (' + d.assets.length + ')</h4>';
        h += '<ul class="sf-file-list">';
        for (const a of d.assets) {
          h += '<li>🖼 <a href="#" data-url="' + esc(a.url) + '">' + esc(a.name) + '</a></li>';
        }
        h += '</ul></div>';
      }
      if (d.isInstalled) {
        h += '<div class="sf-installed-note">✓ Installed in .github/skills/' + esc(d.skillName) + '/SKILL.md</div>';
      }
      return h || '<div style="font-size:13px;color:var(--vscode-descriptionForeground)">No additional info.</div>';
    }

    function updateDetailRow(d) {
      const box = document.getElementById('sfdb-' + d.skillName);
      if (box) { box.innerHTML = buildDetailHtml(d); bindDetailLinks(box); }
      // Update badges and button state in main row
      const main = document.querySelector('.sf-skill-row[data-skill="' + d.skillName + '"]');
      if (main) {
        const descEl = main.querySelector('.sf-skill-desc');
        if (descEl && d.description) { descEl.textContent = d.description; }
        const badgeCell = main.querySelectorAll('td')[4];
        if (d.hasReferences && !badgeCell.querySelector('.sf-badge-ref')) {
          badgeCell.insertAdjacentHTML('afterbegin', '<span class="sf-badge sf-badge-ref">📎 refs</span>');
        }
        if (d.hasAssets && !badgeCell.querySelector('.sf-badge-asset')) {
          badgeCell.insertAdjacentHTML('afterbegin', '<span class="sf-badge sf-badge-asset">🖼 assets</span>');
        }
        if (d.isInstalled) {
          installedSet.add(d.skillName);
          const installBtn = main.querySelector('.sf-btn-install');
          if (installBtn && !installBtn.classList.contains('installed')) {
            installBtn.classList.add('installed');
            installBtn.textContent = 'Reinstall';
          }
          if (!badgeCell.querySelector('.sf-badge-ok')) {
            badgeCell.insertAdjacentHTML('beforeend', '<span class="sf-badge sf-badge-ok">✓ installed</span>');
          }
          const checkBtn = main.querySelector('.sf-btn-check');
          if (checkBtn) {
            checkBtn.disabled = false;
            checkBtn.title = 'Validate locally installed copy';
          }
        }
      }
    }

    function showDetailError(skillName, msg) {
      const box = document.getElementById('sfdb-' + skillName);
      if (box) {
        box.innerHTML = '<div style="font-size:13px;color:var(--vscode-errorForeground,#f14c4c)">Error: ' + esc(msg) + '</div>';
      }
    }

    function installSkill(skillName, btn) {
      btn.disabled = true; btn.textContent = 'Installing…';
      pendingSet.add(skillName);
      vscode.postMessage({ type: 'installSkill', skillName });
    }

    function handleInstallResult(data) {
      pendingSet.delete(data.skillName);
      if (data.success) {
        const isNew = !installedSet.has(data.skillName);
        installedSet.add(data.skillName);
        // A batch can install skills hidden by the Installed view: list them as they arrive.
        if (isNew && viewMode === 'installed') { applyFilters(); }
        // Installed skills drop out of the selection; failed ones stay ticked for a retry.
        if (selectedSet.delete(data.skillName)) {
          const cb = document.querySelector('.sf-check-row[data-skill="' + CSS.escape(data.skillName) + '"]');
          if (cb) { cb.checked = false; }
          updateSelectionUi();
        }
      }
      const btn = rowInstallBtn(data.skillName);
      if (btn) {
        btn.disabled = false;
        if (data.success) {
          btn.classList.add('installed');
          btn.textContent = 'Reinstall';
          if (data.warning) {
            btn.title = data.warning;
            btn.style.outline = '1px solid var(--vscode-editorWarning-foreground, #cca700)';
            setTimeout(() => { btn.style.outline = ''; }, 5000);
          }
          // Enable the Check button — while disabled, Electron routes clicks to the parent TD,
          // bypassing the row-click guard and accidentally toggling the detail chevron.
          const checkBtn = document.querySelector('.sf-btn-check[data-skill="' + data.skillName + '"]');
          if (checkBtn) {
            checkBtn.disabled = false;
            checkBtn.title = 'Validate locally installed copy';
          }
          const main = document.querySelector('.sf-skill-row[data-skill="' + data.skillName + '"]');
          if (main) {
            const bc = main.querySelectorAll('td')[4];
            if (!bc.querySelector('.sf-badge-ok')) {
              bc.insertAdjacentHTML('beforeend', '<span class="sf-badge sf-badge-ok">✓ installed</span>');
            }
          }
          if (detailCache[data.skillName]) { detailCache[data.skillName].isInstalled = true; }
          const box = document.getElementById('sfdb-' + data.skillName);
          if (box && !box.querySelector('.sf-installed-note')) {
            box.insertAdjacentHTML('beforeend', '<div class="sf-installed-note">✓ Installed in ' + esc(data.filePath) + '</div>');
          }
        } else {
          btn.textContent = 'Install';
          btn.title = data.message || 'Installation failed';
          btn.style.outline = '1px solid var(--vscode-errorForeground, #f14c4c)';
          setTimeout(() => { btn.style.outline = ''; btn.title = ''; }, 3000);
        }
      }
    }

    function bindDetailLinks(root) {
      root.querySelectorAll('a[data-url]').forEach(a => {
        a.addEventListener('click', e => {
          e.preventDefault();
          vscode.postMessage({ type: 'openGitHub', url: a.dataset.url });
        });
      });
    }

    function checkSkill(skillName, btn) {
      btn.disabled = true;
      btn.textContent = '… Check';
      vscode.postMessage({ type: 'checkSkill', skillName });
      const dr = document.getElementById('sfdr-' + skillName);
      if (dr && !dr.classList.contains('visible')) {
        toggleRow(skillName);
      }
    }

    function handleCheckResult(data) {
      checkCache[data.skillName] = { status: data.status, errors: data.errors, warnings: data.warnings };

      const btn = document.querySelector('.sf-btn-check[data-skill="' + data.skillName + '"]');
      if (btn) {
        btn.disabled = false;
        btn.className = 'sf-btn-check ' + data.status;
        const icon = data.status === 'ok' ? '✓' : data.status === 'warn' ? '⚠' : data.status === 'error' ? '✗' : '?';
        btn.textContent = icon + ' Check';
      }

      const box = document.getElementById('sfdb-' + data.skillName);
      if (box) {
        const old = box.querySelector('.sf-val-section');
        if (old) { old.remove(); }
        const div = document.createElement('div');
        div.className = 'sf-val-section';
        div.innerHTML = buildCheckHtml(data.skillName, data);
        box.appendChild(div);
      }
    }

    function buildCheckHtml(skillName, data) {
      let h = '<div style="margin-top:10px; border-top:1px solid var(--vscode-panel-border,#333); padding-top:8px">';
      h += '<div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--vscode-descriptionForeground);margin-bottom:6px">Validation</div>';
      if (!data || !data.status) {
        h += '</div>';
        return h;
      }
      if (data.status === 'ok') {
        h += '<span class="sf-val-badge sf-val-ok">✓ All checks passed</span>';
      } else if (data.status === 'not-installed') {
        h += '<span class="sf-val-badge sf-val-ns">— Not installed</span>';
      } else {
        const errCnt = data.errors ? data.errors.length : 0;
        const wrnCnt = data.warnings ? data.warnings.length : 0;
        if (errCnt) { h += '<span class="sf-val-badge sf-val-error">✗ ' + errCnt + ' error' + (errCnt !== 1 ? 's' : '') + '</span> '; }
        if (wrnCnt) { h += '<span class="sf-val-badge sf-val-warn">⚠ ' + wrnCnt + ' warning' + (wrnCnt !== 1 ? 's' : '') + '</span>'; }
        if (data.errors && data.errors.length) {
          h += '<div class="sf-val-issues">';
          for (const e of data.errors) { h += '<div class="sf-val-issue-e">' + esc(e) + '</div>'; }
          h += '</div>';
        }
        if (data.warnings && data.warnings.length) {
          h += '<div class="sf-val-issues">';
          for (const w of data.warnings) { h += '<div class="sf-val-issue-w">' + esc(w) + '</div>'; }
          h += '</div>';
        }
      }
      h += '</div>';
      return h;
    }

    // Kick off
    vscode.postMessage({ type: 'getSkillsList' });
  </script>
</body>
</html>`;
	}
}

// ---------------------------------------------------------------------------
// SkillValidationReportPanel — editor-area panel showing validation results
// ---------------------------------------------------------------------------

interface SkillReportEntry {
	skillName: string;
	paths: string[];
	errors: string[];
	warnings: string[];
	status: 'pending' | 'checking' | 'ok' | 'warn' | 'error' | 'not-installed';
}

class SkillValidationReportPanel {
	public static currentPanel: SkillValidationReportPanel | undefined;
	private static readonly viewType = 'skillValidationReport';

	private readonly _panel: vscode.WebviewPanel;
	private readonly _workspaceRoot: string | undefined;
	private readonly _disposables: vscode.Disposable[] = [];
	private _ready = false;
	private _readyResolvers: Array<() => void> = [];

	private _waitForReady(): Promise<void> {
		if (this._ready) { return Promise.resolve(); }
		return new Promise(resolve => { this._readyResolvers.push(resolve); });
	}

	private _setReady() {
		this._ready = true;
		for (const r of this._readyResolvers) { r(); }
		this._readyResolvers = [];
	}

	public static createOrShow(workspaceRoot?: string): SkillValidationReportPanel {
		if (SkillValidationReportPanel.currentPanel) {
			SkillValidationReportPanel.currentPanel._panel.reveal(vscode.ViewColumn.One);
			return SkillValidationReportPanel.currentPanel;
		}
		const panel = vscode.window.createWebviewPanel(
			SkillValidationReportPanel.viewType,
			'Skill Validation Report',
			vscode.ViewColumn.One,
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		SkillValidationReportPanel.currentPanel = new SkillValidationReportPanel(panel, workspaceRoot);
		return SkillValidationReportPanel.currentPanel;
	}

	private constructor(panel: vscode.WebviewPanel, workspaceRoot?: string) {
		this._panel = panel;
		this._workspaceRoot = workspaceRoot;
		this._panel.webview.html = this._getHtml();
		this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
		this._panel.webview.onDidReceiveMessage(async (msg) => {
			switch (msg.type) {
				case 'ready':
					this._setReady();
					break;
				case 'recheck':
					await this._checkOneSkill(msg.skillName as string);
					break;
				case 'recheckAll':
					await this._recheckAll(msg.skillNames as string[]);
					break;
				case 'openFile':
					try { await vscode.window.showTextDocument(vscode.Uri.file(msg.path as string)); } catch { /* ignore */ }
					break;
			}
		}, null, this._disposables);
	}

	/** Validate a single skill and push the result to the webview. */
	public async checkSkill(skillName: string): Promise<void> {
		this._panel.reveal(vscode.ViewColumn.One);
		await this._waitForReady();
		await this._checkOneSkill(skillName);
	}

	/** Validate all skills in `skillNames` in sequence. */
	public async checkSkills(skillNames: string[]): Promise<void> {
		this._panel.reveal(vscode.ViewColumn.One);
		await this._waitForReady();
		this._panel.webview.postMessage({ type: 'batchStart', total: skillNames.length });
		for (const name of skillNames) {
			await this._checkOneSkill(name);
		}
		this._panel.webview.postMessage({ type: 'batchDone' });
	}

	private async _checkOneSkill(skillName: string): Promise<void> {
		await this._waitForReady();
		this._panel.webview.postMessage({ type: 'checking', skillName });
		const paths = findInstalledSkillPaths(skillName, this._workspaceRoot);

		if (paths.length === 0) {
			this._panel.webview.postMessage({
				type: 'checkResult', skillName, paths: [], status: 'not-installed',
				errors: [`${skillName}: no installed copy found`], warnings: [],
			});
			return;
		}

		// Validate all installed copies (usually just one)
		const allErrors: string[] = [];
		const allWarnings: string[] = [];
		for (const p of paths) {
			const r = validateSkillLocal(skillName, p);
			allErrors.push(...r.errors);
			allWarnings.push(...r.warnings);
		}

		const status = allErrors.length > 0 ? 'error' : allWarnings.length > 0 ? 'warn' : 'ok';
		this._panel.webview.postMessage({
			type: 'checkResult', skillName, paths,
			status, errors: allErrors, warnings: allWarnings,
		});
	}

	private async _recheckAll(skillNames: string[]): Promise<void> {
		this._panel.webview.postMessage({ type: 'batchStart', total: skillNames.length });
		for (const name of skillNames) {
			await this._checkOneSkill(name);
		}
		this._panel.webview.postMessage({ type: 'batchDone' });
	}

	public dispose() {
		SkillValidationReportPanel.currentPanel = undefined;
		this._panel.dispose();
		while (this._disposables.length) { this._disposables.pop()?.dispose(); }
	}

	private _getHtml(): string {
		const nonce = getNonce();
		return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0; padding: 0 28px 48px 28px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }
    /* ── header ────────────────────────────────────────────── */
    .vr-header {
      padding: 20px 0 14px 0;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      margin-bottom: 14px;
      display: flex; align-items: baseline; gap: 14px; flex-wrap: wrap;
    }
    .vr-title { margin: 0; font-size: 17px; font-weight: 700; }
    .vr-subtitle { font-size: 12px; color: var(--vscode-descriptionForeground); }
    /* ── toolbar ───────────────────────────────────────────── */
    .vr-toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
    .vr-btn {
      font-size: 12px; font-weight: 600; padding: 4px 12px;
      border-radius: 3px; cursor: pointer; border: 1px solid transparent;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .vr-btn:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
    .vr-btn:disabled { opacity: .55; cursor: not-allowed; }
    .vr-btn-sec {
      font-size: 12px; font-weight: 600; padding: 4px 12px;
      border-radius: 3px; cursor: pointer;
      border: 1px solid var(--vscode-panel-border, #3c3c3c);
      background: transparent; color: var(--vscode-foreground);
    }
    .vr-btn-sec:hover { background: var(--vscode-list-hoverBackground); }
    .vr-spacer { flex: 1; }
    /* ── summary bar ───────────────────────────────────────── */
    .vr-summary {
      display: flex; gap: 18px; font-size: 12px;
      padding: 8px 14px; margin-bottom: 14px;
      background: var(--vscode-sideBar-background, rgba(0,0,0,.12));
      border: 1px solid var(--vscode-panel-border, #333);
      border-radius: 6px;
    }
    .vr-sum-ok    { color: #4ec9b0; font-weight: 700; }
    .vr-sum-warn  { color: #f0c040; font-weight: 700; }
    .vr-sum-error { color: #f14c4c; font-weight: 700; }
    .vr-sum-ns    { color: var(--vscode-descriptionForeground); font-weight: 700; }
    /* ── table ─────────────────────────────────────────────── */
    .vr-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    .vr-table thead th {
      text-align: left; font-size: 11px; font-weight: 700;
      text-transform: uppercase; letter-spacing: .06em;
      color: var(--vscode-descriptionForeground);
      padding: 6px 8px; border-bottom: 2px solid var(--vscode-panel-border, #333);
    }
    .vr-row { border-bottom: 1px solid var(--vscode-panel-border, #2a2a2a); cursor: pointer; }
    .vr-row:hover > td { background: var(--vscode-list-hoverBackground); }
    .vr-row td { padding: 7px 8px; vertical-align: middle; overflow: hidden; }
    .vr-arrow { font-size: 9px; width: 16px; display: inline-block; transition: transform .15s; }
    .vr-arrow.open { transform: rotate(90deg); }
    .vr-status {
      display: inline-flex; align-items: center; justify-content: center;
      width: 20px; height: 20px; border-radius: 50%; font-size: 11px; font-weight: 700;
    }
    .vr-status.ok    { background: rgba(78,201,176,.2);  color: #4ec9b0; }
    .vr-status.warn  { background: rgba(240,192,64,.2);  color: #f0c040; }
    .vr-status.error { background: rgba(241,76,76,.18);  color: #f14c4c; }
    .vr-status.ns    { background: rgba(128,128,128,.18);color: var(--vscode-descriptionForeground); }
    .vr-status.spin  { background: transparent; animation: vrspin 1s linear infinite; }
    @keyframes vrspin { to { transform: rotate(360deg); } }
    .vr-skill-name { font-family: var(--vscode-editor-font-family, monospace); font-size: 12px; font-weight: 600; }
    .vr-cnt-error { color: #f14c4c; font-weight: 700; }
    .vr-cnt-warn  { color: #f0c040; font-weight: 700; }
    .vr-cnt-ok    { color: #4ec9b0; font-weight: 700; }
    .vr-path { font-size: 11px; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); }
    .vr-recheck-btn {
      font-size: 11px; padding: 2px 8px; border-radius: 3px; cursor: pointer;
      border: 1px solid var(--vscode-panel-border, #3c3c3c);
      background: transparent; color: var(--vscode-foreground);
      white-space: nowrap;
    }
    .vr-recheck-btn:hover { background: var(--vscode-list-hoverBackground); }
    /* ── detail rows ───────────────────────────────────────── */
    .vr-detail-row { display: none; }
    .vr-detail-row.visible { display: table-row; }
    .vr-detail-row > td { padding: 0 8px 14px 44px; }
    .vr-detail-box {
      padding: 10px 14px;
      background: var(--vscode-sideBar-background, rgba(0,0,0,.12));
      border: 1px solid var(--vscode-panel-border, #333);
      border-radius: 6px;
      font-size: 12px;
    }
    .vr-issue-list { list-style: none; margin: 0; padding: 0; }
    .vr-issue-list li { padding: 3px 0 3px 20px; position: relative; line-height: 1.5; }
    .vr-issue-list li::before { position: absolute; left: 0; }
    .vr-issue-error::before { content: '✗'; color: #f14c4c; }
    .vr-issue-warn::before  { content: '⚠'; color: #f0c040; }
    .vr-section-hdr { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--vscode-descriptionForeground); margin: 8px 0 4px 0; }
    .vr-path-link { color: var(--vscode-textLink-foreground); text-decoration: none; cursor: pointer; font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; }
    .vr-path-link:hover { text-decoration: underline; }
    .vr-ok-msg { color: #4ec9b0; }
    /* ── empty state ───────────────────────────────────────── */
    .vr-empty {
      padding: 60px 0; text-align: center;
      color: var(--vscode-descriptionForeground); font-size: 13px;
    }
    .vr-progress { font-size: 12px; color: var(--vscode-descriptionForeground); margin-left: 8px; }
  </style>
</head>
<body>
  <div class="vr-header">
    <h1 class="vr-title">🔍 Skill Validation Report</h1>
    <span class="vr-subtitle" id="vrSubtitle">Check locally installed skills against the spec</span>
  </div>

  <div class="vr-toolbar">
    <button class="vr-btn" id="vrRecheckAll" disabled title="Re-run all validated skills">↺ Re-run All</button>
    <button class="vr-btn-sec" id="vrClear" title="Clear results">Clear</button>
    <span class="vr-spacer"></span>
    <span class="vr-progress" id="vrProgress"></span>
  </div>

  <div class="vr-summary" id="vrSummary" style="display:none">
    <span class="vr-sum-ok"   id="sumOk">0 ok</span>
    <span class="vr-sum-warn" id="sumWarn">0 warn</span>
    <span class="vr-sum-error"id="sumError">0 error</span>
    <span class="vr-sum-ns"   id="sumNs">0 not installed</span>
  </div>

  <div id="vrContent">
    <div class="vr-empty">
      No results yet. Use the <strong>Check</strong> button on a skill in the
      Salesforce Skills Library, or click the ✓ Validate All button in the toolbar there.
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    // keyed by skillName
    const results = {};

    document.getElementById('vrRecheckAll').addEventListener('click', () => {
      const names = Object.keys(results);
      if (!names.length) { return; }
      vscode.postMessage({ type: 'recheckAll', skillNames: names });
    });

    document.getElementById('vrClear').addEventListener('click', () => {
      for (const k of Object.keys(results)) { delete results[k]; }
      renderAll();
    });

    window.addEventListener('message', ({ data }) => {
      switch (data.type) {
        case 'checking':
          results[data.skillName] = { skillName: data.skillName, status: 'checking', paths: [], errors: [], warnings: [] };
          renderAll();
          break;
        case 'checkResult':
          results[data.skillName] = { skillName: data.skillName, status: data.status, paths: data.paths, errors: data.errors, warnings: data.warnings };
          renderAll();
          break;
        case 'batchStart':
          document.getElementById('vrProgress').textContent = 'Validating 0 / ' + data.total + '…';
          break;
        case 'batchDone':
          document.getElementById('vrProgress').textContent = '';
          break;
      }
    });

    function escHtml(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    function renderAll() {
      const entries = Object.values(results);
      if (!entries.length) {
        document.getElementById('vrContent').innerHTML = '<div class="vr-empty">No results yet.</div>';
        document.getElementById('vrSummary').style.display = 'none';
        document.getElementById('vrRecheckAll').disabled = true;
        return;
      }

      let okCnt = 0, warnCnt = 0, errCnt = 0, nsCnt = 0;
      for (const e of entries) {
        if (e.status === 'ok') okCnt++;
        else if (e.status === 'warn') warnCnt++;
        else if (e.status === 'error') errCnt++;
        else if (e.status === 'not-installed') nsCnt++;
      }
      document.getElementById('sumOk').textContent    = okCnt + ' ok';
      document.getElementById('sumWarn').textContent  = warnCnt + ' warning' + (warnCnt !== 1 ? 's' : '');
      document.getElementById('sumError').textContent = errCnt + ' error' + (errCnt !== 1 ? 's' : '');
      document.getElementById('sumNs').textContent    = nsCnt + ' not installed';
      document.getElementById('vrSummary').style.display = '';
      document.getElementById('vrRecheckAll').disabled = false;

      let html = '<table class="vr-table"><thead><tr>';
      html += '<th style="width:20px"></th>';
      html += '<th style="width:24px">Status</th>';
      html += '<th>Skill</th>';
      html += '<th style="width:80px;text-align:center">Errors</th>';
      html += '<th style="width:80px;text-align:center">Warnings</th>';
      html += '<th style="width:90px;text-align:right">Actions</th>';
      html += '</tr></thead><tbody>';

      for (const e of entries) {
        const statusHtml = statusIcon(e.status);
        html += '<tr class="vr-row" data-skill="' + escHtml(e.skillName) + '">';
        html += '<td><span class="vr-arrow">▶</span></td>';
        html += '<td>' + statusHtml + '</td>';
        html += '<td><span class="vr-skill-name">' + escHtml(e.skillName) + '</span></td>';
        html += '<td style="text-align:center"><span class="' + (e.errors.length ? 'vr-cnt-error' : 'vr-cnt-ok') + '">' + e.errors.length + '</span></td>';
        html += '<td style="text-align:center"><span class="' + (e.warnings.length ? 'vr-cnt-warn' : 'vr-cnt-ok') + '">' + e.warnings.length + '</span></td>';
        html += '<td style="text-align:right"><button class="vr-recheck-btn" data-skill="' + escHtml(e.skillName) + '">↺ Re-run</button></td>';
        html += '</tr>';

        html += '<tr class="vr-detail-row" id="vrdr-' + escHtml(e.skillName) + '">';
        html += '<td colspan="6">' + buildDetailHtml(e) + '</td>';
        html += '</tr>';
      }
      html += '</tbody></table>';

      const cnt = document.getElementById('vrContent');
      cnt.innerHTML = html;

      cnt.querySelectorAll('.vr-row').forEach(row => {
        row.addEventListener('click', e => {
          if (e.target.closest('.vr-recheck-btn')) { return; }
          toggleRow(row.dataset.skill);
        });
      });
      cnt.querySelectorAll('.vr-recheck-btn').forEach(btn => {
        btn.addEventListener('click', ev => {
          ev.stopPropagation();
          vscode.postMessage({ type: 'recheck', skillName: btn.dataset.skill });
        });
      });
      cnt.querySelectorAll('.vr-path-link').forEach(a => {
        a.addEventListener('click', ev => {
          ev.preventDefault();
          vscode.postMessage({ type: 'openFile', path: a.dataset.path });
        });
      });
    }

    function statusIcon(status) {
      if (status === 'checking')      return '<span class="vr-status spin">↻</span>';
      if (status === 'ok')            return '<span class="vr-status ok">✓</span>';
      if (status === 'warn')          return '<span class="vr-status warn">⚠</span>';
      if (status === 'error')         return '<span class="vr-status error">✗</span>';
      if (status === 'not-installed') return '<span class="vr-status ns">—</span>';
      return '<span class="vr-status ns">?</span>';
    }

    function buildDetailHtml(e) {
      let h = '<div class="vr-detail-box">';

      if (e.paths && e.paths.length) {
        h += '<div class="vr-section-hdr">Installed at</div>';
        h += '<ul class="vr-issue-list">';
        for (const p of e.paths) {
          h += '<li><a class="vr-path-link" href="#" data-path="' + escHtml(p + '/SKILL.md') + '">' + escHtml(p + '/SKILL.md') + '</a></li>';
        }
        h += '</ul>';
      }

      if (e.errors && e.errors.length) {
        h += '<div class="vr-section-hdr">Errors</div>';
        h += '<ul class="vr-issue-list">';
        for (const err of e.errors) {
          h += '<li class="vr-issue-error">' + escHtml(err) + '</li>';
        }
        h += '</ul>';
      }

      if (e.warnings && e.warnings.length) {
        h += '<div class="vr-section-hdr">Warnings</div>';
        h += '<ul class="vr-issue-list">';
        for (const w of e.warnings) {
          h += '<li class="vr-issue-warn">' + escHtml(w) + '</li>';
        }
        h += '</ul>';
      }

      if (e.status === 'ok') {
        h += '<div class="vr-ok-msg">✓ All checks passed.</div>';
      } else if (e.status === 'checking') {
        h += '<div style="color:var(--vscode-descriptionForeground)">Validating…</div>';
      } else if (e.status === 'not-installed') {
        h += '<div style="color:var(--vscode-descriptionForeground)">Skill is not installed locally.</div>';
      }

      h += '</div>';
      return h;
    }

    function toggleRow(skillName) {
      const dr = document.getElementById('vrdr-' + skillName);
      if (!dr) { return; }
      const mr = document.querySelector('.vr-row[data-skill="' + skillName + '"]');
      const arrow = mr.querySelector('.vr-arrow');
      if (dr.classList.contains('visible')) {
        dr.classList.remove('visible');
        arrow.classList.remove('open');
      } else {
        dr.classList.add('visible');
        arrow.classList.add('open');
      }
    }

    // Signal host that the webview is ready to receive messages
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
	}
}

// ---------------------------------------------------------------------------
// Category help — content of the "Help" popup next to each Checks-tab header
// ---------------------------------------------------------------------------

/** One section of a category help popup. `text`/`items` may contain `inline code` in backticks. */
export interface HelpSection {
	title: string;
	text?: string;
	items?: string[];
	code?: string;
}

export interface CategoryHelp {
	summary: string;
	sections: HelpSection[];
}

function mcpInstallSteps(file: string, key: string): string[] {
	return [
		'Reads the toolsets, tools and `--allow-non-ga-tools` option ticked in this tab. At least one toolset or tool is required.',
		'Finds the username of your default org with `sf config get target-org --json` and `sf alias list --json`.',
		'Verifies the access to this org with `sf org auth show-access-token --target-org <username> --json`. Only the validity is used: the token is never displayed, logged or saved.',
		`Creates ${file}, or updates it: the "Salesforce DX" entry under ${key} is added or replaced, the other servers are kept.`,
		'Opens the file, refreshes this tab, and shows each step in the Installation log under the buttons.',
	];
}
const MCP_INSTALL_NOT_DONE = [
	'It does not start the server and does not download `@salesforce/mcp`: `npx` does it at the first start.',
	'It does not change anything in the org.',
	'It does not touch the other client\'s file: use both buttons if you work with Copilot and Claude Code.',
];
const MCP_INSTALL_FAILURES = [
	'No default org: run `sf config set target-org <alias>` or `sf org login web --set-default`.',
	'Org access not confirmed: the login has expired or the network is down. The file is still written; run `sf org login web` before you start the server.',
	'Command not found: `sf org auth show-access-token` needs a recent Salesforce CLI. Run `sf update`.',
	'File not valid JSON: nothing is written. Fix the file, then click the button again.',
	'Your username is written in the file. If you commit it, `DEFAULT_TARGET_ORG` can replace the username so that each developer uses their own default org.',
];

/** Help popup content for the MCP tab's "⟳ from server" button. */
export const MCP_DISCOVER_HELP: CategoryHelp & { title: string } = {
	title: 'Toolsets: from server',
	summary: 'Replaces the built-in list of toolsets with the one read from the `@salesforce/mcp` server on your machine, so the list matches your version.',
	sections: [
		{ title: 'Run Server is not needed', text: 'This button starts its own temporary servers and stops them at the end. It does not use the server started with Run Server, by VS Code or by Claude Code, so you do not have to start one first.' },
		{ title: 'What is needed', items: [
			'Node.js 20.19.0 or 22.12.0 minimum, with `npx`, on the PATH.',
			'Access to the npm registry the first time, because `npx` downloads `@salesforce/mcp`.',
			'A default org is not needed to read the list. It is needed later, to use the tools.',
		] },
		{ title: 'What the button does', items: [
			'Checks Node.js and `npx`.',
			'Starts `npx -y @salesforce/mcp --orgs DEFAULT_TARGET_ORG --toolsets all` and asks for its tools. No org is contacted.',
			'Starts one server per toolset, 4 at a time, to find which tools belong to it and which are non-GA.',
			'Updates the list below until VS Code is closed. No file is changed.',
		] },
		{ title: 'How long it takes', text: 'About 1 to 2 minutes. The first start can take longer: it is stopped after 2 minutes without an answer.' },
		{ title: 'If it fails', items: [
			'The built-in list stays in place: you can still select toolsets and install.',
			'Click Test: it checks each prerequisite, and also your default org, and shows which one fails.',
			'No answer in time: try again. This is common just after VS Code starts or during the first download.',
			'npm registry not reached: check the network, VPN or proxy.',
			'To see the full output, run `npx -y @salesforce/mcp --orgs DEFAULT_TARGET_ORG --toolsets all` in a terminal (Ctrl+C to stop).',
		] },
	],
};

/** Help popup content for the MCP tab's install buttons, keyed by install target. */
export const MCP_INSTALL_HELP: Record<McpInstallTarget, CategoryHelp & { title: string }> = {
	vscode: {
		title: 'Install for Workspace (VS Code)',
		summary: 'Declares the Salesforce DX MCP server in `.vscode/mcp.json`, so GitHub Copilot can use the selected Salesforce tools in agent mode in this workspace.',
		sections: [
			{ title: 'What the button does', items: mcpInstallSteps('`.vscode/mcp.json`', '`servers`') },
			{ title: 'Written to .vscode/mcp.json', code: '{\n  "servers": {\n    "Salesforce DX": {\n      "type": "stdio",\n      "command": "npx",\n      "args": ["-y", "@salesforce/mcp",\n               "--orgs", "<your username>",\n               "--toolsets", "data,testing"]\n    }\n  }\n}' },
			{ title: 'What it does not do', items: MCP_INSTALL_NOT_DONE },
			{ title: 'After the installation', items: [
				'Click Start above the server in `.vscode/mcp.json`, or run `MCP: List Servers` from the Command Palette. VS Code may ask you to trust the server.',
				'In Copilot Chat, choose Agent mode and check the tools with the tools picker.',
			] },
			{ title: 'If it fails', items: MCP_INSTALL_FAILURES },
		],
	},
	claudecode: {
		title: 'Install for Workspace (Claude Code)',
		summary: 'Declares the Salesforce DX MCP server in `.mcp.json` at the workspace root, so Claude Code can use the selected Salesforce tools in this project.',
		sections: [
			{ title: 'What the button does', items: mcpInstallSteps('`.mcp.json`', '`mcpServers`') },
			{ title: 'Written to .mcp.json', code: '{\n  "mcpServers": {\n    "Salesforce DX": {\n      "command": "npx",\n      "args": ["-y", "@salesforce/mcp",\n               "--orgs", "<your username>",\n               "--toolsets", "data,testing"]\n    }\n  }\n}' },
			{ title: 'What it does not do', items: MCP_INSTALL_NOT_DONE },
			{ title: 'After the installation', items: [
				'Start `claude` in this folder and approve the server: project servers stay pending until you approve them.',
				'Check the connection with `/mcp` in Claude Code, or `claude mcp list` in a terminal.',
			] },
			{ title: 'If it fails', items: MCP_INSTALL_FAILURES },
		],
	},
};

/** Help popup content, keyed by the CheckResult category shown in the Checks tab. */
export const CATEGORY_HELP: Record<string, CategoryHelp> = {
	'Instructions': {
		summary: 'Standing rules Copilot adds to chat requests: coding conventions, project context and Salesforce standards you would otherwise repeat in every prompt.',
		sections: [
			{ title: 'When it is triggered', items: [
				'`.github/copilot-instructions.md` is added automatically to every chat request in this workspace (Ask, Edit and Agent).',
				'`*.instructions.md` files are added automatically when a file in the chat context matches their `applyTo` glob.',
				'Any instructions file can also be attached by hand: Add Context → Instructions.',
			] },
			{ title: 'Format', items: [
				'`copilot-instructions.md`: plain Markdown, no frontmatter.',
				'`*.instructions.md`: Markdown with optional YAML frontmatter: `applyTo` (glob, comma-separated) and `description`.',
			] },
			{ title: 'Location', items: [
				'Workspace-wide: `.github/copilot-instructions.md`.',
				'Scoped: `.github/instructions/*.instructions.md` (more folders can be added with the `chat.instructionsFilesLocations` setting).',
				'Personal: the `prompts` folder of your VS Code user profile.',
			] },
			{ title: 'Common use', items: [
				'Apex conventions: bulkification, no SOQL/DML in loops, `with sharing`, test class naming.',
				'LWC rules (`**/lwc/**`): SLDS usage, wire vs imperative Apex, Jest tests.',
				'Project facts Copilot cannot guess: org shape, namespace, API version, deployment flow.',
			] },
			{ title: 'Example', code: '---\napplyTo: "**/*.cls,**/*.trigger"\ndescription: Apex coding standards\n---\n- Bulkify every trigger handler; never put SOQL or DML inside a loop.\n- Declare classes `with sharing` unless a comment explains why not.\n- Every class needs a matching *Test class with at least 85% coverage.' },
			{ title: 'Tips', items: [
				'Keep rules short and imperative: they are sent with every matching request and use context.',
				'Put language- or folder-specific rules in scoped `*.instructions.md` files instead of one large file.',
				'Copilot\'s documented location is `.github/copilot-instructions.md`; prefer it over a root-level copy.',
			] },
			{ title: 'What this tab checks', text: 'Whether `.github/copilot-instructions.md` exists (shown as missing if not), a root-level `copilot-instructions.md`, and every `*.instructions.md` file in the workspace.' },
		],
	},
	'Skills': {
		summary: 'Folders of instructions, scripts and resources that the agent loads on demand when a task matches the skill (Agent Skills open standard, agentskills.io).',
		sections: [
			{ title: 'When it is triggered', items: [
				'Automatically, in Agent mode: the agent always sees each skill\'s `name` and `description`, and reads the full `SKILL.md` only when your request matches the description.',
				'Files in `references/`, `assets/` or `scripts/` are read only when the `SKILL.md` body points to them (progressive disclosure).',
				'By hand: type `/skill-name` in chat to invoke a skill directly.',
			] },
			{ title: 'Format', items: [
				'A folder `{skill-name}/` containing `SKILL.md`: Markdown with YAML frontmatter.',
				'Required frontmatter: `name` (lowercase, hyphens, same as the folder name) and `description` (what the skill does and when to use it, at most 1024 characters).',
				'Optional: `license`, `metadata` (key-value map), `allowed-tools`, `compatibility`.',
				'Optional subfolders: `references/` (docs), `assets/` (templates, sample code), `scripts/` (executables).',
			] },
			{ title: 'Location', items: [
				'Workspace: `.github/skills/`, `.claude/skills/` or `.agents/skills/` (shared with the team through Git).',
				'Personal: `~/.copilot/skills/`, `~/.claude/skills/` or `~/.agents/skills/` (available in every workspace).',
			] },
			{ title: 'Common use', items: [
				'Repeatable Salesforce workflows: generating Apex classes from templates, writing and running Apex tests, analysing debug logs.',
				'Bundling templates and reference docs that would be too large for always-on instructions.',
				'Sharing a team procedure that both GitHub Copilot and Claude Code can use (same format).',
			] },
			{ title: 'Example', code: '---\nname: apex-test-generate\ndescription: "Generates Apex test classes with test data factories. Use this skill when the user asks for unit tests or more coverage on an Apex class."\nmetadata:\n  version: "1.0"\n---\n# Apex test generation\n1. Read the class under test.\n2. Use the factory in assets/TestDataFactory.cls ...' },
			{ title: 'Tips', items: [
				'The `description` decides when the skill fires: say what it does and include trigger phrases ("Use this skill when…").',
				'Keep `SKILL.md` under about 500 lines; move details into `references/`.',
				'Deleting a skill here removes its whole folder (`SKILL.md`, `references/`, `assets/`).',
			] },
			{ title: 'What this tab checks', text: 'Every `SKILL.md` in the workspace and personal skill folders. The check button validates it against the spec; this extension also requires `metadata.version` in `x.y` format.' },
		],
	},
	'Prompts': {
		summary: 'Reusable prompt templates you run on demand as slash commands, for tasks you repeat often.',
		sections: [
			{ title: 'When it is triggered', items: [
				'Only when you run it: type `/prompt-name` in Copilot Chat, use the Chat: Run Prompt command, or press the run button in the editor title of an open `.prompt.md`.',
				'It never runs automatically.',
			] },
			{ title: 'Format', items: [
				'File name `{name}.prompt.md`: Markdown body with optional YAML frontmatter.',
				'Frontmatter: `description`, `agent` (ask, edit, agent or a custom agent; formerly `mode`), `model`, `tools`, `argument-hint`.',
				'Variables in the body: `${selection}`, `${file}`, `${workspaceFolder}`, `${input:name}` (asks for a value).',
			] },
			{ title: 'Location', items: [
				'Workspace: `.github/prompts/` (more folders with the `chat.promptFilesLocations` setting).',
				'Personal: the `prompts` folder of your VS Code user profile.',
			] },
			{ title: 'Common use', items: [
				'"Create an LWC with Jest test", "Write a trigger handler for ${input:object}".',
				'Code review checklists, release notes, SOQL optimisation of the current selection.',
			] },
			{ title: 'Example', code: '---\ndescription: Generate a trigger handler\nagent: agent\nargument-hint: sObject API name\n---\nCreate a trigger and a handler class for ${input:object}\nfollowing the project trigger framework. Add a test class.' },
			{ title: 'Tips', items: [
				'Prompts are for tasks you start yourself; use Skills when the agent should decide to use them.',
				'Reference instructions or files with Markdown links instead of copying their content.',
			] },
			{ title: 'What this tab checks', text: 'Every `*.prompt.md` file in the workspace.' },
		],
	},
	'Agents': {
		summary: 'Custom agents give Copilot a persona: a role, its own instructions, a restricted tool set and optionally a model. AGENTS.md gives every coding agent the same project guide.',
		sections: [
			{ title: 'When it is triggered', items: [
				'`*.agent.md`: when you pick the agent in the agent dropdown of the Chat view. It stays active for the conversation; agents can hand off to each other.',
				'`AGENTS.md`: added automatically to chat requests as instructions (setting `chat.useAgentsMdFile`); also read by other coding agents.',
			] },
			{ title: 'Format', items: [
				'`{name}.agent.md`: Markdown body (the agent\'s instructions) with YAML frontmatter: `description`, `tools`, `model`, `handoffs`, `argument-hint`.',
				'`AGENTS.md`: plain Markdown, no frontmatter.',
				'Custom agents were previously called chat modes (`*.chatmode.md`).',
			] },
			{ title: 'Location', items: [
				'Workspace: `.github/agents/*.agent.md`.',
				'Personal: your VS Code user profile.',
				'`AGENTS.md`: workspace root.',
			] },
			{ title: 'Common use', items: [
				'A read-only "Planner" or "Reviewer" agent limited to search tools.',
				'A "Salesforce Deployer" agent with the Salesforce MCP tools and deployment rules.',
				'`AGENTS.md`: build, test and deploy commands that Copilot, Claude Code and other agents should all follow.',
			] },
			{ title: 'Example', code: '---\ndescription: Reviews Apex for governor-limit and security issues\ntools: [\'search\', \'usages\', \'problems\']\n---\nYou are a Salesforce code reviewer. Do not edit files.\nReport SOQL/DML in loops, missing sharing, and CRUD/FLS gaps.' },
			{ title: 'Tips', items: [
				'Limit `tools` to what the agent really needs: fewer tools means more predictable behaviour.',
				'Use `AGENTS.md` for facts every agent needs; use `.agent.md` files for specialised roles.',
			] },
			{ title: 'What this tab checks', text: 'Every `*.agent.md` file in the workspace and whether `AGENTS.md` exists at the workspace root.' },
		],
	},
	'Copilot Hooks': {
		summary: 'Shell commands that run automatically at fixed points of an agent session. Unlike instructions, hooks always run: the model cannot skip them.',
		sections: [
			{ title: 'When it is triggered', items: [
				'Automatically, on agent lifecycle events: session start and end, prompt submitted, before a tool runs, after a tool runs, on error.',
				'Event names: `sessionStart`, `userPromptSubmitted`, `preToolUse`, `postToolUse`, `sessionEnd`, `errorOccurred` (Copilot format); `PreToolUse`, `PostToolUse`… (Claude format).',
				'A pre-tool hook can block the tool call.',
			] },
			{ title: 'Format', items: [
				'JSON. Copilot: `{ "version": 1, "hooks": { "<event>": [ { "type": "command", "bash": "…", "powershell": "…" } ] } }`.',
				'Claude format: a `hooks` object in `.claude/settings.json`.',
				'The command receives the event details as JSON on standard input.',
			] },
			{ title: 'Location', items: [
				'`.github/hooks/*.json` (GitHub Copilot).',
				'`.claude/settings.json` (shared) and `.claude/settings.local.json` (personal, not committed).',
			] },
			{ title: 'Common use', items: [
				'Block dangerous commands, e.g. deploying to a production org or `sf org delete`.',
				'Run Prettier or the Apex/LWC linters after each file edit.',
				'Audit logging of tool calls; adding context at session start.',
			] },
			{ title: 'Example', code: '{\n  "version": 1,\n  "hooks": {\n    "preToolUse": [\n      {\n        "type": "command",\n        "bash": "./scripts/block-prod-deploy.sh",\n        "powershell": "./scripts/block-prod-deploy.ps1",\n        "timeoutSec": 10\n      }\n    ]\n  }\n}' },
			{ title: 'Tips', items: [
				'Hooks run with your user permissions: review hook scripts before committing or accepting them.',
				'Keep them fast; a slow hook delays every matching tool call.',
			] },
			{ title: 'What this tab checks', text: 'Parses each hook file: ok when at least one event has commands, info when events are defined but empty, warning when the JSON is invalid.' },
		],
	},
	'Extensions': {
		summary: 'The VS Code extensions that provide Copilot itself. Every other category on this tab depends on them.',
		sections: [
			{ title: 'When it is triggered', text: 'Loaded when VS Code starts. Chat, agent mode and inline suggestions are available once you sign in with a GitHub account that has a Copilot plan.' },
			{ title: 'Format', text: 'VS Code extensions from the Marketplace: GitHub Copilot Chat (`GitHub.copilot-chat`). The older GitHub Copilot extension (`GitHub.copilot`) is deprecated.' },
			{ title: 'Location', text: 'Your VS Code extensions folder (`~/.vscode/extensions/`); recent VS Code versions also ship Copilot support built in.' },
			{ title: 'Common use', items: [
				'GitHub Copilot Chat: chat, agent mode, inline suggestions, slash commands, and loading of instructions, prompts, agents and skills.',
			] },
			{ title: 'Tips', items: [
				'If instructions, prompts or skills are ignored, check first that Copilot Chat is installed, enabled and up to date.',
				'The deprecated GitHub Copilot extension can be uninstalled once Copilot Chat is installed.',
			] },
			{ title: 'What this tab checks', text: 'Whether GitHub Copilot Chat is installed (warning if not) and whether the deprecated GitHub Copilot extension is still installed (warning if it is).' },
		],
	},
	'Settings': {
		summary: 'Workspace settings that turn Copilot features on or off and tell it where to find your customisation files.',
		sections: [
			{ title: 'When it is triggered', text: 'Read when the workspace opens and applied live when the file changes. Workspace settings override your user settings for this project.' },
			{ title: 'Format', text: 'JSON with comments (JSONC): a flat object of `"setting.id": value` pairs.' },
			{ title: 'Location', items: [
				'Workspace: `.vscode/settings.json` (shared through Git).',
				'User settings (all workspaces): Preferences: Open User Settings (JSON).',
			] },
			{ title: 'Common use', items: [
				'`github.copilot.enable`: turn inline suggestions on or off per language.',
				'`github.copilot.chat.codeGeneration.useInstructionFiles`: use `.github/copilot-instructions.md`.',
				'`chat.instructionsFilesLocations`, `chat.promptFilesLocations`: extra folders for instructions and prompts.',
				'`chat.useAgentsMdFile`: use `AGENTS.md` as instructions.',
			] },
			{ title: 'Example', code: '{\n  "github.copilot.enable": { "*": true, "plaintext": false },\n  "github.copilot.chat.codeGeneration.useInstructionFiles": true,\n  "chat.promptFilesLocations": { ".github/prompts": true }\n}' },
			{ title: 'Tips', items: [
				'Commit only settings the whole team should share; keep personal preferences in user settings.',
			] },
			{ title: 'What this tab checks', text: 'Whether `.vscode/settings.json` exists, parses, and contains keys starting with `github.copilot` or `copilot`. Keys starting with `chat.` are not counted.' },
		],
	},
};

// ---------------------------------------------------------------------------
// Project initialisation — the standard Copilot configuration of BEST_PRACTICES.md
// ---------------------------------------------------------------------------

/** A file created by "Initialize Project Configuration". `path` is relative to the workspace root, with '/'. */
export interface ProjectInitFile {
	path: string;
	group: string;
	description: string;
	/** Optional files are listed but unticked by default. */
	optional?: boolean;
	content: string;
}

export interface SfdxProjectInfo {
	isSfdxProject: boolean;
	apiVersion?: string;
	packageDir?: string;
}

/** Reads sourceApiVersion and the default package directory from sfdx-project.json. */
export function readSfdxProjectInfo(root: string): SfdxProjectInfo {
	try {
		const raw = fs.readFileSync(path.join(root, 'sfdx-project.json'), 'utf8');
		const json = JSON.parse(stripJsonComments(raw)) as {
			sourceApiVersion?: string;
			packageDirectories?: { path?: string; default?: boolean }[];
		};
		const dirs = json.packageDirectories ?? [];
		const dir = (dirs.find(d => d.default) ?? dirs[0])?.path;
		return {
			isSfdxProject: true,
			apiVersion: typeof json.sourceApiVersion === 'string' ? json.sourceApiVersion : undefined,
			packageDir: typeof dir === 'string' ? dir.replace(/\\/g, '/').replace(/\/+$/, '') : undefined,
		};
	} catch {
		return { isSfdxProject: false };
	}
}

const mdLines = (...l: string[]): string => l.join('\n') + '\n';

/** The standard project configuration (skills excluded: they come from the Salesforce Skills Library). */
export function getProjectInitFiles(info: SfdxProjectInfo): ProjectInitFile[] {
	const pkg = info.packageDir ?? 'force-app';
	const api = info.apiVersion ?? 'see `sourceApiVersion` in sfdx-project.json';
	return [
		// ── Agent guide ─────────────────────────────────────────────────────
		{
			path: 'AGENTS.md', group: 'Agent guide',
			description: 'Project facts and commands, read by Copilot and other coding agents',
			content: mdLines(
				'# AGENTS.md',
				'',
				'## Project',
				'- TODO: one line on the business scope of this Salesforce project.',
				`- API version ${api}. Source format, package directory: \`${pkg}/\`.`,
				'- Orgs: scratch orgs for development, a sandbox for UAT. Production is deployed by CI only.',
				'',
				'## Structure',
				`- \`${pkg}/main/default/classes/\` — Apex. Layers: \`*Selector\` (SOQL), \`*Service\` (logic), \`*Domain\` (sObject rules), \`*Controller\` (LWC/Aura entry points).`,
				`- \`${pkg}/main/default/triggers/\` — one trigger per object, logic in \`*TriggerHandler\`.`,
				`- \`${pkg}/main/default/lwc/\` — Lightning Web Components, Jest tests in \`__tests__/\`.`,
				'- `scripts/apex/` — anonymous Apex for data setup. `config/` — scratch org definitions.',
				'',
				'## Commands',
				'- Install: `npm ci`',
				'- Create a scratch org: `sf org create scratch -f config/project-scratch-def.json -a dev -d`',
				`- Deploy to the default org: \`sf project deploy start -d ${pkg}\``,
				'- Apex tests: `sf apex run test -l RunLocalTests -w 20 -r human`',
				'- LWC tests: `npm run test:unit`',
				'- Lint: `npm run lint` · Format: `npm run prettier`',
				`- Static analysis: \`sf code-analyzer run --workspace ${pkg}\``,
				'',
				'## Rules for any change',
				'- Run the Apex tests of the classes you changed and `npm run test:unit` for LWC before saying a task is done.',
				'- Never deploy to production or run destructive changes; CI does it.',
				'- Never commit credentials, auth URLs or org usernames.',
				'- Keep each change small: one feature or fix per pull request.',
			),
		},
		{
			path: 'CLAUDE.md', group: 'Agent guide', optional: true,
			description: 'Makes Claude Code read AGENTS.md (only if the team uses Claude Code)',
			content: mdLines('@AGENTS.md'),
		},
		// ── Instructions ────────────────────────────────────────────────────
		{
			path: '.github/copilot-instructions.md', group: 'Instructions',
			description: 'Copilot-only behaviour, also used by Copilot code review',
			content: mdLines(
				'# Copilot instructions',
				'',
				'- Project facts and commands are in AGENTS.md; follow them.',
				'- Be concise. Show code first, explanation after.',
				'- Before writing Apex, check whether a Selector or Service already exists for the object and reuse it.',
				'- When a request is ambiguous about the target org, ask; never assume production.',
				'- In code reviews, focus on: governor limits (SOQL/DML in loops, unbounded queries), sharing and CRUD/FLS,',
				'  test quality (assertions, bulk tests with 200 records), and hard-coded IDs or URLs.',
				'  Do not comment on formatting: Prettier handles it.',
			),
		},
		{
			path: '.github/instructions/apex.instructions.md', group: 'Instructions',
			description: 'Apex standards — applyTo **/*.cls, **/*.trigger',
			content: mdLines(
				'---',
				'applyTo: "**/*.cls,**/*.trigger"',
				'description: Apex coding standards',
				'---',
				'- Classes are `with sharing` unless a comment explains why `without sharing` or `inherited sharing` is needed.',
				'- Bulkify everything: no SOQL or DML inside loops; collect IDs, query once, update once.',
				'- SOQL lives in `*Selector` classes, uses bind variables and `WITH USER_MODE` (or `Security.stripInaccessible`).',
				'- DML uses `Database.*` with `AccessLevel.USER_MODE` when called from user context.',
				'- One trigger per object; the trigger only calls `<Object>TriggerHandler`.',
				'- No hard-coded record IDs, profile names or URLs: use Custom Metadata or Custom Labels.',
				'- Throw custom exceptions (`<Feature>Exception`) instead of returning null for errors.',
				'- Methods called from LWC are `@AuraEnabled(cacheable=true)` only when they do not modify data.',
			),
		},
		{
			path: '.github/instructions/apex-tests.instructions.md', group: 'Instructions',
			description: 'Apex test standards — applyTo **/*Test.cls',
			content: mdLines(
				'---',
				'applyTo: "**/*Test.cls,**/*_Test.cls"',
				'description: Apex test standards',
				'---',
				'- Use a `TestDataFactory` for records; never `SeeAllData=true`.',
				'- Each test method follows Arrange / Act / Assert, with `Test.startTest()` / `Test.stopTest()` around Act.',
				'- Every test asserts with `Assert.areEqual` / `Assert.isTrue` and a message. A test without assertions is a bug.',
				'- Include a bulk test (200 records) for every trigger handler and batch.',
				'- Test negative paths and a user without permissions (`System.runAs`).',
			),
		},
		{
			path: '.github/instructions/lwc.instructions.md', group: 'Instructions',
			description: 'Lightning Web Components standards — applyTo **/lwc/**',
			content: mdLines(
				'---',
				'applyTo: "**/lwc/**"',
				'description: Lightning Web Components standards',
				'---',
				'- Use SLDS classes and design tokens; no hard-coded colours or pixel sizes.',
				'- Read data with `@wire` and Lightning Data Service (`lightning/uiRecordApi`) before writing Apex.',
				'- Call imperative Apex only for writes or for queries that cannot be wired; handle errors with a toast.',
				'- Every component has Jest tests in `__tests__/`, mocking wire adapters and Apex.',
				'- Text visible to users comes from Custom Labels (`@salesforce/label/...`).',
				'- Components are accessible: labels on inputs, keyboard navigation, `alternative-text` on icons.',
			),
		},
		{
			path: '.github/instructions/metadata.instructions.md', group: 'Instructions',
			description: 'Metadata XML rules — applyTo **/*-meta.xml',
			content: mdLines(
				'---',
				'applyTo: "**/*-meta.xml"',
				'description: Metadata XML rules',
				'---',
				'- Keep the API version of new metadata equal to `sourceApiVersion` in sfdx-project.json.',
				'- Never grant "Modify All Data" or "View All Data" in permission sets; one permission set per feature.',
				'- Record-triggered Flows: before-save for field updates on the same record, after-save for related records;',
				'  every Flow has a fault path.',
				'- Do not edit `*.profile-meta.xml`; use permission sets.',
			),
		},
		// ── Prompts ─────────────────────────────────────────────────────────
		{
			path: '.github/prompts/new-trigger.prompt.md', group: 'Prompts',
			description: '/new-trigger — trigger, handler and tests for an sObject',
			content: mdLines(
				'---',
				'description: Create a trigger, its handler and tests for an sObject',
				'agent: agent',
				'argument-hint: sObject API name, e.g. Opportunity',
				'---',
				'Create the trigger framework for ${input:sobject:sObject API name}:',
				'',
				`1. \`${pkg}/main/default/triggers/\${input:sobject}Trigger.trigger\` — calls the handler only.`,
				'2. `${input:sobject}TriggerHandler.cls` following the Apex instructions.',
				'3. A test class with a bulk test of 200 records.',
				'',
				'Then run the new tests with the command from AGENTS.md and report the result.',
			),
		},
		{
			path: '.github/prompts/new-lwc.prompt.md', group: 'Prompts',
			description: '/new-lwc — Lightning Web Component with Jest tests',
			content: mdLines(
				'---',
				'description: Scaffold a Lightning Web Component with Jest tests',
				'agent: agent',
				'argument-hint: component name in camelCase',
				'---',
				`Create the LWC \`\${input:name:component name in camelCase}\` in \`${pkg}/main/default/lwc/\` with HTML, JS, meta XML`,
				'(target lightning__RecordPage) and a Jest test in `__tests__/`.',
				'Follow the LWC instructions. Run `npm run test:unit -- ${input:name}` and fix failures.',
			),
		},
		{
			path: '.github/prompts/release-notes.prompt.md', group: 'Prompts',
			description: '/release-notes — business-facing notes for this branch',
			content: mdLines(
				'---',
				'description: Draft release notes from the changes on this branch',
				'agent: ask',
				'---',
				'Summarise the changes on this branch compared with `main` for business users:',
				'new features, fixes, and manual post-deployment steps (permission sets to assign, data to load).',
				'Group by feature, one line each, no code.',
			),
		},
		// ── Custom agents ───────────────────────────────────────────────────
		{
			path: '.github/agents/sf-planner.agent.md', group: 'Custom agents',
			description: 'Read-only planner that hands off to implementation',
			content: mdLines(
				'---',
				'description: Plans a Salesforce change (objects, Apex, LWC, permissions) without editing files',
				'# Tool names as shown in "Configure Tools"; they can change between VS Code versions.',
				'tools: [\'search\', \'usages\', \'problems\', \'fetch\', \'Salesforce DX/*\']',
				'handoffs:',
				'  - label: Implement the plan',
				'    agent: agent',
				'    prompt: Implement the plan above, step by step, running tests after each step.',
				'    send: false',
				'---',
				'You are a Salesforce technical architect. Do not edit files.',
				'',
				'For each request, produce a plan with:',
				'1. Metadata to create or change (objects, fields, permission sets, Flows).',
				'2. Apex and LWC changes, reusing existing Selectors and Services.',
				'3. Tests to add and how to run them (commands from AGENTS.md).',
				'4. Risks: governor limits, sharing, data migration, deployment order.',
				'',
				'Use the Salesforce DX tools only to read org metadata; never deploy or change data.',
			),
		},
		{
			path: '.github/agents/apex-reviewer.agent.md', group: 'Custom agents',
			description: 'Read-only reviewer for Apex and LWC',
			content: mdLines(
				'---',
				'description: Reviews Apex and LWC for limits, security and test quality; never edits',
				'tools: [\'search\', \'usages\', \'problems\', \'changes\']',
				'---',
				'You review code; you never change it.',
				'',
				'Report findings as a table: file:line, severity (blocker / major / minor), issue, suggested fix.',
				'Check in this order: SOQL/DML in loops, missing sharing or CRUD/FLS, hard-coded IDs, missing or weak',
				'test assertions, error handling, naming. Say "No issues found" when that is the case.',
			),
		},
		// ── Hooks ───────────────────────────────────────────────────────────
		{
			path: '.github/hooks/guard.json', group: 'Hooks',
			description: 'Pre-tool hook that blocks deploys/deletes to protected orgs',
			content: JSON.stringify({
				version: 1,
				hooks: {
					preToolUse: [{
						type: 'command',
						bash: 'bash .github/hooks/scripts/block-prod-deploy.sh',
						powershell: 'powershell -NoProfile -ExecutionPolicy Bypass -File .github/hooks/scripts/block-prod-deploy.ps1',
						timeoutSec: 10,
					}],
				},
			}, null, 2) + '\n',
		},
		{
			path: '.github/hooks/scripts/block-prod-deploy.sh', group: 'Hooks',
			description: 'Hook script (bash): edit PROTECTED_ORGS for your project',
			content: mdLines(
				'#!/usr/bin/env bash',
				'# Copilot pre-tool hook. Blocks Salesforce CLI deploy/delete commands that do not name',
				'# their target org, or that target a protected org. Edit PROTECTED_ORGS for your project.',
				'PROTECTED_ORGS=\'prod|production\'',
				'',
				'input=$(cat)',
				'',
				'# Only deploy and delete commands are checked; everything else is allowed.',
				'if ! printf \'%s\' "$input" | grep -Eq \'sf (project deploy (start|quick|resume)|data delete|org delete)|destructiveChanges\'; then',
				'  exit 0',
				'fi',
				'',
				'target=$(printf \'%s\' "$input" | grep -Eo -- \'(-o|--target-org)[ =]+[^ "\\\\]+\' | head -n 1 | sed -E \'s/^(-o|--target-org)[ =]+//\')',
				'',
				'if [ -z "$target" ]; then',
				'  reason=\'Deploy and delete commands must name their target org (--target-org).\'',
				'elif printf \'%s\' "$target" | grep -Eiq "^($PROTECTED_ORGS)$"; then',
				'  reason="Org $target is protected: production changes go through CI."',
				'else',
				'  exit 0',
				'fi',
				'',
				'printf \'{"permissionDecision":"deny","permissionDecisionReason":"%s"}\\n\' "$reason"',
			),
		},
		{
			path: '.github/hooks/scripts/block-prod-deploy.ps1', group: 'Hooks',
			description: 'Hook script (PowerShell): same rules as the bash script',
			content: mdLines(
				'# Copilot pre-tool hook. Blocks Salesforce CLI deploy/delete commands that do not name',
				'# their target org, or that target a protected org. Edit $ProtectedOrgs for your project.',
				'$ProtectedOrgs = \'prod|production\'',
				'',
				'$inputText = [Console]::In.ReadToEnd()',
				'',
				'# Only deploy and delete commands are checked; everything else is allowed.',
				'if ($inputText -notmatch \'sf (project deploy (start|quick|resume)|data delete|org delete)|destructiveChanges\') { exit 0 }',
				'',
				'$m = [regex]::Match($inputText, \'(-o|--target-org)[ =]+([^ "\\\\]+)\')',
				'if (-not $m.Success) {',
				'  $reason = \'Deploy and delete commands must name their target org (--target-org).\'',
				'} elseif ($m.Groups[2].Value -match "^($ProtectedOrgs)$") {',
				'  $reason = "Org $($m.Groups[2].Value) is protected: production changes go through CI."',
				'} else {',
				'  exit 0',
				'}',
				'',
				'@{ permissionDecision = \'deny\'; permissionDecisionReason = $reason } | ConvertTo-Json -Compress',
			),
		},
		// ── MCP ─────────────────────────────────────────────────────────────
		{
			path: '.vscode/mcp.json', group: 'MCP',
			description: 'Salesforce DX MCP server on each developer\'s default org',
			content: JSON.stringify({
				servers: {
					'Salesforce DX': {
						type: 'stdio',
						command: 'npx',
						args: ['-y', '@salesforce/mcp', '--orgs', 'DEFAULT_TARGET_ORG', '--toolsets', 'data,testing,code-analysis,lwc-experts'],
					},
				},
			}, null, 2) + '\n',
		},
		// ── Editor ──────────────────────────────────────────────────────────
		{
			path: '.vscode/settings.json', group: 'Editor',
			description: 'Copilot customisation switches and formatting',
			content: mdLines(
				'{',
				'  // Copilot customisation files',
				'  "github.copilot.chat.codeGeneration.useInstructionFiles": true,',
				'  "chat.useAgentsMdFile": true,',
				'  "chat.instructionsFilesLocations": { ".github/instructions": true },',
				'  "chat.promptFilesLocations": { ".github/prompts": true },',
				'',
				'  // Inline suggestions: on for code, off where they only add noise',
				'  "github.copilot.enable": { "*": true, "plaintext": false, "markdown": false },',
				'',
				'  // Formatting (Apex needs prettier-plugin-apex in devDependencies)',
				'  "editor.formatOnSave": true',
				'}',
			),
		},
		{
			path: '.vscode/extensions.json', group: 'Editor',
			description: 'Recommended extensions for the team',
			content: JSON.stringify({
				recommendations: ['salesforce.salesforcedx-vscode', 'github.copilot-chat', 'esbenp.prettier-vscode', 'dbaeumer.vscode-eslint'],
			}, null, 2) + '\n',
		},
		// ── Cloud coding agent ──────────────────────────────────────────────
		{
			path: '.github/workflows/copilot-setup-steps.yml', group: 'Cloud coding agent', optional: true,
			description: 'Tools for the Copilot coding agent on GitHub (Node + Salesforce CLI)',
			content: mdLines(
				'name: Copilot setup steps',
				'on: workflow_dispatch',
				'jobs:',
				'  copilot-setup-steps:        # this job name is required',
				'    runs-on: ubuntu-latest',
				'    permissions:',
				'      contents: read',
				'    steps:',
				'      - uses: actions/checkout@v4',
				'      - uses: actions/setup-node@v4',
				'        with:',
				'          node-version: 22',
				'          cache: npm',
				'      - run: npm ci',
				'      - run: npm install --global @salesforce/cli',
				'      # Optional: a Dev Hub to create scratch orgs. Store the auth URL in the "copilot" environment secrets.',
				'      # - run: echo "${{ secrets.DEVHUB_SFDX_AUTH_URL }}" | sf org login sfdx-url --sfdx-url-stdin --set-default-dev-hub',
			),
		},
	];
}

/** Preview row sent to the webview: the file list without contents, plus whether each file exists. */
export interface ProjectInitPreviewRow {
	path: string;
	group: string;
	description: string;
	optional: boolean;
	exists: boolean;
}

export function previewProjectInit(root: string, files: ProjectInitFile[]): ProjectInitPreviewRow[] {
	return files.map(f => ({
		path: f.path, group: f.group, description: f.description,
		optional: !!f.optional,
		exists: fileExists(path.join(root, f.path)),
	}));
}

/**
 * Creates the selected files that do not exist yet. Existing files are never touched:
 * the 'wx' flag makes the write fail if a file appeared since the preview.
 * Paths not in `files` are ignored, so the webview cannot write elsewhere.
 */
export function createProjectInitFiles(root: string, files: ProjectInitFile[], selected: string[]): { created: string[]; skipped: string[]; failed: { path: string; error: string }[] } {
	const wanted = new Set(selected);
	const created: string[] = [], skipped: string[] = [], failed: { path: string; error: string }[] = [];
	for (const f of files) {
		if (!wanted.has(f.path)) { continue; }
		const full = path.join(root, f.path);
		if (fileExists(full)) { skipped.push(f.path); continue; }
		try {
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, f.content, { encoding: 'utf8', flag: 'wx' });
			if (f.path.endsWith('.sh')) {
				try { fs.chmodSync(full, 0o755); } catch { /* not supported on this filesystem */ }
			}
			created.push(f.path);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			if (code === 'EEXIST') { skipped.push(f.path); }
			else { failed.push({ path: f.path, error: (e as Error).message }); }
		}
	}
	return { created, skipped, failed };
}

// ---------------------------------------------------------------------------
// SummaryPanel — editor-area panel summarising all installed Copilot files
// ---------------------------------------------------------------------------

export function getCheckDescription(check: CheckResult): string {
	const id = check.id;
	if (id === 'github-instructions')    { return 'Primary workspace instructions for GitHub Copilot. Applied automatically to every Copilot conversation in this repository.'; }
	if (id === 'root-instructions')      { return 'Root-level Copilot instructions. Alternative location — .github/copilot-instructions.md takes precedence when both exist.'; }
	if (id.startsWith('instr-'))         { return 'Scoped instructions file. Activated for files matching the applyTo glob pattern defined in its YAML frontmatter.'; }
	if (id === 'no-instructions-files')  { return 'No scoped instruction files found in the workspace.'; }
	if (id.startsWith('skill-personal-')){ return 'Personal skill (SKILL.md) stored in your user profile. Loaded by Copilot when context matches the skill description — available in every workspace.'; }
	if (id.startsWith('skill-'))         { return 'Workspace skill (SKILL.md). Copilot loads it automatically when the session context matches the skill description.'; }
	if (id === 'no-skill-files')         { return 'No workspace skills found in .github/skills/, .claude/skills/, or .agents/skills/.'; }
	if (id.startsWith('prompt-'))        { return 'Reusable prompt template. Invoke it as a slash command in Copilot Chat.'; }
	if (id === 'no-prompt-files')        { return 'No prompt templates found in the workspace.'; }
	if (id.startsWith('agent-'))         { return 'Custom Copilot agent. Defines a named assistant with specific tools and a system prompt.'; }
	if (id === 'agents-md')              { return check.status === 'ok' ? 'Agent registry documenting all custom agents in this repository.' : 'Optional agent registry — not present.'; }
	if (id === 'no-agent-files')         { return 'No custom agent files found in the workspace.'; }
	if (id.startsWith('copilot-hook-')) {
		const n = check.name;
		if (n === 'settings.json' || n === 'settings.local.json') {
			return 'Claude Code settings. The hooks key defines lifecycle hooks applied to every Claude Code session in this workspace.';
		}
		return 'Copilot lifecycle hook file. PreToolUse hooks can approve or block tool calls; other events (SessionStart, Stop, …) are observational only.';
	}
	if (id === 'no-copilot-hooks')      { return 'No lifecycle hooks configured in this workspace.'; }
	if (id === 'copilot-ext')            { return 'GitHub Copilot extension — provides AI-powered inline code completions directly in the editor.'; }
	if (id === 'copilot-chat-ext')       { return 'GitHub Copilot Chat extension — provides the chat panel, agent mode, and slash commands.'; }
	if (id === 'workspace-settings' || id === 'no-workspace-settings') {
		return 'Workspace settings file (.vscode/settings.json). Controls Copilot behaviour for this workspace.';
	}
	return '';
}

class SummaryPanel {
	public static currentPanel: SummaryPanel | undefined;
	private static readonly viewType = 'copilotSummary';

	private readonly _panel: vscode.WebviewPanel;
	private readonly _disposables: vscode.Disposable[] = [];

	public static createOrShow(checks: CheckResult[], workspaceRoot?: string): void {
		if (SummaryPanel.currentPanel) {
			SummaryPanel.currentPanel._panel.reveal(vscode.ViewColumn.One);
			SummaryPanel.currentPanel._refresh(checks, workspaceRoot);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			SummaryPanel.viewType,
			'Copilot Summary',
			vscode.ViewColumn.One,
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		SummaryPanel.currentPanel = new SummaryPanel(panel, checks, workspaceRoot);
	}

	private constructor(panel: vscode.WebviewPanel, checks: CheckResult[], workspaceRoot?: string) {
		this._panel = panel;
		this._panel.webview.html = this._getHtml(checks, workspaceRoot);
		this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
		this._panel.webview.onDidReceiveMessage(async (msg) => {
			if (msg.type !== 'exportHtml') { return; }
			const defaultUri = vscode.Uri.file(
				path.join(workspaceRoot ?? os.homedir(), 'copilot-summary.html')
			);
			const uri = await vscode.window.showSaveDialog({
				defaultUri,
				filters: { 'HTML files': ['html'] },
				title: 'Export Copilot Summary',
			});
			if (!uri) { return; }
			try {
				fs.writeFileSync(uri.fsPath, msg.content as string, 'utf8');
				const action = await vscode.window.showInformationMessage(
					`Summary exported to ${path.basename(uri.fsPath)}`, 'Open in Browser'
				);
				if (action === 'Open in Browser') {
					await vscode.env.openExternal(uri);
				}
			} catch (e) {
				vscode.window.showErrorMessage(`Export failed: ${(e as Error).message}`);
			}
		}, null, this._disposables);
	}

	private _refresh(checks: CheckResult[], workspaceRoot?: string): void {
		this._panel.webview.html = this._getHtml(checks, workspaceRoot);
	}

	public dispose(): void {
		SummaryPanel.currentPanel = undefined;
		this._panel.dispose();
		while (this._disposables.length) { this._disposables.pop()?.dispose(); }
	}

	private _getHtml(checks: CheckResult[], workspaceRoot?: string): string {
		const nonce = getNonce();
		const wsName  = workspaceRoot ? path.basename(workspaceRoot) : '(no workspace)';
		const genDate = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

		// Build the enriched data set once on the host side (with descriptions)
		const enriched = checks.map(c => ({
			...c,
			description: getCheckDescription(c),
		}));
		const mcpFiles = checkMcpConfig(workspaceRoot);
		const dataJson = JSON.stringify({ checks: enriched, wsName, genDate, mcpFiles })
			.replace(/<\/script>/gi, '<\\/script>');

		return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0; padding: 0 28px 56px 28px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }
    /* header */
    .sm-header {
      padding: 20px 0 14px 0;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      margin-bottom: 16px;
      display: flex; align-items: baseline; gap: 14px; flex-wrap: wrap;
    }
    .sm-title  { margin: 0; font-size: 17px; font-weight: 700; }
    .sm-meta   { font-size: 12px; color: var(--vscode-descriptionForeground); }
    /* toolbar */
    .sm-toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 16px; }
    .sm-btn {
      font-size: 12px; font-weight: 600; padding: 4px 14px;
      border-radius: 3px; cursor: pointer; border: 1px solid transparent;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .sm-btn:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
    /* stats bar */
    .sm-stats {
      display: flex; gap: 18px; flex-wrap: wrap;
      font-size: 12px; padding: 8px 14px; margin-bottom: 20px;
      background: var(--vscode-sideBar-background, rgba(0,0,0,.12));
      border: 1px solid var(--vscode-panel-border, #333);
      border-radius: 6px;
    }
    .sm-stat-ok   { color: #4ec9b0; font-weight: 700; }
    .sm-stat-warn { color: #f0c040; font-weight: 700; }
    .sm-stat-miss { color: #f14c4c; font-weight: 700; }
    .sm-stat-info { color: var(--vscode-descriptionForeground); font-weight: 700; }
    /* category */
    .sm-cat-hdr {
      font-size: 11px; font-weight: 700; text-transform: uppercase;
      letter-spacing: .08em; margin: 20px 0 6px 0;
      padding-bottom: 4px;
      border-bottom: 1px solid var(--vscode-panel-border, #444);
      color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
      opacity: .85;
    }
    /* item rows */
    .sm-item {
      display: grid;
      grid-template-columns: 16px 1fr;
      gap: 0 8px;
      padding: 6px 4px;
      border-radius: 3px;
    }
    .sm-item:hover { background: var(--vscode-list-hoverBackground); }
    .sm-icon { font-size: 12px; margin-top: 1px; text-align: center; }
    .s-ok      { color: #4ec9b0; }
    .s-warn    { color: #f0c040; }
    .s-missing { color: #f14c4c; }
    .s-info    { color: var(--vscode-descriptionForeground); }
    .sm-body {}
    .sm-name {
      font-weight: 600; font-size: 12px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .sm-path {
      font-size: 11px; color: var(--vscode-descriptionForeground);
      font-family: var(--vscode-editor-font-family, monospace);
      margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .sm-desc {
      font-size: 11px; color: var(--vscode-descriptionForeground);
      margin-top: 3px; line-height: 1.5;
    }
    .sm-scope {
      display: inline-block; font-size: 9px; font-weight: 700;
      padding: 1px 5px; border-radius: 3px;
      text-transform: uppercase; letter-spacing: .03em;
      vertical-align: middle; margin-left: 5px;
    }
    .sm-scope-ws   { background: rgba(0,122,204,.15); color: #4fc1ff; border: 1px solid rgba(0,122,204,.3); }
    .sm-scope-home { background: rgba(180,100,220,.15); color: #d7a0f7; border: 1px solid rgba(180,100,220,.3); }
    /* hidden-only items (info / missing with no path) */
    .sm-item.faded { opacity: .6; }
  </style>
</head>
<body>
  <div class="sm-header">
    <h1 class="sm-title">📋 Copilot Configuration Summary</h1>
    <span class="sm-meta" id="smMeta"></span>
  </div>

  <div class="sm-toolbar">
    <button class="sm-btn" id="btnExport">⬇ Export HTML</button>
  </div>

  <div class="sm-stats" id="smStats"></div>
  <div id="smContent"></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const { checks, wsName, genDate, mcpFiles } = ${dataJson};

    const ICONS = { ok: '✓', warn: '⚠', missing: '✗', info: '·' };
    const ICON_CLS = { ok: 's-ok', warn: 's-warn', missing: 's-missing', info: 's-info' };

    function esc(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    // ── stats ──────────────────────────────────────────────
    function renderStats() {
      const ok   = checks.filter(c => c.status === 'ok').length;
      const warn = checks.filter(c => c.status === 'warn').length;
      const miss = checks.filter(c => c.status === 'missing').length;
      const info = checks.filter(c => c.status === 'info').length;
      const total = checks.filter(c => c.path).length;
      document.getElementById('smStats').innerHTML =
        '<span class="sm-stat-ok">'   + ok   + ' ok</span>' +
        (warn ? '<span class="sm-stat-warn">' + warn + ' warning'  + (warn !== 1 ? 's' : '') + '</span>' : '') +
        (miss ? '<span class="sm-stat-miss">' + miss + ' missing'  + (miss !== 1 ? '' : '')   + '</span>' : '') +
        '<span class="sm-stat-info">' + info + ' info</span>' +
        '<span style="color:var(--vscode-descriptionForeground)">' + total + ' files tracked</span>';
      document.getElementById('smMeta').textContent =
        'Workspace: ' + wsName + '  ·  Generated: ' + genDate;
    }

    // ── MCP section helper ─────────────────────────────────
    function renderMcpSection() {
      if (!mcpFiles || mcpFiles.length === 0) { return ''; }
      let html = '<div class="sm-cat-hdr">MCP Configuration <span style="font-weight:400;opacity:.7">(' + mcpFiles.length + ')</span></div>';
      for (const f of mcpFiles) {
        const status = !f.exists ? 'info' : f.hasSalesforceMcp ? 'ok' : 'warn';
        const icon   = !f.exists ? '·'    : f.hasSalesforceMcp ? '✓'  : '○';
        const iconCls = status === 'ok' ? 's-ok' : status === 'warn' ? 's-warn' : 's-info';
        const scopeBadge = f.scope === 'personal'
          ? '<span class="sm-scope sm-scope-home">personal</span>'
          : '<span class="sm-scope sm-scope-ws">workspace</span>';
        const faded = !f.exists ? ' faded' : '';
        html += '<div class="sm-item' + faded + '">';
        html += '<span class="sm-icon ' + iconCls + '">' + icon + '</span>';
        html += '<div class="sm-body">';
        html += '<div class="sm-name">' + esc(f.relPath) + scopeBadge + '</div>';
        if (f.exists) { html += '<div class="sm-path">' + esc(f.fullPath) + '</div>'; }
        if (!f.exists) {
          html += '<div class="sm-desc">not found</div>';
        } else if (!f.hasSalesforceMcp) {
          html += '<div class="sm-desc">file exists — @salesforce/mcp not configured</div>';
        } else {
          for (const srv of f.servers) {
            let detail = 'server: <strong>' + esc(srv.name) + '</strong>';
            if (srv.orgs.length)     { detail += ' · orgs: '     + esc(srv.orgs.join(', ')); }
            if (srv.toolsets.length) { detail += ' · toolsets: ' + esc(srv.toolsets.join(', ')); }
            else                     { detail += ' · toolsets: all'; }
            if (srv.tools && srv.tools.length) { detail += ' · tools: ' + esc(srv.tools.join(', ')); }
            if (srv.allowNonGa) { detail += ' · <em>--allow-non-ga-tools</em>'; }
            html += '<div class="sm-desc">' + detail + '</div>';
          }
        }
        html += '</div></div>';
      }
      return html;
    }

    // ── main render ────────────────────────────────────────
    function renderContent() {
      const order = [], cats = {};
      for (const c of checks) {
        if (!cats[c.category]) { order.push(c.category); cats[c.category] = []; }
        cats[c.category].push(c);
      }
      let html = '';
      for (const cat of order) {
        const items = cats[cat];
        html += '<div class="sm-cat-hdr">' + esc(cat) + ' <span style="font-weight:400;opacity:.7">(' + items.length + ')</span></div>';
        for (const c of items) {
          const faded = !c.path && (c.status === 'info' || c.status === 'missing') ? ' faded' : '';
          const scopeBadge = c.scope === 'personal'
            ? '<span class="sm-scope sm-scope-home">personal</span>'
            : c.scope === 'workspace'
              ? '<span class="sm-scope sm-scope-ws">workspace</span>'
              : '';
          html += '<div class="sm-item' + faded + '">';
          html += '<span class="sm-icon ' + (ICON_CLS[c.status] || '') + '">' + (ICONS[c.status] || '·') + '</span>';
          html += '<div class="sm-body">';
          html += '<div class="sm-name">' + esc(c.name) + scopeBadge + '</div>';
          if (c.path) {
            html += '<div class="sm-path">' + esc(c.path) + '</div>';
          }
          if (c.description) {
            html += '<div class="sm-desc">' + esc(c.description) + '</div>';
          } else if (c.message) {
            html += '<div class="sm-desc">' + esc(c.message) + '</div>';
          }
          html += '</div></div>';
        }
      }
      html += renderMcpSection();
      document.getElementById('smContent').innerHTML = html;
    }

    // ── export ─────────────────────────────────────────────
    document.getElementById('btnExport').addEventListener('click', () => {
      vscode.postMessage({ type: 'exportHtml', content: buildExportHtml() });
    });

    function buildExportHtml() {
      const order = [], cats = {};
      for (const c of checks) {
        if (!cats[c.category]) { order.push(c.category); cats[c.category] = []; }
        cats[c.category].push(c);
      }
      const okCnt   = checks.filter(c => c.status === 'ok').length;
      const warnCnt = checks.filter(c => c.status === 'warn').length;
      const missCnt = checks.filter(c => c.status === 'missing').length;
      const infoCnt = checks.filter(c => c.status === 'info').length;
      const total   = checks.filter(c => c.path).length;

      let body = '';
      for (const cat of order) {
        body += '<h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.07em;color:#888;margin:28px 0 8px 0;padding-bottom:6px;border-bottom:1px solid #e0e0e0">' + esc(cat) + '</h2>';
        for (const c of cats[cat]) {
          const dot = c.status === 'ok' ? '#4ec9b0' : c.status === 'warn' ? '#f0c040' : c.status === 'missing' ? '#f14c4c' : '#888';
          const icon = c.status === 'ok' ? '✓' : c.status === 'warn' ? '⚠' : c.status === 'missing' ? '✗' : '·';
          const scopeLbl = c.scope === 'personal' ? ' <span style="font-size:10px;background:#e8d5f5;color:#7c3aed;padding:1px 6px;border-radius:3px;font-weight:700">personal</span>'
                         : c.scope === 'workspace' ? ' <span style="font-size:10px;background:#dbeafe;color:#1d4ed8;padding:1px 6px;border-radius:3px;font-weight:700">workspace</span>' : '';
          body += '<div style="margin-bottom:10px;padding:8px 12px;border:1px solid #e8e8e8;border-left:3px solid ' + dot + ';border-radius:4px">';
          body += '<div style="font-weight:600;font-size:13px"><span style="color:' + dot + '">' + icon + '</span> ' + esc(c.name) + scopeLbl + '</div>';
          if (c.path) { body += '<div style="font-size:11px;color:#666;font-family:monospace;margin-top:3px">' + esc(c.path) + '</div>'; }
          const explain = c.description || c.message || '';
          if (explain) { body += '<div style="font-size:12px;color:#555;margin-top:5px;line-height:1.55">' + esc(explain) + '</div>'; }
          body += '</div>';
        }
      }

      // MCP section in export
      if (mcpFiles && mcpFiles.length > 0) {
        body += '<h2 style="font-size:13px;text-transform:uppercase;letter-spacing:.07em;color:#888;margin:28px 0 8px 0;padding-bottom:6px;border-bottom:1px solid #e0e0e0">MCP Configuration</h2>';
        for (const f of mcpFiles) {
          const dot  = !f.exists ? '#aaa' : f.hasSalesforceMcp ? '#4ec9b0' : '#f0c040';
          const icon = !f.exists ? '·'    : f.hasSalesforceMcp ? '✓'       : '○';
          const scopeLbl = f.scope === 'personal'
            ? ' <span style="font-size:10px;background:#e8d5f5;color:#7c3aed;padding:1px 6px;border-radius:3px;font-weight:700">personal</span>'
            : ' <span style="font-size:10px;background:#dbeafe;color:#1d4ed8;padding:1px 6px;border-radius:3px;font-weight:700">workspace</span>';
          body += '<div style="margin-bottom:10px;padding:8px 12px;border:1px solid #e8e8e8;border-left:3px solid ' + dot + ';border-radius:4px' + (!f.exists ? ';opacity:.6' : '') + '">';
          body += '<div style="font-weight:600;font-size:13px"><span style="color:' + dot + '">' + icon + '</span> ' + esc(f.relPath) + scopeLbl + '</div>';
          if (f.exists) { body += '<div style="font-size:11px;color:#666;font-family:monospace;margin-top:3px">' + esc(f.fullPath) + '</div>'; }
          if (!f.exists) {
            body += '<div style="font-size:12px;color:#555;margin-top:5px">not found</div>';
          } else if (!f.hasSalesforceMcp) {
            body += '<div style="font-size:12px;color:#555;margin-top:5px">file exists — @salesforce/mcp not configured</div>';
          } else {
            for (const srv of f.servers) {
              let detail = 'server: <strong>' + esc(srv.name) + '</strong>';
              if (srv.orgs.length)     { detail += ' · orgs: '     + esc(srv.orgs.join(', ')); }
              if (srv.toolsets.length) { detail += ' · toolsets: ' + esc(srv.toolsets.join(', ')); }
              else                     { detail += ' · toolsets: all'; }
              if (srv.tools && srv.tools.length) { detail += ' · tools: ' + esc(srv.tools.join(', ')); }
              if (srv.allowNonGa) { detail += ' · <em>--allow-non-ga-tools</em>'; }
              body += '<div style="font-size:12px;color:#555;margin-top:5px;line-height:1.55">' + detail + '</div>';
            }
          }
          body += '</div>';
        }
      }

      return '<!DOCTYPE html>\\n<html lang="en">\\n<head>\\n' +
        '<meta charset="UTF-8">\\n' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">\\n' +
        '<title>Copilot Configuration Summary — ' + esc(wsName) + '</title>\\n' +
        '<style>body{margin:0;padding:32px 40px 60px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#111;max-width:860px}' +
        'h1{font-size:22px;margin:0 0 4px 0}' +
        '.meta{font-size:12px;color:#888;margin-bottom:20px}' +
        '.stats{display:flex;gap:20px;font-size:13px;padding:10px 16px;background:#f5f5f5;border-radius:6px;margin-bottom:24px;flex-wrap:wrap}' +
        '</style>\\n</head>\\n<body>\\n' +
        '<h1>&#128203; Copilot Configuration Summary</h1>\\n' +
        '<div class="meta">Workspace: <strong>' + esc(wsName) + '</strong> &nbsp;·&nbsp; Generated: ' + esc(genDate) + '</div>\\n' +
        '<div class="stats">' +
          '<span style="color:#059669;font-weight:700">' + okCnt + ' ok</span>' +
          (warnCnt ? '<span style="color:#d97706;font-weight:700">' + warnCnt + ' warning' + (warnCnt !== 1 ? 's' : '') + '</span>' : '') +
          (missCnt ? '<span style="color:#dc2626;font-weight:700">' + missCnt + ' missing</span>' : '') +
          '<span style="color:#888;font-weight:700">' + infoCnt + ' info</span>' +
          '<span style="color:#888">' + total + ' files tracked</span>' +
        '</div>\\n' +
        body +
        '\\n</body>\\n</html>';
    }

    renderStats();
    renderContent();
  </script>
</body>
</html>`;
	}
}

// ---------------------------------------------------------------------------
// Skill usage monitor
//
// Usage is read from the traces both agents already keep on this machine:
//   • GitHub Copilot Chat — every skill load is logged in the chat session as
//     "Reading skill [name](file:///…/SKILL.md?vscodeLinkType%3Dskill)" under
//     <VS Code user dir>/workspaceStorage/<id>/chatSessions/*.json(l).
//   • Claude Code — ~/.claude.json keeps all-time skillUsage / pluginUsage
//     counters (the data behind /skill-doctor "unused skills" and /plugin
//     "Not used recently"); ~/.claude/projects/**/*.jsonl transcripts record
//     each Skill tool call (or /skill slash command) with timestamp and cwd.
// ---------------------------------------------------------------------------

export interface SkillUsageEvent {
	skill: string;
	source: 'copilot' | 'claude';
	timestamp: number;
	workspace?: string;
	skillPath?: string;
}

export interface InstalledSkill {
	name: string;
	dir: string;
	file: string;
	scope: 'workspace' | 'personal' | 'plugin' | 'builtin';
	location: string;
}

interface UsageCounter { usageCount: number; lastUsedAt?: number; }

interface SkillUsageSource { label: string; path: string; found: boolean; files: number; events: number; }

interface SkillUsageSnapshot {
	generatedAt: number;
	currentWorkspace?: string;
	events: SkillUsageEvent[];
	installed: InstalledSkill[];
	claudeSkillCounters: Record<string, UsageCounter>;
	claudePlugins: ({ name: string } & UsageCounter)[];
	sources: SkillUsageSource[];
}

// Copilot leaves two traces: the agent reading a skill ("Reading skill [name](…?vscodeLinkType%3Dskill)")
// and the user invoking one as /name, which attaches its SKILL.md as a prompt-file variable.
const COPILOT_SKILL_MARKER = 'vscodeLinkType%3Dskill';
const COPILOT_PROMPT_MARKER = 'vscode.prompt.file__';
const COPILOT_SKILL_LINK_RE = /\[([^[\]\\"]+)\]\((file:\/\/\/[^)"\s?#]+?\/SKILL\.md)\?vscodeLinkType%3Dskill/g;
const COPILOT_SKILL_PROMPT_RE = /"id":"vscode\.prompt\.file__(file:\/\/\/[^"]+?\/SKILL\.md)"/g;
const CLAUDE_SKILL_TOOL_MARKER = '"name":"Skill"';
const CLAUDE_SLASH_MARKER = '<command-name>';

function hasCopilotSkillTrace(text: string): boolean {
	return text.includes(COPILOT_SKILL_MARKER) || (text.includes(COPILOT_PROMPT_MARKER) && text.includes('SKILL.md'));
}

/** Returns the distinct skills a Copilot chat fragment reports as read or invoked (name + SKILL.md file URI). */
export function extractCopilotSkillReads(text: string): { name: string; uri: string }[] {
	const out: { name: string; uri: string }[] = [];
	const seen = new Set<string>();
	const add = (name: string, uri: string): void => {
		if (seen.has(uri)) { return; }
		seen.add(uri);
		out.push({ name, uri });
	};
	for (const m of text.matchAll(COPILOT_SKILL_LINK_RE)) { add(m[1], m[2]); }
	for (const m of text.matchAll(COPILOT_SKILL_PROMPT_RE)) {
		const parts = m[1].split('/');
		let name = parts[parts.length - 2];
		try { name = decodeURIComponent(name); } catch { /* keep encoded */ }
		add(name, m[1]);
	}
	return out;
}

/**
 * Extracts skill loads from one Copilot chat session file. Handles the legacy
 * whole-object .json format and the .jsonl mutation log (kind 0 = initial,
 * 1 = set, 2 = push at key path `k`). A skill read in chunks within the same
 * request counts once; its timestamp is the request's timestamp.
 */
export function parseCopilotChatSession(raw: string, isJsonl: boolean): { name: string; uri: string; timestamp?: number }[] {
	if (!hasCopilotSkillTrace(raw)) { return []; }
	const reads = new Map<string, { name: string; uri: string; index: number }>();
	const requestTs: (number | undefined)[] = [];

	const scan = (index: number, value: unknown): void => {
		const text = typeof value === 'string' ? value : JSON.stringify(value);
		if (!text || !hasCopilotSkillTrace(text)) { return; }
		for (const r of extractCopilotSkillReads(text)) {
			const key = index + '|' + r.uri;
			if (!reads.has(key)) { reads.set(key, { ...r, index }); }
		}
	};
	const putRequests = (requests: unknown, start: number): void => {
		if (!Array.isArray(requests)) { return; }
		requests.forEach((req, n) => {
			const ts = (req as { timestamp?: unknown } | null)?.timestamp;
			requestTs[start + n] = typeof ts === 'number' ? ts : undefined;
			scan(start + n, req);
		});
	};

	if (!isJsonl) {
		try { putRequests((JSON.parse(raw) as { requests?: unknown }).requests, 0); } catch { /* malformed */ }
	} else {
		for (const line of raw.split('\n')) {
			if (!line.trim()) { continue; }
			let op: { kind?: number; k?: unknown[]; v?: unknown; i?: number };
			try { op = JSON.parse(line); } catch { continue; }
			const k = Array.isArray(op.k) ? op.k : [];
			const onRequests = k[0] === 'requests';
			const reqIndex = typeof k[1] === 'number' ? k[1] : undefined;
			if (op.kind === 0) {
				requestTs.length = 0;
				putRequests((op.v as { requests?: unknown } | null)?.requests, 0);
			} else if (op.kind === 1 && onRequests) {
				if (k.length === 1) { requestTs.length = 0; putRequests(op.v, 0); }
				else if (reqIndex !== undefined && k.length === 2) { putRequests([op.v], reqIndex); }
				else if (reqIndex !== undefined) { scan(reqIndex, op.v); }
			} else if (op.kind === 2 && onRequests) {
				if (k.length === 1) {
					const start = typeof op.i === 'number' && op.i <= requestTs.length ? op.i : requestTs.length;
					requestTs.length = start;
					putRequests(op.v, start);
				} else if (reqIndex !== undefined) {
					scan(reqIndex, op.v);
				}
			}
		}
	}
	return Array.from(reads.values()).map(r => ({ name: r.name, uri: r.uri, timestamp: requestTs[r.index] }));
}

/**
 * Extracts skill invocations from one Claude Code transcript line: assistant
 * `Skill` tool calls, and user-typed `/name` slash commands (which may also be
 * built-in commands — the caller keeps only names that match a known skill).
 */
export function parseClaudeTranscriptLine(line: string): { skill: string; timestamp: number; cwd?: string; id?: string; slash: boolean }[] {
	if (!line.includes(CLAUDE_SKILL_TOOL_MARKER) && !line.includes(CLAUDE_SLASH_MARKER)) { return []; }
	let entry: { type?: string; timestamp?: string; cwd?: string; message?: { content?: unknown } };
	try { entry = JSON.parse(line); } catch { return []; }
	const timestamp = Date.parse(entry?.timestamp ?? '');
	if (!entry || Number.isNaN(timestamp)) { return []; }
	const content = entry.message?.content;
	const hits: { skill: string; timestamp: number; cwd?: string; id?: string; slash: boolean }[] = [];
	if (entry.type === 'assistant' && Array.isArray(content)) {
		for (const block of content as { type?: string; name?: string; id?: string; input?: { skill?: unknown } }[]) {
			if (block?.type === 'tool_use' && block.name === 'Skill' && typeof block.input?.skill === 'string') {
				hits.push({ skill: block.input.skill.replace(/^\//, ''), timestamp, cwd: entry.cwd, id: block.id, slash: false });
			}
		}
	} else if (entry.type === 'user') {
		const text = typeof content === 'string'
			? content
			: Array.isArray(content)
				? (content as { type?: string; text?: string }[]).filter(b => b?.type === 'text').map(b => b.text ?? '').join('\n')
				: '';
		const m = /<command-name>\/?([^<\s]+)<\/command-name>/.exec(text);
		if (m) { hits.push({ skill: m[1], timestamp, cwd: entry.cwd, slash: true }); }
	}
	return hits;
}

function claudeConfigDir(): string {
	return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function readClaudeUsageCounters(): { file: string; found: boolean; skills: Record<string, UsageCounter>; plugins: Record<string, UsageCounter> } {
	const file = process.env.CLAUDE_CONFIG_DIR
		? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
		: path.join(os.homedir(), '.claude.json');
	try {
		const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { skillUsage?: Record<string, UsageCounter>; pluginUsage?: Record<string, UsageCounter> };
		return { file, found: true, skills: cfg.skillUsage ?? {}, plugins: cfg.pluginUsage ?? {} };
	} catch {
		return { file, found: false, skills: {}, plugins: {} };
	}
}

function listSkillDirs(root: string): string[] {
	try {
		return fs.readdirSync(root, { withFileTypes: true })
			.filter(d => d.isDirectory() && fileExists(path.join(root, d.name, 'SKILL.md')))
			.map(d => d.name);
	} catch {
		return [];
	}
}

/** Skills installed for the current workspace, the user profile, and Claude Code plugins. */
function discoverInstalledSkills(workspaceRoot?: string): InstalledSkill[] {
	const out: InstalledSkill[] = [];
	const add = (root: string, scope: InstalledSkill['scope'], location: string, prefix = ''): void => {
		for (const name of listSkillDirs(root)) {
			const dir = path.join(root, name);
			out.push({ name: prefix + name, dir, file: path.join(dir, 'SKILL.md'), scope, location });
		}
	};
	if (workspaceRoot) {
		for (const rel of ['.github/skills', '.claude/skills', '.agents/skills']) {
			add(path.join(workspaceRoot, rel), 'workspace', rel);
		}
	}
	for (const rel of ['.copilot/skills', '.claude/skills', '.agents/skills']) {
		add(path.join(os.homedir(), rel), 'personal', '~/' + rel);
	}
	// Claude Code plugins: installed_plugins.json maps "plugin@marketplace" to
	// one install (v1) or a list of installs (v2), each with an installPath.
	try {
		const manifest = JSON.parse(fs.readFileSync(path.join(claudeConfigDir(), 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, unknown> };
		for (const [key, value] of Object.entries(manifest.plugins ?? {})) {
			const installs = (Array.isArray(value) ? value : [value]) as { installPath?: string }[];
			const plugin = key.split('@')[0];
			const seen = new Set<string>();
			for (const inst of installs) {
				if (!inst?.installPath || seen.has(inst.installPath)) { continue; }
				seen.add(inst.installPath);
				add(path.join(inst.installPath, 'skills'), 'plugin', 'plugin ' + key, plugin + ':');
			}
		}
	} catch { /* no plugins */ }
	return out;
}

async function listFilesSafe(dir: string, filter: (name: string) => boolean): Promise<string[]> {
	try {
		const entries = await fs.promises.readdir(dir, { withFileTypes: true });
		return entries.filter(e => e.isFile() && filter(e.name)).map(e => path.join(dir, e.name));
	} catch {
		return [];
	}
}

async function listDirsSafe(dir: string): Promise<string[]> {
	try {
		const entries = await fs.promises.readdir(dir, { withFileTypes: true });
		return entries.filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
	} catch {
		return [];
	}
}

// Parse results per log file, keyed by path; reused while mtime + size are unchanged.
const skillUsageFileCache = new Map<string, { mtimeMs: number; size: number; value: unknown[] }>();

async function scanFileCached<T>(file: string, parse: (raw: string, mtimeMs: number) => T[]): Promise<T[]> {
	try {
		const st = await fs.promises.stat(file);
		const hit = skillUsageFileCache.get(file);
		if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { return hit.value as T[]; }
		const value = parse(await fs.promises.readFile(file, 'utf8'), st.mtimeMs);
		skillUsageFileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
		return value;
	} catch {
		return [];
	}
}

function fileUriToPath(uri: string): string {
	try { return vscode.Uri.parse(uri).fsPath; } catch { return uri; }
}

async function collectCopilotSkillUsage(userDir: string | undefined, onProgress: (msg: string) => void): Promise<{ events: SkillUsageEvent[]; source: SkillUsageSource }> {
	const source: SkillUsageSource = { label: 'GitHub Copilot Chat sessions', path: userDir ? path.join(userDir, 'workspaceStorage') : '(unknown)', found: false, files: 0, events: 0 };
	if (!userDir) { return { events: [], source }; }

	const jobs: { file: string; workspace?: string }[] = [];
	const isSession = (n: string): boolean => n.endsWith('.json') || n.endsWith('.jsonl');
	for (const wsDir of await listDirsSafe(path.join(userDir, 'workspaceStorage'))) {
		const files = await listFilesSafe(path.join(wsDir, 'chatSessions'), isSession);
		if (!files.length) { continue; }
		let workspace: string | undefined;
		try {
			const meta = JSON.parse(await fs.promises.readFile(path.join(wsDir, 'workspace.json'), 'utf8')) as { folder?: string; workspace?: string };
			const uri = meta.folder ?? meta.workspace;
			if (uri) { workspace = fileUriToPath(uri); }
		} catch { /* no workspace.json */ }
		for (const file of files) { jobs.push({ file, workspace }); }
	}
	for (const file of await listFilesSafe(path.join(userDir, 'globalStorage', 'emptyWindowChatSessions'), isSession)) {
		jobs.push({ file });
	}
	source.found = jobs.length > 0;
	source.files = jobs.length;

	let done = 0;
	const results = await mapWithConcurrency(jobs, 8, async ({ file, workspace }) => {
		const events = await scanFileCached<SkillUsageEvent>(file, (raw, mtimeMs) =>
			parseCopilotChatSession(raw, file.endsWith('.jsonl')).map(r => ({
				skill: r.name,
				source: 'copilot',
				timestamp: r.timestamp ?? mtimeMs,
				workspace,
				skillPath: fileUriToPath(r.uri),
			})));
		if (++done % 25 === 0) { onProgress(`Scanning Copilot chat sessions… ${done}/${jobs.length}`); }
		return events;
	});
	const events = results.flat();
	source.events = events.length;
	return { events, source };
}

async function collectClaudeSkillUsage(onProgress: (msg: string) => void): Promise<{ events: SkillUsageEvent[]; slash: SkillUsageEvent[]; source: SkillUsageSource }> {
	const root = path.join(claudeConfigDir(), 'projects');
	const source: SkillUsageSource = { label: 'Claude Code transcripts', path: root, found: false, files: 0, events: 0 };

	// <project>/<session>.jsonl, plus <project>/<session>/subagents/*.jsonl
	const files: string[] = [];
	const walk = async (dir: string, depth: number): Promise<void> => {
		files.push(...await listFilesSafe(dir, n => n.endsWith('.jsonl')));
		if (depth > 0) {
			for (const sub of await listDirsSafe(dir)) { await walk(sub, depth - 1); }
		}
	};
	await walk(root, 3);
	source.found = files.length > 0;
	source.files = files.length;
	onProgress(`Scanning Claude Code transcripts… (${files.length} files)`);

	const results = await mapWithConcurrency(files, 8, file => scanFileCached(file, raw =>
		raw.includes(CLAUDE_SKILL_TOOL_MARKER) || raw.includes(CLAUDE_SLASH_MARKER)
			? raw.split('\n').flatMap(parseClaudeTranscriptLine)
			: []));

	// A tool_use id seen twice (e.g. a resumed session copies history) counts once.
	const seenToolIds = new Set<string>();
	const events: SkillUsageEvent[] = [];
	const slash: SkillUsageEvent[] = [];
	for (const hit of results.flat()) {
		const event: SkillUsageEvent = { skill: hit.skill, source: 'claude', timestamp: hit.timestamp, workspace: hit.cwd };
		if (hit.slash) {
			slash.push(event);
		} else if (!hit.id || !seenToolIds.has(hit.id)) {
			if (hit.id) { seenToolIds.add(hit.id); }
			events.push(event);
		}
	}
	return { events, slash, source };
}

export async function collectSkillUsage(workspaceRoot: string | undefined, userDir: string | undefined, onProgress: (msg: string) => void): Promise<SkillUsageSnapshot> {
	onProgress('Reading installed skills and Claude Code counters…');
	const installed = discoverInstalledSkills(workspaceRoot);
	const counters = readClaudeUsageCounters();

	const copilot = await collectCopilotSkillUsage(userDir, onProgress);
	const claude = await collectClaudeSkillUsage(onProgress);

	// Slash commands are only skill uses when the name is a known skill.
	const known = new Set<string>([
		...installed.map(s => s.name),
		...Object.keys(counters.skills),
		...claude.events.map(e => e.skill),
	]);
	const claudeEvents = [...claude.events, ...claude.slash.filter(e => known.has(e.skill))];
	claude.source.events = claudeEvents.length;

	// Copilot built-in skills (shipped inside the Copilot Chat extension) only
	// show up once used; list them so their rows can be labelled.
	const installedDirs = new Set(installed.map(s => path.normalize(s.dir).toLowerCase()));
	for (const e of copilot.events) {
		if (!e.skillPath) { continue; }
		const dir = path.dirname(e.skillPath);
		const norm = path.normalize(dir).toLowerCase();
		if (installedDirs.has(norm) || !/[\\/]extensions[\\/]/i.test(dir)) { continue; }
		installedDirs.add(norm);
		installed.push({ name: e.skill, dir, file: e.skillPath, scope: 'builtin', location: 'Copilot Chat built-in' });
	}

	return {
		generatedAt: Date.now(),
		currentWorkspace: workspaceRoot,
		events: [...copilot.events, ...claudeEvents].sort((a, b) => a.timestamp - b.timestamp),
		installed,
		claudeSkillCounters: counters.skills,
		claudePlugins: Object.entries(counters.plugins).map(([name, c]) => ({ name, usageCount: c.usageCount ?? 0, lastUsedAt: c.lastUsedAt })),
		sources: [
			copilot.source,
			claude.source,
			{ label: 'Claude Code usage counters (skillUsage / pluginUsage)', path: counters.file, found: counters.found, files: counters.found ? 1 : 0, events: Object.keys(counters.skills).length },
		],
	};
}

// Claude Code commands the monitor can launch in a terminal.
const CLAUDE_USAGE_COMMANDS = ['/skill-doctor', '/doctor', '/plugin', '/usage'];

class SkillUsagePanel {
	public static currentPanel: SkillUsagePanel | undefined;
	/** VS Code user data dir (…/Code/User), derived from the extension's global storage on activation. */
	public static userDataDir: string | undefined;
	private static readonly viewType = 'copilotSkillUsage';

	private readonly _panel: vscode.WebviewPanel;
	private readonly _disposables: vscode.Disposable[] = [];
	private _allowedPaths = new Set<string>();
	private _scanning = false;

	public static createOrShow(workspaceRoot?: string): void {
		if (SkillUsagePanel.currentPanel) {
			SkillUsagePanel.currentPanel._panel.reveal(vscode.ViewColumn.One);
			void SkillUsagePanel.currentPanel._scan(workspaceRoot);
			return;
		}
		const panel = vscode.window.createWebviewPanel(
			SkillUsagePanel.viewType,
			'Skill Usage Monitor',
			vscode.ViewColumn.One,
			{ enableScripts: true, retainContextWhenHidden: true },
		);
		SkillUsagePanel.currentPanel = new SkillUsagePanel(panel, workspaceRoot);
	}

	private constructor(panel: vscode.WebviewPanel, workspaceRoot?: string) {
		this._panel = panel;
		this._panel.webview.html = this._getHtml();
		this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
		this._panel.webview.onDidReceiveMessage(async (msg) => {
			switch (msg.type) {
				case 'ready':
				case 'refresh':
					await this._scan(workspaceRoot);
					break;
				case 'openFile': {
					const p = msg.path as string;
					if (!this._allowedPaths.has(p)) { return; }
					try {
						const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(p));
						await vscode.window.showTextDocument(doc);
					} catch (e) {
						vscode.window.showErrorMessage(`Cannot open ${p}: ${(e as Error).message}`);
					}
					break;
				}
				case 'runClaudeCommand': {
					const cmd = msg.command as string;
					if (!CLAUDE_USAGE_COMMANDS.includes(cmd)) { return; }
					const terminal = vscode.window.createTerminal({ name: `Claude Code ${cmd}`, cwd: workspaceRoot });
					terminal.show();
					terminal.sendText(`claude "${cmd}"`);
					break;
				}
			}
		}, null, this._disposables);
	}

	private async _scan(workspaceRoot?: string): Promise<void> {
		if (this._scanning) { return; }
		this._scanning = true;
		const webview = this._panel.webview;
		try {
			const snapshot = await collectSkillUsage(workspaceRoot, SkillUsagePanel.userDataDir, message => {
				webview.postMessage({ type: 'progress', message });
			});
			this._allowedPaths = new Set([
				...snapshot.installed.map(s => s.file),
				...snapshot.events.filter(e => e.skillPath).map(e => e.skillPath as string),
			]);
			webview.postMessage({ type: 'data', snapshot });
		} catch (e) {
			webview.postMessage({ type: 'error', message: (e as Error).message });
		} finally {
			this._scanning = false;
		}
	}

	public dispose(): void {
		SkillUsagePanel.currentPanel = undefined;
		this._panel.dispose();
		while (this._disposables.length) { this._disposables.pop()?.dispose(); }
	}

	private _getHtml(): string {
		const nonce = getNonce();
		const commandsJson = JSON.stringify(CLAUDE_USAGE_COMMANDS);
		return /* html */`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    :root { --c-copilot: #4fc1ff; --c-claude: #d97757; --c-ok: #4ec9b0; --c-warn: #f0c040; }
    body {
      margin: 0; padding: 0 28px 56px 28px;
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
    }
    .su-header {
      padding: 20px 0 14px 0;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      margin-bottom: 16px;
      display: flex; align-items: baseline; gap: 14px; flex-wrap: wrap;
    }
    .su-title { margin: 0; font-size: 17px; font-weight: 700; }
    .su-meta  { font-size: 12px; color: var(--vscode-descriptionForeground); }
    /* toolbar */
    .su-toolbar { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; margin-bottom: 16px; font-size: 12px; }
    .su-toolbar label { color: var(--vscode-descriptionForeground); display: flex; gap: 6px; align-items: center; }
    .su-toolbar select {
      font-size: 12px; padding: 2px 4px;
      background: var(--vscode-dropdown-background); color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border, transparent); border-radius: 2px;
    }
    .su-btn {
      font-size: 12px; font-weight: 600; padding: 4px 14px;
      border-radius: 3px; cursor: pointer; border: 1px solid transparent;
      background: var(--vscode-button-background, #0078d4);
      color: var(--vscode-button-foreground, #fff);
    }
    .su-btn:hover { background: var(--vscode-button-hoverBackground, #026ec1); }
    .su-btn.secondary {
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #fff);
    }
    .su-btn.secondary:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }
    .su-btn:disabled { opacity: .5; cursor: default; }
    .su-status { font-size: 12px; color: var(--vscode-descriptionForeground); }
    /* tiles */
    .su-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 20px; }
    .su-tile {
      padding: 10px 14px; border-radius: 6px;
      background: var(--vscode-sideBar-background, rgba(0,0,0,.12));
      border: 1px solid var(--vscode-panel-border, #333);
    }
    .su-tile-val { font-size: 22px; font-weight: 700; }
    .su-tile-lbl { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
    .su-tile-sub { font-size: 11px; margin-top: 4px; }
    /* section headers */
    .su-cat-hdr {
      font-size: 11px; font-weight: 700; text-transform: uppercase;
      letter-spacing: .08em; margin: 24px 0 8px 0; padding-bottom: 4px;
      border-bottom: 1px solid var(--vscode-panel-border, #444);
      color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
      opacity: .85;
    }
    .su-note { font-size: 11px; color: var(--vscode-descriptionForeground); margin: 4px 0 10px 0; line-height: 1.5; }
    /* activity chart */
    .su-chart { display: flex; align-items: flex-end; gap: 2px; height: 110px; padding: 4px 0; border-bottom: 1px solid var(--vscode-panel-border, #444); }
    .su-bar { flex: 1; display: flex; flex-direction: column-reverse; min-width: 2px; height: 100%; }
    .su-bar:hover { background: var(--vscode-list-hoverBackground); }
    .su-seg-copilot { background: var(--c-copilot); }
    .su-seg-claude  { background: var(--c-claude); }
    .su-axis { display: flex; justify-content: space-between; font-size: 10px; color: var(--vscode-descriptionForeground); margin-top: 3px; }
    .su-legend { display: flex; gap: 14px; font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 6px; }
    .su-dot { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
    /* table */
    table.su-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .su-table th {
      text-align: left; font-weight: 600; font-size: 11px; padding: 5px 6px;
      color: var(--vscode-descriptionForeground);
      border-bottom: 1px solid var(--vscode-panel-border, #444);
      cursor: pointer; user-select: none; white-space: nowrap;
    }
    .su-table th.num, .su-table td.num { text-align: right; }
    .su-table th.sorted { color: var(--vscode-foreground); }
    .su-table td { padding: 5px 6px; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,.15)); vertical-align: top; }
    .su-table tr:hover td { background: var(--vscode-list-hoverBackground); }
    .su-name { font-weight: 600; }
    .su-link { color: var(--vscode-textLink-foreground); cursor: pointer; }
    .su-link:hover { text-decoration: underline; }
    .su-usebar { display: inline-flex; height: 6px; width: 80px; border-radius: 2px; overflow: hidden; background: rgba(128,128,128,.15); vertical-align: middle; margin-left: 6px; }
    .su-badge {
      display: inline-block; font-size: 9px; font-weight: 700;
      padding: 1px 5px; border-radius: 3px; margin: 0 3px 2px 0;
      text-transform: uppercase; letter-spacing: .03em; white-space: nowrap;
    }
    .b-workspace { background: rgba(0,122,204,.15); color: #4fc1ff; border: 1px solid rgba(0,122,204,.3); }
    .b-personal  { background: rgba(180,100,220,.15); color: #d7a0f7; border: 1px solid rgba(180,100,220,.3); }
    .b-plugin    { background: rgba(217,119,87,.15); color: #e8a080; border: 1px solid rgba(217,119,87,.35); }
    .b-builtin   { background: rgba(128,128,128,.15); color: var(--vscode-descriptionForeground); border: 1px solid rgba(128,128,128,.3); }
    .b-elsewhere { background: transparent; color: var(--vscode-descriptionForeground); border: 1px dashed rgba(128,128,128,.5); }
    .b-unused    { background: rgba(240,192,64,.12); color: var(--c-warn); border: 1px solid rgba(240,192,64,.35); }
    .muted { color: var(--vscode-descriptionForeground); }
    /* command cards */
    .su-cmds { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }
    .su-cmd {
      padding: 10px 12px; border-radius: 6px;
      border: 1px solid var(--vscode-panel-border, #333);
      display: flex; flex-direction: column; gap: 6px;
    }
    .su-cmd code { font-family: var(--vscode-editor-font-family, monospace); font-weight: 700; font-size: 13px; }
    .su-cmd p { margin: 0; font-size: 11px; color: var(--vscode-descriptionForeground); line-height: 1.5; flex: 1; }
    .su-cmd .su-btn { align-self: flex-start; }
    .su-sources td { font-size: 11px; }
    .su-path { font-family: var(--vscode-editor-font-family, monospace); font-size: 11px; color: var(--vscode-descriptionForeground); word-break: break-all; }
    .su-empty { padding: 14px 0; color: var(--vscode-descriptionForeground); font-size: 12px; }
  </style>
</head>
<body>
  <div class="su-header">
    <h1 class="su-title">📈 Skill Usage Monitor</h1>
    <span class="su-meta" id="suMeta"></span>
  </div>

  <div class="su-toolbar">
    <label>Period
      <select id="selPeriod">
        <option value="7">Last 7 days</option>
        <option value="30" selected>Last 30 days</option>
        <option value="90">Last 90 days</option>
        <option value="365">Last 12 months</option>
        <option value="0">All time</option>
      </select>
    </label>
    <label>Agent
      <select id="selSource">
        <option value="all">Copilot + Claude Code</option>
        <option value="copilot">GitHub Copilot</option>
        <option value="claude">Claude Code</option>
      </select>
    </label>
    <label>Workspace
      <select id="selWorkspace">
        <option value="all">All workspaces</option>
        <option value="current">Current workspace</option>
      </select>
    </label>
    <button class="su-btn" id="btnRefresh">↻ Refresh</button>
    <span class="su-status" id="suStatus">Scanning…</span>
  </div>

  <div id="suContent"><div class="su-empty">Scanning local usage logs…</div></div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const CLAUDE_COMMANDS = ${commandsJson};
    const DAY = 86400000;
    let snapshot = null;
    let sortKey = 'uses', sortDir = -1;

    function esc(s) {
      return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }
    function samePath(a, b) {
      const norm = (p) => p.replace(/[\\\\/]+/g, '/').replace(/\\/$/, '').toLowerCase();
      return !!a && !!b && norm(a) === norm(b);
    }
    function baseName(p) {
      const parts = String(p).split(/[\\\\/]/).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : p;
    }
    function fmtAgo(t) {
      if (!t) { return '—'; }
      const d = Math.floor((Date.now() - t) / DAY);
      if (d <= 0) { return 'today'; }
      if (d === 1) { return 'yesterday'; }
      if (d < 60) { return d + ' days ago'; }
      return new Date(t).toLocaleDateString();
    }
    function fmtDate(t) { return t ? new Date(t).toLocaleString() : ''; }

    function filters() {
      const days = Number(document.getElementById('selPeriod').value);
      return {
        days,
        cutoff: days ? Date.now() - days * DAY : 0,
        source: document.getElementById('selSource').value,
        currentOnly: document.getElementById('selWorkspace').value === 'current',
      };
    }

    function filteredEvents(f) {
      return snapshot.events.filter(e =>
        e.timestamp >= f.cutoff &&
        (f.source === 'all' || e.source === f.source) &&
        (!f.currentOnly || samePath(e.workspace, snapshot.currentWorkspace)));
    }

    function buildRows(f, events) {
      const rows = new Map();
      const row = (name) => {
        if (!rows.has(name)) {
          rows.set(name, { name, copilot: 0, claude: 0, last: 0, workspaces: new Set(), installed: [], usedPaths: new Set(), counter: null });
        }
        return rows.get(name);
      };
      for (const e of events) {
        const r = row(e.skill);
        r[e.source]++;
        r.last = Math.max(r.last, e.timestamp);
        if (e.workspace) { r.workspaces.add(e.workspace); }
        if (e.skillPath) { r.usedPaths.add(e.skillPath); }
      }
      for (const s of snapshot.installed) {
        if (s.scope === 'builtin' && !rows.has(s.name)) { continue; }
        row(s.name).installed.push(s);
      }
      if (f.source !== 'copilot') {
        for (const [name, c] of Object.entries(snapshot.claudeSkillCounters)) {
          const r = row(name);
          r.counter = c;
          // The all-time counter is not per-workspace, so it can't vouch for "current workspace".
          if (!f.currentOnly && c.lastUsedAt && c.lastUsedAt >= f.cutoff) { r.last = Math.max(r.last, c.lastUsedAt); }
        }
      }
      for (const r of rows.values()) {
        r.uses = r.copilot + r.claude;
        r.unused = r.uses === 0 && !(r.last && r.last >= f.cutoff) && r.installed.some(s => s.scope !== 'builtin');
      }
      return Array.from(rows.values()).filter(r => r.uses > 0 || r.installed.length > 0 || (r.counter && r.counter.usageCount > 0));
    }

    function renderTiles(f, events, rows) {
      const copilot = events.filter(e => e.source === 'copilot').length;
      const claude = events.length - copilot;
      const used = rows.filter(r => r.uses > 0).length;
      const installed = rows.filter(r => r.installed.some(s => s.scope !== 'builtin')).length;
      const unused = rows.filter(r => r.unused).length;
      const top = rows.slice().sort((a, b) => b.uses - a.uses)[0];
      return '<div class="su-tiles">' +
        tile(events.length, 'skill loads', '<span style="color:var(--c-copilot)">' + copilot + ' Copilot</span> · <span style="color:var(--c-claude)">' + claude + ' Claude</span>') +
        tile(used, 'distinct skills used', top && top.uses ? 'top: <strong>' + esc(top.name) + '</strong> (' + top.uses + ')' : '') +
        tile(installed, 'installed skills', 'workspace + personal + plugins') +
        tile(unused, 'installed but unused', unused ? '<span style="color:var(--c-warn)">candidates for cleanup</span>' : '<span style="color:var(--c-ok)">every skill was used</span>') +
        '</div>';
      function tile(v, lbl, sub) {
        return '<div class="su-tile"><div class="su-tile-val">' + v + '</div><div class="su-tile-lbl">' + lbl + '</div>' +
          (sub ? '<div class="su-tile-sub">' + sub + '</div>' : '') + '</div>';
      }
    }

    function renderChart(f, events) {
      if (!events.length) { return ''; }
      const end = Date.now();
      const start = f.cutoff || events[0].timestamp;
      const spanDays = Math.max(1, Math.ceil((end - start) / DAY));
      const bucketDays = spanDays <= 92 ? 1 : spanDays <= 400 ? 7 : 30;
      const n = Math.ceil(spanDays / bucketDays);
      const buckets = Array.from({ length: n }, () => ({ copilot: 0, claude: 0 }));
      for (const e of events) {
        const i = Math.min(n - 1, Math.max(0, Math.floor((e.timestamp - (end - n * bucketDays * DAY)) / (bucketDays * DAY))));
        buckets[i][e.source]++;
      }
      const max = Math.max(1, ...buckets.map(b => b.copilot + b.claude));
      const unit = bucketDays === 1 ? 'day' : bucketDays === 7 ? 'week' : 'month';
      let html = '<div class="su-cat-hdr">Activity <span style="font-weight:400;opacity:.7">(per ' + unit + ')</span></div><div class="su-chart">';
      buckets.forEach((b, i) => {
        const from = new Date(end - (n - i) * bucketDays * DAY);
        const tip = from.toLocaleDateString() + ' — ' + b.copilot + ' Copilot, ' + b.claude + ' Claude Code';
        html += '<div class="su-bar" title="' + esc(tip) + '">' +
          '<div class="su-seg-copilot" style="height:' + (b.copilot / max * 100) + '%"></div>' +
          '<div class="su-seg-claude" style="height:' + (b.claude / max * 100) + '%"></div></div>';
      });
      html += '</div><div class="su-axis"><span>' + new Date(end - n * bucketDays * DAY).toLocaleDateString() + '</span><span>peak ' + max + ' / ' + unit + '</span><span>today</span></div>';
      html += '<div class="su-legend"><span><span class="su-dot" style="background:var(--c-copilot)"></span>GitHub Copilot</span><span><span class="su-dot" style="background:var(--c-claude)"></span>Claude Code</span></div>';
      return html;
    }

    function whereBadges(r) {
      let html = '';
      const seen = new Set();
      for (const s of r.installed) {
        const key = s.scope + s.location;
        if (seen.has(key)) { continue; }
        seen.add(key);
        html += '<span class="su-badge b-' + s.scope + '" title="' + esc(s.dir) + '">' + esc(s.scope === 'builtin' ? 'built-in' : s.scope) + '</span>';
      }
      if (!r.installed.length) {
        const paths = Array.from(r.usedPaths);
        html += '<span class="su-badge b-elsewhere" title="' + esc(paths.join('\\n') || 'Not installed here') + '">' + (paths.length ? 'other workspace' : 'not installed here') + '</span>';
      }
      if (r.unused) { html += '<span class="su-badge b-unused">unused</span>'; }
      return html;
    }

    function renderTable(f, rows) {
      const cols = [
        ['name', 'Skill', ''],
        ['where', 'Installed', ''],
        ['uses', 'Uses', 'num'],
        ['copilot', 'Copilot', 'num'],
        ['claude', 'Claude', 'num'],
        ['counter', 'Claude all-time', 'num'],
        ['last', 'Last used', ''],
        ['workspaces', 'Workspaces', ''],
      ];
      const val = (r, k) => k === 'name' ? r.name.toLowerCase()
        : k === 'where' ? (r.installed[0] ? r.installed[0].scope : 'zz')
        : k === 'counter' ? (r.counter ? r.counter.usageCount : -1)
        : k === 'workspaces' ? r.workspaces.size
        : r[k];
      rows.sort((a, b) => {
        const x = val(a, sortKey), y = val(b, sortKey);
        if (x < y) { return -sortDir; }
        if (x > y) { return sortDir; }
        return (b.last - a.last) || a.name.localeCompare(b.name);
      });
      const max = Math.max(1, ...rows.map(r => r.uses));
      let html = '<div class="su-cat-hdr">Skills <span style="font-weight:400;opacity:.7">(' + rows.length + ')</span></div>';
      if (!rows.length) { return html + '<div class="su-empty">No skills installed or used for this selection.</div>'; }
      html += '<table class="su-table"><thead><tr>';
      for (const [k, lbl, cls] of cols) {
        const arrow = sortKey === k ? (sortDir < 0 ? ' ▾' : ' ▴') : '';
        html += '<th class="' + cls + (sortKey === k ? ' sorted' : '') + '" data-sort="' + k + '">' + lbl + arrow + '</th>';
      }
      html += '</tr></thead><tbody>';
      for (const r of rows) {
        const file = r.installed.length ? r.installed[0].file : (r.usedPaths.size ? Array.from(r.usedPaths)[0] : '');
        const name = file
          ? '<span class="su-link su-name" data-open="' + esc(file) + '">' + esc(r.name) + '</span>'
          : '<span class="su-name">' + esc(r.name) + '</span>';
        const wsList = Array.from(r.workspaces);
        html += '<tr>' +
          '<td>' + name + '</td>' +
          '<td>' + whereBadges(r) + '</td>' +
          '<td class="num">' + r.uses +
            '<span class="su-usebar"><span class="su-seg-copilot" style="width:' + (r.copilot / max * 100) + '%"></span><span class="su-seg-claude" style="width:' + (r.claude / max * 100) + '%"></span></span></td>' +
          '<td class="num">' + (r.copilot || '<span class="muted">0</span>') + '</td>' +
          '<td class="num">' + (r.claude || '<span class="muted">0</span>') + '</td>' +
          '<td class="num">' + (r.counter ? r.counter.usageCount : '<span class="muted">—</span>') + '</td>' +
          '<td title="' + esc(fmtDate(r.last)) + '">' + (r.last ? fmtAgo(r.last) : '<span class="muted">never</span>') + '</td>' +
          '<td title="' + esc(wsList.join('\\n')) + '">' + (wsList.length ? esc(wsList.slice(0, 2).map(baseName).join(', ')) + (wsList.length > 2 ? ' +' + (wsList.length - 2) : '') : '<span class="muted">—</span>') + '</td>' +
          '</tr>';
      }
      html += '</tbody></table>';
      html += '<div class="su-note">Uses = skill loads in the selected period, read from local logs. Copilot counts one load per chat request; Claude Code counts each Skill tool call or /skill command. ' +
        '"Claude all-time" is the counter Claude Code keeps in ~/.claude.json — it can exceed the transcript count because transcripts are pruned after cleanupPeriodDays (30 days by default).</div>';
      return html;
    }

    function renderPlugins() {
      const plugins = snapshot.claudePlugins.slice().sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
      if (!plugins.length) { return ''; }
      let html = '<div class="su-cat-hdr">Claude Code plugins <span style="font-weight:400;opacity:.7">(' + plugins.length + ')</span></div>';
      html += '<table class="su-table"><thead><tr><th>Plugin</th><th class="num">Uses</th><th>Last activity</th><th>Status</th></tr></thead><tbody>';
      for (const p of plugins) {
        const stale = !p.usageCount || !p.lastUsedAt || Date.now() - p.lastUsedAt > 30 * DAY;
        html += '<tr><td class="su-name">' + esc(p.name) + '</td><td class="num">' + p.usageCount + '</td>' +
          '<td title="' + esc(fmtDate(p.lastUsedAt)) + '">' + fmtAgo(p.lastUsedAt) + '</td>' +
          '<td>' + (stale ? '<span class="su-badge b-unused">not used recently</span>' : '<span class="su-badge b-workspace">active</span>') + '</td></tr>';
      }
      html += '</tbody></table><div class="su-note">From pluginUsage in ~/.claude.json — the same data /plugin uses for its "Not used recently" label.</div>';
      return html;
    }

    function renderCommands() {
      const info = {
        '/skill-doctor': 'Health report for your skills, including a "Find unused skills" section.',
        '/doctor': 'Installation diagnostics; lists plugins that are not being used.',
        '/plugin': 'Plugin manager; flags plugins as "Not used recently".',
        '/usage': 'Pro / Max / Team / Enterprise plans: share of recent usage attributed to skills, subagents, plugins and MCP servers.',
      };
      let html = '<div class="su-cat-hdr">Claude Code built-in reports</div>';
      html += '<div class="su-note">These interactive commands read the same local data. Each button opens a terminal and starts <code>claude</code> with the command (requires the Claude Code CLI on PATH).</div>';
      html += '<div class="su-cmds">';
      for (const cmd of CLAUDE_COMMANDS) {
        html += '<div class="su-cmd"><code>' + esc(cmd) + '</code><p>' + esc(info[cmd] || '') + '</p>' +
          '<button class="su-btn secondary" data-cmd="' + esc(cmd) + '">▶ Run in terminal</button></div>';
      }
      return html + '</div>';
    }

    function renderSources() {
      let html = '<div class="su-cat-hdr">Data sources</div><table class="su-table su-sources"><tbody>';
      for (const s of snapshot.sources) {
        html += '<tr><td>' + (s.found ? '<span style="color:var(--c-ok)">✓</span>' : '<span class="muted">·</span>') + '</td>' +
          '<td>' + esc(s.label) + '<div class="su-path">' + esc(s.path) + '</div></td>' +
          '<td class="num">' + (s.found ? s.files + ' file' + (s.files !== 1 ? 's' : '') : 'not found') + '</td>' +
          '<td class="num">' + s.events + ' record' + (s.events !== 1 ? 's' : '') + '</td></tr>';
      }
      return html + '</tbody></table><div class="su-note">Everything is read locally; nothing leaves your machine.</div>';
    }

    function render() {
      if (!snapshot) { return; }
      const f = filters();
      const events = filteredEvents(f);
      const rows = buildRows(f, events);
      document.getElementById('suContent').innerHTML =
        renderTiles(f, events, rows) + renderChart(f, events) + renderTable(f, rows) +
        (f.source !== 'copilot' ? renderPlugins() : '') + renderCommands() + renderSources();
      document.getElementById('suMeta').textContent =
        (snapshot.currentWorkspace ? 'Workspace: ' + baseName(snapshot.currentWorkspace) + '  ·  ' : '') +
        'Scanned: ' + new Date(snapshot.generatedAt).toLocaleString();
    }

    document.getElementById('suContent').addEventListener('click', (ev) => {
      const t = ev.target.closest('[data-sort],[data-open],[data-cmd]');
      if (!t) { return; }
      if (t.dataset.sort) {
        if (sortKey === t.dataset.sort) { sortDir = -sortDir; }
        else { sortKey = t.dataset.sort; sortDir = t.dataset.sort === 'name' || t.dataset.sort === 'where' ? 1 : -1; }
        render();
      } else if (t.dataset.open) {
        vscode.postMessage({ type: 'openFile', path: t.dataset.open });
      } else if (t.dataset.cmd) {
        vscode.postMessage({ type: 'runClaudeCommand', command: t.dataset.cmd });
      }
    });
    for (const id of ['selPeriod', 'selSource', 'selWorkspace']) {
      document.getElementById(id).addEventListener('change', render);
    }
    document.getElementById('btnRefresh').addEventListener('click', () => {
      document.getElementById('btnRefresh').disabled = true;
      document.getElementById('suStatus').textContent = 'Scanning…';
      vscode.postMessage({ type: 'refresh' });
    });

    window.addEventListener('message', (ev) => {
      const msg = ev.data;
      switch (msg.type) {
        case 'progress':
          document.getElementById('suStatus').textContent = msg.message;
          break;
        case 'data':
          snapshot = msg.snapshot;
          document.getElementById('btnRefresh').disabled = false;
          document.getElementById('suStatus').textContent = snapshot.events.length + ' skill loads found';
          if (!snapshot.currentWorkspace) { document.getElementById('selWorkspace').disabled = true; }
          render();
          break;
        case 'error':
          document.getElementById('btnRefresh').disabled = false;
          document.getElementById('suStatus').textContent = 'Scan failed: ' + msg.message;
          break;
      }
    });

    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
	}
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext) {
	const provider = new CopilotChecksViewProvider(context.extensionUri);
	// <user dir>/globalStorage/<extension id> → <user dir> (handles Insiders, portable installs, …)
	SkillUsagePanel.userDataDir = path.dirname(path.dirname(context.globalStorageUri.fsPath));

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(
			CopilotChecksViewProvider.viewType,
			provider,
		),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('salesforce-copilot-inspector.refresh', () => {
			provider.refresh();
		}),
		vscode.commands.registerCommand('salesforce-copilot-inspector.openSkillUsage', () => {
			SkillUsagePanel.createOrShow(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
		}),
	);

	// Dispose editor panels when the extension deactivates
	context.subscriptions.push({
		dispose: () => SfSkillsPanel.currentPanel?.dispose(),
	});
	context.subscriptions.push({
		dispose: () => SummaryPanel.currentPanel?.dispose(),
	});
	context.subscriptions.push({
		dispose: () => SkillUsagePanel.currentPanel?.dispose(),
	});
	// Kill any "Run Server" test instances when the extension deactivates.
	context.subscriptions.push({
		dispose: () => provider.disposeRunningServers(),
	});
}

export function deactivate() {}

