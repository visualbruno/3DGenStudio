import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useNotifications } from '../context/NotificationContext'
import LogsModal from './LogsModal'
import RemoteStatusBanner from './RemoteStatusBanner'
import './Header.css'
import localVersionInfo from '../../version.json'
import { API_BASE } from '../config'

const GITHUB_VERSION_URL = 'https://github.com/visualbruno/3DGenStudio/blob/main/version.json'
const GITHUB_RAW_VERSION_URL = GITHUB_VERSION_URL
  .replace('https://github.com/', 'https://raw.githubusercontent.com/')
  .replace('/blob/', '/')

let cachedVersionCheck = null
let versionCheckPromise = null

async function checkForAppUpdate() {
  if (cachedVersionCheck) return cachedVersionCheck
  if (!versionCheckPromise) {
    versionCheckPromise = (async () => {
      const localVersion = String(localVersionInfo?.version || '').trim()
      const response = await fetch(GITHUB_RAW_VERSION_URL, { cache: 'no-store' })
      if (!response.ok) {
        throw new Error(`Failed to fetch remote version: ${response.status}`)
      }

      const remoteData = await response.json()
      const remoteVersion = String(remoteData?.version || '').trim()
      const remoteMessage = String(remoteData?.message || '').trim()
      const result = {
        hasUpdate: Boolean(localVersion && remoteVersion && localVersion !== remoteVersion),
        localVersion,
        remoteVersion,
        remoteMessage,
      }
      cachedVersionCheck = result
      return result
    })()
  }

  try {
    return await versionCheckPromise
  } finally {
    versionCheckPromise = null
  }
}

function getNotificationCardToneClass(tone) {
  if (tone === 'success') return 'header__notifications-card--success'
  if (tone === 'warning' || tone === 'error') return 'header__notifications-card--warning'
  return 'header__notifications-card--neutral'
}

function getNotificationIcon(tone) {
  if (tone === 'success') return 'check_circle'
  if (tone === 'warning' || tone === 'error') return 'error'
  return 'info'
}

