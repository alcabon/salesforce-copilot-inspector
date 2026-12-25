import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	getNonce,
	parseFrontmatterBlockLocal,
	parseMetadataBlockLocal,
	parseSkillMdContent,
	validateSkillLocal,
	getTemplate,
	getCheckDescription,
	extractCopilotSkillReads,
	parseCopilotChatSession,
	parseClaudeTranscriptLine,
	deleteTargetFor,
	CATEGORY_HELP,
	readSfdxProjectInfo,
	getProjectInitFiles,
	previewProjectInit,
	createProjectInitFiles,
	MCP_DISCOVER_HELP,
	MCP_INSTALL_HELP,
	MCP_TOOLSETS,
	buildLiveToolsets,
	checkMcpPrerequisites,
	explainMcpServerFailure,
	isSupportedNodeVersion,
	installMcpServer,
	isSafeOrgName,
	mergeMcpConfig,
	readOrgAccess,
	redactAccessTokens,
	resolveOrgFromCliOutput,
	type CheckResult,
	type McpInstallTarget,
	type SfRunResult,
} from '../extension';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Creates a temporary directory and returns its path. Caller must clean up. */
function makeTempDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'ghcc-test-'));
}

/** Writes a SKILL.md file with the given content into <tmpDir>/<skillName>/SKILL.md. */
function makeSkillDir(tmpDir: string, skillName: string, content: string): string {
	const dir = path.join(tmpDir, skillName);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf8');
	return dir;
}

/** Minimal valid SKILL.md content for a given skill name. */
function validSkillContent(skillName: string, extraWords = ''): string {
	const desc = `Use this skill when you need to do ${skillName} tasks across your codebase effectively ${extraWords}`.trim();
	// pad to at least 20 words
	const words = desc.split(/\s+/);
	let padded = desc;
	let i = 0;
	while (padded.split(/\s+/).length < 20) { padded += ` word${i++}`; }
	return [
		'---',
		`name: "${skillName}"`,
		`description: "${padded}"`,
		'metadata:',
		'  version: "1.0"',
		'---',
		'',
		'## Instructions',
		'',
		'Do the thing.',
	].join('\n');
}

// ---------------------------------------------------------------------------
// getNonce
// ---------------------------------------------------------------------------

suite('getNonce', () => {
	test('returns a 32-character string', () => {
		assert.strictEqual(getNonce().length, 32);
	});

	test('contains only alphanumeric characters', () => {
		const nonce = getNonce();
		assert.match(nonce, /^[A-Za-z0-9]{32}$/);
	});

	test('each call returns a different value', () => {
		const a = getNonce();
		const b = getNonce();
		// Not guaranteed but practically always true with 32 random chars
		assert.notStrictEqual(a, b);
	});
});

// ---------------------------------------------------------------------------
// parseFrontmatterBlockLocal
// ---------------------------------------------------------------------------

suite('parseFrontmatterBlockLocal', () => {
	test('returns null when there is no frontmatter', () => {
		assert.strictEqual(parseFrontmatterBlockLocal('# Just a heading\n\nBody.'), null);
	});

	test('returns null for an unclosed frontmatter block', () => {
		assert.strictEqual(parseFrontmatterBlockLocal('---\nname: "foo"\n'), null);
	});

	test('parses a simple frontmatter block', () => {
		const content = '---\nname: "foo"\n---\nBody text';
		const result = parseFrontmatterBlockLocal(content);
		assert.ok(result !== null);
		assert.strictEqual(result.raw, 'name: "foo"');
	});

	test('fullMatchLen equals the byte length of the frontmatter block including delimiters', () => {
		const frontmatter = '---\nname: "foo"\n---\n';
		const content = frontmatter + 'Body text';
		const result = parseFrontmatterBlockLocal(content);
		assert.ok(result !== null);
		assert.strictEqual(result.fullMatchLen, frontmatter.length);
	});

	test('handles multi-line frontmatter', () => {
		const content = [
			'---',
			'name: "my-skill"',
			'description: "A test skill"',
			'---',
			'Body',
		].join('\n') + '\n';
		const result = parseFrontmatterBlockLocal(content);
		assert.ok(result !== null);
		assert.ok(result.raw.includes('name: "my-skill"'));
		assert.ok(result.raw.includes('description: "A test skill"'));
	});

	test('handles Windows CRLF line endings', () => {
		const content = '---\r\nname: "foo"\r\n---\r\nBody';
		const result = parseFrontmatterBlockLocal(content);
		assert.ok(result !== null);
		assert.ok(result.raw.includes('name: "foo"'));
	});
});

// ---------------------------------------------------------------------------
// parseMetadataBlockLocal
// ---------------------------------------------------------------------------

