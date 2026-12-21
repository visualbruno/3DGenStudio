// Auto Retopo mode left panel. Exposes every autoretopo.RetopoConfig field, runs
// the retopology via the Python mesh-tools service, and offers Keep/Revert on the
// result. Presentational: option state + handlers come from MeshEditorPage.
import { useEffect, useRef } from 'react'
import { RangeField, NumberField, ToggleField, SelectField } from './MeshToolField'
import MeshToolResult from './MeshToolResult'
import MeshToolProgress from './MeshToolProgress'

// Detail per Smart Segmentation part: a factor on the part's natural share of
// the face budget (the total does not change).
const DETAIL_STEPS = [
  { value: 0.25, label: '¼× detail' },
  { value: 0.5, label: '½× detail' },
  { value: 1, label: 'Normal' },
  { value: 2, label: '2× detail' },
  { value: 4, label: '4× detail' },
]

function partColor(palette, label) {
  const r = Math.round((palette?.[label * 3] ?? 0.5) * 255)
  const g = Math.round((palette?.[label * 3 + 1] ?? 0.5) * 255)
  const b = Math.round((palette?.[label * 3 + 2] ?? 0.5) * 255)
  return `rgb(${r}, ${g}, ${b})`
}

function PartDetailSection({
  parts, partWeights, onPartWeight, onResetPartWeights,
  showParts, onToggleShowParts, pickedPart, onPickPart, disabled,
}) {
  const rowRefs = useRef(new Map())
  // a part clicked in the viewport scrolls into view here
  useEffect(() => {
    if (pickedPart != null) rowRefs.current.get(pickedPart)?.scrollIntoView({ block: 'nearest' })
  }, [pickedPart])

  if (!parts) {
    return <span className="mesh-editor-panel__hint">Looking for saved parts…</span>
  }
  if (parts.status === 'none') {
    return (
      <span className="mesh-editor-panel__hint">
        Save Smart Segmentation parts with this mesh to give each part more or less of the face budget.
      </span>
    )
  }
  if (parts.status === 'mismatch') {
    return (
      <span className="mesh-editor-panel__hint">
        The saved parts were made on a different version of this mesh. Analyze and save them again in Smart Segmentation to use them here.
      </span>
    )
  }
  const changed = Object.keys(partWeights || {}).length
  return (
    <>
      <ToggleField label="Show parts" value={showParts} onChange={onToggleShowParts} disabled={disabled}
        hint="Colour the mesh by part; click a part in the viewport to find it in the list" />
      <div className="retopo-parts__list">
        {parts.parts.map((part, index) => {
          const factor = partWeights?.[part.label] ?? 1
          const picked = pickedPart === part.label
          return (
            <div
              key={part.label}
              ref={el => { if (el) rowRefs.current.set(part.label, el); else rowRefs.current.delete(part.label) }}
              className={`retopo-parts__row${picked ? ' retopo-parts__row--picked' : ''}`}
              onClick={() => onPickPart(picked ? null : part.label)}
              title="Select this part (highlighted in the viewport when Show parts is on)"
            >
              <span className="retopo-parts__swatch" style={{ background: partColor(parts.palette, part.label) }} />
              <span className="retopo-parts__name">
                Part {index + 1}
                <span className="mesh-editor-panel__hint"> · {(part.share * 100).toFixed(part.share < 0.01 ? 1 : 0)}%</span>
              </span>
              <select
                className={`retopo-parts__select${factor !== 1 ? ' retopo-parts__select--changed' : ''}`}
                value={factor}
                disabled={disabled}
                onClick={event => event.stopPropagation()}
                onChange={event => onPartWeight(part.label, Number(event.target.value))}
              >
                {DETAIL_STEPS.map(step => <option key={step.value} value={step.value}>{step.label}</option>)}
              </select>
            </div>
          )
        })}
      </div>
      <span className="mesh-editor-panel__hint">
        {changed
          ? `${changed} part${changed === 1 ? '' : 's'} adjusted. The total face budget stays the same: what one part gains, the others give.`
          : 'Each part keeps its natural share of the faces until you change it.'}
      </span>
      {changed > 0 && (
        <button type="button" className="mesh-editor-btn" onClick={onResetPartWeights} disabled={disabled}>
          <span className="material-symbols-outlined">restart_alt</span>
          <span>Reset part detail</span>
        </button>
      )}
    </>
  )
}

