import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useProjects } from '../context/ProjectContext'
import { useSettings } from '../context/SettingsContext.shared'
import { useNotifications } from '../context/NotificationContext'
import Header from '../components/Header'
import Footer from '../components/Footer'
import SettingsModal from '../components/SettingsModal'
import SetupWizardModal from '../components/SetupWizardModal'
import ExportProjectDialog from '../components/ExportProjectDialog'
import ImportProjectDialog from '../components/ImportProjectDialog'
import graphPreview from '../assets/GraphPage.png'
import kanbanPreview from '../assets/KanbanBoard.png'
import batchPreview from '../assets/Batch.png'
import workspacePreview from '../assets/Workspace.png'
import './ProjectsPage.css'

const PRESET_PREVIEWS = {
  Graph: graphPreview,
  Kanban: kanbanPreview,
  Batch: batchPreview,
  Workspace: workspacePreview,
}

const PRESETS = [
  'Kanban',
  'Graph',
  'Batch',
  'Workspace',
]

const CHANGE_LOG_ENTRIES = [
  {
    version: 'v4.4.1',
    date: '2026-12-27',
    items: [
			'Speed up Auto UV and Auto Retopo',
			'Workspace: Updated Claude models',
			'Workspace: Can select effort for local AI'
    ]
  },
  {
    version: 'v4.4.0',
    date: '2026-12-20',
    items: [
			'Workspace: New Modeling with AI',
			'New: CLI',
			'ComfyUI Settings: Startup parameters',
			'ComfyUI: Added a Clear Memory button',
			'Workspace: Can select AI model/effort',
			'Fixed Linux installation'
    ]
  },
  {
    version: 'v4.3.0',
    date: '2026-12-13',
    items: [
			'AutoRetopo: Integrated Autoremesher (Quad)',
			'SetupWizard: Ideogram 4.6 Dev',
			'SetupWizard: MOSS Image Edit',
			'SetupWizard: HairDeck',
			'Tencent Cloud: Added Hunyun 3.6 and removed old versions',
			'Optimize: Added latest meshoptimizer version with tangents',
			'ComfyUI: Direct3D-V3 v1.1'
    ]
  },
  {
    version: 'v4.2.3',
    date: '2026-12-06',
    items: [
			'AutoUV: Improved',
			'SetupWizard: Direct3D-V3 Refiner',
			'SetupWizard: AlphaAnything with Flux2Klein9B',
			'SetupWizard: Background Remover with BEN3'
    ]
  },
  {
    version: 'v4.2.2',
    date: '2026-11-30',
    items: [
			'Workspace - Animate: AI provider can access mesh tools',
			'Mesh Editor: Improved Segmentation',
			'Mesh Editor: Improved AutoUV -> Use segmentation',
			'Mesh Editor: Fixed "Check if Watertight" in Auto Retopo'
    ]
  },
  {
    version: 'v4.2.1',
    date: '2026-11-27',
    items: [
			'Workspace - Animate: Rig any mesh with your AI provider',
			'Auto Retopo: Speed up the processing',
			'Mesh Editor - Modeling: Fixed faces and vertices selection',
			'SetupWizard: Added Kandinsky Image SR 2.0 upscaler'
    ]
  },
  {
    version: 'v4.2.0',
    date: '2026-11-24',
    items: [
			'Mesh Editor: Added "PBR" tool',
			'Batch Project: Added "PBR" stage',
			'Fixed inverted normal map',
			'Fixed AutoRig VRAM increasing',
			'Removed deprecated OpenAI Image models'
    ]
  },
  {
    version: 'v4.1.0',
    date: '2026-11-08',
    items: [
			'Workspace: Added "Animate with AI" module',
			'Workspace - Retopo: Added Refine',
			'Workspace - Rig: Can align mesh to the ground and show bone names'
    ]
  },
  {
    version: 'v4.0.0',
    date: '2026-11-07',
    items: [
			'New project type: Workspace',
			'MCP: Added more functions for the Batch project type'
    ]
  },
  {
    version: 'v3.5.7',
    date: '2026-11-03',
    items: [
			'Assets Page: Can delete selected assets',
			'ComfyUI and MeshTools: Can select the GPU (nVidia only)',
			'Tripo AI: Removed deprecated models',
			'SetupWizard: Fixed download UltraTex PBR model'
    ]
  },
  {
    version: 'v3.5.6',
    date: '2026-11-01',
    items: [
			'ComfyUI: Added Refine Mesh with Hi3D',
			'Improved Optimize',
			'Fixed missing natten package for Pixal3D',
			'Updated ComfyUI and nodes'
    ]
  },
  {
    version: 'v3.5.5',
    date: '2026-10-25',
    items: [
			'SetupWizard: Added Fibo 2.0 Image Model',
			'Improved AutoRetopo',
			'Improved UltraTex',
			'Updated ComfyUI and nodes'
    ]
  },
  {
    version: 'v3.5.4',
    date: '2026-10-18',
    items: [
			'Batch Project: Added Stage Action "Auto Retopo"',
			'SetupWizard: Added Qwen Image 2.1 Turbo',
			'SetupWizard: Added MOSS Image',
			'SetupWizard: Added Flux3 Klein',
			'SetupWizard: Can resume a download',
			'AutoUV: Improved and added more options',
			'ComfyUI: Updated workflows that use an image',
			'Batch Project: Fixed Bake Stage Action',
			'Updated NPM packages'
    ]
  },
  {
    version: 'v3.5.3',
    date: '2026-10-06',
    items: [
			'Batch Project: Added Stage Actions "AutoUV","Transfer Rig","Flatten to Albedo"',
			'SetupWizard: Added UltraTex',
			'Desktop App: Can use services from a remote computer',
			'Bake: Fixed bugs',
			'MeshEditor: Improved Projection',
			'ComfyUI: Updated ComfyUI, nodes and workflows'
    ]
  },
  {
    version: 'v3.5.2',
    date: '2026-09-27',
    items: [
			'Batch Project: Moved execution to the backend',
			'Batch Project: Stage supports ComfyUI, Optimize, AutoRig and Bake',
			'Assets Page: Can search/filter versions of images/meshes',
			'Assets Page: Can export a list of assets',
			'Export Mesh: Can flat PBR textures to albedo (mobile)',
			'Export Project: Use the asset name instead of the id',
			'Delete Asset: Fix a bug',
			'ComfyUI: Fixed Pixal3D and updated nodes'
    ]
  },
  {
    version: 'v3.5.1',
    date: '2026-09-23',
    items: [
			'ComfyUI: Fixed "Gen TexturedMesh with Trellis2"',
			'Batch Project: Can run the batch by Stage',
			'MCP: Added functions for Batch Project',
			'SetupWizard: Added Qwen Image 2.1',
			'AutoRetopo: Can fix open edges',
			'AutoRig: Can modify mesh orientation',
			'AutoRig: Fixed crash on Linux',
			'ComfyUI: Updated MeshProjection workflows',
			'MeshExport: Fixed LOD Texture Size'
    ]
  },
  {
    version: 'v3.5.0',
    date: '2026-09-18',
    items: [
			'New: Building Generator - draw a plan, the graph builds every storey',
			'Bake: Fixed bug',
			'MeshEditor - Optimize: Updated to latest version'
    ]
  },
  {
    version: 'v3.4.0',
    date: '2026-09-14',
    items: [
			'New: VFX Generator',
			'ImageEditor - Seamless: Improved with more options',
			'Trees: Removed leaves pivot point detection',
			'ComfyUI: Added MarigoldV2 for Normals and Albedo using Qwen Image Edit'
    ]
  },
  {
    version: 'v3.3.1',
    date: '2026-09-08',
    items: [
			'Updated ComfyUI nodes and workflows for Trellis2, Pixal3D, Hunyuan',
			'MeshEditor - AutoRig: Transfer skeleton and weights to another mesh',
			'Improved AutoRig',
			'Fixed Animation Editor'
    ]
  },
  {
    version: 'v3.3.0',
    date: '2026-09-07',
    items: [
			'New: Tree Generator',
			'Image Editor: Added Seamless mode'
    ]
  },
  {
    version: 'v3.2.0',
    date: '2026-09-06',
    items: [
			'New: Assembly Editor'
    ]
  },
  {
    version: 'v3.1.0',
    date: '2026-09-03',
    items: [
			'MeshEditor: Added Segmentation mode',
			'MeshEditor - AutoRig: Improved MoCap',
			'MeshEditor - AutoRig: Can save and import custom animations',
			'MeshEditor - AutoRig: Fixed Weight Painting mode',
			'MeshEditor: Reorganized Tools Menu',
			'ComfyUI: Can cancel a job',
			'MeshEditor - AutoUV: Fixed Normals',
			'MeshEditor - Bake: Fixed bugs'
    ]
  },
  {
    version: 'v3.0.0',
    date: '2026-08-30',
    items: [
			'Multi-User: Can host the server on another machine',
			'Desktop App: Check if the ports are already used',
			'Graph/Kanban: Paste image directly in your project',
			'MeshEditor: Fixed a cache issue',
			'MoCap: Added documentation in the wiki',
			'ComfyUI: Updated packages',
			'MeshEditor - AutoRig: Added Weight Painting mode',
			'MeshEditor - AutoRig: Improved bone renaming in Mixamo/Unreal Engine',
			'MeshEditor - AutoRig: Added bones renaming for mesh2motion animals',
			'MeshEditor - AutoRig: Can show/hide all bone names'
    ]
  },
  {
    version: 'v2.7.0',
    date: '2026-08-27',
    items: [
			'Animations: Integrated MoCapAnythingV2 (video-to-motion)',
			'MeshEditor: Added viewport gizmo and Perspective/Orthographic view',
			'Updated npm packages',
			'Fixed startup speed in dev mode',
			'Animations: Added Horse animations from mesh2motion',
			'Kanban: "Auto Rig" preselects the current displayed mesh',
			'MCP: Improved input parameters validation (useful for small local llm)',
			'SetupWizard: Added Trellis2 and Pixal3D ComfyUI Native',
			'Graph Page: Ctrl-V pastes a clipboard image as a new Image node',
			'Kanban Board: Ctrl-V pastes a clipboard image into the open card, or a new card'
    ]
  },
  {
    version: 'v2.6.0',
    date: '2026-08-24',
    items: [
			'Animations: Integrated Kimodo',
			'MCP: Added support for Tags',
			'ComfyUI: Updated dependencies and nodes',
			'QwenVL: Added new models'
    ]
  },
  {
    version: 'v2.5.0',
    date: '2026-08-21',
    items: [
			'Assets: Can tag assets',
			'Uninstaller: Can delete your data',
			'Hitem3D: Added v3.0 model',
			'TripoAI: Added 8K "extreme" texture quality',
			'Graph: Added missing labels for external APIs',
			'Optimize and LOD export: Added more options'
    ]
  },
  {
    version: 'v2.4.1',
    date: '2026-08-19',
    items: [
			'Bake mode: Fixed color too dark',
			'Installer: Fixed process still open',
			'MCP: Added missing features'
    ]
  },
  {
    version: 'v2.4.0',
    date: '2026-08-18',
    items: [
			'MeshEditor new modes: Bake and Game-Ready',
			'Export: Can export LOD and Collision Mesh',
			'Animations: Improved human retargeting',
			'Auto-Rig: Can edit/add/delete bones',
			'Desktop App: Can see logs',
			'Fixed Z-Image Turbo VAE download'
    ]
  },
  {
    version: 'v2.3.2',
    date: '2026-08-15',
    items: [
			'MeshPreviewer: Can see skeleton for rigged mesh.',
			'Graph project: Added new node type "Rig Mesh"',
			'Graph project: Display the mesh previewer instead of the mesh in the node',
			'Kanban project: Rigging column can run "Auto Rig"',
			'Kanban project: ComfyUI workflow default inputs image/mesh are the current displayed image/mesh'
    ]
  },
  {
    version: 'v2.3.1',
    date: '2026-08-09',
    items: [
			'Batch project: Added image,mesh and boolean types. Can delete a result.',
			'Mesh Export: Fixed PBR material when exporting in OBJ file',
			'Inpainting: Added inpainting workflows with Flux2Klein'
    ]
  },
  {
    version: 'v2.3.0',
    date: '2026-08-08',
    items: [
			'Graph Page: Nodes keep the last parameters',
			'New Project Type: Batch'
    ]
  },
  {
    version: 'v2.2.2',
    date: '2026-08-07',
    items: [
			'Fixed bugs',
			'Support for Chinese Computer',
			'Updated managed ComfyUI and packages',
			'SetupWizard: Added SAM 3.1 model',
			'Updated all image workflows'
    ]
  },
  {
    version: 'v2.2.1',
    date: '2026-07-31',
    items: [
			'Desktop App: Install ComfyUI',
			'ImageEditor: Fixed alpha transparency',
			'MultiView support with Trellis2'
    ]
  },
  {
    version: 'v2.1.2',
    date: '2026-07-28',
    items: [
			'Fixed Desktop App on Linux',
			'ComfyUI: Added Enums',
			'Wireframe mode in Mesh Previewer'
    ]
  },
  {
    version: 'v2.1.1',
    date: '2026-07-27',
    items: [
			'ComfyUI: Custom models folder',
			'Mesh Export: Save last output folder',
			'DB: Fixed assets linked to a project',
			'Kanban: Can add more meshes and images from any column',
			'Desktop App: Fixed Graph page slowness'
    ]
  },
  {
    version: 'v2.1.0',
    date: '2026-07-23',
    items: [
			'Added Brainstorming Boards',
			'MCP: Fixed Optimize tool'
    ]
  },
  {
    version: 'v2.0.0',
    date: '2026-07-20',
    items: [
			'MCP Server: Connect your AI with 3D Gen Studio',
			'Graph Page: Added Reorganize button',
			'Graph Page: Save the last position and zoom level',
			'Graph Page: Simplified Image Node Actions',
			'Desktop App: Fixed Wiki',
			'Desktop App: Auto-start python services in Settings',
			'3D Mesh: Thumbnail is now generated by mesh-tools (python)'
    ]
  },
  {
    version: 'v1.5.0',
    date: '2026-07-16',
    items: [
			'MeshPreviewer: Export to Unity, Unreal Engine, FBX',
			'Graph Page: Add a mesh directly from the Local Computer',
			'Graph Page: Can drag and drop a mesh from your computer',
			'Kanban Board: Can drag and drop a mesh from your computer',
			'Kanban Board: Added Rigging column'
    ]
  },
  {
    version: 'v1.4.0',
    date: '2026-07-15',
    items: [
			'MeshEditor: Added Auto Rig with Skintokens',
			'Fixed Desktop App Setup'
    ]
  },
  {
    version: 'v1.3.3',
    date: '2026-07-10',
    items: [
			'Desktop App Installer',
			'Speed up Auto Retopo',
			'Updated Wiki about Auto UV, Auto Retopo and Optimize',
			'Added Clean Non-Manifold Edges in Auto Retopo'
    ]
  },
  {
    version: 'v1.3.2',
    date: '2026-07-08',
    items: [
			'Added Hitem3D API v1'
    ]
  },
  {
    version: 'v1.3.1',
    date: '2026-07-07',
    items: [
			'Fixed slowness when queuing multiple ComfyUI workflows',
			'SetupWizard: Added Gen Mesh with Hy2.0',
			'MeshEditor - Projection: Fixed Blend overlap seams with original texture'
    ]
  },
  {
    version: 'v1.3.0',
    date: '2026-07-04',
    items: [
			'Projects can be exported/imported',
			'DB has been restructured and simplified',
			'SetupWizard: Added Sam3.1 Segmentation + Gen Mesh with Hy2.1',
			'Notification: Click on it to be redirected to the project'
    ]
  },
  {
    version: 'v1.2.1',
    date: '2026-07-03',
    items: [
			'Mesh Editor: Added Optimize mode',
			'Setup Wizard: Added Boogu Image and Image Editor',
			'Kanban: Added a Name field for Image Generation',
			'Image Editor: Can choose a name for saved image',
			'OpenAI: Added gpt-image-2 model'
    ]
  },
  {
    version: 'v1.2.0',
    date: '2026-07-01',
    items: [
			'Added a python server',
			'Mesh Editor : Added experimental "Auto UV" and "Auto Retopo"',
			'Graph Page: Fixed Mesh node when selecting a sub-mesh from Assets'
    ]
  },
  {
    version: 'v1.1.4',
    date: '2026-06-28',
    items: [
			'Can navigate on different pages during a ComfyUI workflow execution',
			'SetupWizard: Added Krea2 Turbo',
			'Server can be configured on another machine/port'
    ]
  },
  {
    version: 'v1.1.3',
    date: '2026-06-24',
    items: [
			'Mesh Editor: Added Wireframe toggle',
			'Workflows: Can be shared',
			'Tripo AI: Updated to v3',
			'Graph Page: Fixed name used to save a mesh from an API',
			'Run.bat: Fixed slowness'
    ]
  },
  {
    version: 'v1.1.2',
    date: '2026-06-22',
    items: [
			'Assets page: Can delete a mesh version (sub mesh)',
			'Mesh Editor - Projection: Fixed "Seam Smoothing"',
			'Setup Wizard: Added Flux2Klein 4B',
			'Workflows: Using Flux2Klein 4B for Albedo lora'
    ]
  },
  {
    version: 'v1.1.1',
    date: '2026-06-17',
    items: [
			'GraphPage: Info icon to see the last parameters used',
			'ComfyUI Workflows: They are sorted by name everywhere',
			'MeshEditor : Fixed bug when ComfyUI crashes',
			'Fixed: ComfyUI workflows are correctly deleted'
    ]
  },
  {
    version: 'v1.1.0',
    date: '2026-06-16',
    items: [
			'Assets page: Can group by project',
			'Assets page: Reworked on Workflows layout',
			'Assets Selector modal: Can filter by project',
			'Projects page: Cleaned the layout and added rename button',
			'MeshEditor - Projection: Drawing mask is asynchronous'
    ]
  },
  {
    version: 'v1.0.5',
    date: '2026-06-15',
    items: [
			'Can export mesh from MeshPreviewer and MeshEditor',
			'Fixed "Fill Holes" in MeshEditor - Projection mode',
			'Fixed ComfyUI Workflows for Mesh Projection with QwenImageEdit',
			'Setup Wizard: Added support for Image Upscale Models',
			'Added/Updated example workflows'
    ]
  },
  {
    version: 'v1.0.4',
    date: '2026-06-12',
    items: [
			'Textbox: Generate text with a ComfyUI workflow',
			'MeshEditor - Projection: Can use Mask',
    ]
  },
  {
    version: 'v1.0.3',
    date: '2026-06-09',
    items: [
			'Can drag and drop images directly from your computer into your project',
			'Added "Set as default" checkbox for ComfyUI Workflows',
			'Kanban page: Can add a mesh directly in Mesh Gen column',
			'Generated mesh is now a child of parent mesh',
    ]
  },
  {
    version: 'v1.0.2',
    date: '2026-06-05',
    items: [
			'Refactored the code',
			'Mesh Editor: Fixed Painting mode',
			'Mesh Editor: Fixed Texturing mode',
			'Mesh Editor: Improved Projection mode',
			'Setup Wizard: Added more workflows'
    ]
  },
  {
    version: 'v1.0.1',
    date: '2026-06-03',
    items: [
			'Mesh Editor - Projection Mode: Moved processing to GPU',
			'Mesh Editor - Projection Mode: Improved seams',
			'Graph page: Text node can generate text with ComfyUI',
			'Graph page: Fixed name of the generated image',
			'Setup Wizard: Added Flux2Dev and Flux2Klein9B',
			'Image Editor: Added ComfyUI mode in AI'
    ]
  },
  {
    version: 'v1.0.0',
    date: '2026-05-29',
    items: [
			'Initial Setup: Download the models and configure automatically the workflows',
			'Wiki: First version of a documentation'
    ]
  },
  {
    version: 'v0.9.2',
    date: '2026-05-23',
    items: [
			'Mesh Editor: In Projection mode, can send Textured/Untextured view to ComfyUI',
			'Project: Fixed Delete Project'
    ]
  },
  {
    version: 'v0.9.1',
    date: '2026-05-21',
    items: [
      'Kanban Page: Fixed bug of Untitled asset because of ComfyUI crash',
			'Workflows: Fixed bug of the output not respected',
			'Kanban Page: Fixed bug, in case of success of ComfyUI without anything returned',
			'Kanban Page: Added Edit button to open the Mesh Editor for a mesh',
			'Kanban Page: Cards are unblocked at startup',
			'Graph Page: Fixed bug -> some workflows were not available in the dropdown',
			'MeshEditor/MeshPreview: Added a Albedo/PBR button'
    ]
  },
  {
    version: 'v0.9.0',
    date: '2026-05-20',
    items: [
      'Mesh Editor: New Projection Mode',
			'Mesh Editor: Renamed Boolean mode by Displace'
    ]
  },
  {
    version: 'v0.8.1',
    date: '2026-05-15',
    items: [
      'Mesh Editor: Fixed modifications applied between modes',
    ]
  },
  {
    version: 'v0.8.0',
    date: '2026-05-14',
    items: [
      'Mesh Editor: Added a new Boolean mode',
			'Mesh Editor: Fixed Texturing',
			'Assets Page: Fixed image ratio'
    ]
  },
  {
    version: 'v0.7.1',
    date: '2026-05-07',
    items: [
      'Image Editor: Added an experimental Shadow Remover',
			'Image Editor: Can draw and erase the Base Layer',
			'Image Editor: Improved Crop UI',
			'Graph Page: Can drag output connector to the workflow to display the list of nodes',			
			'Notifications: Display errors in notifications panel',
			'Fixed: Imported images in DB'
    ]
  },
  {
    version: 'v0.7.0',
    date: '2026-05-05',
    items: [
      'Can generate Mesh using Tencent Cloud and Tripo AI',
			'Image Editor : Added Zoom-In/Out feature'
    ]
  },
  {
    version: 'v0.6.0',
    date: '2026-05-04',
    items: [
      'New Image Editor',
    ]
  },
  {
    version: 'v0.5.0',
    date: '2026-05-03',
    items: [
      'Support of abr file (Adobe Brush)',
			'Mesh Editor: Fixed brush color',
			'Mesh Editor: Fixed brush size',
			'Mesh Editor: Fixed brush orientation'
    ]
  },
  {
    version: 'v0.4.1',
    date: '2026-05-03',
    items: [
      'Graph Page: Improved performances',
			'Mesh Editor - Painting mode: Fixed regression when drawing an image'
    ]
  },
  {
    version: 'v0.4.0',
    date: '2026-05-02',
    items: [
      'Mesh Editor: New Sculpting mode',
			'Search Assets implemented',
			'Improved Modeling mode in Mesh Editor'
    ]
  },
  {
    version: 'v0.3.1',
    date: '2026-04-30',
    items: [
      'Mesh Editor - Painting mode: Layer selection, so we can continue to draw on it',
			'Mesh Editor - Painting mode: Can erase the layer using a brush',
			'Mesh Editor - Painting mode: Fixed drawing on UV seams'
    ]
  },
  {
    version: 'v0.3.0',
    date: '2026-04-29',
    items: [
      'Added Painting mode MeshEditor',
			'Improve Texturing mode in MeshEditor'
    ]
  },
  {
    version: 'v0.2.3',
    date: '2026-04-28',
    items: [
      'Added AssetSelector Dialog',
			'MeshEditor: Added dropdowns for the inputs',
			'Added real system metrics in the footer',
			'Improved loading time in Mesh Editor',
			'Fixed parent in Graph mode'
    ]
  },
  {
    version: 'v0.2.2',
    date: '2026-04-27',
    items: [
      'Improved Inpainting in Mesh Editor',
			'Supports MultiView Projection'
    ]
  },
  {
    version: 'v0.2.1',
    date: '2026-04-25',
    items: [
      'Improved the details of Inpainting in Mesh Editor',
			'Added controls for inpainting result'
    ]
  },
  {
    version: 'v0.2.0',
    date: '2026-04-24',
    items: [
      'Added Inpainting function in Mesh Editor',
			'Added ComfyUI workflow examples'
    ]
  },
  {
    version: 'v0.1.1',
    date: '2026-04-21',
    items: [
      'Added Graph Node "Image Compare"',
      'Improved a bit the Mesh Editor (not good yet)',
    ]
  },
  {
    version: 'v0.1.0',
    date: '2026-04-19',
    items: [
      'Improved import for ComfyUI workflows',
      'Added a draft version of Mesh Editor',
    ]
  },
  {
    version: 'v0.1.0',
    date: '2026-04-19',
    items: [
      'First release',
    ]
  },
]