suite('parseMetadataBlockLocal', () => {
	test('returns null when no metadata key is present', () => {
		assert.strictEqual(parseMetadataBlockLocal('name: "foo"\ndescription: "bar"'), null);
	});

	test('returns scalar when metadata has an inline value', () => {
		assert.strictEqual(parseMetadataBlockLocal('metadata: something'), 'scalar');
	});

	test('returns list when metadata contains a YAML list', () => {
		const raw = 'metadata:\n  - item1\n  - item2';
		assert.strictEqual(parseMetadataBlockLocal(raw), 'list');
	});

	test('returns a Record with parsed sub-keys', () => {
		const raw = 'metadata:\n  version: "1.0"\n  author: "Alice"';
		const result = parseMetadataBlockLocal(raw);
		assert.ok(result !== null && result !== 'scalar' && result !== 'list');
		assert.strictEqual(result.version, '1.0');
		assert.strictEqual(result.author, 'Alice');
	});

	test('strips surrounding quotes from values', () => {
		const raw = 'metadata:\n  version: "2.5"';
		const result = parseMetadataBlockLocal(raw);
		assert.ok(result !== null && result !== 'scalar' && result !== 'list');
		assert.strictEqual(result.version, '2.5');
	});

	test('returns list for a sequence at the key indentation', () => {
		assert.strictEqual(parseMetadataBlockLocal('metadata:\n- item1\n- item2'), 'list');
	});

	test('treats nested lists inside the map as values, not as a list (forcedotcom/sf-skills layout)', () => {
		const raw = [
			'name: platform-apex-test-run',
			'metadata:',
			'  version: "1.2"',
			'  domains: ["Platform"]',
			'',
			'  relatedSkills:',
			'    - "agentforce-test"',
			'    - "platform-apex-generate"',
			'  cliTools:',
			'    - tool: ["jq"]',
			'      semver: ">=1.6.0"',
			'description: "x"',
		].join('\n');
		const result = parseMetadataBlockLocal(raw);
		assert.ok(result !== null && result !== 'scalar' && result !== 'list');
		assert.strictEqual(result.version, '1.2');
		assert.strictEqual(result.domains, '["Platform"]');
		assert.strictEqual(result.tool, undefined);
		assert.strictEqual(result.semver, undefined);
		assert.strictEqual(result.description, undefined);
	});

	test('stops reading at the next top-level key', () => {
		const raw = 'name: "foo"\nmetadata:\n  version: "1.0"\ndescription: "bar"';
		const result = parseMetadataBlockLocal(raw);
		assert.ok(result !== null && result !== 'scalar' && result !== 'list');
		assert.strictEqual(result.version, '1.0');
		assert.strictEqual(result.description, undefined);
	});
});

// ---------------------------------------------------------------------------
// parseSkillMdContent
// ---------------------------------------------------------------------------

suite('parseSkillMdContent', () => {
	test('returns null frontmatter when there is no --- block', () => {
		const { rawFrontmatter, frontmatter, body } = parseSkillMdContent('# Title\n\nBody text.');
		assert.strictEqual(rawFrontmatter, null);
		assert.strictEqual(frontmatter, null);
		assert.ok(body.includes('Body text'));
	});

	test('correctly splits frontmatter from body', () => {
		const content = '---\nname: "my-skill"\n---\n\nBody here.';
		const { frontmatter, body } = parseSkillMdContent(content);
		assert.ok(frontmatter !== null);
		assert.strictEqual(frontmatter.name, 'my-skill');
		assert.ok(body.includes('Body here.'));
	});

	test('strips quotes from frontmatter values', () => {
		const content = '---\nname: "quoted-name"\ndescription: \'single-quoted\'\n---\nBody';
		const { frontmatter } = parseSkillMdContent(content);
		assert.ok(frontmatter !== null);
		assert.strictEqual(frontmatter.name, 'quoted-name');
		assert.strictEqual(frontmatter.description, 'single-quoted');
	});

	test('body does not contain frontmatter content', () => {
		const content = '---\nname: "x"\n---\nReal body';
		const { body } = parseSkillMdContent(content);
		assert.ok(!body.includes('name: "x"'));
		assert.ok(body.includes('Real body'));
	});

	test('handles empty body after frontmatter', () => {
		const content = '---\nname: "x"\n---\n';
		const { frontmatter, body } = parseSkillMdContent(content);
		assert.ok(frontmatter !== null);
		assert.strictEqual(body.trim(), '');
	});
});

// ---------------------------------------------------------------------------
// validateSkillLocal
// ---------------------------------------------------------------------------

