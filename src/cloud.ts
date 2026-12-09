/**
 * cloud.ts: @homebridge-plugins/homebridge-roomba.
 *
 * A cloud transport for robots that have no local MQTT server (#249, #215).
 *
 * ⚠️ Newer firmware - e.g. the Roomba Combo 405/406 - does not listen on the
 * local MQTT port (8883) at all, so dorita980's local client can never connect.
 * Those robots only talk to iRobot's cloud, which is the channel the iRobot
 * app itself uses: AWS IoT over MQTT-on-WebSocket, authorised by the
 * custom-authorizer values returned by the same login the plugin already
 * performs for discovery.
 *
 * The cloud does not publish the classic dorita980 state document (`batPct`,
 * `cleanMissionStatus`, …). What it does publish is a mission *timeline* and
 * dock-empty reports, so this class translates those into the small slice of
 * the dorita980 `Roomba` interface the accessory uses. Things the cloud does
 * not expose to us (battery level) are reported as unavailable rather than
 * invented.
 *
 * The topic names and payload shapes below come from observing the iRobot app
 * talk to a Combo 405 (firmware p25-405+9.3.7), not from documentation.
 */

import type { RobotMission, RobotState } from 'dorita980'
import type { MqttClient } from 'mqtt'
import type { Buffer } from 'node:buffer'

import type { CloudSession } from './roomba.js'

import { EventEmitter } from 'node:events'
import net from 'node:net'

import mqtt from 'mqtt'

import { getCloudSession } from './roomba.js'

/** The local MQTT port every dorita980 robot is expected to listen on. */
const LOCAL_MQTT_PORT = 8883

/** Used when iRobot's endpoint discovery cannot be reached. */
const FALLBACK_MQTT_HOST = 'a2uowfjvhio0fa-ats.iot.us-east-1.amazonaws.com'
const DISCOVERY_URL = 'https://disc-prod.iot.irobotapi.com/v1/discover/endpoints?country_code=US'

/** How long a cloud login is reused before logging in again. */
const SESSION_TTL_MILLIS = 20 * 60_000

const CONNECT_TIMEOUT_MILLIS = 10_000

/**
 * How long to wait for the robot to answer a timeline request. A robot with no
 * mission in progress does not answer at all, so silence means "idle".
 */
const IDLE_WAIT_MILLIS = 4_000

/** The robot's identifier for who sent a command. The app uses `rmtApp`. */
const COMMAND_INITIATOR = 'rmtApp'

export type LocalPortState = 'open' | 'refused' | 'unreachable'

/**
 * Check whether the robot has anything listening on its local MQTT port.
 *
 * ⚠️ dorita980's local client never surfaces ECONNREFUSED - the connection just
 * times out - so the only way to tell "this robot has no local API" apart from
 * "this robot is asleep" is to ask the network ourselves. A refusal is an
 * active reply from the robot's TCP stack, which makes it the reliable signal.
 */
export async function probeLocalPort(host: string, port = LOCAL_MQTT_PORT, timeoutMillis = 3000): Promise<LocalPortState> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const finish = (state: LocalPortState) => {
      socket.removeAllListeners()
      socket.on('error', () => {})
      socket.destroy()
      resolve(state)
    }

    socket.setTimeout(timeoutMillis, () => finish('unreachable'))
    socket.once('connect', () => finish('open'))
    socket.once('error', (error: Error & { code?: string }) => {
      finish(error.code === 'ECONNREFUSED' ? 'refused' : 'unreachable')
    })
  })
}

interface TimelineEvent {
  type?: string
  ts?: number
  travel?: { dest?: string, reason?: number }
  [key: string]: unknown
}

/** The robot's answer to a `mission/timeline/request`, and its own event-driven updates. */
export interface TimelineReport {
  event?: TimelineEvent[]
  finEvents?: TimelineEvent[]
  mission_id?: string
  [key: string]: unknown
}

export interface CloudMissionStatus {
  phase: string
  cycle: string
}

/**
 * Translate a timeline report into the phase/cycle vocabulary the accessory
 * already understands (see `parseState` in accessory.ts).
 *
 * `event` holds what is currently open: `start` while cleaning, a `travel` to
 * the dock once sent home, `pause` when paused, and `fin` once the job is over.
 * The newest meaningful event wins; `reloc` and `cmd` entries are bookkeeping.
 * Returns undefined when nothing in the report is recognised, so the caller
 * keeps what it already knew instead of guessing.
 */
