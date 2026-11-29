export const ROS_DISTROS = ['humble', 'jazzy'] as const
export const ROS_DISCOVERY = ['system', 'localhost', 'subnet'] as const
export const ROS_ROLES = ['arm', 'gripper'] as const
export const ARM_DRIVERS = ['disabled', 'nova2', 'custom'] as const
export const GRIPPER_DRIVERS = ['disabled', 'ag95', 'custom'] as const
export type RosDistro = typeof ROS_DISTROS[number]
export type RosDiscovery = typeof ROS_DISCOVERY[number]
export type RosRole = typeof ROS_ROLES[number]
export type ArmDriver = typeof ARM_DRIVERS[number]
export type GripperDriver = typeof GRIPPER_DRIVERS[number]

export interface RosLaunch {
  package: string
  entry: string
  arguments: Record<string, string>
}
export interface RosLaunchDraft {
  package: string
  entry: string
  arguments: { name: string; value: string }[]
}
export interface RosGripperControl {
  enabled: boolean; topic: string; device_key: string
  min_position: number; max_position: number; min_force: number; max_force: number
}
export const defaultGripperControl = (): RosGripperControl => ({ enabled: false, topic: '/gripper_cmd', device_key: 'gripper0',
  min_position: 300, max_position: 1000, min_force: 20, max_force: 100 })
export interface RosConfig {
  distro: RosDistro
  workspace: string
  domain_id: number
  discovery: RosDiscovery
  rmw: string
  arm_driver: ArmDriver
  gripper_driver: GripperDriver
  arm_id: string | null
  gripper_id: string | null
  arm_launch: RosLaunch | null
  gripper_launch: RosLaunch | null
  robot_ip: string
  gripper_port: string
  arm_topic: string
  gripper_topic: string
  gripper_service: string
  gripper_control?: RosGripperControl
}

export type RosDraft = Omit<RosConfig, 'distro' | 'domain_id' | 'arm_launch' | 'gripper_launch'> & {
  distro: RosDistro | ''
  domain_id: string
  arm_launch: RosLaunchDraft | null
  gripper_launch: RosLaunchDraft | null
}

const ROS_PHASES = ['disabled', 'disconnected', 'checking', 'connecting', 'connected', 'starting', 'disconnecting', 'error'] as const
const DEVICE_STATES = ['unavailable', 'waiting', 'receiving', 'stale'] as const
const OWNERSHIP = ['none', 'external', 'app'] as const
export type RosPhase = typeof ROS_PHASES[number]
export interface RosDeviceStatus {
  state: typeof DEVICE_STATES[number]
  ownership: typeof OWNERSHIP[number]
  detail: string
  endpoint_unknown?: boolean
}
export interface RosConnectionState {
  phase: RosPhase
  detail: string
  arm: RosDeviceStatus
  gripper: RosDeviceStatus
}
export interface RosDiscoveryResult {
  arm_topics: string[]
  gripper_joint_topics: string[]
  gripper_topics: string[]
  gripper_services: string[]
  launch_files: { package: string; entry: string }[]
}
export interface RosStatus extends RosConnectionState {
  config: RosConfig | null
  config_revision: string | null
  discovery?: RosDiscoveryResult | null
}
export function missingRosStateSources(status: RosStatus | null): RosRole[] {
  if (status?.phase !== 'connected' || !status.config) return []
  const { config } = status
  return ROS_ROLES.filter((role) => config[`${role}_driver`] !== 'disabled' &&
    status[role].state === 'unavailable' && status[role].ownership === 'none' && !status[role].endpoint_unknown)
}
export interface RosOptions {
  distros: { id: RosDistro; available: boolean }[]
  ports: { path: string; info: string }[]
}
export type RosAction = 'options' | 'status' | 'save' | 'check' | 'connect' | 'start' | 'disconnect'

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const member = <T extends string>(v: unknown, values: readonly T[]): v is T => values.some((value) => value === v)
const text = (v: unknown): v is string => typeof v === 'string'
const nullableText = (v: unknown): v is string | null => v === null || text(v)
const validDomain = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 232
const rosName = /^(\/[A-Za-z_][A-Za-z0-9_]*)+$/
const idPattern = /^[A-Za-z0-9_-]{1,64}$/

function readLaunch(v: unknown): RosLaunch | null {
  if (!object(v) || !text(v.package) || !text(v.entry) || !object(v.arguments) || !Object.values(v.arguments).every(text)) return null
  return { package: v.package, entry: v.entry, arguments: v.arguments as Record<string, string> }
}