suite('validateSkillLocal', () => {
	let tmpDir: string;

	setup(() => { tmpDir = makeTempDir(); });
	teardown(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

	test('errors when the directory does not exist', () => {
		const result = validateSkillLocal('my-skill', path.join(tmpDir, 'nonexistent'));
		assert.ok(result.errors.length > 0);
		assert.ok(result.errors[0].includes('not found'));
	});

	test('errors when SKILL.md is missing from the directory', () => {
		const dir = path.join(tmpDir, 'my-skill');
		fs.mkdirSync(dir);
		const result = validateSkillLocal('my-skill', dir);
		assert.ok(result.errors.some(e => e.includes('SKILL.md not found')));
	});

	test('passes a fully valid skill with no errors or warnings (except gerund)', () => {
		// Use a gerund name to avoid warnings
		const skillName = 'generating-apex-tests';
		const content = validSkillContent(skillName);
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.deepStrictEqual(result.errors, []);
	});

	test('errors when name field mismatches directory name', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			'name: "wrong-name"',
			'description: "Use this skill when you need to generate tests for your Apex classes in Salesforce."',
			'metadata:',
			'  version: "1.0"',
			'---',
			'Body text.',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('does not match directory name')));
	});

	test('errors when frontmatter is missing entirely', () => {
		const skillName = 'generating-tests';
		const content = '# Just a heading\n\nBody without frontmatter.';
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('missing or malformed YAML frontmatter')));
	});

	test('errors when name is not kebab-case', () => {
		const skillName = 'MySkill';
		const dir = path.join(tmpDir, skillName);
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, 'SKILL.md'), validSkillContent(skillName), 'utf8');
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('kebab-case')));
	});

	test('errors when name is longer than 64 characters', () => {
		const skillName = 'a'.repeat(65);
		const dir = path.join(tmpDir, skillName);
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, 'SKILL.md'), validSkillContent(skillName), 'utf8');
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('maximum 64')));
	});

	test('warns when description is fewer than 20 words', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			`name: "${skillName}"`,
			'description: "Use this skill when coding."',
			'metadata:',
			'  version: "1.0"',
			'---',
			'Body text.',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.warnings.some(w => w.includes('too short')));
	});

	test('errors when description is not double-quoted', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			`name: "${skillName}"`,
			'description: Use this skill when you need to generate tests for Apex in Salesforce projects fully.',
			'metadata:',
			'  version: "1.0"',
			'---',
			'Body text.',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('double quotes')));
	});

	test('errors when metadata block is missing', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			`name: "${skillName}"`,
			'description: "Use this skill when you need to generate Apex tests for Salesforce projects efficiently."',
			'---',
			'Body text.',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('"metadata:" block')));
	});

	test('errors when version is malformed (not x.y format)', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			`name: "${skillName}"`,
			'description: "Use this skill when you need to generate Apex tests for your Salesforce projects effectively."',
			'metadata:',
			'  version: "v1"',
			'---',
			'Body text.',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('x.y format')));
	});

	test('errors when body is empty', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			`name: "${skillName}"`,
			'description: "Use this skill when you need to generate Apex tests for your Salesforce projects effectively."',
			'metadata:',
			'  version: "1.0"',
			'---',
			'',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some(e => e.includes('body') && e.includes('empty')));
	});

	test('warns when body exceeds 500 lines', () => {
		const skillName = 'generating-apex-tests';
		const longBody = Array.from({ length: 502 }, (_, i) => `Line ${i + 1}`).join('\n');
		const content = validSkillContent(skillName).replace('Do the thing.', longBody);
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.warnings.some(w => w.includes('500')));
	});

	test('errors when metadata is an inline scalar', () => {
		const skillName = 'generating-apex-tests';
		const content = [
			'---',
			`name: "${skillName}"`,
			'description: "Use this skill when you need to generate Apex tests for your Salesforce projects efficiently."',
			'metadata: some-scalar-value',
			'---',
			'Body text.',
		].join('\n');
		const dir = makeSkillDir(tmpDir, skillName, content);
		const result = validateSkillLocal(skillName, dir);
		assert.ok(result.errors.some((e: string) => e.includes('not an inline scalar')));
	});
});

// ---------------------------------------------------------------------------
// getTemplate
// ---------------------------------------------------------------------------

suite('getTemplate', () => {
	test('copilot-instructions template starts with a heading', () => {
		const t = getTemplate('copilot-instructions', '');
		assert.ok(t.startsWith('# Copilot Instructions'));
	});

	test('instructions template includes the name and applyTo frontmatter', () => {
		const t = getTemplate('instructions', 'my-feature');
		assert.ok(t.includes('applyTo:'));
		assert.ok(t.includes('my-feature'));
	});

	test('prompt template includes mode and description frontmatter', () => {
		const t = getTemplate('prompt', 'refactor-helpers');
		assert.ok(t.includes('mode:'));
		assert.ok(t.includes('refactor-helpers'));
	});

	test('agent template includes name, description, and tools frontmatter', () => {
		const t = getTemplate('agent', 'my-agent');
		assert.ok(t.includes('tools:'));
		assert.ok(t.includes('my-agent'));
	});

	test('personal-skill template includes name and description frontmatter', () => {
		const t = getTemplate('personal-skill', 'analyzing-code');
		assert.ok(t.includes('description:'));
		assert.ok(t.includes('analyzing-code'));
	});

	test('hook template is valid JSON', () => {
		const t = getTemplate('hook', 'my-hook');
		assert.doesNotThrow(() => JSON.parse(t));
		const parsed = JSON.parse(t);
		assert.ok(typeof parsed === 'object');
	});

	test('agents-md template includes an AGENTS.md heading', () => {
		const t = getTemplate('agents-md', '');
		assert.ok(t.toLowerCase().includes('agent'));
	});

	test('unknown type returns an empty string or non-null string', () => {
		const t = getTemplate('unknown-type', 'x');
		assert.strictEqual(typeof t, 'string');
	});
});

// ---------------------------------------------------------------------------
// getCheckDescription
// ---------------------------------------------------------------------------