export function missionFromTimeline(report: TimelineReport): CloudMissionStatus | undefined {
  const events = [...(report.event ?? [])].sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))

  for (const event of events) {
    switch (event.type) {
      case 'fin':
        return { phase: 'charge', cycle: 'none' }
      case 'evac':
        return { phase: 'evac', cycle: 'clean' }
      case 'pause':
        return { phase: 'stop', cycle: 'clean' }
      case 'start':
      case 'resume':
        return { phase: 'run', cycle: 'clean' }
      case 'travel':
        if (event.travel?.dest === 'dock') {
          // Reason 6 is "sent home by the user"; any other reason is the
          // robot going back by itself part-way through a job.
          return { phase: event.travel.reason === 6 ? 'hmUsrDock' : 'hmMidMsn', cycle: 'clean' }
        }
        return { phase: 'run', cycle: 'clean' }
      default:
        break
    }
  }

  return undefined
}

/** What an idle robot looks like: it answers nothing, so assume it is on its dock. */
export const IDLE_MISSION: CloudMissionStatus = { phase: 'charge', cycle: 'none' }

interface Endpoints {
  host: string
  topicPrefix: string
}

let cachedSession: { key: string, session: CloudSession, expires: number } | undefined

async function loginCached(email: string, password: string, forceFresh: boolean): Promise<CloudSession> {
  const key = email
  if (!forceFresh && cachedSession && cachedSession.key === key && cachedSession.expires > Date.now()) {
    return cachedSession.session
  }
  const session = await getCloudSession(email, password)
  cachedSession = { key, session, expires: Date.now() + SESSION_TTL_MILLIS }
  return session
}

/** Forget the cached login - for tests, and after the cloud rejects it. */
export function clearCloudSessionCache(): void {
  cachedSession = undefined
}

async function discoverEndpoints(session: CloudSession, blid: string): Promise<Endpoints> {
  const deployment: string = session.robots?.[blid]?.svcDeplId ?? 'v005'
  const fallback: Endpoints = { host: FALLBACK_MQTT_HOST, topicPrefix: `${deployment}-irbthbu/things/${blid}` }

  try {
    const response = await fetch(DISCOVERY_URL, { signal: AbortSignal.timeout(5000) })
    if (!response.ok) {
      return fallback
    }
    const body = await response.json() as { deployments?: Record<string, { mqttApp?: string, irbtTopics?: string }> }
    const found = body.deployments?.[deployment]
    if (!found?.mqttApp || !found.irbtTopics) {
      return fallback
    }
    return { host: found.mqttApp, topicPrefix: `${found.irbtTopics}/things/${blid}` }
  } catch {
    return fallback
  }
}

export interface CloudRoombaOptions {
  email: string
  password: string
  blid: string
  debug?: (message: string, ...parameters: unknown[]) => void
}

/**
 * Stands in for a dorita980 local client, speaking to the robot through iRobot's
 * cloud. Connects as soon as it is constructed and emits `connect`, `state`
 * and `error`, like the local client does.
 */
export class CloudRoomba extends EventEmitter {
  private client?: MqttClient
  private ended = false
  private mission?: CloudMissionStatus
  private binFull?: boolean
  private topicPrefix = ''
  private idleTimer?: ReturnType<typeof setTimeout>

  constructor(private readonly options: CloudRoombaOptions) {
    super()
    // Defer so the caller can attach listeners before anything is emitted.
    setImmediate(() => {
      this.connectWithRetry().catch(error => this.fail(error))
    })
  }

  private debug(message: string, ...parameters: unknown[]) {
    this.options.debug?.(message, ...parameters)
  }

  private fail(error: unknown) {
    if (this.ended) {
      return
    }
    this.emit('error', error instanceof Error ? error : new Error(String(error)))
  }

  private async connectWithRetry(): Promise<void> {
    if (this.ended) {
      return
    }
    try {
      await this.open(false)
    } catch (error) {
      if (this.ended) {
        return
      }
      // A cached login may simply have expired; try once with a fresh one.
      this.debug('Cloud connection failed (%s); retrying with a fresh iRobot login', (error as Error).message)
      clearCloudSessionCache()
      await this.open(true)
    }
  }

