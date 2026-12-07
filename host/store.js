import { isInfrastructure } from '../src/device-types.js'
import { createDynamics } from './dynamics.js'
import { normalizeLinkEvidence, qualityRates, qualityThresholds } from './link-evidence.js'
import { DatabaseSync } from 'node:sqlite'
import { MAX_TOPOLOGY_BYTES, serializeTopology, validateTopology } from '../src/topology.js'
import { INTERFACE_POLICY, validateInterfaces, interfaceRates } from './interfaces.js'
import { randomUUID } from 'node:crypto'
import { normalizeAddress } from '../src/inventory.js'
import { verifyUpgradeBackup } from './upgrade-backup.js'
import { evaluateLinks } from '../src/link-health.js'
const normalizeDiscoveryIp = (value) => {
  try {
    const ip = normalizeAddress(value)
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw Error()
    return ip
  } catch {
    throw invalid('Invalid discovered address.')
  }
}
const normalizeDiscoveryMac = (value) => {
  if (value == null) return null
  if (typeof value !== 'string' || !/^([\da-f]{2}:){5}[\da-f]{2}$/i.test(value))
    throw invalid('Invalid discovered hardware address.')
  return value.toLowerCase()
}
const normalizeDiscoveryName = (value) => {
  if (value == null) return null
  if (
    typeof value !== 'string' ||
    value.length > 253 ||
    !/^[\w.-]+$/.test(value) ||
    value.startsWith('.') ||
    value.endsWith('.')
  )
    throw invalid('Invalid discovered name.')
  return value
}

export const HISTORY_SAMPLE_MS = 60_000
export const HISTORY_MAX_PER_DEVICE = 5_000
export const HISTORY_MAX_ROWS = 1_000_000
const RETENTION_MS = 30 * 86400000
const LATEST_INDEX = 'CREATE INDEX IF NOT EXISTS checks_device_latest ON checks(device_id,checked_at DESC,seq DESC)'

