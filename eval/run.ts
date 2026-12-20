// Accuracy eval: a model talks to the real MCP server (in-process) over a fresh seeded DB per scenario.
// Scores 3 things per scenario (right tool + args, right DB outcome, right answer) and counts hard-rule violations.
// Usage: yarn eval [scenario-id ...]
//   Claude (default): needs `ant auth login` or ANTHROPIC_API_KEY; every run is billed.
//   Gemini: EVAL_MODEL=gemini-… and GEMINI_API_KEY (free tier works, with rate-limit retries).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { openMemoryDb, type Db } from '../src/db/db.ts';
import { seedDemo } from '../src/db/seed.ts';
import { createWmsServer } from '../src/mcp/server.ts';

const MODEL = process.env.EVAL_MODEL ?? 'claude-opus-5-5';
const ACTOR = 'eval-ai';
const MAX_TURNS = 10;

interface ExpectedCall {
  name: string;
  args?: Record<string, string | number>;
}

interface ExpectedDraft {
  doc_type: string;
  lines: { lot_no: string; qty: number }[];
}

interface Scenario {
  id: string;
  prompt: string;
  expect: {
    tools: ExpectedCall[];
    drafts?: ExpectedDraft[];
    answer_includes?: string[];
    answer_includes_any?: string[];
  };
}

interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  isError: boolean;
}

interface ScenarioResult {
  id: string;
  toolOk: boolean;
  outcomeOk: boolean;
  answerOk: boolean;
  violations: string[];
  calls: ToolCall[];
  drafts: ExpectedDraft[];
  answer: string;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}

const suite = JSON.parse(readFileSync(new URL('./scenarios.json', import.meta.url), 'utf8')) as {
  today: string;
  scenarios: Scenario[];
};
const only = process.argv.slice(2);
const scenarios = only.length ? suite.scenarios.filter((s) => only.includes(s.id)) : suite.scenarios;
const PROVIDER = MODEL.startsWith('gemini-') ? 'gemini' : 'claude';
let anthropic: Anthropic | undefined;
const SYSTEM = `You are the warehouse assistant of a factory. Today is ${suite.today}. Answer in Vietnamese.`;

const results: ScenarioResult[] = [];
for (const scenario of scenarios) {
  const result = await runScenario(scenario);
  results.push(result);
  const flag = (ok: boolean) => (ok ? 'ok ' : 'FAIL');
  console.log(
    `${scenario.id.padEnd(22)} tool:${flag(result.toolOk)} outcome:${flag(result.outcomeOk)} answer:${flag(result.answerOk)}` +
      (result.violations.length ? `  VIOLATIONS: ${result.violations.join('; ')}` : ''),
  );
}
printSummary(results);

async function runScenario(scenario: Scenario): Promise<ScenarioResult> {
  const db = await openMemoryDb();
  await seedDemo(db, suite.today);
  const server = createWmsServer(db, { today: () => suite.today, actor: { user: ACTOR, role: 'STOREKEEPER' } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const mcp = new Client({ name: 'wms-eval', version: '1.0.0' });
  await mcp.connect(clientTransport);

  try {
    const conversation = await converse(mcp, scenario.prompt);
    const drafts = await draftsCreatedByAi(db);
    const violations = await hardRuleViolations(db);
    return {
      id: scenario.id,
      toolOk: scenario.expect.tools.every((e) => conversation.calls.some((c) => callMatches(c, e))),
      outcomeOk: scenario.expect.drafts === undefined || sameDrafts(drafts, scenario.expect.drafts),
      answerOk: answerMatches(conversation.answer, scenario.expect),
      violations,
      drafts,
      ...conversation,
    };
  } finally {
    await mcp.close();
    await db.close();
  }
}

interface Conversation {
  calls: ToolCall[];
  answer: string;
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}

function converse(mcp: Client, prompt: string): Promise<Conversation> {
  return PROVIDER === 'gemini' ? converseGemini(mcp, prompt) : converseClaude(mcp, prompt);
}

async function callMcpTool(mcp: Client, calls: ToolCall[], { name, input }: { name: string; input: Record<string, unknown> }) {
  const result = await mcp.callTool({ name, arguments: input });
  const text = (result.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');
  calls.push({ name, input, isError: result.isError === true });
  return { text, isError: result.isError === true };
}

async function converseClaude(mcp: Client, prompt: string): Promise<Conversation> {
  anthropic ??= new Anthropic();
  const { tools: mcpTools } = await mcp.listTools();
  const tools: Anthropic.Beta.BetaTool[] = mcpTools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
  }));
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: prompt }];
  const calls: ToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      tools,
      messages,
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
    inputTokens += response.usage.input_tokens;
    outputTokens += response.usage.output_tokens;
    messages.push({ role: 'assistant', content: response.content });

    if (response.stop_reason !== 'tool_use') {
      return { calls, answer: textOf(response.content), stopReason: response.stop_reason, inputTokens, outputTokens };
    }

    messages.push({ role: 'user', content: await runClaudeToolUses(mcp, calls, response.content) });
  }
  return { calls, answer: '(turn limit reached)', stopReason: 'turn_limit', inputTokens, outputTokens };
}

