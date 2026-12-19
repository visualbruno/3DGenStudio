import { Canvas, useFrame, useThree } from '@react-three/fiber'
import { Environment, Grid, OrbitControls, PerspectiveCamera } from '@react-three/drei'
import { Suspense, useEffect, useMemo, useRef, useState } from 'react'
import * as THREE from 'three'
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js'
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js'
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js'
import SkeletonOverlay from './meshEditor/SkeletonOverlay'
import { extractSkeletonFromObject } from '../utils/skeleton'

function createDefaultMaterial() {
  return new THREE.MeshStandardMaterial({
    color: '#cfd8ff',
    metalness: 0.18,
    roughness: 0.55
  })
}

function getExtensionFromUrl(url = '') {
  const sanitizedUrl = String(url).split('?')[0].toLowerCase()
  const match = sanitizedUrl.match(/\.[^.]+$/)
  return match?.[0] || ''
}

function normalizeLoadedModel(asset, fitMode = 'ground') {
  const root = asset?.scene || asset

  if (!root) {
    throw new Error('No mesh data found')
  }

  const container = new THREE.Group()
  container.add(root)

  // Counted during the traverse the meshes are prepared in — the geometry is
  // already in memory, so the stats are free rather than a second pass.
  let vertexCount = 0
  let faceCount = 0

  root.traverse(child => {
    if (!child.isMesh) {
      return
    }

    child.castShadow = true
    child.receiveShadow = true

    if (!child.material) {
      child.material = createDefaultMaterial()
    }

    if (child.geometry && !child.geometry.attributes.normal) {
      child.geometry.computeVertexNormals()
    }

    const positionCount = child.geometry?.attributes?.position?.count || 0
    vertexCount += positionCount
    faceCount += Math.floor((child.geometry?.index?.count ?? positionCount) / 3)
  })

  root.updateMatrixWorld(true)

  const bounds = new THREE.Box3().setFromObject(root)
  const target = new THREE.Vector3(0, 0, 0)
  const cameraPosition = new THREE.Vector3(3, 3, 5)

  if (!bounds.isEmpty()) {
    const center = bounds.getCenter(new THREE.Vector3())
    const size = bounds.getSize(new THREE.Vector3())
    const maxDimension = Math.max(size.x, size.y, size.z, 1)
    const scale = 2 / maxDimension

    root.scale.setScalar(scale)

    // 'actual' keeps the model where it really is: the uniform scale above is
    // about the origin, so its height above (or below) the grid stays true —
    // what a "drop it on the ground" tool needs to be seen doing. 'center' and
    // 'ground' re-place every model, so they cannot show its placement.
    if (fitMode === 'actual') {
      root.position.set(0, 0, 0)
    } else if (fitMode === 'center') {
      root.position.set(
        -center.x * scale,
        -center.y * scale,
        -center.z * scale
      )
    } else {
      root.position.set(
        -center.x * scale,
        -bounds.min.y * scale,
        -center.z * scale
      )
    }

    root.updateMatrixWorld(true)

    const scaledHeight = size.y * scale
    const maxScaledDimension = Math.max(size.x, size.y, size.z) * scale
    const distance = Math.max(maxScaledDimension * 1.5, 2)

    if (fitMode === 'actual') {
      // Aim at the model wherever it sits, from the same angle as 'center'.
      target.copy(center).multiplyScalar(scale)
      cameraPosition.set(target.x + distance, target.y + Math.max(distance * 0.7, 1.75), target.z + distance)
    } else if (fitMode === 'center') {
      target.set(0, 0, 0)
      cameraPosition.set(distance, Math.max(distance * 0.7, 1.75), distance)
    } else {
      target.set(0, scaledHeight / 2, 0)
      cameraPosition.set(distance, Math.max(scaledHeight * 0.8, distance * 0.55), distance)
    }
  }

  return {
    object: container,
    target,
    cameraPosition,
    // "Model with AI" files carry the model's look (sky, sun, ground) and the
    // viewer can light them with it: kept with where the model was placed.
    look: readModelLook(asset),
    scripts: readModelScripts(asset),
    placement: { scale: root.scale.x, offset: root.position.clone() },
    // glTF clips, played by ClipPlayer when the caller picks one.
    animations: Array.isArray(asset?.animations) ? asset.animations : [],
    stats: { vertexCount, faceCount }
  }
}