function readGripperControl(v: unknown, driver: GripperDriver): RosGripperControl | null {
  if (v == null) return { ...defaultGripperControl(), enabled: driver === 'ag95' }
  if (!object(v)) return null
  const control = { ...defaultGripperControl(), ...v }
  if (typeof control.enabled !== 'boolean' || control.enabled && driver !== 'ag95' ||
      !text(control.topic) || control.topic.length > 256 || !rosName.test(control.topic) ||
      !text(control.device_key) || !idPattern.test(control.device_key)) return null
  for (const key of ['min_position', 'max_position', 'min_force', 'max_force'] as const) {
    const value = control[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < (key.includes('force') ? 20 : 0) || value > (key.includes('force') ? 100 : 1000)) return null
  }
  return control.min_position <= control.max_position && control.min_force <= control.max_force
    ? { ...control, enabled: driver === 'ag95' } : null
}

function readConfig(v: unknown): RosConfig | null {
  if (!object(v) || !member(v.distro, ROS_DISTROS) || !text(v.workspace) || !validDomain(v.domain_id) ||
      !member(v.discovery, ROS_DISCOVERY) || !text(v.rmw) || !text(v.robot_ip) || !text(v.gripper_port) ||
      !text(v.arm_topic) || !text(v.gripper_topic) || !text(v.gripper_service)) return null
  const armDriver = v.arm_driver ?? 'nova2'
  const gripperDriver = v.gripper_driver ?? 'ag95'
  if (!member(armDriver, ARM_DRIVERS) || !member(gripperDriver, GRIPPER_DRIVERS)) return null
  const gripperControl = readGripperControl(v.gripper_control, gripperDriver)
  if (!gripperControl) return null
  const armId = v.arm_id === undefined ? (armDriver === 'disabled' ? null : armDriver === 'custom' ? 'arm' : 'nova2') : v.arm_id
  const gripperId = v.gripper_id === undefined ? (gripperDriver === 'disabled' ? null : gripperDriver === 'custom' ? 'gripper' : 'ag95') : v.gripper_id
  const armLaunch = readLaunch(v.arm_launch)
  const gripperLaunch = readLaunch(v.gripper_launch)
  if (!nullableText(armId) || !nullableText(gripperId) || (v.arm_launch != null && !armLaunch) || (v.gripper_launch != null && !gripperLaunch)) return null
  return {
    distro: v.distro, workspace: v.workspace, domain_id: v.domain_id, discovery: v.discovery, rmw: v.rmw,
    arm_driver: armDriver, gripper_driver: gripperDriver, arm_id: armId, gripper_id: gripperId,
    arm_launch: armLaunch, gripper_launch: gripperLaunch, robot_ip: v.robot_ip, gripper_port: v.gripper_port,
    arm_topic: v.arm_topic, gripper_topic: v.gripper_topic, gripper_service: v.gripper_service, gripper_control: gripperControl
  }
}

function readDevice(v: unknown): RosDeviceStatus | null {
  if (!object(v) || !member(v.state, DEVICE_STATES) || !member(v.ownership, OWNERSHIP) || !text(v.detail)) return null
  return { state: v.state, ownership: v.ownership, detail: v.detail,
    ...(v.endpoint_unknown === true ? { endpoint_unknown: true } : {}) }
}

export function readRosConnectionState(v: unknown): RosConnectionState | null {
  if (!object(v) || !member(v.phase, ROS_PHASES) || !text(v.detail)) return null
  const arm = readDevice(v.arm)
  const gripper = readDevice(v.gripper)
  return arm && gripper ? { phase: v.phase, detail: v.detail, arm, gripper } : null
}

function readDiscovery(v: unknown): RosDiscoveryResult | null {
  if (!object(v)) return null
  const names = (values: unknown): string[] | null => Array.isArray(values) && values.every(text) ? [...new Set<string>(values)] : null
  const armTopics = names(v.arm_topics)
  const gripperJointTopics = names(v.gripper_joint_topics)
  const gripperTopics = names(v.gripper_topics)
  const gripperServices = names(v.gripper_services)
  if (!armTopics || !gripperJointTopics || !gripperTopics || !gripperServices || !Array.isArray(v.launch_files)) return null
  const launchFiles: RosDiscoveryResult['launch_files'] = []
  for (const row of v.launch_files) {
    if (!object(row) || !text(row.package) || !text(row.entry)) return null
    launchFiles.push({ package: row.package, entry: row.entry })
  }
  return { arm_topics: armTopics, gripper_joint_topics: gripperJointTopics, gripper_topics: gripperTopics,
    gripper_services: gripperServices, launch_files: launchFiles }
}

