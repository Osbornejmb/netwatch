import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ReactFlow, Background, useEdgesState, useNodesState, Panel } from '@xyflow/react'
import { Activity, Check, GitBranch, Plus, Search, Trash2, X } from 'lucide-react'
import RouterNode from './nodes/RouterNode'
import SwitchNode from './nodes/SwitchNode'
import { allowedHash } from './auth'
import AccessLog from './AccessLog'
import Dashboard from './Dashboard'
import HostStorage from './HostStorage'
import DiscoveredDevices from './DiscoveredDevices'
import DeviceNode from './nodes/DeviceNode'
import { deviceTypes, isInfrastructure } from './device-types.js'
import { mergeDiscoveryDraft } from './discovery-draft.js'
import { hostFetch } from './auth.js'
import DeviceDialog from './DeviceDialog'
import RecoveryDialog from './RecoveryDialog'
import ConfirmDialog from './ConfirmDialog'
import MapControls from './MapControls'
import InventoryControls from './InventoryControls'
import { createId } from './id'
import { connectionKey, physicalConnectionKey, uniqueConnections } from './connections'
import useLayoutDrag from './useLayoutDrag'
import { tidyLayout, radialLayout } from './radial'
import { mapCard, mapEdgeTypes } from './nodes/MapEdge'
import { nextFreePosition } from './nodes/placement'

import { MAX_TOPOLOGY_BYTES, readTopology, serializeTopology, writeTopology, validateTopology } from './topology'
import UplinkControls from './UplinkControls'

const viewFromHash = (hash) =>
  ({
    '#dashboard': 'dashboard',
    '#topology': 'editor',
    '#editor': 'editor',
    '#inventory': 'inventory',
    '#devices': 'inventory',
    '#discovered': 'discovered',
  })[hash] || 'dashboard'

const NO_ROUTING_OBSTACLES = []
const EndpointNode = (props) => <DeviceNode {...props} kind={props.type} />
const nodeTypes = {
  router: RouterNode,
  switch: SwitchNode,
  endpoint: EndpointNode,
  computer: EndpointNode,
  printer: EndpointNode,
}