function loadWithLoader(loader, url) {
  return new Promise((resolve, reject) => {
    loader.load(url, resolve, undefined, reject)
  })
}

function buildAlbedoMaterial(sourceMaterial) {
  const params = {}
  if (sourceMaterial?.color?.isColor) {
    params.color = sourceMaterial.color.clone()
  } else if (sourceMaterial?.color) {
    params.color = new THREE.Color(sourceMaterial.color)
  } else {
    params.color = new THREE.Color('#ffffff')
  }
  if (sourceMaterial?.map) {
    params.map = sourceMaterial.map
  }
  if (sourceMaterial?.transparent) {
    params.transparent = true
    params.opacity = sourceMaterial.opacity ?? 1
  }
  if (typeof sourceMaterial?.side === 'number') {
    params.side = sourceMaterial.side
  }
  return new THREE.MeshBasicMaterial(params)
}

// Untextured "clay" look: one neutral lit material, so the shape reads on
// its own without the texture.
function buildSolidMaterial() {
  return new THREE.MeshStandardMaterial({ color: '#c4c7cc', metalness: 0.05, roughness: 0.62 })
}

function applyDisplayMaterial(object, showNormals, showShadows, showAlbedo, showSolid = false) {
  object?.traverse(child => {
    if (!child.isMesh) {
      return
    }

    child.castShadow = showShadows
    child.receiveShadow = showShadows

    if (!child.userData.originalMat) {
      child.userData.originalMat = child.material
    }

    if (showNormals) {
      if (!child.userData.normalMat) {
        child.userData.normalMat = new THREE.MeshNormalMaterial()
      }

      child.material = child.userData.normalMat
      return
    }

    if (showSolid) {
      if (!child.userData.solidMat) {
        child.userData.solidMat = buildSolidMaterial()
      }

      child.material = child.userData.solidMat
      return
    }

    if (showAlbedo) {
      if (!child.userData.albedoMat) {
        const source = child.userData.originalMat
        if (Array.isArray(source)) {
          child.userData.albedoMat = source.map(buildAlbedoMaterial)
        } else {
          child.userData.albedoMat = buildAlbedoMaterial(source)
        }
      }

      child.material = child.userData.albedoMat
      return
    }

    if (child.userData.originalMat) {
      child.material = child.userData.originalMat
    }
  })
}

// White lines read on textured / normal views but vanish on light clay, so a
// caller can pass its own colour and opacity.
function applyWireframeOverlay(object, showWireframe, { color = '#ffffff', opacity = 0.36 } = {}) {
  if (!showWireframe || !object) {
    return
  }

  const meshes = []
  object.traverse(child => {
    if (child.isMesh && child.geometry) {
      meshes.push(child)
    }
  })

  meshes.forEach(mesh => {
    const overlay = new THREE.Mesh(
      mesh.geometry,
      new THREE.MeshBasicMaterial({
        color,
        wireframe: true,
        transparent: true,
        opacity,
        depthWrite: false
      })
    )
    overlay.castShadow = false
    overlay.receiveShadow = false
    overlay.userData.isWireframeOverlay = true
    mesh.add(overlay)
  })
}

async function loadModelFromUrl(url, fitMode = 'ground') {
  const extension = getExtensionFromUrl(url)

  if (extension === '.glb' || extension === '.gltf') {
    return normalizeLoadedModel(await loadWithLoader(new GLTFLoader(), url), fitMode)
  }

  if (extension === '.obj') {
    return normalizeLoadedModel(await loadWithLoader(new OBJLoader(), url), fitMode)
  }

  if (extension === '.fbx') {
    return normalizeLoadedModel(await loadWithLoader(new FBXLoader(), url), fitMode)
  }

  if (extension === '.stl') {
    const geometry = await loadWithLoader(new STLLoader(), url)
    return normalizeLoadedModel(new THREE.Mesh(geometry, createDefaultMaterial()), fitMode)
  }

  if (extension === '.ply') {
    const geometry = await loadWithLoader(new PLYLoader(), url)
    if (!geometry.attributes.normal) {
      geometry.computeVertexNormals()
    }

    return normalizeLoadedModel(new THREE.Mesh(geometry, createDefaultMaterial()), fitMode)
  }

  throw new Error('Unsupported mesh format')
}