suite('getCheckDescription', () => {
	function makeCheck(id: string, status: CheckResult['status'] = 'ok'): CheckResult {
		return { id, category: 'Test', name: id, status, message: '' };
	}

	test('github-instructions returns a non-empty description', () => {
		const desc = getCheckDescription(makeCheck('github-instructions'));
		assert.ok(desc.length > 0);
		assert.ok(desc.toLowerCase().includes('copilot') || desc.toLowerCase().includes('instruction'));
	});

	test('root-instructions returns a non-empty description', () => {
		const desc = getCheckDescription(makeCheck('root-instructions'));
		assert.ok(desc.length > 0);
	});

	test('instr-* prefix returns scoped instructions description', () => {
		const desc = getCheckDescription(makeCheck('instr-my-file'));
		assert.ok(desc.toLowerCase().includes('scoped') || desc.toLowerCase().includes('instruction'));
	});

	test('skill-personal-* prefix returns personal skill description', () => {
		const desc = getCheckDescription(makeCheck('skill-personal-foo'));
		assert.ok(desc.toLowerCase().includes('personal'));
	});

	test('skill-* prefix returns workspace skill description', () => {
		const desc = getCheckDescription(makeCheck('skill-foo'));
		assert.ok(desc.toLowerCase().includes('skill') || desc.toLowerCase().includes('workspace'));
	});

	test('prompt-* prefix returns prompt description', () => {
		const desc = getCheckDescription(makeCheck('prompt-bar'));
		assert.ok(desc.toLowerCase().includes('prompt'));
	});

	test('agent-* prefix returns agent description', () => {
		const desc = getCheckDescription(makeCheck('agent-baz'));
		assert.ok(desc.toLowerCase().includes('agent'));
	});

	test('agents-md ok returns registry description', () => {
		const desc = getCheckDescription(makeCheck('agents-md', 'ok'));
		assert.ok(desc.toLowerCase().includes('agent'));
	});

	test('agents-md missing returns optional description', () => {
		const desc = getCheckDescription(makeCheck('agents-md', 'missing'));
		assert.ok(desc.toLowerCase().includes('optional') || desc.toLowerCase().includes('not present'));
	});

	test('copilot-ext returns extension description', () => {
		const desc = getCheckDescription(makeCheck('copilot-ext'));
		assert.ok(desc.toLowerCase().includes('copilot'));
	});

	test('copilot-chat-ext returns chat extension description', () => {
		const desc = getCheckDescription(makeCheck('copilot-chat-ext'));
		assert.ok(desc.toLowerCase().includes('chat') || desc.toLowerCase().includes('copilot'));
	});

	test('copilot-hook-* returns hook description', () => {
		const desc = getCheckDescription(makeCheck('copilot-hook-events'));
		assert.ok(desc.toLowerCase().includes('hook') || desc.toLowerCase().includes('lifecycle'));
	});

	test('workspace-settings returns settings description', () => {
		const desc = getCheckDescription(makeCheck('workspace-settings'));
		assert.ok(desc.toLowerCase().includes('settings'));
	});

	test('unknown id returns an empty string', () => {
		const desc = getCheckDescription(makeCheck('completely-unknown-id-xyz'));
		assert.strictEqual(desc, '');
	});
});

// ---------------------------------------------------------------------------
// Skill usage monitor parsers
// ---------------------------------------------------------------------------

suite('extractCopilotSkillReads', () => {
	const uri = 'file:///c%3A/proj/.github/skills/apex-gen/SKILL.md';

	test('extracts a "Reading skill" link once per SKILL.md', () => {
		const text = `Reading skill [apex-gen](${uri}?vscodeLinkType%3Dskill#1-1), lines 1 to 120 ` +
			`Read skill [apex-gen](${uri}?vscodeLinkType%3Dskill#1-1)`;
		assert.deepStrictEqual(extractCopilotSkillReads(text), [{ name: 'apex-gen', uri }]);
	});

	test('extracts a /skill prompt-file invocation, naming it after its folder', () => {
		const text = `{"id":"vscode.prompt.file__file:///c%3A/x/skills/my%20skill/SKILL.md","name":"prompt:SKILL.md"}`;
		assert.deepStrictEqual(extractCopilotSkillReads(text), [{ name: 'my skill', uri: 'file:///c%3A/x/skills/my%20skill/SKILL.md' }]);
	});

	test('ignores plain links to SKILL.md files', () => {
		assert.deepStrictEqual(extractCopilotSkillReads('[docs](https://github.com/o/r/blob/main/skills/a/SKILL.md)'), []);
	});
});

suite('parseCopilotChatSession', () => {
	const link = (name: string) => `Reading skill [${name}](file:///c%3A/p/.github/skills/${name}/SKILL.md?vscodeLinkType%3Dskill#1-1)`;
	const request = (ts: number, ...skills: string[]) => ({
		timestamp: ts,
		response: skills.map(s => ({ kind: 'toolInvocationSerialized', invocationMessage: { value: link(s) } })),
	});

	test('returns nothing when the file has no skill trace', () => {
		assert.deepStrictEqual(parseCopilotChatSession('{"kind":0,"v":{"requests":[]}}', true), []);
	});

	test('reads the legacy .json format with request timestamps', () => {
		const raw = JSON.stringify({ requests: [request(100, 'a'), request(200, 'b', 'a')] });
		const reads = parseCopilotChatSession(raw, false).map(r => `${r.name}@${r.timestamp}`).sort();
		assert.deepStrictEqual(reads, ['a@100', 'a@200', 'b@200']);
	});

	test('follows the .jsonl mutation log and counts chunked reads once per request', () => {
		const lines = [
			{ kind: 0, v: { requests: [] } },
			{ kind: 2, k: ['requests'], v: [{ timestamp: 1000, response: [] }] },
			{ kind: 2, k: ['requests', 0, 'response'], v: [{ invocationMessage: { value: link('a') } }] },
			{ kind: 2, k: ['requests', 0, 'response'], v: [{ invocationMessage: { value: link('a') } }] },
			{ kind: 2, k: ['requests'], v: [request(2000, 'b')] },
		].map(l => JSON.stringify(l)).join('\n');
		const reads = parseCopilotChatSession(lines, true).map(r => `${r.name}@${r.timestamp}`).sort();
		assert.deepStrictEqual(reads, ['a@1000', 'b@2000']);
	});
});

