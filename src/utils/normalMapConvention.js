// The one rule for attaching an OpenGL / glTF normal map (green = top of the
// image) to a three.js material. Every normal map the app produces is in that
// convention: Blender bakes (default swizzle +X +Y +Z) and the PBR tool.
//
// Whether three.js reads green that way depends on the UV orientation:
//   - glTF textures load with flipY = false, so V runs DOWN the image and, on a
//     mesh without a TANGENT attribute (three derives the frame from the UVs),
//     green has to be negated: normalScale.y = -1. GLTFLoader does exactly this
//     on import.
//   - with explicit tangents, or a flipY = true texture, +1 is right.
//
// The texture itself means the same either way — glTF defines one frame
// (MikkTSpace); the -1 only compensates three's derivative stand-in for it.
// That is why glbTangents.js can add TANGENT to a written file with no change
// to the material or the texture bytes.
//
// This sign is ALSO what makes the saved file correct: GLTFExporter inverts the
// green channel of a tangent-less mesh whose normalScale.y > 0. Leaving a fresh
// material at its default (1, 1) therefore shows the bumps lit from below AND
// writes a DirectX-convention map into the GLB.
//
// No imports on purpose — meshExport, meshSegment, pbrMaterial and the editor
// all need it, and none of them should pull in the others.
export function normalScaleSignFor(texture, geometry) {
  return geometry?.attributes?.tangent || texture?.flipY ? 1 : -1
}

// Strip the TANGENT attribute from a freshly loaded glTF scene, and put each
// normal map's sign back to what a tangent-less mesh needs.
//
// For any loader whose meshes go on to be REBUILT. GLTFLoader gives a mesh WITH
// tangents normalScale.y = +1, and the editing pipelines (the Mesh Editor's
// editable geometry, building slot models, …) keep the material but rebuild the
// geometry from position/normal/uv alone. The material would then sit at +1 on
// a tangent-less mesh: bumps lit from below in the viewport, and GLTFExporter
// inverting green in the next save, so the damage is written back to the file.
// GLBs carry tangents now (glbTangents.js adds them to every normal-mapped
// export; some imported assets always did), so this is the load-side half of
// that. Nothing is lost: exportGlb computes them again, from whatever geometry
// is current by then.
//
// Display-only loaders (asset viewer, thumbnails) should NOT call this — they
// draw the loaded geometry as it is, and the tangents make it shade better.
export function dropLoadedTangents(root) {
  // Collected first: a geometry shared by two meshes loses its tangents on the
  // first, and the second mesh's material still needs its sign put back.
  const meshes = []
  root?.traverse?.(child => {
    if (child.isMesh && child.geometry?.attributes?.tangent) meshes.push(child)
  })
  for (const mesh of meshes) mesh.geometry.deleteAttribute('tangent')
  for (const mesh of meshes) {
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const material of materials) {
      if (!material?.normalMap || !material.normalScale) continue
      material.normalScale.y = Math.abs(material.normalScale.y) * normalScaleSignFor(material.normalMap, mesh.geometry)
      material.needsUpdate = true
    }
  }
  return root
}

// Attach `normalMap` to `material` for a mesh with `geometry`, keeping the
// strength (|normalScale.x|, default 1) and setting the sign above.
export function setGltfNormalMap(material, normalMap, geometry, strength = null) {
  if (!material || !('normalMap' in material)) return
  material.normalMap = normalMap
  if (!normalMap || !material.normalScale) return
  const scale = strength ?? (Math.abs(material.normalScale.x) || 1)
  material.normalScale.set(scale, scale * normalScaleSignFor(normalMap, geometry))
}