// Leave room for authorization settings keyed by up to 2,000 device IDs.
export const MAX_BODY = MAX_TOPOLOGY_BYTES + 2 * 1024 * 1024
export function invalid(message, status = 400) {
  return Object.assign(new Error(message), { status })
}
export function inventory(value) {
  if (!value || value.source !== 'inventory') throw invalid('Only explicitly selected saved devices are accepted.')
  let topology
  try {
    topology = validateTopology(value.topology)
  } catch (e) {
    throw invalid(e.message)
  }
  for (const item of [...topology.nodes, ...topology.edges])
    if (item.id.length > 100) throw invalid('IDs must be at most 100 characters.')
  for (const node of topology.nodes)
    if (Math.abs(node.position.x) > 1e7 || Math.abs(node.position.y) > 1e7) throw invalid('Position out of range.')
  const monitoring = value.monitoring ?? {}
  if (!monitoring || Array.isArray(monitoring) || typeof monitoring !== 'object')
    throw invalid('Invalid monitoring settings.')
  const ids = new Set(topology.nodes.map((n) => n.id))
  for (const [id, enabled] of Object.entries(monitoring))
    if (!ids.has(id) || typeof enabled !== 'boolean') throw invalid('Monitoring requires an existing ID and a boolean.')
  for (const n of topology.nodes)
    if (monitoring[n.id] === true && !n.data.ip) throw invalid('Monitoring requires a management address.')
  return { topology, monitoring: Object.fromEntries(topology.nodes.map((n) => [n.id, monitoring[n.id] === true])) }
}
const MIGRATIONS = [
  {
    version: 1,
    up(db, now) {
      db.exec(`CREATE TABLE inventory (singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL, updated_at TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE checks (seq INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('up','down')), checked_at INTEGER NOT NULL);
        CREATE INDEX checks_device_time ON checks(device_id, seq);
        CREATE INDEX checks_time ON checks(checked_at);`)
      db.prepare('INSERT INTO inventory VALUES(1,0,?,?)').run(
        new Date(now()).toISOString(),
        JSON.stringify({ topology: { schemaVersion: 1, nodes: [], edges: [] }, monitoring: {} }),
      )
    },
  },
  {
    version: 2,
    up(db) {
      db.exec(`ALTER TABLE checks RENAME TO checks_v1;
        CREATE TABLE checks (seq INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('up','down','unknown')), checked_at INTEGER NOT NULL,
          outcome TEXT NOT NULL CHECK(outcome IN ('reachable','unreachable')), reason TEXT NOT NULL,
          latency_ms REAL CHECK(latency_ms IS NULL OR (latency_ms >= 0 AND latency_ms <= 1500)));
        INSERT INTO checks(seq,device_id,status,checked_at,outcome,reason,latency_ms)
          SELECT seq,device_id,status,checked_at,CASE status WHEN 'up' THEN 'reachable' ELSE 'unreachable' END,'legacy',NULL FROM checks_v1;
        UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE((SELECT seq FROM sqlite_sequence WHERE name='checks_v1'),0)) WHERE name='checks';
        DROP TABLE checks_v1;
        CREATE INDEX checks_device_time ON checks(device_id, seq);
        CREATE INDEX checks_time ON checks(checked_at);`)
    },
  },
  {
    version: 3,
    up(db) {
      db.exec(`CREATE TABLE incidents (id INTEGER PRIMARY KEY AUTOINCREMENT, device_id TEXT NOT NULL,
          opened_at INTEGER NOT NULL, resolved_at INTEGER CHECK(resolved_at IS NULL OR resolved_at >= opened_at));
        CREATE UNIQUE INDEX incidents_active ON incidents(device_id) WHERE resolved_at IS NULL;
        CREATE INDEX incidents_device ON incidents(device_id,id);`)
    },
  },
  {
    version: 4,
    up(db) {
      db.exec(
        'CREATE TABLE snmp_targets(device_id TEXT PRIMARY KEY,authorization TEXT NOT NULL); CREATE TABLE interface_samples(device_id TEXT PRIMARY KEY,checked_at INTEGER NOT NULL,payload TEXT NOT NULL);',
      )
    },
  },
  {
    version: 5,
    up(db) {
      db.exec(
        "CREATE TABLE discovered_devices(id TEXT PRIMARY KEY,ip TEXT NOT NULL,mac TEXT,hostname TEXT,source TEXT NOT NULL,first_seen INTEGER NOT NULL,last_seen INTEGER NOT NULL,status TEXT NOT NULL CHECK(status IN ('new','changed','ignored','added','gone')),saved_device_id TEXT,misses INTEGER NOT NULL DEFAULT 0);",
      )
    },
  },
  {
    version: 6,
    up(db) {
      db.exec(LATEST_INDEX)
      db.exec(`CREATE TABLE latest_check (device_id TEXT PRIMARY KEY NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('up','down','unknown')), checked_at INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('reachable','unreachable')), reason TEXT NOT NULL,
        latency_ms REAL CHECK(latency_ms IS NULL OR (outcome='reachable' AND latency_ms >= 0 AND latency_ms <= 1500)));
        INSERT INTO latest_check
          SELECT device_id,status,checked_at,outcome,reason,latency_ms FROM checks
          WHERE seq IN (SELECT (SELECT seq FROM checks WHERE device_id=devices.device_id ORDER BY checked_at DESC,seq DESC LIMIT 1)
                       FROM (SELECT DISTINCT device_id FROM checks) AS devices);`)
    },
  },
  {
    version: 7,
    up(db, now) {
      db.exec(`CREATE TABLE auth_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        viewer_mode TEXT NOT NULL CHECK(viewer_mode IN ('open','password','disabled')), viewer_hash TEXT, admin_hash TEXT, updated_at TEXT);
        CREATE TABLE sessions (id_hash TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL CHECK(role IN ('viewer','admin')),
        csrf_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip TEXT NOT NULL);`)
      db.prepare("INSERT INTO auth_config VALUES(1,'password',NULL,NULL,?)").run(new Date(now()).toISOString())
    },
  },
  {
    version: 8,
    up(db) {
      db.exec(`CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
        source TEXT NOT NULL, ip TEXT, role TEXT, action TEXT NOT NULL, detail TEXT);
        CREATE INDEX audit_log_at ON audit_log(at);
        CREATE TRIGGER audit_log_cap AFTER INSERT ON audit_log BEGIN
          DELETE FROM audit_log WHERE id <= (SELECT id FROM audit_log ORDER BY id DESC LIMIT 1 OFFSET 5000);
        END;`)
    },
  },
  {
    version: 9,
    up(db) {
      db.exec(`ALTER TABLE auth_config ADD COLUMN operator_hash TEXT;
        ALTER TABLE sessions RENAME TO sessions_v8;
        CREATE TABLE sessions (id_hash TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL CHECK(role IN ('viewer','operator','admin')),
          csrf_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip TEXT NOT NULL);
        INSERT INTO sessions SELECT * FROM sessions_v8;
        DROP TABLE sessions_v8;`)
    },
  },
  {
    version: 10,
    up(db) {
      db.exec(`ALTER TABLE auth_config DROP COLUMN operator_hash;
        ALTER TABLE sessions RENAME TO sessions_v9;
        CREATE TABLE sessions (id_hash TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL CHECK(role IN ('viewer','admin')),
          csrf_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip TEXT NOT NULL);
        INSERT INTO sessions SELECT * FROM sessions_v9 WHERE role IN ('viewer','admin');
        DROP TABLE sessions_v9;`)
    },
  },
  {
    version: 11,
    up(db) {
      const row = db.prepare('SELECT payload FROM inventory WHERE singleton=1').get()
      const state = JSON.parse(row.payload)
      state.topology = { ...state.topology, schemaVersion: 2 }
      validateTopology(state.topology)
      db.prepare('UPDATE inventory SET payload=? WHERE singleton=1').run(JSON.stringify(state))
    },
  },
  {
    version: 12,
    up(db) {
      db.exec(
        "CREATE TABLE topology_runs (id TEXT PRIMARY KEY, seed_id TEXT NOT NULL, started_at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','complete','partial')), payload TEXT NOT NULL); CREATE TABLE topology_hints (id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, payload TEXT NOT NULL)",
      )
    },
  },
  {
    version: 13,
    up(db) {
      db.exec(
        'CREATE TABLE interface_link_evidence (device_id TEXT PRIMARY KEY REFERENCES snmp_targets(device_id) ON DELETE CASCADE, checked_at INTEGER NOT NULL, payload TEXT NOT NULL)',
      )
    },
  },
  {
    version: 14,
    up(db) {
      db.exec(
        "CREATE TABLE dynamics_state(key TEXT PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE topology_changes(id INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,payload TEXT NOT NULL); CREATE TABLE redundancy_incidents(id INTEGER PRIMARY KEY AUTOINCREMENT,device_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('isolated','degraded')),affected INTEGER NOT NULL,opened_at INTEGER NOT NULL,resolved_at INTEGER); CREATE UNIQUE INDEX redundancy_incidents_active ON redundancy_incidents(device_id) WHERE resolved_at IS NULL",
      )
    },
  },
]

