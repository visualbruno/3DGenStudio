// The agent's tools for the API providers, served IN-PROCESS: the same MCP
// server external agents talk to, connected through an in-memory transport.
// Schemas, validation, descriptions and behaviour are therefore identical for
// Claude Code, Codex, the Claude API and OpenAI-compatible models - there is
// one implementation of every tool, not one per provider.
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { buildMcpServer, buildInstructions } from '../mcp/index.js';
import { createdAssetOf, draftOf, newVersionOf } from '../mcp/agentMirror.js';

// What each agent MODE may touch.
// animate: rig, pose, preview and save clips (animation), and SEE a mesh made
//   of several pieces (describe_mesh) and fix it (edit_mesh_parts, repair,
//   pivot, retopology...) - without `mesh` a model with a stand, props or
//   separate parts was read as one blob and the agent could not tell why a rig
//   came out wrong.
// model: build a new mesh from reference images ("Model with AI") - only the
//   modeling tools, so the catalog stays small (~2.4k tokens).
export const AGENT_MODES = {
  animate: { groups: ['animation', 'mesh'] },
  model: { groups: ['modeling'] }
};
export const agentGroups = mode => (AGENT_MODES[mode] || AGENT_MODES.animate).groups;
export const AGENT_TOOL_GROUPS = AGENT_MODES.animate.groups;

/**
 * Open an in-process tool session. Returns { tools, instructions, call, close }.
 * `tools`: [{ name, description, inputSchema }]. `call(name, args)` resolves
 * to the MCP result: { content: [{type:'text'|'image', ...}], isError }.
 */
export async function openToolSession({ baseUrl, notifyMutation, groups = AGENT_TOOL_GROUPS }) {
  const server = buildMcpServer({ baseUrl, notifyMutation, groups: groups.join(',') });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'genstudio-animate-agent', version: '1.0.0' });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  return {
    tools: tools.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema })),
    instructions: buildInstructions(groups),
    async call(name, args) {
      try {
        return await client.callTool({ name, arguments: args || {} }, undefined, { timeout: 15 * 60 * 1000 });
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] };
      }
    },
    async close() {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  };
}

/** What a tool result means for the Workspace: preview images, a new version or asset, a model draft. */
export function interpretToolResult(name, result) {
  const images = [];
  let data = null;
  let text = '';
  for (const block of result?.content || []) {
    if (block.type === 'image') images.push({ data: block.data, mimeType: block.mimeType || 'image/png' });
    else if (block.type === 'text') {
      text += block.text;
      try { data = JSON.parse(block.text); } catch { /* not JSON */ }
    }
  }
  let asset = null;
  const version = result?.isError ? null : (newVersionOf(data) || createdAssetOf(data));
  if (version) asset = { ...version, tool: name };
  const draft = result?.isError ? null : draftOf(data);
  return { images, data, text, asset, draft, isError: Boolean(result?.isError) };
}

/** One readable line for the transcript. */
export function summarizeToolResult(name, interpreted) {
  if (interpreted.isError) return interpreted.text.slice(0, 400);
  const d = interpreted.data;
  if (!d) return interpreted.text.slice(0, 200);
  if (name === 'describe_rig') return `${d.bodyPlan}; ${d.chains?.length || 0} chains; ${d.clips?.length || 0} clips`;
  if (name === 'inspect_rig') return `${d.verdict}; ${d.issues?.length || 0} issues`;
  if (name === 'preview_animation') {
    const notes = d.checks?.notes || [];
    return notes.length ? notes.slice(0, 2).join(' ') : (d.clip ? `${d.clip}: no problems found` : 'preview');
  }
  if (name === 'save_animation') return `saved "${d.clip}" (${d.duration}s) as version ${d.assetId}`;
  if (name === 'describe_mesh') return `${d.parts?.length || 0} part(s) by ${d.by}${d.hints?.length ? `; ${d.hints[0].slice(0, 120)}` : ''}`;
  if (name === 'model_ops' || name === 'view_model' || name === 'open_model') {
    const bits = [`${d.parts?.length ?? 0} part(s), ${d.triangles ?? 0} triangles`];
    if (d.size) bits.push(`${d.size.map(v => Math.round(v * 1000) / 1000).join(' x ')} m`);
    if (d.rejected?.length) bits.push(`${d.rejected.length} op(s) refused: ${String(d.rejected[0].problems?.[0] || '').slice(0, 100)}`);
    if (d.problems?.length) bits.push(`${d.problems.length} failed: ${d.problems[0].id}: ${String(d.problems[0].error).slice(0, 100)}`);
    return bits.join('; ');
  }
  if (name === 'render_shot') return `${d.shots?.length || 0} shot(s) in ${d.look || 'studio'} light${d.shots?.length ? `: ${d.shots.map(s => s.camera.replace(/_/g, ' ')).join(', ')}` : ''}`;
  if (name === 'compare_to_reference') {
    return (d.views || []).map(v => (v.match !== undefined ? `${v.view} ${Math.round(v.match * 100)}%` : `${v.view}: ${v.note || 'n/a'}`)).join(', ') || d.note || '';
  }
  if (name === 'inspect_model') return `${d.ops?.length || 0} ops, ${d.parts?.length || 0} parts${d.checks?.length ? `; ${String(d.checks[0]).slice(0, 120)}` : ''}`;
  if (name === 'view_references') return `${d.references?.length || 0} reference image(s)`;
  if (name === 'new_model') return `new draft ${d.draft?.draftId || ''}`;
  if (name === 'save_model') return d.created ? `saved as new asset ${d.created.assetId}` : `saved as version ${d.version?.assetId}`;
  const version = newVersionOf(d);
  if (version) return `new version ${version.assetId}`;
  return '';
}