suite('parseClaudeTranscriptLine', () => {
	test('extracts Skill tool calls from assistant messages', () => {
		const line = JSON.stringify({
			type: 'assistant', timestamp: '2026-10-22T08:13:24.151Z', cwd: 'c:\\proj',
			message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill: 'run' } }] },
		});
		assert.deepStrictEqual(parseClaudeTranscriptLine(line), [
			{ skill: 'run', timestamp: Date.parse('2026-10-22T08:13:24.151Z'), cwd: 'c:\\proj', id: 'toolu_1', slash: false },
		]);
	});

	test('extracts user slash commands flagged as slash', () => {
		const line = JSON.stringify({
			type: 'user', timestamp: '2026-10-22T08:00:00Z',
			message: { content: '<command-message>verify</command-message>\n<command-name>/verify</command-name>' },
		});
		const hits = parseClaudeTranscriptLine(line);
		assert.strictEqual(hits.length, 1);
		assert.strictEqual(hits[0].skill, 'verify');
		assert.strictEqual(hits[0].slash, true);
	});

	test('ignores tool definitions and other record types', () => {
		const line = JSON.stringify({ type: 'api-request-blob', message: { tools: [{ name: 'Skill' }] } });
		assert.deepStrictEqual(parseClaudeTranscriptLine(line), []);
		assert.deepStrictEqual(parseClaudeTranscriptLine('not json "name":"Skill"'), []);
	});
});

// ---------------------------------------------------------------------------
// deleteTargetFor
// ---------------------------------------------------------------------------

suite('deleteTargetFor', () => {
	test('a skill SKILL.md resolves to its whole skill folder', () => {
		const skillMd = path.join('ws', '.github', 'skills', 'platform-apex-generate', 'SKILL.md');
		assert.strictEqual(deleteTargetFor(skillMd), path.join('ws', '.github', 'skills', 'platform-apex-generate'));
	});

	test('a personal skill SKILL.md resolves to its skill folder', () => {
		const skillMd = path.join(os.homedir(), '.copilot', 'skills', 'my-skill', 'SKILL.md');
		assert.strictEqual(deleteTargetFor(skillMd), path.join(os.homedir(), '.copilot', 'skills', 'my-skill'));
	});

	test('other files are deleted on their own', () => {
		const instr = path.join('ws', '.github', 'instructions', 'apex.instructions.md');
		assert.strictEqual(deleteTargetFor(instr), instr);
		const stray = path.join('ws', 'docs', 'SKILL.md');
		assert.strictEqual(deleteTargetFor(stray), stray);
	});
});

// ---------------------------------------------------------------------------
// CATEGORY_HELP
// ---------------------------------------------------------------------------

suite('CATEGORY_HELP', () => {
	const CHECK_CATEGORIES = ['Instructions', 'Skills', 'Prompts', 'Agents', 'Copilot Hooks', 'Extensions', 'Settings'];
	const REQUIRED_SECTIONS = ['When it is triggered', 'Format', 'Location', 'Common use', 'What this tab checks'];

	test('covers every Checks-tab category', () => {
		assert.deepStrictEqual(Object.keys(CATEGORY_HELP).sort(), [...CHECK_CATEGORIES].sort());
	});

	for (const cat of CHECK_CATEGORIES) {
		test(`${cat}: has a summary and the required sections with content`, () => {
			const help = CATEGORY_HELP[cat];
			assert.ok(help.summary.length > 0);
			const titles = help.sections.map(s => s.title);
			for (const req of REQUIRED_SECTIONS) {
				assert.ok(titles.includes(req), `${cat} is missing "${req}"`);
			}
			for (const s of help.sections) {
				assert.ok(s.text || s.items?.length || s.code, `${cat} › ${s.title} is empty`);
			}
		});
	}
});

// ---------------------------------------------------------------------------
// Initialize Project Configuration
// ---------------------------------------------------------------------------