export default function ProjectsPage() {
  const { projects, createProject, updateProject, deleteProject } = useProjects()
  const { settings, loading: settingsLoading } = useSettings()
  const { addNotification } = useNotifications()
  const navigate = useNavigate()
  const [showCreate, setShowCreate] = useState(false)
  const [showChangeLog, setShowChangeLog] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [setupManualOpen, setSetupManualOpen] = useState(false)
  const [setupDismissed, setSetupDismissed] = useState(false)
  const [projectToDelete, setProjectToDelete] = useState(null)
  const [projectToEdit, setProjectToEdit] = useState(null)
  const [projectToExport, setProjectToExport] = useState(null)
  const [showImport, setShowImport] = useState(false)
  const [editName, setEditName] = useState('')

  const showSetup = setupManualOpen
    || (!settingsLoading && !settings?.initialSetupComplete && !setupDismissed)

  const closeSetup = () => {
    setSetupManualOpen(false)
    setSetupDismissed(true)
  }
  const openSetup = () => {
    setSetupDismissed(false)
    setSetupManualOpen(true)
  }
  const [formData, setFormData] = useState({
    name: '',
    description: '',
    preset: PRESETS[0],
  })

  const handleConfirmDelete = async (deleteAssets) => {
    if (!projectToDelete) return
    const id = projectToDelete.id
    setProjectToDelete(null)
    try {
      await deleteProject(id, { deleteAssets })
    } catch (err) {
      addNotification({
        title: 'Project not deleted',
        message: err.message || 'Failed to delete project',
        source: 'Projects',
        tone: 'error'
      })
    }
  }

  const openEdit = (project) => {
    setProjectToEdit(project)
    setEditName(project.name)
  }

  const handleConfirmEdit = async (e) => {
    e.preventDefault()
    if (!projectToEdit || !editName.trim()) return
    const id = projectToEdit.id
    setProjectToEdit(null)
    await updateProject(id, { name: editName.trim() })
  }

  const handleCreate = async (e) => {
    e.preventDefault()
    if (!formData.name.trim()) return
    const created = await createProject(formData)
    setFormData({ name: '', description: '', preset: PRESETS[0] })
    setShowCreate(false)
    navigate(`/projects/${created.id}`)
  }

  const formatDate = (isoStr) => {
    const d = new Date(isoStr)
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  }

  return (
    <div className="projects-layout">
      <Header onSettingsClick={() => setShowSettings(true)} />

      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} />}

      {showSetup && (
        <SetupWizardModal
          onClose={closeSetup}
          onComplete={closeSetup}
        />
      )}

      <main className="projects-page">
        {/* Hero / Create Modal */}
        {showCreate && (
          <div className="projects-page__modal-overlay" onClick={() => setShowCreate(false)}>
            <div className="projects-page__modal" onClick={(e) => e.stopPropagation()}>
              {/* Glow */}
              <div className="projects-page__modal-glow" />

              <div className="projects-page__modal-header">
                <h1 className="projects-page__modal-title font-headline">Create New Project</h1>
                <p className="projects-page__modal-desc">Initialize a new 3D workspace and generation pipeline.</p>
              </div>

              <form className="projects-page__form" onSubmit={handleCreate} id="create-project-form">
                <div className="projects-page__field">
                  <label className="projects-page__label font-label" htmlFor="project-name">Project Name</label>
                  <div className="projects-page__input-wrap">
                    <input
                      id="project-name"
                      type="text"
                      className="projects-page__input"
                      placeholder="e.g. Cyberpunk_District_V1"
                      value={formData.name}
                      onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                      autoFocus
                    />
                    <div className="projects-page__input-underline" />
                  </div>
                </div>

                <div className="projects-page__field">
                  <label className="projects-page__label font-label" htmlFor="project-desc">Description</label>
                  <textarea
                    id="project-desc"
                    className="projects-page__textarea"
                    placeholder="Define the creative scope..."
                    rows="3"
                    value={formData.description}
                    onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  />
                </div>

                <div className="projects-page__field">
                  <label className="projects-page__label font-label" htmlFor="project-preset">Select Preset</label>
                  <div className="projects-page__select-wrap">
                    <select
                      id="project-preset"
                      className="projects-page__select"
                      value={formData.preset}
                      onChange={(e) => setFormData({ ...formData, preset: e.target.value })}
                    >
                      {PRESETS.map(p => <option key={p} value={p}>{p}</option>)}
                    </select>
                    <span className="material-symbols-outlined projects-page__select-icon">expand_more</span>
                  </div>
                </div>

                <div className="projects-page__form-actions">
                  <button type="submit" className="projects-page__btn-primary" id="submit-create-project">
                    <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_circle</span>
                    Create Project
                  </button>
                  <button
                    type="button"
                    className="projects-page__btn-secondary"
                    onClick={() => setShowCreate(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>

              {/* System Info */}
              <div className="projects-page__sys-info">
                <div className="projects-page__sys-item">
                  <div className="projects-page__sys-icon projects-page__sys-icon--secondary">
                    <span className="material-symbols-outlined filled" style={{ fontSize: '16px' }}>deployed_code</span>
                  </div>
                  <div>
                    <span className="projects-page__sys-label font-label">Engine</span>
                    <span className="projects-page__sys-value">Synthesis V4.2</span>
                  </div>
                </div>
                <div className="projects-page__sys-item">
                  <div className="projects-page__sys-icon projects-page__sys-icon--tertiary">
                    <span className="material-symbols-outlined filled" style={{ fontSize: '16px' }}>memory</span>
                  </div>
                  <div>
                    <span className="projects-page__sys-label font-label">Allocated GPU</span>
                    <span className="projects-page__sys-value">24GB VRAM</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {projectToDelete && (
          <div className="projects-page__modal-overlay" onClick={() => setProjectToDelete(null)}>
            <div className="projects-page__modal" onClick={(e) => e.stopPropagation()}>
              <div className="projects-page__modal-glow" />

              <div className="projects-page__modal-header">
                <h1 className="projects-page__modal-title font-headline">Delete Project</h1>
                <p className="projects-page__modal-desc">
                  Delete <strong>{projectToDelete.name}</strong>? Its assets (images, meshes) that aren&apos;t shared with another project can also be deleted.
                </p>
              </div>

              <div className="projects-page__form-actions">
                <button
                  type="button"
                  className="projects-page__btn-primary"
                  onClick={() => handleConfirmDelete(true)}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>delete_forever</span>
                  Delete project & assets
                </button>
                <button
                  type="button"
                  className="projects-page__btn-secondary"
                  onClick={() => handleConfirmDelete(false)}
                >
                  Delete project only
                </button>
                <button
                  type="button"
                  className="projects-page__btn-secondary"
                  onClick={() => setProjectToDelete(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {projectToEdit && (
          <div className="projects-page__modal-overlay" onClick={() => setProjectToEdit(null)}>
            <div className="projects-page__modal" onClick={(e) => e.stopPropagation()}>
              <div className="projects-page__modal-glow" />

              <div className="projects-page__modal-header">
                <h1 className="projects-page__modal-title font-headline">Rename Project</h1>
                <p className="projects-page__modal-desc">Give your workspace a new name.</p>
              </div>

              <form className="projects-page__form" onSubmit={handleConfirmEdit}>
                <div className="projects-page__field">
                  <label className="projects-page__label font-label" htmlFor="edit-project-name">Project Name</label>
                  <div className="projects-page__input-wrap">
                    <input
                      id="edit-project-name"
                      type="text"
                      className="projects-page__input"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      autoFocus
                    />
                    <div className="projects-page__input-underline" />
                  </div>
                </div>

                <div className="projects-page__form-actions">
                  <button type="submit" className="projects-page__btn-primary">
                    <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check</span>
                    Save
                  </button>
                  <button
                    type="button"
                    className="projects-page__btn-secondary"
                    onClick={() => setProjectToEdit(null)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {showChangeLog && (
          <div className="projects-page__modal-overlay" onClick={() => setShowChangeLog(false)}>
            <div className="projects-page__modal projects-page__modal--changelog" onClick={(e) => e.stopPropagation()}>
              <div className="projects-page__modal-glow" />

              <div className="projects-page__modal-header projects-page__modal-header--split">
                <div>
                  <h1 className="projects-page__modal-title font-headline">Change Log</h1>
                </div>
                <button
                  type="button"
                  className="projects-page__icon-btn"
                  onClick={() => setShowChangeLog(false)}
                  aria-label="Close change log"
                >
                  <span className="material-symbols-outlined">close</span>
                </button>
              </div>

              <div className="projects-page__changelog">
                {CHANGE_LOG_ENTRIES.map((entry) => (
                  <section key={entry.version} className="projects-page__changelog-entry">
                    <div className="projects-page__changelog-meta">
                      <span className="projects-page__changelog-version font-label">{entry.version}</span>
                      <span className="projects-page__changelog-date">{entry.date}</span>
                    </div>
                    <ul className="projects-page__changelog-list">
                      {entry.items.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Projects Grid */}
        <div className="projects-page__container">
          <div className="projects-page__header">
            <div>
              <h1 className="projects-page__page-title font-headline">Your Projects</h1>
              <p className="projects-page__page-desc">{projects.length} workspace{projects.length !== 1 ? 's' : ''} available</p>
            </div>
            <div className="projects-page__header-actions">
              <button className="projects-page__new-btn" onClick={() => setShowCreate(true)} id="open-create-modal">
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add</span>
                New Project
              </button>
              <button
                type="button"
                className="projects-page__setup-btn"
                onClick={() => setShowImport(true)}
                id="open-import-modal"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>upload</span>
                Import
              </button>
              <button
                type="button"
                className="projects-page__setup-btn"
                onClick={openSetup}
                id="open-setup-modal"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>settings_suggest</span>
                Setup
              </button>
            </div>
          </div>

          <div className="projects-page__grid">
            {/* Array.isArray, not a bare spread: a non-array here throws during
                render and React unmounts the whole tree, which shows up as a
                black page rather than an error. The provider is what keeps this
                an array -- this is the second lock on the same door. */}
            {(Array.isArray(projects) ? [...projects] : [])
              .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
              .map((project, i) => (
              <div
                key={project.id}
                className="project-card"
                style={{ animationDelay: `${i * 0.08}s` }}
                onClick={() => navigate(`/projects/${project.id}`)}
                id={`project-card-${project.id}`}
              >
                {/* Thumbnail area */}
                <div className="project-card__thumb">
                  {PRESET_PREVIEWS[project.preset] ? (
                    <img
                      className="project-card__thumb-img"
                      src={PRESET_PREVIEWS[project.preset]}
                      alt={`${project.preset} preview`}
                    />
                  ) : (
                    <div className="project-card__thumb-inner">
                      <span className="material-symbols-outlined" style={{ fontSize: '40px', color: 'rgba(143, 245, 255, 0.15)' }}>
                        view_in_ar
                      </span>
                    </div>
                  )}
                </div>

                {/* Info */}
                <div className="project-card__info">
                  <h3 className="project-card__name font-headline">{project.name}</h3>
                  <p className="project-card__desc">{project.description}</p>

                  <div className="project-card__footer">
                    <span className="project-card__preset font-label">{project.preset}</span>
                    <span className="project-card__date">{formatDate(project.createdAt)}</span>
                  </div>

                  {/* Only present when a shared server owns the project. A
                      desktop install has no accounts, so there is no name to
                      show and the row stays out of the layout entirely. */}
                  {project.ownerName && (
                    <div className="project-card__owner" title={`Created by ${project.ownerName}`}>
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>person</span>
                      <span className="project-card__owner-name">{project.ownerName}</span>
                    </div>
                  )}
                </div>

                {/* Card actions */}
                <button
                  className="project-card__action project-card__edit"
                  onClick={(e) => { e.stopPropagation(); openEdit(project) }}
                  title="Rename project"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>edit</span>
                </button>
                <button
                  className="project-card__action project-card__delete"
                  onClick={(e) => { e.stopPropagation(); setProjectToDelete(project) }}
                  title="Delete project"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>delete</span>
                </button>
                <button
                  className="project-card__action project-card__export"
                  onClick={(e) => { e.stopPropagation(); setProjectToExport(project) }}
                  title="Export project"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>ios_share</span>
                </button>
              </div>
            ))}

            {/* Empty state */}
            {projects.length === 0 && (
              <div className="projects-page__empty">
                <span className="material-symbols-outlined" style={{ fontSize: '48px', color: 'var(--outline-variant)' }}>
                  folder_off
                </span>
                <p>No projects yet. Create your first workspace.</p>
                <button className="projects-page__new-btn" onClick={() => setShowCreate(true)}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add</span>
                  Create Project
                </button>
              </div>
            )}
          </div>
        </div>
      </main>

      {projectToExport && (
        <ExportProjectDialog
          project={projectToExport}
          onClose={() => setProjectToExport(null)}
        />
      )}

      {showImport && (
        <ImportProjectDialog
          onClose={() => setShowImport(false)}
          onImported={(project) => {
            setShowImport(false)
            if (project?.id) navigate(`/projects/${project.id}`)
          }}
        />
      )}

      <Footer onChangeLogClick={() => setShowChangeLog(true)} />
    </div>
  )
}
