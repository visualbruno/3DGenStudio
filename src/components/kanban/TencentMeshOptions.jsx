import {
  TENCENT_GENERATION_TYPE_OPTIONS,
  TENCENT_MODEL_VERSION_OPTIONS,
  TENCENT_STYLE_OPTIONS,
  TENCENT_TEXTURE_RESOLUTION_OPTIONS,
  formatTencentStyle,
  getTencentFaceRange,
  hasTencentExtendedOptions,
  normalizeTencentGenerationType,
  normalizeTencentModel
} from '../../utils/tencentMesh'

function Checkbox({ checked, label, onToggle, className }) {
  return (
    <label className={className}>
      <div className={`params-card__checkbox ${checked ? 'params-card__checkbox--checked' : 'params-card__checkbox--unchecked'}`} onClick={onToggle}>
        {checked && <span className="material-symbols-outlined" style={{ fontSize: '10px', color: 'var(--on-tertiary)', fontWeight: 700 }}>check</span>}
      </div>
      <span>{label}</span>
    </label>
  )
}

// Tencent Hunyuan3D (TokenHub) mesh generation fields. `variant` picks the
// Kanban card styling or the graph node one (which must not start a drag).
export default function TencentMeshOptions({ draft, onChange, variant = 'kanban' }) {
  const isGraph = variant === 'graph'
  const selectClass = isGraph ? 'params-card__select nodrag' : 'image-card__attribute-select'
  const inputClass = isGraph ? 'params-card__input nodrag' : 'params-card__input'
  const checkboxClass = isGraph ? 'params-card__checkbox-label nodrag' : 'params-card__checkbox-label'

  const model = normalizeTencentModel(draft?.modelVersion)
  const generationType = normalizeTencentGenerationType(draft?.generationType)
  const faceRange = getTencentFaceRange(model)
  const extended = hasTencentExtendedOptions(model)
  const textured = generationType === 'Normal'

  const checkboxField = (field, label, text) => (
    <div className="params-card__field">
      <label className="params-card__label font-label">{label}</label>
      <Checkbox className={checkboxClass} checked={Boolean(draft?.[field])} label={text} onToggle={() => onChange(field, !draft?.[field])} />
    </div>
  )

  return (
    <>
      <div className="params-card__field">
        <label className="params-card__label font-label">Model</label>
        <select className={selectClass} value={model} onChange={event => onChange('modelVersion', event.target.value)}>
          {TENCENT_MODEL_VERSION_OPTIONS.map(option => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      </div>

      <div className="params-card__field">
        <label className="params-card__label font-label">Generation Type</label>
        <select className={selectClass} value={generationType} onChange={event => onChange('generationType', event.target.value)}>
          {TENCENT_GENERATION_TYPE_OPTIONS.map(option => (
            <option key={option} value={option}>{option === 'Normal' ? 'Normal (textured)' : 'Geometry (no texture)'}</option>
          ))}
        </select>
      </div>

      <div className="params-card__field">
        <label className="params-card__label font-label">Face Count ({faceRange.min.toLocaleString()}–{faceRange.max.toLocaleString()})</label>
        <input
          type="number"
          min={faceRange.min}
          max={faceRange.max}
          className={inputClass}
          placeholder="Face count"
          value={draft?.faceCount ?? 500000}
          onChange={event => onChange('faceCount', event.target.value)}
        />
      </div>

      {extended && checkboxField('faceStrict', 'Strict Face Count', 'Force the exact face count')}

      {textured && checkboxField('enablePBR', 'Enable PBR', 'Generate a PBR-ready mesh')}

      {extended && textured && (
        <>
          <div className="params-card__field">
            <label className="params-card__label font-label">Texture Resolution</label>
            <select className={selectClass} value={draft?.textureResolution || '4k'} onChange={event => onChange('textureResolution', event.target.value)}>
              {TENCENT_TEXTURE_RESOLUTION_OPTIONS.map(option => (
                <option key={option} value={option}>{option}</option>
              ))}
            </select>
          </div>
          {checkboxField('seamless', 'Seamless Texture', 'Reduce seams (less detail)')}
          {checkboxField('bakeLighting', 'Bake Lighting', 'Keep the input image lighting')}
        </>
      )}

      {extended && (
        <div className="params-card__field">
          <label className="params-card__label font-label">Style (text prompt only)</label>
          <select className={selectClass} value={draft?.style || ''} onChange={event => onChange('style', event.target.value)}>
            {TENCENT_STYLE_OPTIONS.map(option => (
              <option key={option || 'none'} value={option}>{formatTencentStyle(option)}</option>
            ))}
          </select>
        </div>
      )}
    </>
  )
}