export default function Header({ showSearch = false, showCreateNew = false, onSettingsClick, title = '', centerTitle = false, searchValue = '', onSearchChange, searchPlaceholder = 'Search Assets', projectId = null }) {
  const location = useLocation()
  const navigate = useNavigate()
  const { notifications, addNotification, clearNotifications, removeNotification } = useNotifications()
  const [showNotifications, setShowNotifications] = useState(false)
  // Owned here rather than by each page (the way Settings is), so the Logs
  // panel is reachable from every screen without touching any page component.
  const [showLogs, setShowLogs] = useState(false)
  // 'idle' | 'busy' | 'done' | 'error' - the button's icon doubles as feedback.
  const [freeMemoryState, setFreeMemoryState] = useState('idle')
  const freeMemoryResetRef = useRef(null)
  const [isCheckingVersion, setIsCheckingVersion] = useState(true)
  const [versionCheckError, setVersionCheckError] = useState('')
  const [versionStatus, setVersionStatus] = useState({
    hasUpdate: false,
    localVersion: String(localVersionInfo?.version || '').trim(),
    remoteVersion: '',
    remoteMessage: '',
  })
  const notificationRef = useRef(null)
  const hasAppNotifications = notifications.length > 0
  const hasUnreadNotifications = versionStatus.hasUpdate || hasAppNotifications

  const isActive = (path) => location.pathname.startsWith(path)

  useEffect(() => {
    let active = true

    const runVersionCheck = async () => {
      setIsCheckingVersion(true)
      setVersionCheckError('')
      try {
        const result = await checkForAppUpdate()
        if (active) setVersionStatus(result)
      } catch (error) {
        if (active) {
          console.error('Version check failed:', error)
          setVersionCheckError('Could not check for updates right now.')
        }
      } finally {
        if (active) setIsCheckingVersion(false)
      }
    }

    runVersionCheck()
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!showNotifications) return undefined

    const onPointerDown = (event) => {
      if (notificationRef.current && !notificationRef.current.contains(event.target)) {
        setShowNotifications(false)
      }
    }

    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [showNotifications])

  useEffect(() => () => clearTimeout(freeMemoryResetRef.current), [])

  // Unload ComfyUI's models and drop its cached node outputs. ComfyUI applies
  // it on its worker's next loop (after the running prompt, if any), so the
  // next run of a workflow reloads its models from disk.
  const handleFreeComfyMemory = async () => {
    if (freeMemoryState === 'busy') return
    clearTimeout(freeMemoryResetRef.current)
    setFreeMemoryState('busy')
    let nextState = 'done'
    try {
      const res = await fetch(`${API_BASE}/comfyui/free`, { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data?.error || 'Failed to free ComfyUI memory')
    } catch (error) {
      nextState = 'error'
      addNotification({
        title: 'Could not free ComfyUI memory',
        message: error.message,
        tone: 'error',
        source: 'ComfyUI'
      })
    }
    setFreeMemoryState(nextState)
    freeMemoryResetRef.current = setTimeout(() => setFreeMemoryState('idle'), 2500)
  }

  const freeMemoryTitle = {
    idle: 'Free ComfyUI memory (unload models from RAM/VRAM and clear its cache)',
    busy: 'Freeing ComfyUI memory...',
    done: 'ComfyUI memory freed (applied once any running workflow finishes)',
    error: 'Could not free ComfyUI memory - see notifications'
  }[freeMemoryState]
  const freeMemoryIcon = {
    idle: 'mop',
    busy: 'progress_activity',
    done: 'check',
    error: 'error'
  }[freeMemoryState]

  const handleNotificationClick = (notification) => {
    if (!notification.projectId) return
    // Dismiss the alert, close the panel, then deep-link to the project. The
    // focus target travels in router state so the destination page can center
    // (Graph) or scroll to (Kanban) the originating card once it has loaded.
    // The nonce only has to be unique per click: the notification's own id is
    // (a UUID, and the notification is gone once clicked).
    removeNotification(notification.id)
    setShowNotifications(false)
    navigate(`/projects/${notification.projectId}`, {
      state: { focusTargetId: notification.targetId ?? null, focusNonce: notification.id }
    })
  }

  return (
    <>
    <header className="header" id="main-header">
      <div className="header__left">
        <Link to="/projects" className="header__logo">
          3D Gen Studio
        </Link>
        <nav className="header__nav">
          <Link
            to="/projects"
            className={`header__nav-link ${isActive('/projects') ? 'header__nav-link--active' : ''}`}
          >
            Projects
          </Link>
          <Link to="/assets" className={`header__nav-link ${isActive('/assets') ? 'header__nav-link--active' : ''}`}>Assets</Link>
          <Link to="/assembly" className={`header__nav-link ${isActive('/assembly') ? 'header__nav-link--active' : ''}`}>Assembly</Link>
          <Link to="/trees" className={`header__nav-link ${isActive('/trees') ? 'header__nav-link--active' : ''}`}>Trees</Link>
          <Link to="/vfx" className={`header__nav-link ${isActive('/vfx') ? 'header__nav-link--active' : ''}`}>VFX</Link>
          <Link to="/buildings" className={`header__nav-link ${isActive('/buildings') ? 'header__nav-link--active' : ''}`}>Buildings</Link>
          <Link to="/wiki" className={`header__nav-link ${isActive('/wiki') ? 'header__nav-link--active' : ''}`}>Wiki</Link>
        </nav>
      </div>

      {centerTitle && title && (
        <div className="header__title-wrap">
          <h1 className="header__title">{title}</h1>
        </div>
      )}

      <div className="header__right">
        {showSearch && (
          onSearchChange ? (
            <div className="header__search-btn header__search-field">
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>search</span>
              <input
                type="text"
                className="header__search-input"
                value={searchValue}
                onChange={event => onSearchChange(event.target.value)}
                placeholder={searchPlaceholder}
                id="search-assets-input"
              />
              {searchValue && (
                <button
                  type="button"
                  className="header__search-clear"
                  onClick={() => onSearchChange('')}
                  title="Clear search"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>close</span>
                </button>
              )}
            </div>
          ) : (
            <button className="header__search-btn" id="search-assets-btn">
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>search</span>
              <span className="header__search-text">Search Assets</span>
            </button>
          )
        )}

        {projectId && (
          isActive('/board') ? (
            <Link to={`/projects/${projectId}`} className="header__search-btn" title="Back to workspace">
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_back</span>
              <span className="header__search-text">Workspace</span>
            </Link>
          ) : (
            <Link to={`/board?projectId=${projectId}`} className="header__search-btn" title="Open brainstorming boards">
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>dashboard</span>
              <span className="header__search-text">Boards</span>
            </Link>
          )
        )}

        <div className="header__actions">
          <button
            className={`header__icon-btn header__icon-btn--free-${freeMemoryState}`}
            id="free-comfy-memory-btn"
            title={freeMemoryTitle}
            onClick={handleFreeComfyMemory}
            disabled={freeMemoryState === 'busy'}
            aria-label="Free ComfyUI memory"
            aria-busy={freeMemoryState === 'busy'}
          >
            <span className="material-symbols-outlined">{freeMemoryIcon}</span>
          </button>
          <button
            className="header__icon-btn"
            id="logs-btn"
            title="View service logs"
            onClick={() => setShowLogs(true)}
            aria-label="View service logs"
          >
            <span className="material-symbols-outlined">terminal</span>
          </button>
          <button
            className={`header__icon-btn ${hasUnreadNotifications ? 'header__icon-btn--update' : ''}`}
            id="notifications-btn"
            title={hasUnreadNotifications ? 'You have new notifications' : 'Notifications'}
            onClick={() => setShowNotifications(open => !open)}
            aria-label="Open notifications"
            aria-expanded={showNotifications}
          >
            <span className="material-symbols-outlined">notifications</span>
            {hasUnreadNotifications && <span className="header__notif-dot" aria-hidden="true" />}
          </button>
          <button className="header__icon-btn" id="settings-btn" title="Settings" onClick={onSettingsClick}>
            <span className="material-symbols-outlined">settings</span>
          </button>
        </div>

        {showNotifications && (
          <div className="header__notifications-pop" ref={notificationRef} role="dialog" aria-label="Notifications">
            <div className="header__notifications-head">
              <p className="header__notifications-title">App Notifications</p>
              <div className="header__notifications-head-actions">
                {hasAppNotifications && (
                  <button
                    type="button"
                    className="header__notifications-clear"
                    onClick={clearNotifications}
                  >
                    Clear app alerts
                  </button>
                )}
                <button
                  type="button"
                  className="header__notifications-close"
                  onClick={() => setShowNotifications(false)}
                  aria-label="Close notifications"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>close</span>
                </button>
              </div>
            </div>

            {notifications.map(notification => {
              const isClickable = Boolean(notification.projectId)
              return (
                <div
                  key={notification.id}
                  className={`header__notifications-card ${getNotificationCardToneClass(notification.tone)}${isClickable ? ' header__notifications-card--clickable' : ''}`}
                  onClick={isClickable ? () => handleNotificationClick(notification) : undefined}
                  role={isClickable ? 'button' : undefined}
                  tabIndex={isClickable ? 0 : undefined}
                  onKeyDown={isClickable ? (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      handleNotificationClick(notification)
                    }
                  } : undefined}
                >
                  <span className="material-symbols-outlined">{getNotificationIcon(notification.tone)}</span>
                  <div>
                    <p className="header__notifications-card-title">{notification.title}</p>
                    {notification.source && (
                      <p className="header__notifications-card-text">{notification.source}</p>
                    )}
                    {notification.message && (
                      <p className="header__notifications-card-text">{notification.message}</p>
                    )}
                    {isClickable && (
                      <p className="header__notifications-card-hint">Click to open the card</p>
                    )}
                  </div>
                </div>
              )
            })}

            {isCheckingVersion && (
              <div className="header__notifications-card header__notifications-card--neutral">
                <span className="material-symbols-outlined">sync</span>
                <div>
                  <p className="header__notifications-card-title">Checking for updates...</p>
                  <p className="header__notifications-card-text">Contacting GitHub to compare versions.</p>
                </div>
              </div>
            )}

            {!isCheckingVersion && versionCheckError && (
              <div className="header__notifications-card header__notifications-card--warning">
                <span className="material-symbols-outlined">error</span>
                <div>
                  <p className="header__notifications-card-title">Update check unavailable</p>
                  <p className="header__notifications-card-text">{versionCheckError}</p>
                </div>
              </div>
            )}

            {!isCheckingVersion && !versionCheckError && versionStatus.hasUpdate && (
              <div className="header__notifications-card header__notifications-card--success">
                <span className="material-symbols-outlined">new_releases</span>
                <div>
                  <p className="header__notifications-card-title">New version available: v{versionStatus.remoteVersion}</p>
                  <p className="header__notifications-card-text">You are currently on v{versionStatus.localVersion}.</p>
                  {versionStatus.remoteMessage && (
                    <p className="header__notifications-card-text">{versionStatus.remoteMessage}</p>
                  )}
                </div>
              </div>
            )}

            {!isCheckingVersion && !versionCheckError && !versionStatus.hasUpdate && (
              <div className="header__notifications-card header__notifications-card--neutral">
                <span className="material-symbols-outlined">check_circle</span>
                <div>
                  <p className="header__notifications-card-title">You are up to date</p>
                  <p className="header__notifications-card-text">Current version: v{versionStatus.localVersion}</p>
                </div>
              </div>
            )}


          </div>
        )}

        {showCreateNew && (
          <Link to="/projects/new" className="header__create-btn" id="create-new-btn">
            Create New
          </Link>
        )}
      </div>

      {showLogs && <LogsModal onClose={() => setShowLogs(false)} />}
    </header>
    {/* Rendered here rather than in each of the nine pages that mount a Header. */}
    <RemoteStatusBanner />
    </>
  )
}