  private async open(forceFreshLogin: boolean): Promise<void> {
    const { email, password, blid } = this.options
    const session = await loginCached(email, password, forceFreshLogin)
    const endpoints = await discoverEndpoints(session, blid)
    this.topicPrefix = endpoints.topicPrefix

    const query = new URLSearchParams({
      'x-amz-customauthorizer-name': session.iot_authorizer_name,
      'x-amz-customauthorizer-signature': session.iot_signature,
    })

    await new Promise<void>((resolve, reject) => {
      const client = mqtt.connect(`wss://${endpoints.host}/mqtt?${query.toString()}`, {
        clientId: session.iot_clientid,
        protocolVersion: 4,
        wsOptions: { headers: { 'x-irobot-auth': session.iot_token } },
        reconnectPeriod: 0,
        connectTimeout: CONNECT_TIMEOUT_MILLIS,
        keepalive: 30,
      })
      this.client = client

      let settled = false
      const settle = (error?: Error) => {
        if (settled) {
          return
        }
        settled = true
        if (error) {
          client.end(true)
          reject(error)
        } else {
          resolve()
        }
      }

      client.on('message', (topic, payload) => this.onMessage(topic, payload))
      client.on('error', error => settle(error))
      client.on('close', () => {
        // The broker closes the connection when it refuses us, which is
        // indistinguishable from a network drop; say so in the error.
        settle(new Error('The iRobot cloud closed the connection'))
        if (settled && !this.ended) {
          this.emit('close')
        }
      })
      client.on('connect', () => {
        client.subscribe(
          [`${this.topicPrefix}/mission/timeline/report`, `${this.topicPrefix}/evac/report`],
          (error) => {
            if (error) {
              settle(error)
              return
            }
            settle()
          },
        )
      })
    })

    if (this.ended) {
      return
    }

    this.debug('Connected to the iRobot cloud')
    this.emit('connect')
    // Give the caller a moment to attach its state listeners before the
    // robot's answer can arrive.
    setTimeout(() => this.requestTimeline(), 250)
  }

  private onMessage(topic: string, payload: Buffer) {
    let body: Record<string, unknown>
    try {
      body = JSON.parse(payload.toString())
    } catch {
      return
    }

    if (topic.endsWith('/mission/timeline/report')) {
      const mission = missionFromTimeline(body as TimelineReport)
      if (mission) {
        this.mission = mission
        this.emitState()
      }
    } else if (topic.endsWith('/evac/report') && typeof body.full === 'boolean') {
      this.binFull = body.full
      if (this.mission) {
        this.emitState()
      }
    }
  }

  private currentState(): RobotState {
    return {
      cleanMissionStatus: { ...(this.mission ?? IDLE_MISSION) },
      bin: { full: this.binFull ?? false },
      // The cloud does not give us a battery level; consumers must not treat
      // its absence as 0%.
      batteryUnavailable: true,
    }
  }

  private emitState() {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    this.emit('state', this.currentState())
  }

  /**
   * Ask the robot for its current mission. A robot that is not in a mission
   * stays silent, so after a short wait we report what we last knew (or idle).
   */
  private requestTimeline() {
    if (this.ended || !this.client?.connected) {
      return
    }
    this.client.publish(
      `${this.topicPrefix}/mission/timeline/request`,
      JSON.stringify({ timelineRequestId: Math.floor(Math.random() * 1_000_000_000) }),
    )
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.emitState(), IDLE_WAIT_MILLIS)
  }

  async getRobotState(): Promise<RobotState> {
    return new Promise((resolve) => {
      this.once('state', resolve)
      this.requestTimeline()
    })
  }

  async getMission(): Promise<{ cleanMissionStatus?: RobotMission }> {
    const { cleanMissionStatus } = await this.getRobotState()
    return { cleanMissionStatus }
  }

  private async command(command: string): Promise<{ ok: null }> {
    return new Promise((resolve, reject) => {
      if (this.ended || !this.client?.connected) {
        reject(new Error('Not connected to the iRobot cloud'))
        return
      }
      const payload = { command, initiator: COMMAND_INITIATOR, time: Math.floor(Date.now() / 1000) }
      this.client.publish(`${this.topicPrefix}/cmd`, JSON.stringify(payload), (error) => {
        if (error) {
          reject(error)
        } else {
          resolve({ ok: null })
        }
      })
    })
  }

  async start(): Promise<{ ok: null }> {
    return this.command('start')
  }

  async clean(): Promise<{ ok: null }> {
    return this.command('start')
  }

  async cleanRoom(): Promise<{ ok: null }> {
    // Room cleaning needs the robot's map ids, which the cloud only hands to
    // the app. Say so rather than silently cleaning everywhere.
    throw new Error('Cleaning specific rooms is not supported over the iRobot cloud yet; use cleanBehaviour "everywhere"')
  }

  async pause(): Promise<{ ok: null }> {
    return this.command('pause')
  }

  async stop(): Promise<{ ok: null }> {
    return this.command('stop')
  }

  async resume(): Promise<{ ok: null }> {
    return this.command('resume')
  }

  async dock(): Promise<{ ok: null }> {
    return this.command('dock')
  }

  async find(): Promise<{ ok: null }> {
    return this.command('find')
  }

  end(): void {
    this.ended = true
    clearTimeout(this.idleTimer)
    this.client?.end(true)
    this.removeAllListeners()
  }
}