export function readRosStatus(v: unknown): RosStatus | null {
  if (!object(v) || !nullableText(v.config_revision)) return null
  const connection = readRosConnectionState(v)
  const config = readConfig(v.config)
  if (!connection || (v.config !== null && !config)) return null
  return { ...connection, config, config_revision: v.config_revision,
    ...(v.discovery === undefined ? {} : { discovery: readDiscovery(v.discovery) }) }
}

export function readRosOptions(v: unknown): RosOptions | null {
  if (!object(v) || !Array.isArray(v.distros) || !Array.isArray(v.ports)) return null
  const distros: RosOptions['distros'] = []
  const ports: RosOptions['ports'] = []
  for (const row of v.distros) {
    if (!object(row) || !member(row.id, ROS_DISTROS) || typeof row.available !== 'boolean') return null
    distros.push({ id: row.id, available: row.available })
  }
  for (const row of v.ports) {
    if (!object(row) || !text(row.path) || !text(row.info)) return null
    ports.push({ path: row.path, info: row.info })
  }
  return { distros, ports }
}

const launchDraft = (launch: RosLaunch | null): RosLaunchDraft | null => launch && {
  ...launch, arguments: Object.entries(launch.arguments).map(([name, value]) => ({ name, value }))
}

export function rosDraft(config: RosConfig | null, options: RosOptions | null): RosDraft {
  if (config) return { ...config, gripper_control: { ...readGripperControl(config.gripper_control, config.gripper_driver)! }, domain_id: String(config.domain_id), arm_launch: launchDraft(config.arm_launch), gripper_launch: launchDraft(config.gripper_launch) }
  const available = options?.distros.filter((distro) => distro.available) ?? []
  return {
    distro: available.length === 1 ? available[0].id : '', workspace: '', domain_id: '0', discovery: 'system',
    rmw: '', arm_driver: 'disabled', gripper_driver: 'disabled', arm_id: null, gripper_id: null, arm_launch: null, gripper_launch: null,
    robot_ip: '', gripper_port: '', arm_topic: '/joint_states_robot', gripper_topic: '/gripper/state', gripper_service: '/gripper_get_state', gripper_control: defaultGripperControl()
  }
}

export function rosLaunchProblem(draft: RosLaunchDraft, role: RosRole, port: string): string | null {
  const entry = draft.entry.trim()
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(draft.package.trim()) ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}[._]launch\.(py|xml|ya?ml)$/.test(entry) || entry.includes('..'))
    return '패키지 이름과 실행 파일 이름을 확인하세요.'
  if (draft.arguments.length > 16) return '인자는 최대 16개까지 지정할 수 있습니다.'
  const names = new Set<string>()
  for (const row of draft.arguments) {
    const name = row.name.trim()
    const value = row.value
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name) || names.has(name)) return '인자마다 서로 다른 이름을 지정하세요.'
    if (value === '$SERIAL_PORT') {
      if (role !== 'gripper' || !isStableSerialPort(port)) return '그리퍼 시리얼 인자를 사용하려면 RS485 어댑터를 선택하세요.'
    } else if (!/^[A-Za-z0-9_./:@,+%=-]{0,256}$/.test(value) || value.includes('/dev/') ||
               value.endsWith('/dev') || value.split('/').includes('..')) {
      return '인자 값을 확인하세요. 그리퍼 장치 경로는 $SERIAL_PORT로 지정하세요.'
    }
    names.add(name)
  }
  return null
}

function configLaunch(draft: RosLaunchDraft | null, role: RosRole, port: string): RosLaunch | null | undefined {
  if (!draft) return null
  if (rosLaunchProblem(draft, role, port)) return undefined
  return { package: draft.package.trim(), entry: draft.entry.trim(),
    arguments: Object.fromEntries(draft.arguments.map(({ name, value }) => [name.trim(), value])) }
}