suite('Initialize Project Configuration', () => {
	let root: string;
	setup(() => { root = makeTempDir(); });
	teardown(() => { fs.rmSync(root, { recursive: true, force: true }); });

	test('readSfdxProjectInfo reads the API version and the default package directory', () => {
		fs.writeFileSync(path.join(root, 'sfdx-project.json'), JSON.stringify({
			sourceApiVersion: '64.0',
			packageDirectories: [{ path: 'other' }, { path: 'src-app/', default: true }],
		}));
		assert.deepStrictEqual(readSfdxProjectInfo(root), { isSfdxProject: true, apiVersion: '64.0', packageDir: 'src-app' });
	});

	test('readSfdxProjectInfo reports a non-SFDX folder', () => {
		assert.deepStrictEqual(readSfdxProjectInfo(root), { isSfdxProject: false });
	});

	test('files have unique relative paths, no skills, and the project values', () => {
		const files = getProjectInitFiles({ isSfdxProject: true, apiVersion: '64.0', packageDir: 'src-app' });
		const paths = files.map(f => f.path);
		assert.strictEqual(new Set(paths).size, paths.length, 'duplicate paths');
		for (const p of paths) {
			assert.ok(!p.startsWith('/') && !p.includes('..') && !p.includes('\\'), `unsafe path ${p}`);
			assert.ok(!p.includes('/skills/'), `skills must not be generated: ${p}`);
		}
		const agents = files.find(f => f.path === 'AGENTS.md')!.content;
		assert.ok(agents.includes('API version 64.0') && agents.includes('`src-app/`'));
		const prompt = files.find(f => f.path === '.github/prompts/new-trigger.prompt.md')!.content;
		assert.ok(prompt.includes('${input:sobject:sObject API name}') && prompt.includes('src-app/main/default/triggers/'));
	});

	test('JSON files parse and the hook points to generated scripts', () => {
		const files = getProjectInitFiles({ isSfdxProject: false });
		for (const f of files.filter(x => x.path.endsWith('.json') && x.path !== '.vscode/settings.json')) {
			assert.doesNotThrow(() => JSON.parse(f.content), f.path);
		}
		const guard = JSON.parse(files.find(f => f.path === '.github/hooks/guard.json')!.content);
		const cmd = guard.hooks.preToolUse[0];
		for (const script of ['.github/hooks/scripts/block-prod-deploy.sh', '.github/hooks/scripts/block-prod-deploy.ps1']) {
			assert.ok(`${cmd.bash} ${cmd.powershell}`.includes(script), script);
			assert.ok(files.some(f => f.path === script), `${script} is generated`);
		}
		const mcp = JSON.parse(files.find(f => f.path === '.vscode/mcp.json')!.content);
		const args: string[] = mcp.servers['Salesforce DX'].args;
		assert.ok(args.includes('DEFAULT_TARGET_ORG'));
		for (const name of args[args.indexOf('--toolsets') + 1].split(',')) {
			assert.ok(MCP_TOOLSETS.some(t => t.name === name), `unknown toolset ${name}`);
		}
	});

	test('preview flags existing files; create never overwrites and ignores unknown paths', () => {
		const files = getProjectInitFiles({ isSfdxProject: false });
		fs.writeFileSync(path.join(root, 'AGENTS.md'), 'mine');
		const preview = previewProjectInit(root, files);
		assert.strictEqual(preview.find(p => p.path === 'AGENTS.md')!.exists, true);
		assert.strictEqual(preview.find(p => p.path === '.vscode/mcp.json')!.exists, false);

		const res = createProjectInitFiles(root, files, ['AGENTS.md', '.vscode/mcp.json', '../outside.txt']);
		assert.deepStrictEqual(res.created, ['.vscode/mcp.json']);
		assert.deepStrictEqual(res.skipped, ['AGENTS.md']);
		assert.deepStrictEqual(res.failed, []);
		assert.strictEqual(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), 'mine');
		assert.ok(!fs.existsSync(path.join(root, '..', 'outside.txt')));
		assert.ok(!fs.existsSync(path.join(root, '.github')), 'unselected files are not created');
	});
});

// ---------------------------------------------------------------------------
// MCP tab — "Install for Workspace"
// ---------------------------------------------------------------------------