export function openStore(
  path,
  {
    now = () => Date.now(),
    migrate,
    migrateV2,
    migrateV3,
    migrateV4,
    migrateV5,
    migrateV6,
    migrateV7,
    migrateV8,
    migrateV9,
    migrateV10,
    migrateV11,
    migrateV12,
    migrateV13,
    migrateV14,
    linkQuality = qualityThresholds(),
  } = {},
) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;')
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (version > MIGRATIONS.at(-1).version) {
    db.close()
    throw new Error('Database schema is newer than this host. Use a compatible host; do not delete the database.')
  }
  const hooks = [
    migrate,
    migrateV2,
    migrateV3,
    migrateV4,
    migrateV5,
    migrateV6,
    migrateV7,
    migrateV8,
    migrateV9,
    migrateV10,
    migrateV11,
    migrateV12,
    migrateV13,
    migrateV14,
  ]
  try {
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue
      db.exec('BEGIN IMMEDIATE')
      if (version > 0 && migration.version === version + 1) verifyUpgradeBackup(db, path, Math.max(11, version + 1))
      migration.up(db, now)
      hooks[migration.version - 1]?.(db)
      db.exec('PRAGMA user_version=' + migration.version + '; COMMIT')
    }
    // Older databases can lack this index even if their schema version is current.
    db.exec('BEGIN IMMEDIATE; ' + LATEST_INDEX + '; COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    db.close()
    throw error
  }
  const incidentRow = (r) => ({
    id: r.id,
    deviceId: r.device_id,
    openedAt: new Date(r.opened_at).toISOString(),
    resolvedAt: r.resolved_at === null ? null : new Date(r.resolved_at).toISOString(),
  })
  let observationVersion = 0
  let dynamicsVersion = 0
  const interfaceHistory = new Map()
  let cachedInventory
  const transaction = (fn, readOnly = false) => {
    db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (e) {
      db.exec('ROLLBACK')
      cachedInventory = undefined
      throw e
    }
  }
  const readRevision = db.prepare('SELECT revision FROM inventory')
  const readInventory = db.prepare('SELECT * FROM inventory')
  const dynamics = createDynamics(db, now, transaction, () => {
    dynamicsVersion++
  })
  const revision = () => readRevision.get().revision
  const databaseVersion = db.prepare('PRAGMA data_version')
  const readState = () => {
    if (cachedInventory && revision() === cachedInventory.revision) return cachedInventory
    const row = readInventory.get()
    cachedInventory = { ...JSON.parse(row.payload), revision: row.revision, updatedAt: row.updated_at }
    return cachedInventory
  }
  const latestCheck = db.prepare('SELECT * FROM latest_check WHERE device_id=?')
  const latestSample = db.prepare(
    'SELECT checked_at FROM checks WHERE device_id=? ORDER BY checked_at DESC,seq DESC LIMIT 1',
  )
  const insertSample = db.prepare(
    'INSERT INTO checks(device_id,status,checked_at,outcome,reason,latency_ms) VALUES(?,?,?,?,?,?)',
  )
  const updateLatest = db.prepare(`INSERT INTO latest_check VALUES(?,?,?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET
    status=excluded.status, checked_at=excluded.checked_at, outcome=excluded.outcome, reason=excluded.reason, latency_ms=excluded.latency_ms`)
  const trimDevice = db.prepare(`DELETE FROM checks WHERE seq IN (SELECT seq FROM checks WHERE device_id=?
    ORDER BY checked_at DESC,seq DESC LIMIT -1 OFFSET ?)`)
  const countHistory = db.prepare('SELECT COUNT(*) AS count FROM checks')
  const trimNetwork = () => {
    const excess = countHistory.get().count - HISTORY_MAX_ROWS
    if (excess > 0)
      db.prepare('DELETE FROM checks WHERE seq IN (SELECT seq FROM checks ORDER BY checked_at,seq LIMIT ?)').run(excess)
  }
  const trimIncidentCount = () =>
    db.exec(
      'DELETE FROM incidents WHERE id IN (SELECT id FROM incidents WHERE resolved_at IS NOT NULL ORDER BY id DESC LIMIT -1 OFFSET 10000)',
    )
  const cleanupDiscovery = () => {
    db.prepare('DELETE FROM discovered_devices WHERE last_seen < ?').run(now() - RETENTION_MS)
    db.exec(
      'DELETE FROM discovered_devices WHERE rowid IN (SELECT rowid FROM discovered_devices ORDER BY last_seen DESC LIMIT -1 OFFSET 10000)',
    )
  }
  const prune = () => {
    const cutoff = now() - RETENTION_MS
    db.prepare('DELETE FROM incidents WHERE resolved_at < ?').run(cutoff)
    trimIncidentCount()
    db.prepare('DELETE FROM checks WHERE checked_at < ?').run(cutoff)
    for (const node of readState().topology.nodes) trimDevice.run(node.id, HISTORY_MAX_PER_DEVICE)
    trimNetwork()
    cleanupDiscovery()
  }
  const cleanup = () => transaction(prune)
  const write = (input, revision, hook) => {
    const clean = inventory(input)
    try {
      serializeTopology(clean.topology)
    } catch (error) {
      throw invalid(error.message, 413)
    }
    if (!Number.isSafeInteger(revision) || revision < 0) throw invalid('A nonnegative baseRevision is required.')
    return transaction(() => {
      const previous = readState()
      if (previous.revision !== revision)
        throw invalid('Inventory changed. Preview the current host inventory before saving again.', 409)
      db.prepare('UPDATE inventory SET revision=revision+1,updated_at=?,payload=? WHERE singleton=1').run(
        new Date(now()).toISOString(),
        JSON.stringify(clean),
      )
      const markDiscovered = db.prepare(
        "UPDATE discovered_devices SET status='added',saved_device_id=? WHERE ip=? AND status IN ('new','changed')",
      )
      for (const node of clean.topology.nodes) if (node.data.ip) markDiscovered.run(node.id, node.data.ip)
      // Identity/address changes invalidate observations rather than reassigning old evidence.
      const evidenceIdentity = (node) =>
        JSON.stringify([isInfrastructure(node.type) ? node.type : 'endpoint', node.data.ip])
      const allowed = new Map(clean.topology.nodes.map((n) => [n.id, evidenceIdentity(n)]))
      for (const n of previous.topology.nodes)
        if (allowed.get(n.id) !== evidenceIdentity(n)) {
          db.prepare('DELETE FROM checks WHERE device_id=?').run(n.id)
          db.prepare('DELETE FROM latest_check WHERE device_id=?').run(n.id)
          db.prepare('DELETE FROM incidents WHERE device_id=?').run(n.id)
          db.prepare('DELETE FROM snmp_targets WHERE device_id=?').run(n.id)
          db.prepare('DELETE FROM interface_samples WHERE device_id=?').run(n.id)
          interfaceHistory.delete(n.id)
        }
      cachedInventory = undefined
      hook?.(db)
      prune()
      return structuredClone(readState())
    })
  }
  try {
    cleanup()
  } catch (error) {
    db.close()
    throw error
  }
  const cleanupTimer = setInterval(() => {
    try {
      cleanup()
    } catch (error) {
      console.warn('NetWatch history cleanup failed:', error.message)
    }
  }, 10 * 60_000).unref()
  return {
    read: () => structuredClone(readState()),
    revision,
    latestReachabilityStatus: (id) => latestCheck.get(id)?.status,
    recordTopologyHints(edges) {
      const timestamp = now()
      const upsert = db.prepare(
        'INSERT INTO topology_hints VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload',
      )
      transaction(() => {
        for (const edge of edges) upsert.run(edge.id, timestamp, JSON.stringify(edge))
        db.exec(
          'DELETE FROM topology_hints WHERE rowid NOT IN (SELECT rowid FROM topology_hints ORDER BY checked_at DESC, rowid DESC LIMIT 512)',
        )
      })
    },
    topologyHints() {
      return db
        .prepare('SELECT payload FROM topology_hints WHERE checked_at>=? ORDER BY checked_at DESC, id')
        .all(now() - 86400000)
        .map((row) => JSON.parse(row.payload))
    },
    dynamics,
    snapshotNow: now,
    snapshotVersion: (includeDynamics = false) => [
      revision(),
      observationVersion,
      databaseVersion.get().data_version,
      ...(includeDynamics ? [dynamicsVersion] : []),
    ],
    cleanup,
    discoveryCounts: () =>
      db
        .prepare(
          "SELECT COUNT(*) total,SUM(status='new') new,SUM(status='changed') changed,SUM(status='gone') gone,SUM(status='ignored') ignored,SUM(status='added') added FROM discovered_devices",
        )
        .get(),
    discoveredDevice(id) {
      return db
        .prepare(
          'SELECT ip, mac, hostname, source, status, misses, saved_device_id AS savedDeviceId FROM discovered_devices WHERE id=?',
        )
        .get(id)
    },
    observedGatewayAddresses() {
      return db.prepare("SELECT ip,mac FROM discovered_devices WHERE source='gateway' AND mac IS NOT NULL").all()
    },
    recentDiscoveryAddresses(since) {
      return db
        .prepare(
          "SELECT ip,mac FROM discovered_devices WHERE status='added' AND misses=0 AND mac IS NOT NULL AND last_seen>=?",
        )
        .all(since)
    },
    pendingDiscovery() {
      return db
        .prepare(
          "SELECT id,ip,mac,hostname,source FROM discovered_devices WHERE misses=0 AND status IN ('new','changed') ORDER BY rowid",
        )
        .all()
    },
    discovered({ after = 0, limit = 100, includeMisses = false } = {}) {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
        throw invalid('Invalid discovery pagination.')
      const rows = db
        .prepare('SELECT rowid AS cursor,* FROM discovered_devices WHERE rowid>? ORDER BY rowid LIMIT ?')
        .all(after, limit + 1)
      return {
        devices: rows.slice(0, limit).map((r) => ({
          id: r.id,
          ip: r.ip,
          mac: r.mac,
          hostname: r.hostname,
          source: r.source,
          firstSeen: new Date(r.first_seen).toISOString(),
          lastSeen: new Date(r.last_seen).toISOString(),
          status: r.status,
          savedDeviceId: r.saved_device_id,
          ...(includeMisses && { misses: r.misses }),
        })),
        nextAfter: rows.length > limit ? rows[limit - 1].cursor : null,
      }
    },
    recordDiscovery(rows) {
      return transaction(() => {
        const seen = new Set()
        for (const item of rows) {
          const ip = normalizeDiscoveryIp(item.ip),
            mac = normalizeDiscoveryMac(item.mac),
            hostname = normalizeDiscoveryName(item.hostname)
          if (seen.has(ip)) continue
          seen.add(ip)
          const old = db.prepare('SELECT * FROM discovered_devices WHERE ip=?').get(ip),
            other =
              mac &&
              db
                .prepare("SELECT * FROM discovered_devices WHERE mac=? AND ip<>? AND status NOT IN ('gone','ignored')")
                .get(mac, ip),
            changed = (!!old && old.mac && mac && old.mac !== mac) || !!other
          const status =
            old?.status === 'added' ? 'added' : changed ? 'changed' : old?.status === 'changed' ? 'changed' : 'new'
          db.prepare(
            `INSERT INTO discovered_devices(id,ip,mac,hostname,source,first_seen,last_seen,status,saved_device_id,misses) VALUES(?,?,?,?,?,?,?,?,?,0) ON CONFLICT(id) DO UPDATE SET mac=excluded.mac,hostname=excluded.hostname,source=excluded.source,last_seen=excluded.last_seen,status=excluded.status,misses=0`,
          ).run(
            old?.id || randomUUID(),
            ip,
            item.source === 'gateway' && old?.source === 'gateway' ? (mac ?? old.mac) : mac,
            hostname,
            item.source || 'neighbor',
            now(),
            now(),
            status,
            old?.saved_device_id || null,
          )
        }
        db.prepare(
          "UPDATE discovered_devices SET misses=misses+1,status=CASE WHEN misses+1>=3 AND status NOT IN ('ignored','added') THEN 'gone' ELSE status END WHERE status NOT IN ('ignored','added') AND ip NOT IN (" +
            (seen.size ? [...seen].map(() => '?').join(',') : 'SELECT ip FROM discovered_devices WHERE 0') +
            ')',
        ).run(...seen)
        cleanupDiscovery()
      })
    },
    discoveryAction(id, action, savedDeviceId = null) {
      const row = db.prepare('SELECT * FROM discovered_devices WHERE id=?').get(id)
      if (!row) throw invalid('Discovered device not found.', 404)
      if (action !== 'added') throw invalid('Invalid discovery action.')
      if (row.status === 'added') throw invalid('Device is already on the map.', 409)
      db.prepare('UPDATE discovered_devices SET status=?,saved_device_id=COALESCE(?,saved_device_id) WHERE id=?').run(
        'added',
        savedDeviceId,
        id,
      )
    },
    removeDiscovery(id) {
      const result = db.prepare('DELETE FROM discovered_devices WHERE id=?').run(id)
      if (!result.changes) throw invalid('Discovered device not found.', 404)
    },
    clearDiscovery() {
      return db.prepare('DELETE FROM discovered_devices').run().changes
    },
    write(input, revision, hook) {
      return write(input, revision, hook)
    },
    interfaceTargets() {
      const state = readState(),
        targets = new Map(
          db
            .prepare('SELECT * FROM snmp_targets')
            .all()
            .map((r) => [r.device_id, r.authorization]),
        )
      return state.topology.nodes
        .filter((n) => n.data.ip && isInfrastructure(n.type) && targets.has(n.id))
        .map((n) => ({ deviceId: n.id, address: n.data.ip, type: n.type, authorization: targets.get(n.id) }))
    },
    authorizeInterfaces(id, authorization, revision) {
      transaction(() => {
        const state = readState()
        if (state.revision !== revision) throw invalid('Inventory changed.', 409)
        if (!state.topology.nodes.some((n) => n.id === id && n.data.ip))
          throw invalid('Saved device with an address required.')
        if (authorization !== null && !state.topology.nodes.some((n) => n.id === id && isInfrastructure(n.type)))
          throw invalid('Only saved routers and switches support interface monitoring.')
        if (authorization !== null && (typeof authorization !== 'string' || !/^[a-f0-9-]{36}$/.test(authorization)))
          throw invalid('Invalid authorization.')
        db.prepare('DELETE FROM snmp_targets WHERE device_id=?').run(id)
        db.prepare('DELETE FROM interface_samples WHERE device_id=?').run(id)
        if (authorization !== null) db.prepare('INSERT INTO snmp_targets VALUES(?,?)').run(id, authorization)
      })
      interfaceHistory.delete(id)
      observationVersion++
    },
    appendInterfaces(id, value, { revision, authorization } = {}) {
      const clean = validateInterfaces(value),
        time = Date.parse(clean.checkedAt)
      if (time > now() || time < now() - 180000) throw invalid('Invalid interface time.')
      const telemetry = normalizeLinkEvidence(value.linkEvidence, clean.interfaces)
      const previous = transaction(() => {
        if (
          readState().revision !== revision ||
          db.prepare('SELECT authorization FROM snmp_targets WHERE device_id=?').get(id)?.authorization !==
            authorization
        )
          throw invalid('Interface authorization changed.', 409)
        const row = db.prepare('SELECT payload,checked_at FROM interface_samples WHERE device_id=?').get(id)
        if (row && time <= row.checked_at) throw invalid('Interface sample is not newer.')
        const prior = row && JSON.parse(row.payload)
        const payload = { ...clean, interfaces: interfaceRates(prior, clean) }
        const older = db.prepare('SELECT checked_at,payload FROM interface_link_evidence WHERE device_id=?').get(id)
        const previousTelemetry = older && row && older.checked_at === row.checked_at ? JSON.parse(older.payload) : null
        const compatible =
          previousTelemetry?.thresholds.errors === linkQuality.errors &&
          previousTelemetry?.thresholds.discards === linkQuality.discards
        if (telemetry.length) {
          const rows = qualityRates(
            compatible ? previousTelemetry.rows : [],
            telemetry,
            prior?.interfaces ?? [],
            clean.interfaces,
            time - (row?.checked_at ?? time),
            !!prior && clean.uptime > prior.uptime,
            linkQuality,
          )
          db.prepare(
            'INSERT INTO interface_link_evidence VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload',
          ).run(id, time, JSON.stringify({ thresholds: linkQuality, rows }))
        } else db.prepare('DELETE FROM interface_link_evidence WHERE device_id=?').run(id)
        const total = db
          .prepare(
            "SELECT COALESCE(SUM(json_array_length(payload,'$.interfaces')),0) n FROM interface_samples WHERE device_id!=?",
          )
          .get(id).n
        if (total + payload.interfaces.length > 20000) throw invalid('Interface storage limit reached.')
        db.prepare(
          'INSERT INTO interface_samples VALUES(?,?,?) ON CONFLICT(device_id) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload',
        ).run(id, time, JSON.stringify(payload))
        return prior
      })
      if (previous && previous.uptime <= clean.uptime) {
        const ports = new Map(
          previous.interfaces.map(({ index, admin, oper, speedBps }) => [
            index,
            { checkedAt: previous.checkedAt, admin, oper, speed: speedBps },
          ]),
        )
        interfaceHistory.set(id, [ports, ...(interfaceHistory.get(id) ?? []).slice(0, 1)])
      } else {
        interfaceHistory.delete(id)
      }
      observationVersion++
    },
    currentInterfaces(id, staleAfterMs = INTERFACE_POLICY.staleAfterMs) {
      const row = db
        .prepare(
          'SELECT s.payload,s.checked_at FROM interface_samples s JOIN snmp_targets t ON s.device_id=t.device_id WHERE s.device_id=?',
        )
        .get(id)
      const age = row ? now() - row.checked_at : Infinity
      return age >= 0 && age <= staleAfterMs ? JSON.parse(row.payload).interfaces : []
    },
    interfaces(id, { after = 0, limit = 50 } = {}) {
      return transaction(() => {
        const state = readState()
        if (!state.topology.nodes.some((n) => n.id === id)) throw invalid('Device not found.', 404)
        if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
          throw invalid('Invalid interface pagination.')
        const row = db.prepare('SELECT payload FROM interface_samples WHERE device_id=?').get(id),
          value = row ? JSON.parse(row.payload) : null
        const rows = value?.interfaces.filter((r) => r.index > after) || [],
          interfaces = rows.slice(0, limit)
        return {
          revision: state.revision,
          configured: !!db.prepare('SELECT device_id FROM snmp_targets WHERE device_id=?').get(id),
          checkedAt: value?.checkedAt ?? null,
          uptime: value?.uptime ?? null,
          total: value?.interfaces.length ?? 0,
          interfaces,
          nextAfter: rows.length > limit ? interfaces.at(-1).index : null,
        }
      })
    },
    append(observations, { revision } = {}) {
      if (!Array.isArray(observations) || observations.length > 2000)
        throw invalid('At most 2000 observations per batch.')
      let latestChanged = false
      transaction(() => {
        const state = readState()
        if (revision !== undefined && revision !== state.revision) throw invalid('Inventory changed during probe.', 409)
        const sampledDevices = new Set()
        let resolvedIncident = false
        for (const o of observations) {
          const time = typeof o?.checkedAt === 'string' ? Date.parse(o.checkedAt) : NaN
          if (
            state.monitoring[o?.deviceId] !== true ||
            !['up', 'down', 'unknown'].includes(o.status) ||
            !Number.isFinite(time) ||
            new Date(time).toISOString() !== o.checkedAt ||
            time > now() ||
            time < now() - RETENTION_MS
          )
            throw invalid('Invalid or unauthorized observation.')
          const outcome = o.outcome ?? (o.status === 'up' ? 'reachable' : o.status === 'down' ? 'unreachable' : null)
          const latency = o.latencyMs ?? null
          const reason = o.reason ?? 'legacy'
          if (
            !['reachable', 'unreachable'].includes(outcome) ||
            (latency !== null &&
              (!Number.isFinite(latency) || latency < 0 || latency > 1500 || outcome !== 'reachable')) ||
            typeof reason !== 'string' ||
            !reason ||
            reason.length > 80
          )
            throw invalid('Invalid reachability result or latency.')
          const latest = latestCheck.get(o.deviceId)
          const fields = [o.deviceId, o.status, time, outcome, reason, latency]
          let incidentChanged = false
          // Older results can contribute history but cannot replace current evidence or change outages.
          if (!latest || time >= latest.checked_at) {
            updateLatest.run(...fields)
            latestChanged = true
            if (o.status === 'down' && outcome === 'unreachable')
              incidentChanged =
                db
                  .prepare(
                    'INSERT INTO incidents(device_id,opened_at) SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM incidents WHERE device_id=? AND resolved_at IS NULL)',
                  )
                  .run(o.deviceId, time, o.deviceId).changes > 0
            if (o.status === 'up' && outcome === 'reachable') {
              incidentChanged =
                db
                  .prepare(
                    'UPDATE incidents SET resolved_at=? WHERE device_id=? AND resolved_at IS NULL AND opened_at<=?',
                  )
                  .run(time, o.deviceId, time).changes > 0
              resolvedIncident ||= incidentChanged
            }
          }
          const changed =
            !latest || o.status !== latest.status || outcome !== latest.outcome || reason !== latest.reason
          const lastStored = changed || incidentChanged ? undefined : latestSample.get(o.deviceId)
          if (changed || incidentChanged || !lastStored || time - lastStored.checked_at >= HISTORY_SAMPLE_MS) {
            insertSample.run(...fields)
            sampledDevices.add(o.deviceId)
          }
        }
        for (const id of sampledDevices) trimDevice.run(id, HISTORY_MAX_PER_DEVICE)
        if (sampledDevices.size) trimNetwork()
        if (resolvedIncident) trimIncidentCount()
      })
      if (latestChanged) observationVersion++
    },
    incidents(id, { before, limit = 25 } = {}) {
      return transaction(() => {
        const state = readState()
        if (!state.topology.nodes.some((n) => n.id === id)) throw invalid('Device not found.', 404)
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 200 ||
          (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
        )
          throw invalid('Invalid incident pagination.')
        const rows = db
          .prepare('SELECT * FROM incidents WHERE device_id=? AND id<? ORDER BY id DESC LIMIT ?')
          .all(id, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
        const incidents = rows.slice(0, limit).map(incidentRow)
        return { revision: state.revision, incidents, nextBefore: rows.length > limit ? incidents.at(-1).id : null }
      }, true)
    },
    history(id, { before, limit = 50 } = {}) {
      return transaction(() => {
        const state = readState()
        if (!state.topology.nodes.some((n) => n.id === id)) throw invalid('Device not found.', 404)
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > 200 ||
          (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
        )
          throw invalid('Invalid history pagination.')
        const rows = db
          .prepare('SELECT * FROM checks WHERE device_id=? AND seq < ? ORDER BY seq DESC LIMIT ?')
          .all(id, before ?? Number.MAX_SAFE_INTEGER, limit + 1)
        const checks = rows.slice(0, limit).map((r) => ({
          id: r.seq,
          deviceId: r.device_id,
          status: r.status,
          checkedAt: new Date(r.checked_at).toISOString(),
          outcome: r.outcome,
          reason: r.reason,
          latencyMs: r.latency_ms,
        }))
        return { revision: state.revision, checks, nextBefore: rows.length > limit ? checks.at(-1).id : null }
      }, true)
    },
    snapshot({ uplinkPorts = false, portFreshness, linkHealth = false, includeDynamics = false } = {}) {
      return transaction(() => {
        const state = readState()
        const latest = new Map(
          db
            .prepare('SELECT * FROM latest_check')
            .all()
            .map((row) => [row.device_id, row]),
        )
        const observations = state.topology.nodes.map((node) => latest.get(node.id)).filter(Boolean)
        const ports = []
        const linkReadings = []
        if (
          uplinkPorts &&
          state.topology.edges.some((edge) => edge.uplink?.source.index || edge.uplink?.target.index)
        ) {
          const samples = new Map(
            db
              .prepare(
                'SELECT s.device_id, s.payload, e.payload AS telemetry FROM interface_samples s JOIN snmp_targets t ON t.device_id=s.device_id LEFT JOIN interface_link_evidence e ON e.device_id=s.device_id AND e.checked_at=s.checked_at',
              )
              .all()
              .map(({ device_id: id, payload, telemetry }) => {
                const { checkedAt, interfaces } = JSON.parse(payload)
                const detail = new Map((telemetry ? JSON.parse(telemetry).rows : []).map((row) => [row.index, row]))
                return [id, { checkedAt, ports: new Map(interfaces.map((row) => [row.index, row])), detail }]
              }),
          )
          for (const edge of state.topology.edges) {
            const evidence = { id: edge.id }
            const readings = { id: edge.id }
            for (const side of ['source', 'target']) {
              const sample = samples.get(edge[side])
              const row = sample?.ports.get(edge.uplink?.[side].index)
              if (row) {
                evidence[side] = { checkedAt: sample.checkedAt, admin: row.admin, oper: row.oper }
                const previous = (interfaceHistory.get(edge[side]) ?? []).map((ports) => ports.get(row.index))
                const extra = sample.detail.get(row.index)
                readings[side] = [
                  {
                    ...evidence[side],
                    speed: row.speedBps,
                    stp: extra?.stp,
                    aggregateId: extra?.aggregateId,
                    errorsPerSec: extra?.errorsPerSec,
                    discardsPerSec: extra?.discardsPerSec,
                    degraded: extra?.errorStreak === 3 || extra?.discardStreak === 3,
                  },
                ]
                for (const prior of previous) {
                  if (!prior) break
                  readings[side].push(prior)
                }
              }
            }
            if (evidence.source || evidence.target) {
              ports.push(evidence)
              linkReadings.push(readings)
            }
          }
        }
        const generatedAt = now()
        let linkHealthExpiresAt = Infinity
        if (linkHealth) {
          for (const reading of linkReadings) {
            for (const port of [...(reading.source ?? []), ...(reading.target ?? [])]) {
              const expiresAt = Date.parse(port.checkedAt) + portFreshness + 1
              if (expiresAt > generatedAt) linkHealthExpiresAt = Math.min(linkHealthExpiresAt, expiresAt)
            }
          }
        }
        return {
          inventory: structuredClone(state),
          ...(includeDynamics && { dynamics: dynamics.read() }),
          ...(linkHealth &&
            state.topology.edges.length && {
              linkHealth: evaluateLinks(state.topology, linkReadings, generatedAt, portFreshness ?? 0),
            }),
          ...(ports.length && { uplinkPorts: ports }),
          activeIncidents: db
            .prepare('SELECT * FROM incidents WHERE resolved_at IS NULL ORDER BY id DESC')
            .all()
            .map(incidentRow),
          ...(linkHealth && { linkHealthExpiresAt }),
          generatedAt: new Date(generatedAt).toISOString(),
          collector: { state: 'not-implemented', lastSeenAt: null },
          freshness: { staleAfterMs: 90000 },
          observations: observations.map((r) => ({
            deviceId: r.device_id,
            status: r.status,
            checkedAt: new Date(r.checked_at).toISOString(),
            outcome: r.outcome,
            reason: r.reason,
            latencyMs: r.latency_ms,
          })),
        }
      }, true)
    },
    close() {
      clearInterval(cleanupTimer)
      db.close()
    },
    db,
  }
}