export function rosConfig(draft: RosDraft): RosConfig | null {
  const domain = Number(draft.domain_id)
  const workspace = draft.workspace.trim()
  if (!draft.distro || (workspace && !workspace.startsWith('/')) || !/^[0-9]+$/.test(draft.domain_id) || !validDomain(domain)) return null
  const armId = draft.arm_driver === 'disabled' ? null : draft.arm_driver === 'nova2' ? 'nova2' : draft.arm_id?.trim() || 'arm'
  const gripperId = draft.gripper_driver === 'disabled' ? null : draft.gripper_driver === 'ag95' ? 'ag95' : draft.gripper_id?.trim() || 'gripper'
  if ((draft.arm_driver === 'custom' && (!armId || !idPattern.test(armId) || /^(nova2|ag95)$/i.test(armId))) ||
      (draft.gripper_driver === 'custom' && (!gripperId || !idPattern.test(gripperId) || /^(nova2|ag95)$/i.test(gripperId)))) return null
  const armLaunch = draft.arm_driver === 'custom' ? configLaunch(draft.arm_launch, 'arm', draft.gripper_port) : null
  const gripperLaunch = draft.gripper_driver === 'custom' ? configLaunch(draft.gripper_launch, 'gripper', draft.gripper_port) : null
  if (armLaunch === undefined || gripperLaunch === undefined) return null
  const gripperControl = readGripperControl(draft.gripper_control, draft.gripper_driver)
  if (!gripperControl) return null
  const config = {
    ...draft, distro: draft.distro, domain_id: domain, workspace, arm_id: armId, gripper_id: gripperId,
    arm_launch: armLaunch, gripper_launch: gripperLaunch, rmw: draft.rmw.trim(), robot_ip: draft.robot_ip.trim(),
    arm_topic: draft.arm_topic.trim(), gripper_topic: draft.gripper_topic.trim(), gripper_service: draft.gripper_service.trim(),
    gripper_control: gripperControl
  }
  const names = [
    ...(config.arm_driver === 'disabled' ? [] : [config.arm_topic]),
    ...(config.gripper_driver === 'disabled' ? [] : [config.gripper_topic]),
    ...(config.gripper_driver === 'ag95' ? [config.gripper_service] : []),
    ...(config.gripper_control.enabled ? [config.gripper_control.topic] : [])
  ]
  if (new Set(names).size !== names.length || !names.every((name) => rosName.test(name))) return null
  return config
}

function sameLaunch(a: RosLaunch | null, b: RosLaunch | null): boolean {
  if (!a || !b) return a === b
  return a.package === b.package && a.entry === b.entry && Object.keys(a.arguments).length === Object.keys(b.arguments).length &&
    Object.entries(a.arguments).every(([name, value]) => b.arguments[name] === value)
}

export function sameRosConfig(a: RosConfig | null, b: RosConfig | null): boolean {
  if (!a || !b) return false
  const { arm_launch: arm, gripper_launch: gripper, gripper_control: control, ...fields } = a
  return (Object.keys(fields) as (keyof typeof fields)[]).every((key) => fields[key] === b[key]) &&
    sameLaunch(arm, b.arm_launch) && sameLaunch(gripper, b.gripper_launch) &&
    JSON.stringify(readGripperControl(control, a.gripper_driver)) === JSON.stringify(readGripperControl(b.gripper_control, b.gripper_driver))
}

export function isStableSerialPort(path: string): boolean {
  return /^\/dev\/serial\/by-id\/[^/]+$/.test(path) && !path.endsWith('/.') && !path.endsWith('/..')
}

const isIpv4 = (address: string): boolean => {
  const parts = address.split('.')
  return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)
}

export interface RosDriverTarget {
  role: RosRole
  driver: ArmDriver | GripperDriver
  package: string
  entry: string
  arguments: Record<string, string>
  robotIp?: string
  gripperPort?: string
}

export function rosDriverTarget(config: RosConfig | null, options: RosOptions | null, role: RosRole): RosDriverTarget | null {
  if (!config) return null
  const driver = role === 'arm' ? config.arm_driver : config.gripper_driver
  const port = config.gripper_port
  const availablePort = isStableSerialPort(port) && options?.ports.some((candidate) => candidate.path === port)
  if (driver === 'nova2') return isIpv4(config.robot_ip)
    ? { role, driver, package: 'cr_robot_ros2', entry: 'dobot_bringup_ros2.launch.py', arguments: {}, robotIp: config.robot_ip } : null
  if (driver === 'ag95') return availablePort
    ? { role, driver, package: 'gripper_control', entry: 'gripper_node', arguments: {}, gripperPort: port } : null
  if (driver === 'custom') {
    const launch = role === 'arm' ? config.arm_launch : config.gripper_launch
    if (!launch) return null
    const usesPort = Object.values(launch.arguments).includes('$SERIAL_PORT')
    if (usesPort && !availablePort) return null
    const args = Object.fromEntries(Object.entries(launch.arguments).map(([name, value]) => [name, value === '$SERIAL_PORT' ? port : value]))
    return { role, driver, ...launch, arguments: args, ...(usesPort ? { gripperPort: port } : {}) }
  }
  return null
}
