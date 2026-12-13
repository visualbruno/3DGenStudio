// What an in-app "Animate with AI" run should SEE from a tool: its preview
// images and the new version it saved. The API providers read this from the
// tool result directly (agent/tools.js); the CLI providers (Claude Code over
// HTTP, Codex over stdio) run their own loop, so the MCP server mirrors it
// into the run's stream - for every tool group alike, so a mesh edit or a
// repair moves the Workspace to the new version just as a saved clip does.

/**
 * The new version a tool result reports, or null: an explicit
 * `version: { assetId, sourceAssetId }` (mesh tools), else the animation
 * tools' top-level { assetId, sourceAssetId } pair.
 */
export function newVersionOf(data) {
  if (!data || typeof data !== 'object') return null;
  const v = data.version && typeof data.version === 'object' ? data.version : data;
  if (!v.assetId || !v.sourceAssetId || v.assetId === v.sourceAssetId) return null;
  // transfer_rig's top-level pair is (target, rig source), not a version.
  if (v === data && data.sourceAssetName !== undefined) return null;
  return { assetId: v.assetId, sourceAssetId: v.sourceAssetId, clip: data.clip || null };
}

/**
 * A brand-new asset a tool reports (save_model's first save): `created:
 * { assetId, sourceAssetId }`, the source being the image it was made from
 * (may be null).
 */
export function createdAssetOf(data) {
  const c = data && typeof data === 'object' && data.created && typeof data.created === 'object' ? data.created : null;
  if (!c?.assetId) return null;
  return { assetId: c.assetId, sourceAssetId: c.sourceAssetId ?? null, clip: null, created: true };
}

/** The model draft a modeling tool worked on: `draft: { draftId, revision }`. */
export function draftOf(data) {
  const d = data && typeof data === 'object' && data.draft && typeof data.draft === 'object' ? data.draft : null;
  if (!d?.draftId) return null;
  return { draftId: String(d.draftId), revision: Number(d.revision) || 0, assetId: d.assetId ?? null };
}

/**
 * Wrap an McpServer so every registered tool mirrors its images, new version
 * or asset and model draft to the agent run. Best effort: a failed mirror
 * never fails a tool.
 */
export function mirroringServer(server, api, agentRunId) {
  if (!agentRunId) return server;
  const post = (payload) => {
    api.apiJson('POST', `/agent/runs/${agentRunId}/artifacts`, { body: payload }).catch(() => {});
  };
  return {
    registerTool(name, def, handler) {
      return server.registerTool(name, def, async (args, extra) => {
        const result = await handler(args, extra);
        if (result && !result.isError) {
          for (const block of result.content || []) {
            if (block.type === 'image') post({ type: 'image', tool: name, data: block.data, mimeType: block.mimeType });
            else if (block.type === 'text') {
              let data = null;
              try { data = JSON.parse(block.text); } catch { /* not JSON */ }
              const version = newVersionOf(data) || createdAssetOf(data);
              if (version) post({ type: 'asset', tool: name, ...version });
              const draft = draftOf(data);
              if (draft) post({ type: 'draft', tool: name, ...draft });
            }
          }
        }
        return result;
      });
    }
  };
}