export default function App({ viewer = false, remote = false, accessControls }) {
  const saved = useMemo(
    () =>
      viewer
        ? { topology: { nodes: [], edges: [] } }
        : readTopology({ getItem: (key) => localStorage.getItem(key) }, { nodes: [], edges: [] }),
    [viewer],
  )
  const [nodes, setNodes, onNodesChange] = useNodesState(saved.topology.nodes)
  const [editorSizes, setEditorSizes] = useState({})
  const [edges, setEdges, onEdgesChange] = useEdgesState(saved.topology.edges)
  const [draftGroups, setDraftGroups] = useState(saved.topology.groups ?? [])
  const [draftRoots, setDraftRoots] = useState(saved.topology.roots ?? [])
  const roots = useMemo(
    () => draftRoots.filter((id) => nodes.some((node) => node.id === id && node.type === 'router')),
    [draftRoots, nodes],
  )
  const groups = useMemo(() => {
    const links = new Map(edges.map((edge) => [edge.id, edge]))
    const routers = new Set(nodes.filter((node) => node.type === 'router').map((node) => node.id))
    return draftGroups
      .map((group) => ({
        ...group,
        links: group.protectedDevice
          ? group.links
          : group.links.filter((id) => routers.has(links.get(id)?.source) || routers.has(links.get(id)?.target)),
      }))
      .filter((group) => {
        if (group.protectedDevice) {
          const members = group.links.map((id) => links.get(id))
          return (
            members.every((edge) => edge?.uplink?.source.index && edge?.uplink?.target.index) &&
            new Set(members.map(physicalConnectionKey)).size === members.length
          )
        }
        const members = group.links.flatMap((id) => [links.get(id).source, links.get(id).target])
        return group.links.length >= 2 && new Set(members.filter((id) => routers.has(id))).size >= 2
      })
  }, [draftGroups, edges, nodes])
  const role = viewer ? 'viewer' : 'admin'
  const [currentView, setView] = useState(() => viewFromHash(allowedHash(location.hash, role)))
  const view = viewer ? 'dashboard' : currentView
  const [savedMapRevision, setSavedMapRevision] = useState()
  const [dashboardView, setDashboardView] = useState({ source: 'host', layout: 'hierarchy', centerId: '' })
  useEffect(() => {
    const navigate = () => {
      const hash = allowedHash(location.hash, role)
      if (location.hash !== hash) history.replaceState(null, '', hash)
      setView(viewFromHash(hash))
    }
    navigate()
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [role])
  const [showAccessLog, setShowAccessLog] = useState(false)
  const [deviceNotice, setDeviceNotice] = useState('')
  const [showModal, setShowModal] = useState(false)
  const [confirm, setConfirm] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const selectedNode = nodes.find((node) => node.id === selectedId)
  const setSelectedNode = (node) => setSelectedId(node?.id || null)
  const [query, setQuery] = useState('')

  const [storageError, setStorageError] = useState(saved.error)
  const [autosavePaused, setAutosavePaused] = useState(Boolean(saved.error))
  const [recovery, setRecovery] = useState(saved.recovery)
  const [pendingAction, setPendingAction] = useState(null)
  async function stageDiscovery(patch, preview = false) {
    if (autosavePaused) throw Error('Resolve draft recovery before adding proposals.')
    let base = { nodes, edges, groups, roots }
    if (!nodes.length) {
      const response = await hostFetch('/api/v1/topology')
      if (!response.ok) throw Error('Could not read the saved map.')
      const saved = await response.json()
      base = saved.topology
    }
    const next = mergeDiscoveryDraft(base, patch)
    if (preview) return next
    try {
      writeTopology(localStorage, next)
    } catch (error) {
      if (error instanceof RangeError) throw error
      throw Error('Could not save the draft map. Check browser storage and try again.')
    }
    setNodes(next.nodes)
    setEdges(next.edges)
    setDraftGroups(next.groups ?? [])
    setDraftRoots(next.roots ?? [])
  }
  const [importError, setImportError] = useState('')
  const [importBusy, setImportBusy] = useState(false)
  const [backupNotice, setBackupNotice] = useState('')
  const importInput = useRef(null)
  const hostStorage = useRef(null)
  const [importGeneration, setImportGeneration] = useState(0)

  useEffect(() => {
    if (viewer || autosavePaused) return
    try {
      writeTopology(localStorage, { nodes, edges, groups, roots })
      setStorageError('')
    } catch (error) {
      setBackupNotice('')
      setStorageError(
        error instanceof RangeError
          ? error.message
          : 'Map could not be saved. Autosave is paused. Export the current map to keep a backup, then retry saving.',
      )
      setAutosavePaused(true)
    }
  }, [nodes, edges, groups, roots, autosavePaused, viewer])

  const importTopology = async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setImportBusy(true)
    setImportError('')
    setBackupNotice('')
    try {
      if (file.size > MAX_TOPOLOGY_BYTES) throw new Error('Choose a map file up to 5 MiB.')
      const topology = validateTopology(JSON.parse(await file.text()))
      serializeTopology(topology)
      setPendingAction({ kind: 'import', topology })
    } catch (error) {
      setImportError(
        `Import failed. ${error instanceof SyntaxError ? 'Choose a valid NetWatch JSON map.' : error.message}`,
      )
    } finally {
      setImportBusy(false)
    }
  }

  const onConnect = useCallback(
    (params) => {
      setEdges((current) => {
        if (
          params.source === params.target ||
          current.length >= 10000 ||
          !nodes.some((node) => node.id === params.source) ||
          !nodes.some((node) => node.id === params.target) ||
          current.some((edge) => connectionKey(edge) === connectionKey(params))
        )
          return current
        return [...current, { ...params, id: `edge-${createId()}`, label: 'Link' }]
      })
    },
    [setEdges, nodes],
  )

  const removeConnection = (id) =>
    setEdges((current) => {
      const edge = current.find((edge) => edge.id === id)
      return edge ? current.filter((other) => physicalConnectionKey(other) !== physicalConnectionKey(edge)) : current
    })
  const changeEditorEdges = (changes) => {
    const updates = changes.filter((change) => change.type !== 'remove')
    if (updates.length) onEdgesChange(updates)
    for (const change of changes) if (change.type === 'remove') removeConnection(change.id)
  }

  const saveDevice = ({ kind, label, ip, description }) => {
    if (showModal === 'edit' && selectedNode) {
      setNodes((ns) =>
        ns.map((node) =>
          node.id === selectedNode.id ? { ...node, type: kind, data: { ...node.data, label, ip, description } } : node,
        ),
      )
      setShowModal(false)
      return
    }
    if (nodes.length >= 2000) {
      setShowModal(false)
      setDeviceNotice('This map supports up to 2,000 devices. Remove a device before adding another.')
      return
    }
    const id = `${kind}-${createId()}`
    setNodes((ns) => [
      ...ns,
      {
        id,
        type: kind,
        position: nextFreePosition(ns),
        data: { label, ip, description },
      },
    ])
    setShowModal(false)
  }

  const confirmRemoval = useCallback(
    (removed, removedEdges = []) => {
      const ids = new Set(removed.map((node) => node.id))
      const links = new Set(removedEdges.map(physicalConnectionKey))
      setConfirm({
        title: removed.length === 1 ? 'Remove device?' : 'Remove devices?',
        message:
          removed.length === 1
            ? `Remove ${removed[0].data.label} and its links from the draft map?`
            : `Remove ${removed.length} devices and their links from the draft map?`,
        label: removed.length === 1 ? 'Remove device' : 'Remove devices',
        onConfirm: () => {
          setNodes((current) => current.filter((node) => !ids.has(node.id)))
          setEdges((current) =>
            current.filter(
              (edge) => !ids.has(edge.source) && !ids.has(edge.target) && !links.has(physicalConnectionKey(edge)),
            ),
          )
          setSelectedId((current) => (ids.has(current) ? null : current))
        },
      })
    },
    [setNodes, setEdges],
  )
  const clearDraftMap = () => {
    setConfirm({
      title: 'Clear draft map?',
      message:
        'Remove every device and connection from the draft? The monitored map stays as it is until you apply the draft.',
      label: 'Clear draft map',
      onConfirm: () => {
        setNodes([])
        setEdges([])
        setDraftGroups([])
        setDraftRoots([])
        setSelectedId(null)
      },
    })
  }
  const removeSelected = () => {
    if (selectedNode) confirmRemoval([selectedNode])
  }
  useEffect(() => {
    if (view !== 'editor' || !selectedNode) return
    const removeByKey = (event) => {
      if (
        !['Backspace', 'Delete'].includes(event.key) ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]')) ||
        document.querySelector('dialog[open]')
      )
        return
      event.preventDefault()
      confirmRemoval([selectedNode])
    }
    window.addEventListener('keydown', removeByKey)
    return () => window.removeEventListener('keydown', removeByKey)
  }, [view, selectedNode, confirmRemoval])

  const [editorLayout, setEditorLayout] = useState('radial')
  const mapEdges = useMemo(() => uniqueConnections(edges), [edges])
  const layoutNodes = useMemo(
    () =>
      editorLayout === 'radial' ? radialLayout(nodes, edges, '', editorSizes) : tidyLayout(nodes, edges, editorSizes),
    [nodes, edges, editorLayout, editorSizes],
  )
  const editorDrag = useLayoutDrag(layoutNodes, edges, `${view}-${editorLayout}`, editorSizes)
  const editorNodes = layoutNodes.map((node) => ({
    ...node,
    measured: editorSizes[node.id],
    position: Object.hasOwn(editorDrag.positions, node.id) ? editorDrag.positions[node.id] : node.position,
  }))
  const changeEditorNodes = (changes) => {
    const dimensions = changes.filter((change) => change.type === 'dimensions' && change.dimensions)
    if (dimensions.length)
      setEditorSizes((previous) => ({
        ...previous,
        ...Object.fromEntries(dimensions.map((change) => [change.id, change.dimensions])),
      }))
    const persistent = changes.filter((change) => change.type === 'remove')
    if (persistent.length) onNodesChange(persistent)
    editorDrag.onPositionChanges(changes)
  }
  const visibleIds = useMemo(
    () =>
      new Set(
        nodes
          .filter((node) => (node.data.label + ' ' + node.data.ip).toLowerCase().includes(query.toLowerCase()))
          .map((node) => node.id),
      ),
    [nodes, query],
  )
  const denseEditor = mapEdges.length >= 30
  const cardsById = new Map(
    editorNodes.filter((node) => visibleIds.has(node.id)).map((node) => [node.id, mapCard(node)]),
  )
  const cards = denseEditor
    ? NO_ROUTING_OBSTACLES
    : editorNodes
        .filter((node) => isInfrastructure(node.type) && visibleIds.has(node.id))
        .map(({ id }) => cardsById.get(id))

  const download = (content, filename, type) => {
    const url = URL.createObjectURL(new Blob([content], { type }))
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const exportTopology = () => {
    try {
      const map = serializeTopology(validateTopology({ nodes, edges, groups, roots }))
      download(map, 'netwatch-topology.json', 'application/json')
    } catch (error) {
      setImportError(`Download failed. ${error.message}`)
    }
  }
  const downloadOriginal = () => {
    if (typeof recovery?.raw === 'string')
      download(recovery.raw, 'netwatch-original-saved-content.txt', 'text/plain;charset=utf-8')
  }

  const persistCurrent = () => {
    try {
      writeTopology(localStorage, { nodes, edges, groups, roots })
      setStorageError('')
      setAutosavePaused(false)
      setRecovery(null)
      setBackupNotice('Map saved. Autosave is active.')
    } catch (error) {
      setStorageError(
        error instanceof RangeError
          ? error.message
          : 'Map could not be saved. Autosave is paused. Export the current map to keep a backup.',
      )
      setAutosavePaused(true)
    }
  }
  const saveNow = () => {
    setBackupNotice('')
    if (autosavePaused) setPendingAction({ kind: 'save' })
    else persistCurrent()
  }
  const confirmRecovery = () => {
    if (pendingAction.kind === 'import') {
      setImportGeneration((value) => value + 1)
      setNodes(pendingAction.topology.nodes)
      setEdges(pendingAction.topology.edges)
      setDraftGroups(pendingAction.topology.groups ?? [])
      setDraftRoots(pendingAction.topology.roots ?? [])
      setSelectedNode(null)
      setQuery('')
      setBackupNotice(
        autosavePaused
          ? 'Map imported into this view. Autosave remains paused; replace the saved map explicitly to save it.'
          : 'Map imported. Autosave is active.',
      )
    } else persistCurrent()
    setPendingAction(null)
  }

  return (
    <div className={`app-shell simple-shell${view !== 'editor' ? ' dashboard-shell' : ''}`}>
      <main className="main-area">
        <header className="topbar">
          <a className="top-brand" href="#dashboard" onClick={() => setView('dashboard')}>
            <span className="brand-symbol">
              <Activity size={20} aria-hidden="true" />
            </span>{' '}
            NetWatch
          </a>
          <nav className="top-menu" aria-label="Main navigation">
            <a
              href="#dashboard"
              aria-label="Network dashboard"
              aria-current={view === 'dashboard' ? 'page' : undefined}
              onClick={() => setView('dashboard')}
            >
              Dashboard
            </a>
            {!viewer && (
              <>
                <a
                  href="#topology"
                  aria-label="Edit map"
                  aria-current={view === 'editor' ? 'page' : undefined}
                  onClick={() => setView('editor')}
                >
                  Edit map
                </a>
                <a
                  href="#inventory"
                  aria-label="Devices"
                  aria-current={view === 'inventory' ? 'page' : undefined}
                  onClick={() => setView('inventory')}
                >
                  Devices
                </a>
                <a
                  href="#discovered"
                  aria-current={view === 'discovered' ? 'page' : undefined}
                  onClick={() => setView('discovered')}
                >
                  Discovered
                </a>
              </>
            )}
          </nav>
          {accessControls}
          {!remote && document.querySelector('meta[name="netwatch-write-token"]') && (
            <button className="health-button" onClick={() => setShowAccessLog(true)}>
              Access log
            </button>
          )}
          {!viewer && (
            <section className="backup-recovery" aria-label="Map backup and recovery">
              <details open={storageError || importError ? true : undefined}>
                <summary aria-label="Map backup and recovery">
                  Backups{storageError || importError ? ' · Needs attention' : ''}
                </summary>
                <div className="backup-panel">
                  {storageError && (
                    <p className="notice storage-warning" role="alert">
                      {storageError}
                    </p>
                  )}
                  {importError && (
                    <p className="notice storage-warning" role="alert">
                      {importError} Your current map and saved data have not been replaced.
                    </p>
                  )}
                  <p>Download your draft or restore a previously saved copy.</p>
                  {recovery && (
                    <p>
                      {typeof recovery.raw === 'string'
                        ? 'Download original saved content preserves the unreadable saved text exactly. It is separate from the current visible map.'
                        : 'The original saved content is unavailable because storage access was denied. Export the visible map, allow browser storage, then reload to access the original before replacing it.'}
                    </p>
                  )}
                  <div className="backup-actions">
                    <button className="button secondary" onClick={exportTopology}>
                      Download map
                    </button>
                    <button
                      className="button secondary"
                      disabled={importBusy}
                      onClick={() => importInput.current.click()}
                    >
                      {importBusy ? 'Reading backup…' : 'Restore map'}
                    </button>
                    {autosavePaused && (
                      <button className="button secondary" disabled={importBusy} onClick={saveNow}>
                        Replace saved map…
                      </button>
                    )}
                    {typeof recovery?.raw === 'string' && (
                      <button className="button secondary" onClick={downloadOriginal}>
                        Download original
                      </button>
                    )}
                  </div>
                  <p className="backup-status" role="status">
                    {importBusy ? 'Validating backup…' : backupNotice}
                  </p>
                </div>
              </details>
              <input ref={importInput} type="file" accept=".json,application/json" hidden onChange={importTopology} />
            </section>
          )}
        </header>
        {showAccessLog && <AccessLog onClose={() => setShowAccessLog(false)} />}

        {view === 'discovered' ? (
          <DiscoveredDevices remote={remote} stageDiscovery={stageDiscovery} />
        ) : view !== 'editor' ? (
          <Dashboard
            stageDiscovery={stageDiscovery}
            nodes={nodes}
            edges={edges}
            groups={groups}
            viewer={viewer}
            remote={remote}
            viewOptions={viewer ? { ...dashboardView, source: 'host' } : dashboardView}
            setViewOptions={setDashboardView}
            savedMapRevision={savedMapRevision}
            showInventory={view === 'inventory'}
            onEdit={() => {
              location.hash = 'topology'
            }}
          />
        ) : (
          <section className="page-content">
            <div className="page-heading">
              <div>
                <h1>Edit your map</h1>
                <p>Changes save as a draft until you choose Use this map.</p>
              </div>
              <div className="heading-actions">
                <button
                  className="button secondary"
                  disabled={autosavePaused || importBusy}
                  onClick={() => void hostStorage.current.reviewLoad()}
                >
                  Load saved map
                </button>
                <button className="button primary" onClick={() => setShowModal('add')}>
                  <Plus size={17} /> Add device
                </button>
              </div>
            </div>

            {deviceNotice && (
              <p role="alert" className="notice">
                {deviceNotice}
              </p>
            )}
            <div className="canvas-toolbar">
              <div className="canvas-title">
                <GitBranch size={18} />
                <div>
                  <strong>Draft map</strong>
                  <span>
                    {nodes.length} {nodes.length === 1 ? 'device' : 'devices'} · {mapEdges.length}{' '}
                    {mapEdges.length === 1 ? 'connection' : 'connections'}
                  </span>
                </div>
              </div>
              <div className="canvas-actions">
                <label className="health-filter">
                  Map layout{' '}
                  <select
                    aria-label="Map layout"
                    value={editorLayout}
                    onChange={(event) => setEditorLayout(event.target.value)}
                  >
                    <option value="radial">Circle</option>
                    <option value="tidy">Tidy layout</option>
                  </select>
                </label>
                <div className="search-box">
                  <Search size={15} />
                  <input
                    aria-label="Find a device"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Find a device"
                  />
                </div>
                <div className="heading-actions">
                  <button type="button" className="button secondary" disabled={!nodes.length} onClick={clearDraftMap}>
                    Clear draft map
                  </button>
                  <button
                    className="button primary"
                    disabled={autosavePaused || importBusy}
                    onClick={() => void hostStorage.current.reviewSave()}
                  >
                    <Check size={15} />
                    Use this map
                  </button>
                </div>
              </div>
            </div>

            <div className="canvas-wrap">
              <ReactFlow
                nodes={editorNodes.map((n) => ({
                  ...n,
                  domAttributes: {
                    onKeyDown: (event) => editorDrag.moveByKey(event, n),
                    onKeyUp: (event) => {
                      if (event.key.startsWith('Arrow')) editorDrag.finish()
                    },
                  },
                  hidden: !visibleIds.has(n.id),
                }))}
                edges={mapEdges.map((edge) => {
                  const source = cardsById.get(edge.source),
                    target = cardsById.get(edge.target)
                  return {
                    ...edge,
                    sourceHandle: 'radial-source-right',
                    targetHandle: 'radial-target-left',
                    hidden: !source || !target,
                    data: { source, target, cards, layered: editorLayout === 'tidy' },
                    type: 'mapLink',
                    focusable: !denseEditor,
                    style: { stroke: 'var(--map-link)', strokeWidth: 2 },
                  }
                })}
                onlyRenderVisibleElements={nodes.length >= 120 || mapEdges.length >= 200}
                onNodesChange={changeEditorNodes}
                onNodeDragStop={editorDrag.finish}
                onEdgesChange={changeEditorEdges}
                connectionMode="loose"
                onConnect={onConnect}
                isValidConnection={(connection) =>
                  connection.source !== connection.target &&
                  edges.length < 10000 &&
                  !edges.some((edge) => connectionKey(edge) === connectionKey(connection))
                }
                nodeTypes={nodeTypes}
                edgeTypes={mapEdgeTypes}
                onMoveStart={() => document.dispatchEvent(new Event('mapviewportchange'))}
                onNodeClick={(_, node) => setSelectedNode(node)}
                onEdgeClick={() => setSelectedNode(null)}
                onPaneClick={() => setSelectedNode(null)}
                fitView
                fitViewOptions={{ padding: 0.2 }}
                onBeforeDelete={async ({ nodes: removed, edges: removedEdges }) => {
                  if (!removed.length) return true
                  confirmRemoval(removed, removedEdges)
                  return false
                }}
                deleteKeyCode={selectedNode ? null : ['Backspace', 'Delete']}
                defaultEdgeOptions={{
                  type: 'straight',
                  style: { stroke: 'var(--map-link)', strokeWidth: 2 },
                  labelStyle: { fill: 'var(--muted)', fontSize: 12 },
                }}
                proOptions={{ hideAttribution: true }}
              >
                <Background color="var(--map-grid)" gap={24} size={1} />
                <MapControls />
                {!nodes.length && (
                  <Panel position="top-center">
                    <div className="editor-empty">
                      <GitBranch size={28} />
                      <h2>Build your network</h2>
                      <p>Add a device, then connect it to another.</p>
                      <button className="button primary" onClick={() => setShowModal('add')}>
                        Add first device
                      </button>
                    </div>
                  </Panel>
                )}
              </ReactFlow>
              {selectedNode && (
                <div className="device-inspector">
                  <div className="inspector-head">
                    <div>
                      <h3>{selectedNode.data.label}</h3>
                    </div>
                    <button
                      className="icon-button"
                      aria-label="Close device details"
                      onClick={() => setSelectedNode(null)}
                    >
                      <X size={17} />
                    </button>
                  </div>
                  <div className="inspector-type">
                    <span>{deviceTypes[selectedNode.type]}</span>
                  </div>
                  <div className="detail-row">
                    <span>IP address</span>
                    <strong>{selectedNode.data.ip || 'Not set'}</strong>
                  </div>
                  <div className="detail-row">
                    <span>Description</span>
                    <strong>{selectedNode.data.description || '—'}</strong>
                  </div>
                  <button className="button secondary full" onClick={() => setShowModal('edit')}>
                    Edit device
                  </button>
                  <button
                    className="button danger full"
                    aria-keyshortcuts="Backspace Delete"
                    title="Backspace or Delete"
                    onClick={removeSelected}
                  >
                    <Trash2 size={15} /> Remove device
                  </button>
                </div>
              )}
            </div>

            <details className="editor-tools">
              <summary>Devices & connections</summary>
              <InventoryControls
                nodes={nodes}
                edges={edges}
                selectedId={selectedId}
                onSelect={setSelectedId}
                onEdit={() => setShowModal('edit')}
                onRemove={removeSelected}
                onConnect={onConnect}
                onRemoveLink={removeConnection}
              />
            </details>
            <details className="editor-tools">
              <summary>Uplinks & redundancy</summary>
              <UplinkControls
                nodes={nodes}
                edges={edges}
                groups={groups}
                roots={roots}
                onRoots={setDraftRoots}
                onGroups={setDraftGroups}
                onUplink={(connection, parallel) =>
                  setEdges((current) =>
                    parallel
                      ? [...current, connection]
                      : current.map((edge) => (edge.id === connection.id ? connection : edge)),
                  )
                }
              />
            </details>
          </section>
        )}
        <div hidden={view !== 'editor'} className="editor-network-settings">
          <HostStorage
            ref={hostStorage}
            remote={remote}
            importGeneration={importGeneration}
            nodes={nodes}
            edges={edges}
            groups={groups}
            roots={roots}
            paused={autosavePaused}
            onSaved={(revision) => {
              setSavedMapRevision(revision)
              setDashboardView((view) => ({ ...view, source: 'host' }))
            }}
            onLoad={(topology) => {
              setNodes(topology.nodes)
              setEdges(topology.edges)
              setDraftGroups(topology.groups ?? [])
              setDraftRoots(topology.roots ?? [])
              setSelectedNode(null)
            }}
          />
        </div>
      </main>
      {pendingAction && (
        <RecoveryDialog
          action={pendingAction}
          paused={autosavePaused}
          unavailable={recovery?.raw === null}
          hasOriginal={typeof recovery?.raw === 'string'}
          onDownloadOriginal={downloadOriginal}
          onClose={() => setPendingAction(null)}
          onConfirm={confirmRecovery}
        />
      )}
      {showModal && (
        <DeviceDialog
          device={showModal === 'edit' ? selectedNode : null}
          nodes={nodes}
          onClose={() => setShowModal(false)}
          onSave={saveDevice}
        />
      )}
      {confirm && <ConfirmDialog {...confirm} onClose={() => setConfirm(null)} />}
    </div>
  )
}
