import net from 'node:net'

import { describe, expect, it } from 'vitest'

import { CloudRoomba, IDLE_MISSION, missionFromTimeline, probeLocalPort } from './cloud.js'

/**
 * Timeline reports below are shaped after what a Roomba Combo 405 (firmware
 * p25-405+9.3.7) published while being started and sent home from the iRobot app.
 */
describe('missionFromTimeline', () => {
  it('reports a started clean as running', () => {
    expect(missionFromTimeline({ event: [{ ts: 1, type: 'start' }], finEvents: [] }))
      .toEqual({ phase: 'run', cycle: 'clean' })
  })

  it('ignores relocalisation bookkeeping while cleaning', () => {
    expect(missionFromTimeline({ event: [{ ts: 5, type: 'reloc' }, { ts: 1, type: 'start' }] }))
      .toEqual({ phase: 'run', cycle: 'clean' })
  })

  it('reports being sent home by the user as docking', () => {
    expect(missionFromTimeline({
      event: [{ ts: 3, type: 'reloc' }, { ts: 2, type: 'travel', travel: { dest: 'dock', reason: 6 } }],
      finEvents: [{ ts: 1, type: 'start' }],
    })).toEqual({ phase: 'hmUsrDock', cycle: 'clean' })
  })

  it('reports returning to the dock mid-clean differently from being sent home', () => {
    expect(missionFromTimeline({ event: [{ ts: 2, type: 'travel', travel: { dest: 'dock', reason: 1 } }] }))
      .toEqual({ phase: 'hmMidMsn', cycle: 'clean' })
  })

  it('treats travel elsewhere as still running', () => {
    expect(missionFromTimeline({ event: [{ ts: 2, type: 'travel', travel: { dest: 'room' } }] }))
      .toEqual({ phase: 'run', cycle: 'clean' })
  })

  it('reports a finished mission as docked, even though earlier events were pauses', () => {
    expect(missionFromTimeline({
      event: [{ ts: 9, type: 'fin' }],
      finEvents: [{ ts: 8, type: 'pause' }, { ts: 1, type: 'start' }],
    })).toEqual({ phase: 'charge', cycle: 'none' })
  })

  it('reports a pause part-way through a clean as paused', () => {
    expect(missionFromTimeline({ event: [{ ts: 4, type: 'pause' }, { ts: 1, type: 'start' }] }))
      .toEqual({ phase: 'stop', cycle: 'clean' })
  })

  it('reports emptying into the dock as a still-active mission', () => {
    expect(missionFromTimeline({ event: [{ ts: 4, type: 'evac' }] }))
      .toEqual({ phase: 'evac', cycle: 'clean' })
  })

  it('picks the newest event regardless of array order', () => {
    expect(missionFromTimeline({ event: [{ ts: 1, type: 'start' }, { ts: 7, type: 'fin' }] }))
      .toEqual({ phase: 'charge', cycle: 'none' })
  })

  it('returns undefined rather than guessing when nothing is recognised', () => {
    expect(missionFromTimeline({})).toBeUndefined()
    expect(missionFromTimeline({ event: [{ ts: 1, type: 'reloc' }, { ts: 2, type: 'mystery' }] })).toBeUndefined()
  })

  it('treats a robot that says nothing as docked and idle', () => {
    expect(IDLE_MISSION).toEqual({ phase: 'charge', cycle: 'none' })
  })
})

describe('probeLocalPort', () => {
  it('says "open" when something is listening', async () => {
    const server = net.createServer(socket => socket.end())
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo

    try {
      expect(await probeLocalPort('127.0.0.1', port)).toBe('open')
    } finally {
      server.close()
    }
  })

  it('says "refused" when the robot actively rejects the connection', async () => {
    // Grab a free port, then close it so nothing is listening there.
    const server = net.createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo
    await new Promise<void>(resolve => server.close(() => resolve()))

    expect(await probeLocalPort('127.0.0.1', port)).toBe('refused')
  })

  it('says "unreachable" when nothing answers at all', async () => {
    // 192.0.2.0/24 is reserved for documentation and never routed.
    expect(await probeLocalPort('192.0.2.1', 8883, 200)).toBe('unreachable')
  })
})

describe('cloudRoomba commands', () => {
  it('refuses to clean rooms rather than silently cleaning everywhere', async () => {
    const roomba = new CloudRoomba({ email: 'a@example.com', password: 'x', blid: 'B' })
    roomba.on('error', () => {})
    await expect(roomba.cleanRoom()).rejects.toThrow(/not supported/)
    roomba.end()
  })

  it('refuses to send commands while not connected', async () => {
    const roomba = new CloudRoomba({ email: 'a@example.com', password: 'x', blid: 'B' })
    roomba.on('error', () => {})
    await expect(roomba.dock()).rejects.toThrow(/Not connected/)
    roomba.end()
  })
})