suite('MCP install', () => {
	const TOKEN = '00D000000000000!AQEAQFakeFakeFake.Fake_Token123';
	const ARGS = ['-y', '@salesforce/mcp', '--orgs', 'user@org.com', '--toolsets', 'data'];
	const CONFIG = JSON.stringify({ status: 0, result: [{ name: 'target-org', value: 'dev' }] });
	const ALIASES = JSON.stringify({ status: 0, result: [{ alias: 'other', value: 'x@y.z' }, { alias: 'dev', value: 'user@org.com' }] });
	const token = (warnings: string[] = []) => ({ ok: true, stderr: '', stdout: JSON.stringify({ status: 0, result: { accessToken: TOKEN }, warnings }) });
	const NO_AUTH = { ok: false, stderr: '', stdout: JSON.stringify({ status: 2, message: 'Parsing --target-org \n\tNo authorization information found for user@org.com.\nSee more help with --help' }) };

	let root: string;
	let commands: string[];
	let lines: string[];
	setup(() => { root = makeTempDir(); commands = []; lines = []; });
	teardown(() => fs.rmSync(root, { recursive: true, force: true }));

	const install = (target: McpInstallTarget, access: SfRunResult = token(), over: { toolsets?: string[]; config?: string } = {}) =>
		installMcpServer(
			root,
			{ target, toolsets: over.toolsets ?? ['data', 'testing'], tools: [], allowNonGa: true },
			(level, text) => lines.push(`${level}: ${text}`),
			async (args) => {
				commands.push(args);
				if (args.startsWith('config get')) { return { ok: true, stderr: '', stdout: over.config ?? CONFIG }; }
				if (args.startsWith('alias list')) { return { ok: true, stderr: '', stdout: ALIASES }; }
				return access;
			},
		);
	const read = (...p: string[]) => JSON.parse(fs.readFileSync(path.join(root, ...p), 'utf8'));

	test('resolveOrgFromCliOutput resolves aliases, usernames and a missing default org', () => {
		assert.deepStrictEqual(resolveOrgFromCliOutput(CONFIG, ALIASES), { username: 'user@org.com', alias: 'dev' });
		assert.deepStrictEqual(resolveOrgFromCliOutput(CONFIG.replace('dev', 'a@b.c'), ALIASES), { username: 'a@b.c' });
		assert.strictEqual(resolveOrgFromCliOutput('{"status":0,"result":[{"name":"target-org"}]}', ALIASES), null);
		assert.strictEqual(resolveOrgFromCliOutput('not json', ''), null);
	});

	test('readOrgAccess tells valid, stale, unsupported and failed access apart', () => {
		assert.strictEqual(readOrgAccess(token(['This command exposes a sensitive Access Token'])).state, 'valid');
		assert.strictEqual(readOrgAccess(token(['Unable to refresh auth for org. Access token may be stale.'])).state, 'stale');
		assert.strictEqual(readOrgAccess({ ok: false, stdout: '', stderr: 'Warning: org auth show-access-token is not a sf command.' }).state, 'unsupported');
		assert.deepStrictEqual(readOrgAccess(NO_AUTH), { state: 'error', message: 'No authorization information found for user@org.com.' });
	});

	test('access tokens are masked and unsafe org names rejected', () => {
		assert.strictEqual(redactAccessTokens(`a "${TOKEN}" b`), 'a "[access token hidden]" b');
		assert.ok(isSafeOrgName('first.last+dev@org-x.com'));
		for (const bad of ['', '-x', 'a"&calc', 'a;b', '$(x)', '%PATH%', 'a\nb']) { assert.ok(!isSafeOrgName(bad), bad); }
	});

	test('VS Code: verifies access with show-access-token and writes .vscode/mcp.json', async () => {
		const result = await install('vscode');
		assert.ok(result.ok);
		assert.deepStrictEqual(commands, ['config get target-org --json', 'alias list --json', 'org auth show-access-token --target-org "user@org.com" --json']);
		assert.deepStrictEqual(read('.vscode', 'mcp.json'), { servers: { 'Salesforce DX': {
			type: 'stdio', command: 'npx', args: ['-y', '@salesforce/mcp', '--orgs', 'user@org.com', '--toolsets', 'data,testing', '--allow-non-ga-tools'],
		} } });
		assert.ok(!fs.existsSync(path.join(root, '.mcp.json')));
	});

	test('Claude Code: writes .mcp.json; the token is in neither the log nor the file', async () => {
		assert.ok((await install('claudecode')).ok);
		const entry = read('.mcp.json').mcpServers['Salesforce DX'];
		assert.strictEqual(entry.command, 'npx');
		assert.ok(!('type' in entry));
		assert.ok(!lines.join('\n').includes(TOKEN));
		assert.ok(!fs.readFileSync(path.join(root, '.mcp.json'), 'utf8').includes(TOKEN));
		assert.ok(lines.some(l => l.startsWith('ok: .mcp.json written')));
	});

	test('a stale session is logged as a warning and the file is still written', async () => {
		assert.ok((await install('claudecode', token(['Access token may be stale.']))).ok);
		assert.ok(lines.some(l => l.startsWith('warn: Org access not confirmed')));
	});

	test('no selection, no default org or no authorization: nothing is written', async () => {
		assert.ok(!(await install('vscode', token(), { toolsets: [] })).ok);
		assert.strictEqual(commands.length, 0);
		assert.ok(!(await install('vscode', token(), { config: '{"status":0,"result":[]}' })).ok);
		assert.ok(!(await install('vscode', NO_AUTH)).ok);
		assert.strictEqual(fs.readdirSync(root).length, 0);
		assert.strictEqual(lines.filter(l => l.startsWith('error: ')).length, 3);
	});

	test('an invalid config file is reported and left untouched', async () => {
		const file = path.join(root, '.mcp.json');
		fs.writeFileSync(file, '{ "mcpServers": { "mine": {}, } ', 'utf8');
		assert.ok(!(await install('claudecode')).ok);
		assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ "mcpServers": { "mine": {}, } ');
	});

	test('mergeMcpConfig keeps other servers and settings, and replaces its own entry', () => {
		const merged = mergeMcpConfig('vscode', '\uFEFF{ // note\n "inputs": [], "servers": { "mine": { "url": "https://a.b" }, "Salesforce DX": { "args": ["old"] } } }', ARGS);
		assert.deepStrictEqual(JSON.parse(merged.text), {
			inputs: [], servers: { mine: { url: 'https://a.b' }, 'Salesforce DX': { type: 'stdio', command: 'npx', args: ARGS } },
		});
		assert.deepStrictEqual([merged.replaced, merged.otherServers, merged.commentsLost], [true, ['mine'], true]);
		assert.throws(() => mergeMcpConfig('vscode', '[]', ARGS));
		assert.throws(() => mergeMcpConfig('vscode', '{"servers": []}', ARGS));
	});

	test('both install buttons have a complete help popup', () => {
		for (const target of ['vscode', 'claudecode'] as const) {
			const help = MCP_INSTALL_HELP[target];
			assert.ok(help.title && help.summary);
			assert.ok(help.sections.every(s => s.text || s.items?.length || s.code));
			assert.ok(JSON.stringify(help).includes('sf org auth show-access-token'));
		}
	});
});

// ---------------------------------------------------------------------------
// MCP tab — "⟳ from server" prerequisites
// ---------------------------------------------------------------------------

