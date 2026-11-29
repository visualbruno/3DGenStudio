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
 * Wrap an McpServer so every registered tool mirrors its images and new
 * version to the agent run. Best effort: a failed mirror never fails a tool.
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
              const version = newVersionOf(data);
              if (version) post({ type: 'asset', tool: name, ...version });
            }
          }
        }
        return result;
      });
    }
  };
}