export default function AutoRetopoToolsPanel({
  options,
  setOption,
  running,
  result,
  progress,
  watertight,
  watertightChecking,
  onCheckWatertight,
  onCleanNonManifold,
  repairOptions,
  setRepairOption,
  repairRunning,
  repairResult,
  repairProgress,
  onKeepRepairResult,
  onRevertRepairResult,
  onRun,
  parts,
  partWeights,
  onPartWeight,
  onResetPartWeights,
  showParts,
  onToggleShowParts,
  pickedPart,
  onPickPart,
  onKeepResult,
  onRevertResult,
  disabled,
}) {
  const o = options
  const fieldsDisabled = disabled || running

  // Both defects are repairable and both are handled by the same service call,
  // so the button shows for either — it is only the wording (and which options
  // are meaningful) that changes. Open edges alone: the job is closing the
  // boundary loops, so the remove/split choice and the close-holes toggle drop
  // away (MeshEditorPage forces them for this case).
  const hasNonManifold = watertight?.nonManifoldEdges > 0
  const hasOpenEdges = watertight?.boundaryEdges > 0
  // Floating pieces smaller than the threshold (the biggest piece is never
  // counted: the repair always keeps it). pieceSizes is sorted biggest first.
  const pieceSizes = watertight?.pieceSizes || []
  const minPieceFaces = repairOptions?.min_piece_faces ?? 20
  const smallPieces = pieceSizes.slice(1).filter(n => n < minPieceFaces)
  const smallPieceFaces = smallPieces.reduce((sum, n) => sum + n, 0)
  const hasSmallPieces = smallPieces.length > 0
  const repairLabel = hasNonManifold
    ? (hasOpenEdges ? 'Repair Topology' : 'Clean Non-Manifold Edges')
    : hasOpenEdges ? 'Close Open Edges' : 'Remove Small Pieces'
  const repairTitle = hasNonManifold
    ? 'Resolve non-manifold edges directly (weld, drop duplicate faces, remove/split the offending faces, close small holes) without a full retopo'
    : hasOpenEdges
      ? 'Seal the open boundary loops by triangulating them in place, without a full retopo'
      : 'Delete the small floating pieces, keeping UVs and texture on everything else'

  const watertightLabel = () => {
    if (watertight.watertight) return 'Mesh is already watertight — no need to build a shell.'
    const parts = []
    if (watertight.boundaryEdges > 0) parts.push(`${watertight.boundaryEdges} open edge${watertight.boundaryEdges === 1 ? '' : 's'}`)
    if (watertight.nonManifoldEdges > 0) parts.push(`${watertight.nonManifoldEdges} non-manifold edge${watertight.nonManifoldEdges === 1 ? '' : 's'}`)
    return parts.length ? `Mesh is not watertight (${parts.join(', ')}).` : 'Mesh is not watertight.'
  }

  return (
    <>{/* AUTO RETOPO */}
      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Auto Retopo</span>

        <button
          type="button"
          className="mesh-editor-btn"
          onClick={onCheckWatertight}
          disabled={disabled || running || watertightChecking}
          title="Analyze the current mesh topology for open or non-manifold edges"
        >
          <span className="material-symbols-outlined">{watertightChecking ? 'progress_activity' : 'water_drop'}</span>
          <span>{watertightChecking ? 'Checking…' : 'Check if Watertight'}</span>
        </button>

        {watertight && !watertightChecking && (
          <div
            className="mesh-editor-panel__hint"
            style={{ display: 'flex', alignItems: 'center', gap: '0.4em' }}
          >
            <span
              className="material-symbols-outlined"
              style={{ fontSize: '1.1em', color: watertight.watertight ? '#4caf50' : '#e0a030' }}
            >
              {watertight.watertight ? 'check_circle' : 'warning'}
            </span>
            <span>{watertightLabel()}</span>
          </div>
        )}

        {watertight && !watertightChecking && pieceSizes.length > 1 && (
          <span className="mesh-editor-panel__hint">
            {pieceSizes.length} separate pieces
            {hasSmallPieces ? `, ${smallPieces.length} of them under ${minPieceFaces} faces (${smallPieceFaces} faces in all)` : ''}.
          </span>
        )}

        {watertight && !watertightChecking && (hasNonManifold || hasOpenEdges || hasSmallPieces) && (
          <>
            <button
              type="button"
              className="mesh-editor-btn"
              onClick={onCleanNonManifold}
              disabled={disabled || running || repairRunning}
              title={repairTitle}
            >
              <span className="material-symbols-outlined">{repairRunning ? 'progress_activity' : 'cleaning_services'}</span>
              <span>{repairRunning ? 'Repairing…' : repairLabel}</span>
            </button>
            {repairOptions && (
              <>
                <ToggleField label="Remove small floating pieces" value={repairOptions.remove_small_pieces}
                  onChange={v => setRepairOption('remove_small_pieces', v)} disabled={fieldsDisabled || repairRunning}
                  hint="First delete every separate piece smaller than the limit below: the crumbs AI generators scatter around a model, each of which otherwise becomes its own UV island. Whole pieces only, so UVs and texture survive on the rest; the biggest piece is always kept" />
                <NumberField label="Smaller than (faces)" min={1} max={1000000} step={1}
                  value={repairOptions.min_piece_faces} onChange={v => setRepairOption('min_piece_faces', v)}
                  disabled={fieldsDisabled || repairRunning || !repairOptions.remove_small_pieces}
                  hint={hasSmallPieces
                    ? `${smallPieces.length} piece${smallPieces.length === 1 ? '' : 's'} (${smallPieceFaces} faces) would be removed`
                    : 'No piece is that small'} />
                <ToggleField label="Keep UVs and texture" value={repairOptions.preserve_uv}
                  onChange={v => setRepairOption('preserve_uv', v)} disabled={fieldsDisabled || repairRunning}
                  hint="Repair only the faces that form the defect, leaving every other vertex — and its UV — untouched. Uncheck only if the mesh is too broken for that: the fallback rebuilds the mesh and discards all UVs (and the texture with them)." />
                {!repairOptions.preserve_uv && (
                  <span className="mesh-editor-panel__hint" style={{ color: '#e0a030' }}>
                    The texture will be lost — the fallback welds across UV seams.
                  </span>
                )}
                {hasNonManifold && (
                  <>
                    <SelectField label="Repair method" value={repairOptions.method}
                      onChange={v => setRepairOption('method', v)} disabled={fieldsDisabled || repairRunning}
                      options={[
                        { value: 'remove', label: 'Remove faces (then close holes)' },
                        { value: 'split', label: 'Split vertices (keep faces)' },
                      ]}
                      hint="Remove deletes the offending faces; Split detaches the sheets and leaves open edges" />
                    {repairOptions.preserve_uv && repairOptions.method === 'split' && (
                      <span className="mesh-editor-panel__hint">
                        Split keeps every face by duplicating the shared vertices. They stay at the same
                        position, so the watertight check — which compares positions — still reports the
                        edge. Use Remove to clear the count.
                      </span>
                    )}
                    <ToggleField label="Close resulting holes" value={repairOptions.close_holes}
                      onChange={v => setRepairOption('close_holes', v)} disabled={fieldsDisabled || repairRunning || repairOptions.method === 'split'}
                      hint="Seal the small holes that face removal opens (uncheck to leave them and guarantee no new non-manifold edges)" />
                  </>
                )}
                {(hasNonManifold || hasOpenEdges) && (
                  <NumberField label="Max hole size" min={0} max={5000} step={1}
                    value={repairOptions.max_hole_size} onChange={v => setRepairOption('max_hole_size', v)}
                    disabled={fieldsDisabled || repairRunning
                      || (hasNonManifold && (!repairOptions.close_holes || repairOptions.method === 'split'))}
                    hint="Largest hole (in edges) to close; bigger openings are left intact" />
                )}
                {!hasNonManifold && hasOpenEdges && (
                  <span className="mesh-editor-panel__hint">
                    Each boundary loop is triangulated where it lies — no vertex moves, so the UVs (and
                    the texture) survive. A loop longer than the limit above is left open on purpose: a
                    fan across a big opening produces badly stretched texels. This mesh has{' '}
                    {watertight.boundaryEdges} open edge{watertight.boundaryEdges === 1 ? '' : 's'} in
                    total, so raise the limit if the hole you want sealed is bigger than it.
                  </span>
                )}
              </>
            )}
          </>
        )}

        {repairRunning && <MeshToolProgress progress={repairProgress} />}

        {repairResult && (
          <MeshToolResult
            title="Repair applied"
            rows={repairResult.rows}
            onKeep={onKeepRepairResult}
            onRevert={onRevertRepairResult}
            disabled={repairRunning}
          />
        )}

        <button
          type="button"
          className="mesh-editor-btn mesh-editor-btn--primary"
          onClick={onRun}
          disabled={disabled || running}
          title="Rebuild clean topology with the Python service"
        >
          <span className="material-symbols-outlined">{running ? 'progress_activity' : 'grain'}</span>
          <span>{running ? 'Retopologizing…' : 'Run Auto Retopo'}</span>
        </button>

        {running && <MeshToolProgress progress={progress} />}

        {result && (
          <MeshToolResult
            title="Retopology applied"
            rows={result.rows}
            onKeep={onKeepResult}
            onRevert={onRevertResult}
            disabled={running}
          />
        )}
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Target</span>
        <NumberField label="Target faces" min={50} max={5000000} step={100}
          value={o.target_faces} onChange={v => setOption('target_faces', v)} disabled={fieldsDisabled}
          hint="Approximate face budget of the output" />
        <ToggleField label="Quad-dominant" value={o.quads}
          onChange={v => setOption('quads', v)} disabled={fieldsDisabled}
          hint="Rebuild as quads whose edge loops follow the shape (AutoRemesher), for sculpting, subdivision and animation. The triangle result is built as well and kept instead when the quads come out broken or lose too much detail; the result panel says which and why. The GLB stores each quad as two triangles." />
        {o.quads && (
          <>
            <span className="mesh-editor-panel__hint">
              Works best on characters, creatures and props. Thin parts — walls, branches, leaves —
              tear the quad mesh, and those models fall back to triangles. Expect 2–4× the run time:
              the quads take up to three remesh passes to land on the face budget.
            </span>
            <RangeField label="Quad adaptivity" min={0} max={1} step={0.05} decimals={2}
              value={o.quad_adaptivity} onChange={v => setOption('quad_adaptivity', v)} disabled={fieldsDisabled}
              hint="0 keeps every quad the same size; 1 uses smaller quads where the surface bends" />
            <RangeField label="Quad anisotropy" min={0} max={1} step={0.05} decimals={2}
              value={o.quad_anisotropy} onChange={v => setOption('quad_anisotropy', v)} disabled={fieldsDisabled}
              hint="0 keeps quads square; 1 stretches them along the flatter direction (long on tubes and ridges, square on spheres)" />
            <RangeField label="Quad crease angle" suffix="°" min={30} max={180} step={1}
              value={o.quad_sharp_angle} onChange={v => setOption('quad_sharp_angle', v)} disabled={fieldsDisabled}
              hint="Edges folded sharper than this become creases the quad edges line up with" />
            <RangeField label="Max detail cost" suffix="%" min={0} max={100} step={1}
              value={o.quad_max_cost} onChange={v => setOption('quad_max_cost', v)} disabled={fieldsDisabled}
              hint="Keep the triangles when the quads end up further from the original than them by more than this. Raise it to accept looser quads." />
            <RangeField label="Budget passes" min={0} max={5} step={1}
              value={o.quad_calibrate_passes} onChange={v => setOption('quad_calibrate_passes', v)} disabled={fieldsDisabled}
              hint="Extra quad runs allowed to land near the face budget — the remesher comes out 25–55% short on the first try. 0 is fastest and lightest." />
          </>
        )}
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Watertight shell</span>
        {watertight?.watertight && o.watertight && (
          <span className="mesh-editor-panel__hint">The mesh is already watertight; you can turn this off to remesh the surface directly and stay closer to the original.</span>
        )}
        <ToggleField label="Watertight shell" value={o.watertight}
          onChange={v => setOption('watertight', v)} disabled={fieldsDisabled}
          hint="Build a unified voxel shell (robust) vs. remesh the surface directly" />
        <NumberField label="Shell resolution" min={16} max={1024} step={8}
          value={o.shell_resolution} onChange={v => setOption('shell_resolution', v)}
          disabled={fieldsDisabled || !o.watertight}
          hint="Voxel grid cells along the longest bbox axis" />
        <RangeField label="Close iterations" min={0} max={20} step={1}
          value={o.shell_close_iter} onChange={v => setOption('shell_close_iter', v)}
          disabled={fieldsDisabled || !o.watertight}
          hint="Morphological closing to bridge cracks" />
        <RangeField label="Smooth (sigma)" min={0} max={5} step={0.05} decimals={2}
          value={o.shell_smooth} onChange={v => setOption('shell_smooth', v)}
          disabled={fieldsDisabled || !o.watertight}
          hint="SDF blur sigma in voxels; kills voxel ripple (lower = crisper). The default suits characters, creatures and vegetation, where the blur mostly costs small detail — pointed hats, fingers, thin branches — because the remesh and projection stages already remove most ripple. Raise it toward 1.4 for buildings and other hard-surface models: flat walls are where voxel staircase actually shows, and there the blur earns its keep." />
        <RangeField label="Taubin polish" min={0} max={100} step={1}
          value={o.shell_taubin} onChange={v => setOption('shell_taubin', v)}
          disabled={fieldsDisabled || !o.watertight}
          hint="Taubin smoothing steps on the dense shell (0 disables)" />
        <RangeField label="Samples / pitch" min={1} max={8} step={0.5} decimals={1}
          value={o.shell_samples_per_pitch} onChange={v => setOption('shell_samples_per_pitch', v)}
          disabled={fieldsDisabled || !o.watertight}
          hint=">= 2 guarantees gap-free voxel coverage" />
        <NumberField label="Max memory (GB)" min={0} max={128} step={0.5}
          value={o.max_memory_gb} onChange={v => setOption('max_memory_gb', v)}
          disabled={fieldsDisabled || !o.watertight}
          hint="Auto-lower shell resolution to fit this budget (0 disables)" />
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Remesh</span>
        <ToggleField label="Smart density" value={o.smart_density}
          onChange={v => setOption('smart_density', v)} disabled={fieldsDisabled}
          hint="More faces on hands, head and other extremities the shape skeleton finds, the rest spent as the Style below decides. Curvature-adaptive, Remesh iterations, Feature angle and Calibrate passes are not used while it is on" />
        <SelectField label="Style" value={o.smart_engine}
          onChange={v => setOption('smart_engine', v)} disabled={fieldsDisabled || !o.smart_density}
          options={[
            { value: 'qem', label: 'Game low poly' },
            { value: 'hardsurface', label: 'Hard surface' },
            { value: 'remesh', label: 'Even triangles' },
          ]}
          hint="Hard surface: Keeps original vertices (meshoptimizer): flat panels become a few long triangles and box edges stay crisp, the look of Optimize; best on vehicles, props and buildings, can leave spikes on thin cloth. Game low poly: Big flat faces where the surface is flat, edges kept on sharp creases, every vertex placed where it best fits (importance-weighted quadric decimation): the most faithful result and the look of a hand-made low poly. Some triangles are long and thin. Even triangles: Evenly shaped triangles (stretched along flat directions), every vertex on the surface (C++ adaptive remesher): for sculpting, subdivision or simulation; a little less faithful." />
        <ToggleField label="Curvature-adaptive" value={o.adaptive}
          onChange={v => setOption('adaptive', v)} disabled={fieldsDisabled || o.smart_density}
          hint="More faces where the surface bends" />
        <NumberField label="Remesh iterations" min={1} max={100} step={1}
          value={o.remesh_iters} onChange={v => setOption('remesh_iters', v)} disabled={fieldsDisabled || o.smart_density} />
        <RangeField label="Feature angle" suffix="°" min={0} max={180} step={1}
          value={o.feature_deg} onChange={v => setOption('feature_deg', v)} disabled={fieldsDisabled || o.smart_density}
          hint="Crease angle preserved as a feature" />
        <RangeField label="Calibrate passes" min={0} max={10} step={1}
          value={o.calibrate_passes} onChange={v => setOption('calibrate_passes', v)} disabled={fieldsDisabled || o.smart_density}
          hint="Extra full remesh passes allowed when the first lands more than ~10% under the target face count (only the internal edge length changes). 0 disables" />
      </div>

      {o.smart_density && (
        <div className="mesh-editor-panel__section">
          <span className="mesh-editor-panel__section-title">Part detail</span>
          <PartDetailSection {...{
            parts, partWeights, onPartWeight, onResetPartWeights,
            showParts, onToggleShowParts, pickedPart, onPickPart,
            disabled: fieldsDisabled,
          }} />
        </div>
      )}

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Feature preservation</span>
        <ToggleField label="Preserve features" value={o.preserve_features}
          onChange={v => setOption('preserve_features', v)} disabled={fieldsDisabled}
          hint="Hard-surface mode: keep sharp creases crisp, skip smoothing/projection" />
        <RangeField label="Feature angle" suffix="°" min={0} max={180} step={1}
          value={o.feature_angle} onChange={v => setOption('feature_angle', v)}
          disabled={fieldsDisabled || !o.preserve_features}
          hint="Crease angle treated as a hard edge when preserve features is on" />
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Silhouette projection</span>
        {o.preserve_features && !o.watertight && (
          <span className="mesh-editor-panel__hint">Projection is skipped while Preserve features is on (surface mode only).</span>
        )}
        {o.preserve_features && o.watertight && (
          <span className="mesh-editor-panel__hint">Watertight shells are always projected onto the original surface, even with Preserve features on.</span>
        )}
        <ToggleField label="Project to surface" value={o.project}
          onChange={v => setOption('project', v)} disabled={fieldsDisabled || (o.preserve_features && !o.watertight)}
          hint="Project the remesh back onto the original surface" />
        <NumberField label="Projection iterations" min={0} max={100} step={1}
          value={o.project_iters} onChange={v => setOption('project_iters', v)}
          disabled={fieldsDisabled || !o.project || (o.preserve_features && !o.watertight)} />
        <RangeField label="Relax strength" min={0} max={1} step={0.05} decimals={2}
          value={o.relax_strength} onChange={v => setOption('relax_strength', v)}
          disabled={fieldsDisabled || !o.project || (o.preserve_features && !o.watertight)}
          hint="Tangential relaxation factor per iteration" />
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Symmetry</span>
        {o.quads && (
          <span className="mesh-editor-panel__hint">Mirror is not available with Quad-dominant: the quad remesher has no symmetry option, and folding the result across a plane would cut its quads.</span>
        )}
        <SelectField label="Mirror" value={o.mirror}
          onChange={v => setOption('mirror', v)} disabled={fieldsDisabled || o.quads}
          options={[
            { value: 'off', label: 'Off' },
            { value: 'auto', label: 'Auto (most symmetric axis)' },
            { value: 'x', label: 'X axis' },
            { value: 'y', label: 'Y axis' },
            { value: 'z', label: 'Z axis' },
          ]}
          hint="Keep one half of the result and reflect it onto the other, so both sides share the same edge flow — useful for rigging (mirrored weight painting) and for Auto UV's symmetry seam. The plane is found on the original mesh." />
        <RangeField label="Max detail cost" suffix="%" min={0} max={100} step={1}
          value={o.mirror_max_cost} onChange={v => setOption('mirror_max_cost', v)}
          disabled={fieldsDisabled || o.mirror === 'off' || o.quads}
          hint="A model that only looks symmetric (a turned head, a sword in one hand) loses real geometry to the mirror. If mirroring raises the distance to the original by more than this, the unmirrored result is kept. Raise it to force the mirror." />
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Compute</span>
        <SelectField label="Device" value={o.device}
          onChange={v => setOption('device', v)} disabled={fieldsDisabled}
          options={[
            { value: 'auto', label: 'Auto (GPU if NVIDIA)' },
            { value: 'cpu', label: 'CPU' },
            { value: 'cuda', label: 'CUDA (NVIDIA GPU)' },
          ]}
          hint="Runs the watertight-shell stage (CuPy) and the surface-projection stage (CuPy + NVIDIA Warp) on NVIDIA GPUs; falls back to CPU when unavailable. Remesh / 'Building clean topology' always runs on the CPU." />
      </div>

      <div className="mesh-editor-panel__section">
        <span className="mesh-editor-panel__section-title">Misc</span>
        <NumberField label="Seed" min={0} step={1}
          value={o.seed} onChange={v => setOption('seed', v)} disabled={fieldsDisabled}
          hint="RNG seed for reproducibility" />
      </div>

      <div className="mesh-editor-panel__notes">
        <span className="mesh-editor-panel__hint">Auto Retopo runs on the Python mesh-tools service (Settings → Mesh Tools).</span>
        <span className="mesh-editor-panel__hint">The result replaces the mesh; use Keep or Revert to decide.</span>
      </div>
    </>
  )
}
