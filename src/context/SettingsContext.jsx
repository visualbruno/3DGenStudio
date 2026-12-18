import { useState, useEffect, useCallback } from 'react'
import { SettingsContext } from './SettingsContext.shared'
import { API_BASE } from '../config'

const BACKEND_RETRY_MS = 1000
const DEFAULT_CUSTOM_API_TYPE = 'image-generation'

function normalizeCustomApiType(type) {
  return ['image-generation', 'image-edit', 'mesh-generation', 'mesh-edit', 'mesh-texturing', 'mesh-rigging'].includes(type)
    ? type
    : DEFAULT_CUSTOM_API_TYPE
}

function normalizeSettings(settings) {
  return {
    ...settings,
    apis: {
      ...settings?.apis,
      custom: (settings?.apis?.custom || []).map(api => ({
        ...api,
        type: normalizeCustomApiType(api?.type)
      }))
    }
  }
}

export function SettingsProvider({ children }) {
  const [settings, setSettings] = useState({
    profile: { name: 'User', avatar: null },
    initialSetupComplete: false,
    apis: {
      google: {
        apiKey: '',
        imageGeneration: {
          headerName: 'x-goog-api-key',
          payloadTemplate: {
            contents: [
              {
                parts: [
                  { text: '{prompt}' }
                ]
              }
            ]
          },
          models: {
            nanobana: {
              name: 'Nanobanana',
              url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent'
            },
            nanobana_pro: {
              name: 'Nanobanana Pro',
              url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image-preview:generateContent'
            },
            nanobana_2: {
              name: 'Nanobanana 2',
              url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image-preview:generateContent'
            }
          }
        }
      },
      openai: {
        apiKey: '',
        imageGeneration: {
          url: 'https://api.openai.com/v1/images/generations',
          headers: {
            Authorization: 'Bearer {apiKey}'
          },
          payloadTemplate: {
            model: 'gpt-image-2.5',
            prompt: '{prompt}',
            n: 1,
            size: '1024x1024'
          },
          models: {
            openai_gpt_image_2_5_sunburst: {
              name: 'gpt-image-2.5-sunburst',
              model: 'gpt-image-2.5-sunburst'
            },
            openai_gpt_image_2_5_flare: {
              name: 'gpt-image-2.5-flare',
              model: 'gpt-image-2.5-flare'
            },
            openai_gpt_image_2_6_sunburst: {
              name: 'gpt-image-2.6-sunburst',
              model: 'gpt-image-2.6-sunburst'
            },
            openai_gpt_image_2_6_flare: {
              name: 'gpt-image-2.6-flare',
              model: 'gpt-image-2.6-flare'
            }						
          },
          responseMapping: {
            imageBase64Field: 'data[0].b64_json',
            createdField: 'created',
            usageField: 'usage'
          }
        },
        imageEdit: {
          url: 'https://api.openai.com/v1/images/edits',
          headers: {
            Authorization: 'Bearer {apiKey}'
          },
          payloadTemplate: {
            model: 'gpt-image-1.5',
            prompt: '{prompt}',
            size: '1024x1024'
          },
          models: {
            openai_gpt_image_2_5_sunburst: {
              name: 'gpt-image-2.5-sunburst',
              model: 'gpt-image-2.5-sunburst'
            },
            openai_gpt_image_2_5_flare: {
              name: 'gpt-image-2.5-flare',
              model: 'gpt-image-2.5-flare'
            },
            openai_gpt_image_2_6_sunburst: {
              name: 'gpt-image-2.6-sunburst',
              model: 'gpt-image-2.6-sunburst'
            },
            openai_gpt_image_2_6_flare: {
              name: 'gpt-image-2.6-flare',
              model: 'gpt-image-2.6-flare'
            }					
          },
          responseMapping: {
            imageBase64Field: 'data[0].b64_json',
            createdField: 'created',
            usageField: 'usage'
          }
        }
      },
      tencentcloud: {
        apiKey: '',
        meshGeneration: {
          models: {
            meshgeneration: {
              name: 'Hunyuan3D',
              model: 'meshgeneration'
            }
          }
        }
      },
      tripoai: {
        apiKey: '',
        meshGeneration: {
          models: {
            meshgeneration: {
              name: 'Tripo AI',
              model: 'meshgeneration'
            }
          }
        }
      },
      hitem3d: {
        accessKey: '',
        secretKey: '',
        accessToken: ''
      },
      comfyui: {
        path: '',
        modelsPath: '',
        url: 'http://127.0.0.1',
        port: '8188'
      },
      custom: []
    }
  })
  // True until the backend's real settings have arrived. A failed request must
  // NOT clear it: the placeholder above says initialSetupComplete: false, so
  // treating it as loaded reopens the setup wizard on an existing install, and
  // closing that wizard saves the placeholder over the user's API keys and paths.
  const [loading, setLoading] = useState(true)

  // Resolves to false only when the backend could not be reached at all.
  const fetchSettings = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/settings`)
      if (res.ok) {
        const data = await res.json()
        setSettings(normalizeSettings(data))
        setLoading(false)
      }
      return true
    } catch (err) {
      console.error('Failed to fetch settings:', err)
      return false
    }
  }, [])

  // The browser can be open before the backend is listening (run.bat starts
  // both at once), so keep asking until something answers.
  useEffect(() => {
    let cancelled = false
    let timer = null
    const load = async () => {
      const reached = await fetchSettings()
      if (!reached && !cancelled) timer = setTimeout(load, BACKEND_RETRY_MS)
    }
    load()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [fetchSettings])

  const updateSettings = async (newSettings) => {
    try {
      const normalizedSettings = normalizeSettings(newSettings)
      const res = await fetch(`${API_BASE}/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(normalizedSettings)
      })
      const data = await res.json()
      const normalizedData = normalizeSettings(data)
      setSettings(normalizedData)
      return normalizedData
    } catch (err) {
      console.error('Failed to update settings:', err)
      throw err
    }
  }

  const addCustomApi = async (api) => {
    const newSettings = {
      ...settings,
      apis: {
        ...settings.apis,
        custom: [...(settings.apis.custom || []), { ...api, id: Date.now(), type: normalizeCustomApiType(api?.type) }]
      }
    }
    return await updateSettings(newSettings)
  }

  return (
    <SettingsContext.Provider value={{ 
      settings, 
      loading, 
      updateSettings,
      addCustomApi,
      refreshSettings: fetchSettings
    }}>
      {children}
    </SettingsContext.Provider>
  )
}

