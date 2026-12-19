import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import './ModelScriptsDialog.css'

/**
 * The Blender scripts a "Model with AI" model was built with (its `script`
 * ops): the exact Python the AI ran on this PC, read-only, with the shapes it
 * was given and a copy button. scripts: [{ id, code, inputs, material }].
 */
export default function ModelScriptsDialog({ scripts, onClose }) {
  const [activeId, setActiveId] = useState(scripts[0]?.id || null)
  const [copied, setCopied] = useState(false)
  const active = scripts.find(s => s.id === activeId) || scripts[0]

  useEffect(() => {
    const onKeyDown = (event) => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  if (!active) return null
  const lines = active.code.replace(/\r\n/g, '\n').split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(active.code)
      setCopied(true)
    } catch {
      // clipboard refused (not focused, no permission): the code stays selectable
    }
  }

  return createPortal(
    <div className="model-scripts-overlay" onMouseDown={onClose}>
      <div
        className="model-scripts"
        role="dialog"
        aria-modal="true"
        aria-labelledby="model-scripts-title"
        onMouseDown={event => event.stopPropagation()}
      >
        <div className="model-scripts__header">
          <div className="model-scripts__title-group">
            <span className="material-symbols-outlined">code_blocks</span>
            <div>
              <h2 className="model-scripts__title" id="model-scripts-title">
                Blender script{scripts.length === 1 ? '' : 's'}
              </h2>
              <p className="model-scripts__subtitle">
                The Python the AI ran in Blender on this PC to build this model. Each mesh it left became a part named after the script and the object.
              </p>
            </div>
          </div>
          <button type="button" className="model-scripts__close" onClick={onClose} aria-label="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>

        <div className="model-scripts__body">
          {scripts.length > 1 && (
            <nav className="model-scripts__list" aria-label="Scripts">
              {scripts.map(s => (
                <button
                  key={s.id}
                  type="button"
                  className={`model-scripts__item ${s.id === active.id ? 'model-scripts__item--active' : ''}`}
                  onClick={() => setActiveId(s.id)}
                >
                  <span className="model-scripts__item-name">{s.id}</span>
                  <span className="model-scripts__item-meta">{s.code.split('\n').length} lines</span>
                </button>
              ))}
            </nav>
          )}

          <section className="model-scripts__view">
            <div className="model-scripts__toolbar">
              <div className="model-scripts__facts">
                <span className="model-scripts__fact"><strong>{active.id}</strong></span>
                <span className="model-scripts__fact">{lines.length} line{lines.length === 1 ? '' : 's'}</span>
                {active.inputs.length > 0 && (
                  <span className="model-scripts__fact" title="Shapes of the model put into the scene before the script ran">
                    inputs: {active.inputs.join(', ')}
                  </span>
                )}
                {active.material && (
                  <span className="model-scripts__fact" title="The material of objects the script left without one">
                    material: {active.material}
                  </span>
                )}
              </div>
              <button type="button" className="model-scripts__btn" onClick={copy}>
                <span className="material-symbols-outlined">{copied ? 'check' : 'content_copy'}</span>
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="model-scripts__code" tabIndex={0}>
              {lines.map((line, i) => (
                <div className="model-scripts__line" key={i}>
                  <span className="model-scripts__gutter" aria-hidden="true">{i + 1}</span>
                  <span className="model-scripts__text">{line || ' '}</span>
                </div>
              ))}
            </pre>
          </section>
        </div>
      </div>
    </div>,
    document.body
  )
}