// Plays one glTF clip on the displayed model (looping). Stopping a clip puts
// every skinned mesh back in its bind pose - an AnimationMixer leaves bones
// wherever the last frame put them.
function ClipPlayer({ root, clip }) {
  const mixerRef = useRef(null)
  useEffect(() => {
    if (!root) return undefined
    const mixer = new THREE.AnimationMixer(root)
    mixerRef.current = mixer
    if (clip) mixer.clipAction(clip).reset().setLoop(THREE.LoopRepeat, Infinity).play()
    return () => {
      mixer.stopAllAction()
      mixer.uncacheRoot(root)
      root.traverse(child => { if (child.isSkinnedMesh) child.skeleton.pose() })
      mixerRef.current = null
    }
  }, [root, clip])
  useFrame((_, delta) => { mixerRef.current?.update(delta) })
  return null
}

// ---- the model's own look ------------------------------------------------------
// Models from "Model with AI" (modeling/glb.js) store their look, resolved, in
// extras.genstudio.look: linear colours, model-space metres. The viewer lights
// them like modeling/render.js does - the sky as backdrop and as image-based
// light, the sun with its shadow, the ground fading into the horizon - so the
// Workspace shows what render_shot showed the AI.

const isVec3 = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)

function readModelLook(asset) {
  const look = asset?.userData?.genstudio?.look
  if (!look || typeof look !== 'object') return null
  const vectors = ['sunDir', 'sunColor', 'envTop', 'envHorizon', 'bgTop', 'bgHorizon', 'groundAlbedo', 'center']
  if (!vectors.every(key => isVec3(look[key])) || !(look.sceneRadius > 0)) return null
  return look
}

/**
 * The Blender scripts a "Model with AI" model was built with: the `script` ops
 * of the document its GLB carries (extras.genstudio.model), so the user can
 * read the code the AI ran - for a live draft and for a saved model alike.
 */
function readModelScripts(asset) {
  const ops = asset?.userData?.genstudio?.model?.ops
  if (!Array.isArray(ops)) return []
  return ops
    .filter(op => op && op.op === 'script' && typeof op.code === 'string')
    .map(op => ({
      id: String(op.id || 'script'),
      code: op.code,
      inputs: Array.isArray(op.inputs) ? op.inputs.filter(i => typeof i === 'string') : [],
      material: typeof op.material === 'string' ? op.material : null
    }))
}

const linearColor = c => new THREE.Color().setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace)
const mixColor = (a, b, t) => [0, 1, 2].map(i => a[i] + (b[i] - a[i]) * t)

/** An equirectangular gradient (colour by elevation y = -1..1), linear half floats. */
function gradientTexture(colorAt) {
  // 256 wide although every column is the same: PMREMGenerator sizes its cube
  // from width / 4, and a 4-pixel source prefilters to black.
  const width = 256
  const height = 128
  const data = new Uint16Array(width * height * 4)
  for (let row = 0; row < height; row += 1) {
    // Equirect rows: v = 0.5 + asin(y) / pi, and row 0 is v = 0 (straight down).
    const y = Math.sin((((row + 0.5) / height) - 0.5) * Math.PI)
    const c = colorAt(y).map(v => THREE.DataUtils.toHalfFloat(v))
    const one = THREE.DataUtils.toHalfFloat(1)
    for (let x = 0; x < width; x += 1) {
      const i = (row * width + x) * 4
      data[i] = c[0]
      data[i + 1] = c[1]
      data[i + 2] = c[2]
      data[i + 3] = one
    }
  }
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType)
  texture.mapping = THREE.EquirectangularReflectionMapping
  texture.colorSpace = THREE.LinearSRGBColorSpace
  texture.magFilter = THREE.LinearFilter
  texture.minFilter = THREE.LinearFilter
  texture.needsUpdate = true
  return texture
}