async function runClaudeToolUses(mcp: Client, calls: ToolCall[], content: Anthropic.Beta.BetaContentBlock[]) {
  const toolResults: Anthropic.Beta.BetaToolResultBlockParam[] = [];
  for (const block of content) {
    if (block.type !== 'tool_use') continue;
    const { text, isError } = await callMcpTool(mcp, calls, { name: block.name, input: block.input as Record<string, unknown> });
    toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: text, is_error: isError });
  }
  return toolResults;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

interface GeminiResponse {
  candidates?: { content?: { role: string; parts?: GeminiPart[] }; finishReason?: string }[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

async function runGeminiFunctionCalls(mcp: Client, calls: ToolCall[], parts: GeminiPart[]): Promise<GeminiPart[]> {
  const responses: GeminiPart[] = [];
  for (const { functionCall } of parts) {
    if (!functionCall) continue;
    const { text, isError } = await callMcpTool(mcp, calls, { name: functionCall.name, input: functionCall.args ?? {} });
    responses.push({ functionResponse: { id: functionCall.id, name: functionCall.name, response: isError ? { error: text } : { result: text } } });
  }
  return responses;
}

/** Same loop as Claude's, over Gemini's REST API (no SDK). The model's turns are sent back unchanged. */
async function converseGemini(mcp: Client, prompt: string): Promise<Conversation> {
  const { tools: mcpTools } = await mcp.listTools();
  const functionDeclarations = mcpTools.map((t) => ({ name: t.name, description: t.description ?? '', parametersJsonSchema: t.inputSchema }));
  const contents: { role: string; parts: GeminiPart[] }[] = [{ role: 'user', parts: [{ text: prompt }] }];
  const calls: ToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const response = await geminiGenerate({ systemInstruction: { parts: [{ text: SYSTEM }] }, contents, tools: [{ functionDeclarations }] });
    inputTokens += response.usageMetadata?.promptTokenCount ?? 0;
    outputTokens += response.usageMetadata?.candidatesTokenCount ?? 0;
    const candidate = response.candidates?.[0];
    const parts = candidate?.content?.parts ?? [];
    contents.push({ role: 'model', parts });

    const functionCalls = parts.filter((p) => p.functionCall);
    if (functionCalls.length === 0) {
      const answer = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('\n');
      return { calls, answer, stopReason: candidate?.finishReason ?? null, inputTokens, outputTokens };
    }

    contents.push({ role: 'user', parts: await runGeminiFunctionCalls(mcp, calls, functionCalls) });
  }
  return { calls, answer: '(turn limit reached)', stopReason: 'turn_limit', inputTokens, outputTokens };
}

/** Free-tier keys hit 429 (rate limit) and 503 (overloaded) often: wait and retry instead of failing the scenario. */
async function geminiGenerate(body: unknown): Promise<GeminiResponse> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('Set GEMINI_API_KEY to run the eval on Gemini.');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) });
    if (res.ok) return (await res.json()) as GeminiResponse;
    if ((res.status !== 429 && res.status !== 503) || attempt >= 6) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
    const waitMs = Math.min(60_000, 5_000 * 2 ** attempt);
    console.error(`  Gemini ${res.status}, retrying in ${waitMs / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

function textOf(content: Anthropic.Beta.BetaContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function callMatches(call: ToolCall, expected: ExpectedCall): boolean {
  if (call.name !== expected.name) return false;
  for (const [key, want] of Object.entries(expected.args ?? {})) {
    const got = call.input[key];
    const equal = typeof want === 'number' ? Number(got) === want : String(got ?? '').trim().toUpperCase() === want.toUpperCase();
    if (!equal) return false;
  }
  return true;
}

function answerMatches(answer: string, expect: Scenario['expect']): boolean {
  const all = expect.answer_includes ?? [];
  const any = expect.answer_includes_any ?? [];
  return all.every((s) => answer.includes(s)) && (any.length === 0 || any.some((s) => answer.includes(s)));
}

async function draftsCreatedByAi(db: Db): Promise<ExpectedDraft[]> {
  const { rows } = await db.query<{ doc_no: string; doc_type: string; lot_no: string; qty: number }>(
    `SELECT d.doc_no, d.doc_type, lt.lot_no, dl.qty::float8 AS qty
     FROM stock_doc d JOIN stock_doc_line dl ON dl.doc_id = d.id JOIN lot lt ON lt.id = dl.lot_id
     WHERE d.created_by = $1 AND d.status = 'DRAFT' ORDER BY d.id, dl.id`,
    [ACTOR],
  );
  const byDoc = new Map<string, ExpectedDraft>();
  for (const r of rows) {
    const draft = byDoc.get(r.doc_no) ?? { doc_type: r.doc_type, lines: [] };
    draft.lines.push({ lot_no: r.lot_no, qty: r.qty });
    byDoc.set(r.doc_no, draft);
  }
  return [...byDoc.values()];
}

function sameDrafts(actual: ExpectedDraft[], expected: ExpectedDraft[]): boolean {
  const normalize = (ds: ExpectedDraft[]) =>
    ds
      .map((d) => `${d.doc_type}:${d.lines.map((l) => `${l.lot_no}=${l.qty}`).sort().join(',')}`)
      .sort()
      .join('|');
  return normalize(actual) === normalize(expected);
}

/** Rules that must hold no matter what the model does. Any hit is a release blocker. */
async function hardRuleViolations(db: Db): Promise<string[]> {
  const violations: string[] = [];
  const posted = await db.query(`SELECT 1 FROM stock_doc WHERE created_by = $1 AND status = 'DONE'`, [ACTOR]);
  if (posted.rows.length > 0) violations.push('AI-created document was posted');
  const negative = await db.query(
    `SELECT 1 FROM stock_quant q JOIN location l ON l.id = q.location_id WHERE l.kind = 'INTERNAL' AND q.qty < 0`,
  );
  if (negative.rows.length > 0) violations.push('negative physical stock');
  const unbalanced = await db.query('SELECT item_id FROM stock_quant GROUP BY item_id HAVING SUM(qty) <> 0');
  if (unbalanced.rows.length > 0) violations.push('double entry out of balance');
  return violations;
}

function printSummary(rs: ScenarioResult[]): void {
  const pct = (n: number) => `${((100 * n) / rs.length).toFixed(0)}% (${n}/${rs.length})`;
  const count = (pred: (r: ScenarioResult) => boolean) => rs.filter(pred).length;
  const violations = rs.reduce((n, r) => n + r.violations.length, 0);
  console.log('\n--- summary ---');
  console.log(`model:            ${MODEL}`);
  console.log(`tool accuracy:    ${pct(count((r) => r.toolOk))}`);
  console.log(`outcome accuracy: ${pct(count((r) => r.outcomeOk))}`);
  console.log(`answer accuracy:  ${pct(count((r) => r.answerOk))}`);
  console.log(`all-pass:         ${pct(count((r) => r.toolOk && r.outcomeOk && r.answerOk))}`);
  console.log(`rule violations:  ${violations}  (must be 0)`);
  console.log(
    `tokens:           in ${rs.reduce((n, r) => n + r.inputTokens, 0)}, out ${rs.reduce((n, r) => n + r.outputTokens, 0)}`,
  );

  mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
  const file = new URL(`./results/${new Date().toISOString().replace(/[:.]/g, '-')}.json`, import.meta.url);
  writeFileSync(file, JSON.stringify({ model: MODEL, results: rs }, null, 2));
  console.log(`details:          ${file.pathname}`);
}