suite('MCP toolset discovery prerequisites', () => {
	const sf = async (args: string): Promise<SfRunResult> => ({
		ok: true, stderr: '',
		stdout: args.startsWith('config') ? '{"status":0,"result":[{"value":"a@b.c"}]}'
			: args.startsWith('alias') ? '{"status":0,"result":[]}'
			: '{"status":0,"result":{"accessToken":"00Dx"},"warnings":[]}',
	});
	const noOrg = async (): Promise<SfRunResult> => ({ ok: true, stderr: '', stdout: '{"status":0,"result":[]}' });
	const run = async (over: { node?: string | null; npx?: string | null; list?: { tools: string[] } | { error: string }; sf?: typeof sf } = {}, withOrg = true) => {
		let started = 0;
		const states: string[] = [];
		const result = await checkMcpPrerequisites('.', c => states.push(c.map(x => x.state).join()), withOrg, {
			read: async (cmd) => cmd.startsWith('node') ? (over.node === undefined ? 'v22.12.0' : over.node) : (over.npx === undefined ? '11.0.0' : over.npx),
			list: async () => { started++; return over.list ?? { tools: ['get_username'] }; },
			sf: over.sf ?? sf,
		});
		return { ...result, started, states, by: Object.fromEntries(result.checks.map(c => [c.id, c.state])) };
	};

	test('isSupportedNodeVersion follows the @salesforce/mcp requirement', () => {
		for (const v of ['v20.19.0', 'v22.12.0', 'v24.1.0', 'v26.2.0']) { assert.ok(isSupportedNodeVersion(v), v); }
		for (const v of ['v18.20.0', 'v20.18.3', 'v22.11.0', '', 'abc']) { assert.ok(!isSupportedNodeVersion(v), v); }
	});

	test('everything available: tools are returned and progress is reported', async () => {
		const r = await run();
		assert.deepStrictEqual(r.gaTools, ['get_username']);
		assert.deepStrictEqual(r.by, { node: 'ok', npx: 'ok', server: 'ok', org: 'ok' });
		assert.strictEqual(r.states[0], 'running,running,running,running');
	});

	test('missing or old Node.js, or missing npx: the server is not started', async () => {
		for (const over of [{ node: null }, { node: 'v18.0.0' }, { npx: null }]) {
			const r = await run(over);
			assert.strictEqual(r.gaTools, null);
			assert.strictEqual(r.started, 0);
			assert.strictEqual(r.by.server, 'skipped');
		}
	});

	test('no default org is only a warning, and is not checked by "from server"', async () => {
		const r = await run({ sf: noOrg });
		assert.strictEqual(r.by.org, 'warn');
		assert.ok(r.gaTools);
		assert.ok(!('org' in (await run({}, false)).by));
	});

	test('a server that does not start is reported with its reason', async () => {
		const r = await run({ list: { error: 'because' } });
		assert.strictEqual(r.gaTools, null);
		assert.deepStrictEqual(r.checks.find(c => c.id === 'server'), { id: 'server', label: 'Temporary server', state: 'error', detail: 'because' });
	});

	test('explainMcpServerFailure names the network, registry, timeout and exit causes', () => {
		assert.match(explainMcpServerFailure({ kind: 'exit', code: 1, stderr: 'npm error code ENOTFOUND' }), /npm registry/);
		assert.match(explainMcpServerFailure({ kind: 'timeout', seconds: 120, stderr: 'npm error code ECONNREFUSED' }), /npm registry/);
		assert.match(explainMcpServerFailure({ kind: 'exit', code: 1, stderr: 'npm error code E404' }), /refused/);
		assert.match(explainMcpServerFailure({ kind: 'timeout', seconds: 120 }), /within 120 s/);
		assert.match(explainMcpServerFailure({ kind: 'exit', code: 2, stderr: 'starting\n Error: bad flag\nbye' }), /exit code 2\): Error: bad flag/);
	});

	test('buildLiveToolsets lists the core tools under core only', () => {
		const core = ['resume_tool_operation', 'get_username'];
		const toolsOf = (probed: Array<{ name: string; tools: string[] | null }>, name: string) =>
			buildLiveToolsets(probed, [...core, 'list_all_orgs', 'run_soql_query'])?.toolsets.find(t => t.name === name);
		const probed = [
			{ name: 'core', tools: core },
			{ name: 'orgs', tools: [...core, 'open_org', 'list_all_orgs'] },
			{ name: 'data', tools: [...core, 'run_soql_query'] },
		];
		assert.deepStrictEqual(toolsOf(probed, 'core')?.tools, ['get_username', 'resume_tool_operation']);
		assert.deepStrictEqual(toolsOf(probed, 'orgs')?.tools, ['list_all_orgs', 'open_org']);
		assert.deepStrictEqual(toolsOf(probed, 'orgs')?.nonGaTools, ['open_org']);
		assert.deepStrictEqual(toolsOf(probed, 'data')?.tools, ['run_soql_query']);
		// core could not be read: its built-in tool names are used instead
		assert.deepStrictEqual(toolsOf([{ name: 'core', tools: null }, ...probed.slice(1)], 'data')?.tools, ['run_soql_query']);
		// nothing readable, or only core tools: not a live toolset
		assert.strictEqual(buildLiveToolsets([{ name: 'data', tools: null }], []), null);
		assert.ok(buildLiveToolsets([probed[0], { name: 'data', tools: core }], core)?.failedToolsets.includes('data'));
	});

	test('the help popup says that Run Server is not needed and lists the prerequisites', () => {
		const titles = MCP_DISCOVER_HELP.sections.map(s => s.title);
		assert.ok(titles.includes('Run Server is not needed') && titles.includes('What is needed') && titles.includes('If it fails'));
		assert.ok(MCP_DISCOVER_HELP.sections.every(s => s.text || s.items?.length || s.code));
	});
});