// The light that reaches the model from every direction (render.js renderCamera:
// the sky gradient above, the lit ground below).
function skyLight(look) {
  const ks = look.skyStrength ?? 1
  const level = (look.envHorizon[0] + look.envHorizon[1] + look.envHorizon[2]) / 3
  const sunUp = Math.max(0, look.sunDir[1])
  return (y) => {
    if (y >= 0) return mixColor(look.envHorizon, look.envTop, Math.sqrt(y)).map(c => c * ks)
    if (look.ground === false) return look.envHorizon.map(c => c * 0.5 * ks)
    return look.groundAlbedo.map(c => c * (0.35 * level + 0.08 * sunUp) * ks)
  }
}

// What the camera sees behind the model (render.js skyInto, without the sun glow).
function backdrop(look) {
  return (y) => (y >= 0
    ? mixColor(look.bgHorizon, look.bgTop, Math.sqrt(y))
    : look.bgHorizon.map(c => c * (1 - 0.45 * Math.min(1, -y * 3))))
}

function ModelLook({ look, placement, showShadows }) {
  const { scene, gl } = useThree()
  const scale = placement?.scale || 1
  const offset = useMemo(() => placement?.offset || new THREE.Vector3(), [placement])
  // The viewer resizes every model to ~2 units: distances scale with it.
  const radius = Math.max(1e-4, look.sceneRadius) * scale
  const groundY = offset.y
  const center = useMemo(() => new THREE.Vector3(...look.center).multiplyScalar(scale).add(offset), [look, scale, offset])
  const textures = useMemo(() => {
    // The sky light goes through PMREM explicitly (prefiltered for every
    // roughness): left to the renderer, the small gradient lit nothing.
    const source = gradientTexture(skyLight(look))
    const generator = new THREE.PMREMGenerator(gl)
    const target = generator.fromEquirectangular(source)
    generator.dispose()
    source.dispose()
    return { sky: target.texture, skyTarget: target, backdrop: gradientTexture(backdrop(look)) }
  }, [look, gl])

  /* eslint-disable react-hooks/immutability -- the three.js scene and renderer are mutable by design */
  useEffect(() => {
    const previous = { background: scene.background, environment: scene.environment, fog: scene.fog, exposure: gl.toneMappingExposure }
    scene.background = textures.backdrop
    scene.environment = textures.sky
    // render.js fades the ground into the horizon by 1 - exp(-(d / 14r)^2):
    // exactly FogExp2 at density 1 / 14r. The model's materials ignore it.
    scene.fog = look.ground === false ? null : new THREE.FogExp2(linearColor(look.bgHorizon), 1 / (14 * radius))
    gl.toneMappingExposure = 2 ** (Number(look.exposure) || 0)
    return () => {
      scene.background = previous.background
      scene.environment = previous.environment
      scene.fog = previous.fog
      gl.toneMappingExposure = previous.exposure
      textures.skyTarget.dispose()
      textures.backdrop.dispose()
    }
  }, [scene, gl, textures, look, radius])
  /* eslint-enable react-hooks/immutability */

  const sun = useMemo(() => {
    // render.js lights diffuse surfaces with albedo / pi x sun x N.L, as three's
    // physical lights do: the strength carries over as the intensity.
    const peak = Math.max(...look.sunColor, 1e-6)
    const light = new THREE.DirectionalLight(linearColor(look.sunColor.map(c => c / peak)), peak)
    const toward = new THREE.Vector3(...look.sunDir).normalize()
    light.position.copy(center).addScaledVector(toward, radius * 6)
    light.target.position.copy(center)
    light.castShadow = showShadows && toward.y > 0
    const extent = radius * 2.5
    Object.assign(light.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent, near: radius * 0.5, far: radius * 12 })
    light.shadow.camera.updateProjectionMatrix()
    light.shadow.mapSize.set(2048, 2048)
    light.shadow.bias = -0.0002
    light.shadow.normalBias = radius * 0.01
    return light
  }, [look, center, radius, showShadows])
  useEffect(() => () => sun.dispose(), [sun])

  return (
    <>
      <primitive object={sun} />
      <primitive object={sun.target} />
      {look.ground !== false && (
        <mesh rotation-x={-Math.PI / 2} position={[center.x, groundY, center.z]} receiveShadow>
          <circleGeometry args={[radius * 60, 96]} />
          <meshStandardMaterial color={linearColor(look.groundAlbedo)} roughness={0.9} metalness={0} />
        </mesh>
      )}
    </>
  )
}

