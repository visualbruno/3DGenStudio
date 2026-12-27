<div align="center">

# 🌌 3D Gen Studio

**The open-source AI-powered 3D mesh production layer.**

[![Website](https://img.shields.io/badge/website-3dgenstudio.com-purple.svg)](https://www.3dgenstudio.com)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/visualbruno/3DGenStudio/pulls)
[![Discord](https://img.shields.io/badge/Discord-5865F2?logo=discord&logoColor=white)](https://discord.gg/kRFWNzFUSx)

*Orchestrate complete 3D generation pipelines — from text-to-image, image editing, mesh generation, UV unwrapping, to texturing — all in a single visual workspace powered by ComfyUI and external APIs.*

[**Website**](https://www.3dgenstudio.com) • [**Report Bug**](https://github.com/visualbruno/3DGenStudio/issues) • [**Discord**](https://discord.gg/kRFWNzFUSx)
</div>

---

## 📋 Changelog

| Date | Description |
| --- | --- |
| **2026‑12‑27** | Speed up Auto UV and Auto Retopo<br>Workspace: Updated Claude models<br>Workspace: Can select effort for local AI |
| **2026‑12‑20** | Workspace: New Modeling with AI<br>Workspace: Can select AI model/effort | New CLI<br>ComfyUI: Can select startup parameters<br>ComfyUI: Button to clear memory<br>Fixed Linux installation |
| **2026‑12‑13** | AutoRetopo: Integrated Autoremesher (Quad)<br>SetupWizard: Ideogram 4.6 Dev, MOSS Image Edit, HairDeck<br>Tencent Cloud: Added Hunyun 3.6 and removed old versions<br>Optimize: Added latest meshoptimizer version with tangents<br>'ComfyUI: Direct3D-V3 v1.1' |
| **2026‑12‑06** | AutoUV: Improved<br>SetupWizard: Direct3D-V3 Refiner<br>SetupWizard: AlphaAnything with Flux2Klein9B<br>SetupWizard: Background Remover with BEN3 |
| **2026‑11‑30** | Workspace - Animate: AI provider can access mesh tools<br>Mesh Editor: Improved Segmentation<br>Mesh Editor: Improved AutoUV -> Use segmentation<br>Mesh Editor: Fixed "Check if Watertight" in Auto Retopo |
| **2026‑11‑27** | Workspace - Animate: Rig any mesh with your AI provider<br>Auto Retopo: Speed up the processing<br>Mesh Editor - Modeling: Fixed faces and vertices selection<br>SetupWizard: Added Kandinsky Image SR 2.0 upscaler |
| **2026‑11‑24** | Mesh Editor: Added PBR texture generator<br>Batch Project: Added PBR Stage<br>OpenAI: Removed deprecated image models<br>Fixed bugs |
| **2026‑11‑08** | Workspace: Added new module "Animate with AI"<br>Workspace - Retopo: Added Refine<br>Workspace - Rig: Can align mesh to the ground and show bone names |
| **2026‑11‑07** | New project type "Workspace" |
| **2026‑11‑03** | Assets Page: Can delete selected assets<br>ComfyUI and MeshTools: Can select the GPU (nVidia only)<br>Tripo AI: Removed deprecated models<br>SetupWizard: Fixed download UltraTex PBR model |
| **2026‑11‑01** | ComfyUI: Added Refine Mesh with Hi3D<br>Improved Optimize tool<br>Fixed missing natten package for Pixal3D |
| **2026‑10‑25** | SetupWizard: Added Fibo 2.0 Image Model<br>Improved AutoRetopo<br>Improved UltraTex |
| **2026‑10‑18** | Batch Project: Added Stage Action "Auto Retopo"<br>SetupWizard: Added Qwen Image 2.1 Turbo<br>SetupWizard: Added MOSS Image<br>SetupWizard: Added Flux3 Klein<br>SetupWizard: Can resume a download<br>AutoUV: Improved and added more options<br>Fixed bugs |
| **2026‑10‑06** | Batch Project: Added Stage Actions "AutoUV","Transfer Rig","Flatten to Albedo"<br>SetupWizard: Added UltraTex<br>Desktop App: Can use services from a remote computer<br>Fixed bugs |
| **2026‑09‑27** | Batch Project: Moved execution to the backend<br>Batch Project: Stage supports ComfyUI, Optimize, AutoRig and Bake<br>Assets Page: Can search/filter versions of images/meshes<br>Assets Page: Can export a list of assets<br>Export Mesh: Can flat PBR textures to albedo (mobile)<br>Export Project: Use the asset name instead of the id<br>Fixed bugs |
| **2026‑09‑23** | ComfyUI: Fixed "Gen TexturedMesh with Trellis2"<br>Batch Project: Can run the batch by Stage'<br>MCP: Added functions for Batch Project<br>SetupWizard: Added Qwen Image 2.1<br>AutoRetopo: Can fix open edges<br>AutoRig: Can modify mesh orientation<br>AutoRig: Fixed crash on Linux<br>ComfyUI: Updated MeshProjection workflows<br>MeshExport: Fixed LOD Texture Size |
| **2026‑09‑18** | New: Building Generator - draw a plan, the graph builds every storey<br>Bake: Fixed bug<br>MeshEditor - Optimize: Updated to latest version |
| **2026‑09‑14** | New: VFX Generator<br>ImageEditor - Seamless: Improved with more options<br>ComfyUI: Added MarigoldV2 for Normals and Albedo using Qwen Image Edit |
| **2026‑09‑08** | Updated ComfyUI nodes and workflows for Trellis2, Pixal3D, Hunyuan<br>MeshEditor - AutoRig: Transfer skeleton and weights to another mesh (high poly to low poly)<br>Improved AutoRig<br>Fixed Animation Editor |
| **2026‑09‑07** | New: Tree Generator<br>Image Editor: Added Seamless mode |
| **2026‑09‑06** | New: Assembly Editor |
| **2026‑09‑03** | MeshEditor: Added Segmentation mode<br>MeshEditor - AutoRig: Improved MoCap<br>MeshEditor Auto-Rig: Can save and import custom animations<br>MeshEditor Auto-Rig: Fixed Weight Painting mode<br>MeshEditor: Reorganized Tools Menu<br>ComfyUI: Can cancel a job<br>MeshEditor AutoUV: Fixed Normals<br>MeshEditor Segmentation: Exported parts can keep the mesh texture<br>MeshEditor Bake: Fixed bugs |
| **2026‑08‑30** | Multi-User: Can host the server on another machine<br>Desktop App: Check if the ports are already used<br>Graph/Kanban: Paste image directly in your project<br>MeshEditor - AutoRig: Many improvements |
| **2026‑08‑27** | Animations: Integrated MoCapAnythingV2 (video-to-motion)<br>MeshEditor: Added viewport gizmo and Perspective/Orthographic view<br>Updated npm packages<br>Fixed startup speed in dev mode<br>Animations: Added Horse animations from mesh2motion<br>Kanban: "Auto Rig" preselects the current displayed mesh<br>MCP: Improved input parameters validation (useful for small local llm)<br>SetupWizard: Added Trellis2 and Pixal3D ComfyUI Native |
| **2026‑08‑24** | Animations: Integrated Kimodo<br>MCP: Added support for Tags<br>ComfyUI: Updated dependencies and nodes<br>QwenVL: Added new models |
| **2026‑08‑21** | Assets: Can tag assets<br>Uninstaller: Can delete your data<br>Hitem3D: Added v3.0 model<br>TripoAI: Added 8K "extreme" texture quality<br>Graph: Added missing labels for external APIs<br>Optimize and LOD export: Added more options |
| **2026‑08‑19** | Bake mode: Fixed colour too dark<br>Installer: Fixed process still open<br>Updated MCP |
| **2026‑08‑18** | MeshEditor new modes: Bake and Game-Ready<br>Export: Can export LOD and Collision Mesh<br>Animations: Improved human retargeting<br>Desktop App: Can see logs<br>Fixed Z-Image Turbo VAE download<br>Auto-Rig: Can edit/add/delete bones. |
| **2026‑08‑15** | MeshPreviewer: Can see skeleton for rigged mesh.<br>Graph project: Added new node type "Rig Mesh"<br>Graph project: Display the mesh previewer instead of the mesh in the node<br>Kanban project: Rigging column can run "Auto Rig"<br>Kanban project: ComfyUI workflow default inputs image/mesh are the current displayed image/mesh |
| **2026‑08‑09** | Batch project: Added image,mesh and boolean types. Can delete a result<br>Mesh Export: Fixed PBR material when exporting in OBJ file<br>Inpainting: Added inpainting workflows with Flux2Klein |
| **2026‑08‑08** | New project type: Batch<br>Graph page: nodes keep the last parameters |
| **2026‑08‑07** | Fixed bugs<br>Support for Chinese computer<br>Updated managed ComfyUI and packages<br>SetupWizard: Added SAM 3.1 model<br>Updated all image workflows |
| **2026‑07‑31** | Desktop App: Install ComfyUI<br>ImageEditor: Fixed alpha transparency<br>MultiView support with Trellis2 |
| **2026‑07‑28** | Fixed Desktop App on Linux<br>ComfyUI: Added Enums<br>Wireframe mode in Mesh Previewer |
| **2026‑07‑27** | ComfyUI: Custom models folder<br>Mesh Export: Save last output folder<br>DB: Fixed assets linked to a project<br>Kanban: Can add more meshes and images from any column<br>Desktop App: Fixed Graph page slowness |
| **2026‑07‑23** | Added Brainstorming Boards |
| **2026‑07‑20** | MCP Server<br>Graph Page: Added Reorganize button<br>Graph Page: Save the last position and zoom level<br>Graph Page: Simplified Image Node Actions<br>Desktop App: Fixed Wiki<br>Desktop App: Auto-start python services in Settings<br>3D Mesh: Thumbnail is now generated by mesh-tools (python) |
| **2026‑07‑16** | Mesh Preview: FBX Export (Unity, Unreal Engine)<br>Graph Page: Can import a mesh directly from the computer<br>Kanban board: Added Rigging column |
| **2026‑07‑15** | MeshEditor: Auto Rig with Skintokens<br>Fixed Desktop App Setup |
| **2026‑07‑10** | Desktop App Installer<br>Speed up Auto Retopo<br>Added Clean Non-Manifold Edges in Auto Retopo |
| **2026‑07‑08** | Added Hitem3D API v1 |
| **2026‑07‑07** | Fixed slowness when queuing multiple ComfyUI workflows<br>SetupWizard: Added Gen Mesh with Hy2.0<br>MeshEditor - Projection: Fixed Blend overlap seams with original texture |
| **2026‑07‑04** | Projects can be exported/imported<br>DB has been restructured and simplified<br>SetupWizard: Added Sam3.1 Segmentation + Gen Mesh with Hy2.1 |
| **2026‑07‑03** | Mesh Editor: Added Optimize mode<br>Setup Wizard: Added Boogu Image and Image Editor<br>Kanban: Added a Name field for Image Generation<br>Image Editor: Can choose a name for saved image<br>OpenAI: Added gpt-image-2 model |
| **2026‑07‑01** | Added a python server<br>Mesh Editor : Added experimental "Auto UV" and "Auto Retopo" |
| **2026‑06‑28** | Can navigate on different pages during a ComfyUI workflow execution<br>SetupWizard: Added Krea2 Turbo<br>Server can be configured on another machine/port |
| **2026‑06‑24** | Mesh Editor: Added Wireframe toggle<br>Workflows: Can be shared<br>Tripo AI: Updated to v3<br>Graph Page: Fixed name used to save a mesh from an API<br>Run.bat: Fixed slowness |
| **2026‑06‑22** | Can delete Mesh Versions in Assets page<br>Fixed "Seam Smoothing" in MeshEditor Projection<br>Added Flux2Klein 4B |
| **2026‑06‑17** | Added Info Icon in GraphPage: Last Parameters used<br>ComfyUI workflows are sorted by name everywhere<br>Fixed bug in MeshEditor when ComfyUI crashes |
| **2026‑06‑16** | Assets page: Can group by project and improved Workflows layout<br>Cleaned Projects page and added rename button<br>MeshEditor Projection: Drawing mask is asynchronous |
| **2026‑06‑15** | Can export mesh from MeshPreviewer and MeshEditor<br>Improved Projection in MeshEditor<br>Added/Updated example workflows |
| **2026‑06‑12** | MeshEditor - Projection : Can use a Mask<br>Textbox : Can use a ComfyUI workflow to generate a text |
| **2026‑06‑09** | Can drag and drop images directly from your computer into your project<br>Added "Set as default" checkbox for ComfyUI Workflows<br>Kanban page: Can add a mesh directly in Mesh Gen column<br>Generated mesh is now a child of parent mesh |
| **2026‑06‑05** | Refactored the code<br>Fixed MeshEditor<br>Added more workflows |
| **2026‑06‑03** | Mesh Editor - Projection Mode: GPU Processing and Improved seams<br>Image Editor: New ComfyUI mode in AI<br>Graph page: Text node can generate text with ComfyUI<br>Setup Wizard: Added Flux2Dev and Flux2Klein9B |
| **2026‑05‑29** | Added Setup Wizard<br>Added a Wiki |
| **2026‑05‑23** | Mesh Editor : Projection mode can sent Textured/Untextured view to ComfyUI<br>Fixed delete a project |
| **2026‑05‑21** | Fixed bugs |
| **2026‑05‑20** | Mesh Editor: New Projection mode<br>Renamed Boolean mode by Displace |
| **2026‑05‑15** | Mesh Editor: Fixed modifications applied between modes |
| **2026‑05‑14** | Mesh Editor: Added new Boolean mode |
| **2026‑05‑07** | Image Editor: Added an experimental Shadow Remover<br>Image Editor: Can draw and erase the Base Layer<br>Notifications: Display errors in notifications panel<br>Graph Page: Can drag output connector to the workflow |
| **2026‑05‑05** | Can generate Mesh using Tripo AI and Tencent Cloud<br>Image Editor : Added Zoom-In/Out feature |
| **2026‑05‑04** | New Image Editor |
| **2026‑05‑03** | Support of abr file (Adobe Brush)<br>Improved performances in Graph mode<br>Fixed bugs in Mesh Editor with the brushes |
| **2026‑05‑02** | Added "Sculpting" mode in MeshEditor<br>Implemented "Search Assets"<br>Improved Modeling mode in Mesh Editor |
| **2026‑04‑30** | Painting mode: Added Layer selection<br>Can erase a layer using a brush<br>Fixed drawing on UV seams |
| **2026‑04‑29** | Added "Painting" mode in MeshEditor |
| **2026‑04‑28** | Added AssetSelector Dialog<br>MeshEditor: Added dropdowns for the inputs<br>Added real system metrics in the footer<br>Improved loading time in Mesh Editor<br>Fixed parent in Graph mode |
| **2026‑04‑27** | Improved Inpainting in Mesh Editor |
| **2026‑04‑25** | Improved the details of Inpainting in Mesh Editor |
| **2026‑04‑24** | Added Inpainting function in Mesh Editor<br>Added ComfyUI workflow examples |
| **2026‑04‑21** | Added Graph Node "Image Compare"<br>Improved a bit the "Mesh Editor" (not good yet) |
| **2026‑04‑19** | Improve the way to import ComfyUI workflows<br>Added a draft version of Mesh Editor<br>Added Change Log in Projects page |
| **2026‑04‑19** | First release |

---

## ✨ Features

Switch between **Kanban** and **Graph** views to manage and visualize your entire 3D production pipeline in the way that suits your style.

### 📋 Kanban Board
Manage your 3D assets as cards flowing through automated pipeline stages — `Images` → `Image Edit` → `Mesh Gen` → `Mesh Edit` → `Texturing`.
- 🗂️ **Drag-and-drop** cards between pipeline stages
- 🎠 **In-card image carousel** with variant browsing
- ⚡ **Per-card ComfyUI & API** action triggers
- 🏷️ **Custom attributes** & metadata tagging

### 🕸️ Node Graph
Visualize the relationships between your assets as a node graph. Connect image sources to edit nodes, mesh generators, and export pipelines.
- 👁️ **Visual node-based** asset relationships
- 🔍 **Click any node** to open the inspector panel
- 🎛️ **ComfyUI workflow parameters** inline
- 🚀 **Start workflows** with one click

### 📚 Assets Library
A centralized library for all your images, meshes, and ComfyUI workflows. Browse, filter, and import assets directly into any project.
- 📦 **Unified view:** Images, Meshes, Workflows
- ⏱️ **Version tracking** per asset
- 📥 **One-click import** into project
- 📄 **File format badges** (PNG, GLB, OBJ, EXR)

### 🔌 Powerful Integrations
-  **ComfyUI Native:** Run any ComfyUI workflow directly from a card or node. Pass dynamic parameters, capture outputs, and chain results automatically.
-  **External API Support:** Integrate any REST or GraphQL API. Tag cards with API endpoints and trigger generation via any 3rd party 3D service.

### 💾 Local-First Storage
Projects are stored as locally on disk — Git-syncable, portable across machines, and strictly no cloud lock-in.

---

## 🚀 Workflow

Each stage feeds the next. Use **ComfyUI** workflows or external APIs at any step — the results automatically flow to the next card in your board!

1. **Create / Import an Image:** Start with a text-to-image generation via ComfyUI, import an existing asset, or use an external API. Results land in the Images column.
2. **Edit & Refine:** Apply image edits — inpainting, normal map generation, background removal. Cards automatically move to Image Edit.
3. **Generate 3D Mesh:** Trigger a mesh generation workflow (e.g. TripoSR, Wonder3D). GLB/OBJ output moves the card to Mesh Gen.
4. **UV & Texture:** Run automatic UV unwrapping and texture projection workflows. Layer multiple textures, apply normal maps, and preview results.
5. **Export & Publish:** Export your finished mesh as GLB, OBJ, or EXR directly to your library. Track real-time status in the Action Log.

---

## <img src="https://github.com/user-attachments/assets/d2304bbc-4c89-4b61-8d35-17fe9195e6c8" width="32" height="32" align="left" style="padding-right: 10px">Mesh Editor

1. **Texturing:** With ComfyUI, improve the details of your texture directly on the mesh or change it completely for your needs.
2. **Modeling:** Basic features to edit the faces and vertices of your mesh, fix issues.
3. **Sculpting:** Basic sculpting features (Standard, Clay, Inflate, Smooth, Flatten, Pinch, Grab).
4. **Painting:** Paint directly on your mesh using brushes/images.
5. **Displace:** Use a brush to displace the vertices with tessellation.
6. **Projection:** With ComfyUI, project views on the mesh to get higher texture quality.
7. **Auto UV:** Automatically unwrap your mesh to generate clean UV coordinates.
8. **Auto Retopo:** Automatically retopologize your mesh for a cleaner, optimized topology (with non-manifold edge cleanup).
9. **Auto Rig:** Automatically generate a skeleton and skin weights for your mesh using AI, retarget reference animations onto it, or generate one from a text prompt with **Kimodo** (see licensing below).
10. **Optimize / LOD:** Reduce triangles, generate an LOD chain and convex collision hulls.
11. **Bake:** Bake normal / AO / position maps between meshes.
12. **Game-Ready:** Check the mesh against engine budgets — triangles, topology, UVs, materials, scale and pivot.

---

## 📸 Showcase

<details open>
<summary><b>Kanban Dashboard</b></summary>
<br>
<img width="100%" alt="Kanban Dashboard" src="https://github.com/user-attachments/assets/8968d0f8-2b70-41d4-870e-4031b1f521f7" />
</details>

<details>
<summary><b>Assets Library</b></summary>
<br>
<img width="100%" alt="Assets Library 1" src="https://github.com/user-attachments/assets/6fa89b0d-c630-4d17-a775-b18fecf9e60b" />
<img width="100%" alt="Assets Library 2" src="https://github.com/user-attachments/assets/3d5aeedb-f734-4e98-98f8-d0a965fba187" />
</details>

<details>
<summary><b>Mesh Preview / Viewer</b></summary>
<br>
<img width="100%" alt="Mesh Preview" src="https://github.com/user-attachments/assets/5ad29bb2-1937-45d7-a598-15dd637687a5" />
</details>

<details>
<summary><b>Workflow / ComfyUI Integration</b></summary>
<br>
<img width="100%" alt="Workflow" src="https://github.com/user-attachments/assets/23d045f1-3789-47e7-8fba-22ebdd837b03" />
</details>

<details>
<summary><b>MeshEditor / Inpainting</b></summary>
<br>
<img width="100%" alt="MeshEditor Inpainting" src="https://github.com/user-attachments/assets/b8488a4d-dd03-4aa0-abb0-3c222997e21a" />

</details>

---

## 🛠️ Installation

### Prerequisites
Before starting, make sure you have:
- `Node.js` and `npm` installed
- A running `ComfyUI` installation

### Quick Start

```bash
# 1. Clone the repository
git clone https://github.com/visualbruno/3DGenStudio.git
cd 3DGenStudio

# 2. Install dependencies
npm install

# 3. Start the application
npm run dev

# 4. From another command line, configure and start python server in python-server folder
cd python-server
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python main.py
```

> [!NOTE] 
> This starts the backend server on `http://localhost:3001` and the Vite frontend development server.

### First launch on macOS

> [!IMPORTANT]
> macOS builds are **Apple Silicon only** (M1 and later). Intel Macs are not
> supported: the Mesh Tools service needs Blender's `bpy` module, which no longer
> ships for macOS Intel.

The desktop app is ad-hoc signed but not yet notarized by Apple, so macOS blocks
the first launch with:

> Apple could not verify "3D Gen Studio" is free of malware that may harm your
> Mac or compromise your privacy.

This is Gatekeeper's standard warning for an app from outside the App Store, not
a problem with the download. To allow it:

1. Click **Done** on the dialog.
2. Open  **System Settings → Privacy & Security**.
3. Scroll to the security section — *"3D Gen Studio was blocked to protect your
   Mac"* — and click **Open Anyway**.
4. Authenticate, then confirm **Open Anyway** once more.

macOS remembers the decision; later launches open normally. On macOS 15 and
later, **Control-click → Open no longer works** for this — System Settings is
the only route.

Equivalent one-liner, if you prefer the terminal:

```bash
xattr -dr com.apple.quarantine "/Applications/3D Gen Studio.app"
```

> [!NOTE]
> If macOS instead says the app **"is damaged and can't be opened"**, that is a
> different (and fixed) problem — see [docs/DESKTOP_BUILD.md](docs/DESKTOP_BUILD.md).

### Configuration
Open the application and configure your services in the settings area:
- `ComfyUI` path / host / port
- External API credentials
- Optional custom endpoints

### Serving over a LAN or a reverse proxy

Build once (`npm run build`) and run `npm start` — the backend serves the UI and
the API from the same origin, so it works from any host or port without a
rebuild.

> [!IMPORTANT]
> Leave `VITE_SERVER_ORIGIN` **unset** for production builds, LAN servers
> included. It is baked into `dist/` at build time, which pins the bundle to one
> host/port and breaks as soon as a proxy or a different address is used.

Behind a reverse proxy, the app needs to know the address **clients** use, since
generated image and mesh URLs are absolute. Either forward the standard headers:

```nginx
location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_set_header Host              $http_host;   # $http_host keeps the port, $host drops it
    proxy_set_header X-Forwarded-Host  $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Port  $server_port;
}
```

…or pin the public address explicitly, which overrides everything above:

```bash
PUBLIC_BASE_URL=https://studio.example.com:4443 npm start
```

The resolved external base URL is printed on the first request — if the host,
scheme or port in that line is not what clients use, images will load blank
while the API keeps working. Set `TRUST_PROXY_HEADERS=0` to ignore forwarded
headers when the server is exposed directly.

---

## 💻 Tech Stack

| Domain | Technologies |
| :--- | :--- |
| **Frontend** | React, Vite, React Router, Three.js, `@react-three/fiber`, `@react-three/drei` |
| **Backend** | Node.js, Express, Multer |
| **Data & Storage** | SQLite, LowDB, Local Asset Storage |
| **Integrations** | ComfyUI, External AI APIs, REST/GraphQL |

---

## Documentation

A complete Wiki is included with the application.

---

## 🙏 Acknowledgments

3D Gen Studio builds on the great work of the open-source community. Special thanks to:

- [**SkinTokens**](https://github.com/VAST-AI-Research/SkinTokens) — used in **Auto Rig** for AI-powered skeleton generation and skinning.
- [**mesh2motion-app**](https://github.com/Mesh2Motion/mesh2motion-app) — used in **Auto Rig** for skeleton/animation reference.
- [**excalidraw**](https://github.com/excalidraw/excalidraw) — used for Brainstorming Boards.
- [**kimodo**](https://github.com/nv-tlabs/kimodo) — used for text-to-motion.

---

## ⚖️ Kimodo & Meta Llama 3 licensing

**Built with Meta Llama 3.**

Motion generation (**Mesh Editor → Auto Rig → Kimodo**) is optional and off by
default. If you install it, be aware of what it pulls in and under which terms.

| Component | Source | License |
| :--- | :--- | :--- |
| Kimodo | [nv-tlabs/kimodo](https://github.com/nv-tlabs/kimodo) | Apache&nbsp;2.0 — `thirdparty/kimodo/LICENSE` |
| Kimodo-SOMA checkpoint (~1.1&nbsp;GB) | [nvidia/Kimodo-SOMA-RP-v1.1](https://huggingface.co/nvidia/Kimodo-SOMA-RP-v1.1) | NVIDIA's model card terms |
| LLM2Vec | [McGill-NLP/llm2vec](https://github.com/McGill-NLP/llm2vec) | MIT — `thirdparty/kimodo/ATTRIBUTIONS.MD` |
| **Meta Llama&nbsp;3-8B-Instruct (~16&nbsp;GB)** | Hugging Face | **[Meta Llama 3 Community License](META-LLAMA-3-LICENSE)** |

Kimodo turns your prompt into a motion embedding with **LLM2Vec**, which is built on
**Meta Llama 3** — so installing motion generation downloads Meta Llama 3-8B-Instruct
weights, and your use of them is governed by Meta's license.

### What that means for you

- **You must accept the license before installing.** The desktop installer shows the
  full text when you tick *Motion Generation (Kimodo)* and will not proceed until you
  accept; the same gate is in **Settings → Mesh Tools → Motion Generation**. The
  acceptance is recorded in the app's data folder.
- **The weights are not redistributed by this project.** 3D Gen Studio ships no Llama
  weights: they are downloaded from Hugging Face, by you, onto your machine, when you
  opt in.
- **Attribution.** If you redistribute the Llama Materials or build a product on them,
  the license requires you to display *"Built with Meta Llama 3"*, to ship a copy of
  the agreement, and to prefix any AI model you distribute that was created with them
  with *"Llama 3"*.
- **Acceptable use.** Your use must follow Meta's
  [Acceptable Use Policy](https://llama.meta.com/llama3/use-policy).
- **Large operators.** If your products had more than 700 million monthly active users
  in the month before the Llama 3 release date, you need a separate license from Meta.
- **No warranty.** The Llama Materials are provided "as is" — see sections 3 and 4 of
  the agreement.

> Meta Llama 3 is licensed under the Meta Llama 3 Community License, Copyright ©
> Meta Platforms, Inc. All Rights Reserved.

The complete agreement ships with the app and is in this repository as
[`META-LLAMA-3-LICENSE`](META-LLAMA-3-LICENSE); Meta publishes it at
<https://llama.meta.com/llama3/license>.

If you would rather not accept it, leave Kimodo uninstalled — every other feature,
including **Auto Rig** and the reference **Animations** library, works without it.

---

## 🤝 Contributing & Support

Have a question or an idea? Whether you want to report a bug, suggest a feature, or just say hello:
- 🐛 [Open an issue on GitHub](https://github.com/visualbruno/3DGenStudio/issues)
- 💬 [Start a Discussion](https://github.com/visualbruno/3DGenStudio/discussions)


### Support the Project!
[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-ffdd00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/visualbruno)

<p align="center">
  <br>
  <b><a href="https://www.3dgenstudio.com/privacy-policy.html">Privacy Policy</a></b> •
  <b><a href="https://www.3dgenstudio.com/terms-and-conditions.html">Terms of Service</a></b>
</p>
