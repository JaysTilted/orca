import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createRemoteRuntimeTransportMocks } from '../remote/remote-runtime-pty-transport-test-harness'
import type { MultiplexSubscriptionCallbacks } from '../remote/remote-runtime-pty-transport-stream-fixtures'
import {
  installNoPtyHost,
  openMirroredPane,
  settle,
  warmTransportImport
} from '../remote/remote-runtime-no-pty-host-fixture'
import { REMOTE_RUNTIME_AUTO_RECOVERY_TIMEOUT_MS } from './recovery/remote-runtime-pty-recovery-limits'

// Perf contract (PR #64452): a pane whose host terminal has no PTY re-attached on every worktree
// republish, holding host PTY-wait slots and starving healthy panes. A parked pane must send the
// host nothing until the publish carries new evidence; reverting the publish gate fails these.

vi.mock('@/store/index', () => ({ useAppStore: { getState: vi.fn() } }))

let subscriptionCallbacks: MultiplexSubscriptionCallbacks = null
let resolvedPaneHandle = 'terminal-1'
const { runtimeCall, subscriptionSendBinary, emitSnapshot, resetRemoteRuntimeTransport } =
  createRemoteRuntimeTransportMocks({
    getCallbacks: () => subscriptionCallbacks,
    setCallbacks: (callbacks) => {
      subscriptionCallbacks = callbacks
    },
    getResolvedPaneHandle: () => resolvedPaneHandle,
    setResolvedPaneHandle: (handle) => {
      resolvedPaneHandle = handle
    }
  })

let fake: ReturnType<typeof installNoPtyHost>

async function openParkedPane() {
  const pane = await openMirroredPane()
  onTestFinished(() => pane.transport.destroy?.())
  return parkOpenedPane(pane)
}

async function parkOpenedPane(pane: Awaited<ReturnType<typeof openMirroredPane>>) {
  vi.useFakeTimers()
  onTestFinished(() => {
    vi.useRealTimers()
  })
  fake.host.pty = false
  subscriptionCallbacks?.onClose?.()
  await settle(1_000)
  expect(pane.transport.getRecoveryState?.()).toMatchObject({ waitReason: 'no-pty' })
  return pane
}

async function republish(times: number): Promise<number> {
  const before = fake.workSent()
  for (let i = 0; i < times; i += 1) {
    await fake.publish()
  }
  return fake.workSent() - before
}

describe('perf contract: a parked no-PTY pane ignores republishes without new evidence', () => {
  beforeAll(warmTransportImport, 120_000)

  beforeEach(() => {
    resetRemoteRuntimeTransport()
    fake = installNoPtyHost(
      { runtimeCall, subscriptionSendBinary, emitSnapshot },
      () => subscriptionCallbacks
    )
  })

  it('sends nothing for 20 unchanged republishes while parked', async () => {
    await openParkedPane()
    expect(await republish(20)).toBe(0)
  })

  it('sends nothing for 10 unchanged republishes after the automatic window ends', async () => {
    await openParkedPane()
    await settle(REMOTE_RUNTIME_AUTO_RECOVERY_TIMEOUT_MS)
    expect(await republish(10)).toBe(0)
  })

  it('sends only one exit probe in 30 s after a late input RPC also finds no PTY while parked', async () => {
    const opened = await openMirroredPane()
    onTestFinished(() => opened.transport.destroy?.())
    let fail: (error: Error) => void = () => {}
    fake.host.answerSend = () =>
      new Promise((_, reject) => {
        fail = reject
      })
    void opened.transport.sendInputAccepted?.('x', 'driving')
    await vi.waitFor(() =>
      expect(runtimeCall.mock.calls.some(([request]) => request.method === 'terminal.send')).toBe(
        true
      )
    )
    await parkOpenedPane(opened)

    const rpcs = runtimeCall.mock.calls.length
    const subscribes = fake.subscribes().length
    fail(new Error('no_connected_pty'))
    await settle(30_000)
    // The refusal is new evidence about the process, so the pane asks once whether it exited.
    expect(runtimeCall.mock.calls.slice(rpcs).map(([request]) => request.method)).toEqual([
      'terminal.show'
    ])
    expect(fake.subscribes().length - subscribes).toBe(0)
  })

  it('sends nothing for 30 s after a refused check parks the pane again', async () => {
    const pane = await openParkedPane()
    fake.host.holdRefusals = true
    fake.host.surface = 'pending'
    await fake.publish()
    fake.host.surface = 'ready'
    await fake.publish()
    fake.refuseHeld()
    await settle(100)
    expect(pane.transport.getRecoveryState?.()).toMatchObject({ waitReason: 'no-pty' })

    const before = fake.workSent()
    await settle(30_000)
    expect(fake.workSent() - before).toBe(0)
  })

  it('sends one Subscribe for a Reconnect check after the window ends, despite a republish mid-activation', async () => {
    const pane = await openParkedPane()
    await settle(REMOTE_RUNTIME_AUTO_RECOVERY_TIMEOUT_MS)
    fake.host.holdActivations = true
    fake.host.holdRefusals = true
    const before = fake.subscribes().length

    expect(pane.transport.retryRecovery?.({ userInitiated: true })).toBe(true)
    await settle()
    await fake.publish()
    fake.host.holdActivations = false
    fake.releaseActivations()
    await settle()
    expect(fake.subscribes().length - before).toBe(1)

    fake.refuseHeld()
    await settle(100)
    expect(pane.transport.getRecoveryState?.()).toMatchObject({ waitReason: 'no-pty' })
    const parked = fake.workSent()
    await settle(30_000)
    expect(fake.workSent() - parked).toBe(0)
  })

  it('sends nothing for 10 republishes of the incarnation a refused probe already tried', async () => {
    const pane = await openParkedPane()
    await settle(REMOTE_RUNTIME_AUTO_RECOVERY_TIMEOUT_MS)
    fake.host.incarnationId = 'inc-2'
    expect(await republish(1)).toBe(1)
    await settle(100)
    expect(pane.transport.getRecoveryState?.()).toMatchObject({ waitReason: 'no-pty' })
    expect(await republish(10)).toBe(0)
  })
})