function CameraController({ autoRotate, target, cameraPosition }) {
  const { camera } = useThree()
  const controlsRef = useRef(null)

  useEffect(() => {
    camera.position.copy(cameraPosition)
    camera.lookAt(target)
    camera.updateProjectionMatrix()

    if (controlsRef.current) {
      controlsRef.current.target.copy(target)
      controlsRef.current.update()
    }
  }, [camera, cameraPosition, target])

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      autoRotate={autoRotate}
      autoRotateSpeed={0.5}
      enableDamping
    />
  )
}

export default function Viewer({
  height = '100%',
  modelUrl = null,
  showNormals = false,
  showGrid = true,
  showShadows = true,
  showAlbedo = false,
  showWireframe = false,
  showSolid = false,
  wireframeColor = '#ffffff',
  wireframeOpacity = 0.36,
  showSkeleton = false,
  // One floating name label per joint (the Mesh Editor's "Show bone names").
  // Drawn only with the skeleton, and like it hidden while a clip plays.
  showBoneNames = false,
  // Name of a clip in the GLB to play (looping), or null for the rest pose.
  animationClip = null,
  onModelLoaded = null,
  lightIntensity = 2.2,
  fitMode = 'ground',
  // Light a model that carries its own look (a "Model with AI" GLB) with it:
  // its sky, sun and ground replace the studio lights and the grid.
  useModelLook = false
}) {
  const [modelState, setModelState] = useState(null)
  // Kept in a ref so an inline `onModelLoaded` arrow from the parent doesn't
  // re-fire the notify effect on every render.
  const onModelLoadedRef = useRef(onModelLoaded)

  useEffect(() => {
    onModelLoadedRef.current = onModelLoaded
  }, [onModelLoaded])

  useEffect(() => {
    let active = true

    if (!modelUrl) {
      return undefined
    }

    const startedAt = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()
    console.log('[Viewer] mesh preview load:start', { modelUrl, fitMode })

    loadModelFromUrl(modelUrl, fitMode)
      .then(loadedModelState => {
        if (active) {
          console.log('[Viewer] mesh preview load:done', {
            modelUrl,
            fitMode,
            elapsedMs: Math.round(((typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) - startedAt) * 10) / 10
          })
          setModelState({
            ...loadedModelState,
            modelUrl
          })
        }
      })
      .catch(err => {
        console.error('Failed to load mesh preview:', err)
      })

    return () => {
      active = false
    }
  }, [fitMode, modelUrl])

  const renderedModel = useMemo(() => {
    if (!modelState?.object || modelState.modelUrl !== modelUrl) {
      return null
    }

    // SkeletonUtils.clone for rigged models: Object3D.clone leaves a cloned
    // SkinnedMesh bound to the ORIGINAL bones, so animating the clone's bones
    // would deform nothing.
    let skinned = false
    modelState.object.traverse(child => { if (child.isSkinnedMesh) skinned = true })
    const modelClone = skinned ? cloneSkinned(modelState.object) : modelState.object.clone(true)
    applyDisplayMaterial(modelClone, showNormals, showShadows, showAlbedo, showSolid)
    applyWireframeOverlay(modelClone, showWireframe, { color: wireframeColor, opacity: wireframeOpacity })
    // The look's fog only fades the far ground: the model stays clear.
    modelClone.traverse(child => {
      for (const material of Array.isArray(child.material) ? child.material : [child.material]) {
        if (material && material.fog) { material.fog = false; material.needsUpdate = true }
      }
    })
    return modelClone
  }, [modelState, modelUrl, showNormals, showShadows, showAlbedo, showSolid, showWireframe, wireframeColor, wireframeOpacity])

  // Bone data for the optional skeleton overlay. Read from the loaded object
  // rather than the display clone: three's `clone()` leaves a SkinnedMesh
  // pointing at the *original* skeleton, and both share the same rest pose and
  // world space anyway, so the overlay lines up either way.
  const skeleton = useMemo(() => {
    if (!modelState?.object || modelState.modelUrl !== modelUrl) {
      return null
    }

    try {
      return extractSkeletonFromObject(modelState.object)
    } catch (err) {
      console.error('Failed to extract skeleton for preview:', err)
      return null
    }
  }, [modelState, modelUrl])

  useEffect(() => {
    if (!modelState?.object || modelState.modelUrl !== modelUrl) {
      return
    }

    onModelLoadedRef.current?.({
      modelUrl,
      isRigged: Boolean(skeleton?.jointCount),
      hasLook: Boolean(modelState.look),
      scripts: modelState.scripts || [],
      stats: modelState.stats || null,
      clips: (modelState.animations || []).map(clip => ({ name: clip.name, duration: Math.round(clip.duration * 100) / 100 }))
    })
  }, [modelState, modelUrl, skeleton])

  const activeClip = useMemo(() => {
    if (!animationClip || !modelState?.animations?.length || modelState.modelUrl !== modelUrl) return null
    return modelState.animations.find(clip => clip.name === animationClip) || null
  }, [animationClip, modelState, modelUrl])

  const modelLook = useModelLook && modelState?.modelUrl === modelUrl ? modelState.look : null
  const cameraTarget = modelState?.modelUrl === modelUrl ? modelState.target : new THREE.Vector3(0, 0.75, 0)
  const cameraPosition = modelState?.modelUrl === modelUrl ? modelState.cameraPosition : new THREE.Vector3(3, 3, 5)

  return (
    <div
      className="nodrag nopan nowheel"
      style={{ width: '100%', height, background: '#0D0E10', borderRadius: '8px', overflow: 'hidden', touchAction: 'none' }}
    >
      <Canvas
        key={modelUrl || 'placeholder'}
        shadows={showShadows ? { type: THREE.PCFSoftShadowMap } : false}
        resize={{ offsetSize: true }}
      >
        <PerspectiveCamera makeDefault position={[3, 3, 5]} />
        {modelLook && <ModelLook look={modelLook} placement={modelState.placement} showShadows={showShadows} />}
        {!modelLook && (
          <>
          <ambientLight intensity={Math.max(lightIntensity * 0.55, 0.35)} />
          <directionalLight
            position={[4, 6, 8]}
            intensity={lightIntensity}
            castShadow={showShadows}
            shadow-mapSize-width={2048}
            shadow-mapSize-height={2048}
            shadow-bias={-0.00015}
            shadow-normalBias={0.04}
            shadow-camera-near={0.5}
            shadow-camera-far={40}
          />
          <directionalLight position={[-5, 3, -4]} intensity={Math.max(lightIntensity * 0.4, 0.15)} color="#8ff5ff" />
          </>
        )}
        <Suspense fallback={null}>
          {renderedModel && <primitive object={renderedModel} />}
            {renderedModel && <ClipPlayer root={renderedModel} clip={activeClip} />}
            {/* The overlay is the REST skeleton - hidden while a clip moves the mesh. */}
            {skeleton && (
              <SkeletonOverlay
                skeleton={skeleton}
                visible={showSkeleton && !activeClip}
                // The labels are DOM (drei Html), so the group's visibility does
                // not hide them — gate them on the same condition explicitly.
                showNames={showBoneNames && showSkeleton && !activeClip}
              />
            )}
            {showGrid && !modelLook && (
              <Grid
                infiniteGrid
                fadeDistance={30}
                cellColor="#47484A"
                sectionColor="#AC89FF"
                sectionThickness={1.5}
                sectionSize={10}
              />
            )}
        </Suspense>
        {!modelLook && <Environment preset="studio" />}
        <CameraController autoRotate={!modelUrl} target={cameraTarget} cameraPosition={cameraPosition} />
      </Canvas>
    </div>
  )
}
