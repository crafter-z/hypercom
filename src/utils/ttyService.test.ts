/**
 * ttyService — TTY 模式模块单例测试（issue #11）。
 *
 * 覆盖（不依赖真实 xterm 实例，用 `{ write: vi.fn(), clear: vi.fn() }` mock）：
 * 1. 流式 UTF-8 解码：多字节字符跨两次 feed 分片能拼回完整字符；
 * 2. attach 后 feed → 批写（visibility-aware 调度 → node 环境走 setTimeout 兜底）；
 * 3. 队列上限：未 attach 时入队不丢、超 MAX_TTY_QUEUE 丢最旧；
 * 4. disconnect 同步 flush 且保留 term（视图跨重连挂载）；
 * 5. send 走 serialService 并更新流量统计（P0-2 合批：~10ms 窗口内按键合并为
 *    一次 IPC，保留字节顺序；超单批上限立即发送；detach 收尾 flush）；失败仅
 *    console.error；
 * 6. resize 仅对 GIT: 端口路由到后端 pty resize。
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { useAppStore } from '../stores/useAppStore';
import { useSystemStore } from '../stores/useSystemStore';
import { serialService, gitBashSimService } from '../services/tauri';
import { ttyService, MAX_TTY_QUEUE, TX_COALESCE_MS, TX_MAX_BATCH_BYTES } from './ttyService';
import { trafficStats } from './trafficStats';
import type { Terminal } from '@xterm/xterm';
import { sendToPort } from '../hooks/useSerialSend';
import { clearFlowStatus, setFlowStatus } from './flowRuntime';

vi.mock('../services/tauri', () => ({
  serialService: {
    listAvailablePorts: vi.fn(),
    sendSerialData: vi.fn(),
  },
  gitBashSimService: {
    enableGitBashSim: vi.fn(),
    disableGitBashSim: vi.fn(),
    resizeGitBashSim: vi.fn(async () => {}),
  },
}));

/** 最小可用的 xterm mock（ttyService 只用到 write/clear）。 */
const mockTerm = (): { term: Terminal; write: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> } => {
  const write = vi.fn();
  const clear = vi.fn();
  return { term: { write, clear } as unknown as Terminal, write, clear };
};

describe('ttyService — streaming UTF-8 decode', () => {
  it('decodes a whole multi-byte char fed in one call', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    // 你 = E4 BD A0（UTF-8 3 字节）
    ttyService.feed('P1', [0xe4, 0xbd, 0xa0]);
    vi.advanceTimersByTime(16);
    expect(write).toHaveBeenCalledWith('你');
    ttyService.detach('P1');
  });

  it('reassembles a multi-byte char split across two feeds', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', [0xe4]); // 首字节：解码器缓冲，无输出
    ttyService.feed('P1', [0xbd, 0xa0]); // 剩余字节：拼回完整字符
    vi.advanceTimersByTime(16);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('你');
    ttyService.detach('P1');
  });

  it('unknown bytes decode as U+FFFD without throwing', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', [0xff, 0xfe]);
    vi.advanceTimersByTime(16);
    expect(write).toHaveBeenCalled();
    ttyService.detach('P1');
  });
});

describe('ttyService — batched write', () => {
  it('writes decoded text to the attached term', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', [0x68, 0x69]); // 'hi'
    vi.advanceTimersByTime(16);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('hi');
    ttyService.detach('P1');
  });

  it('batches multiple feeds into one write', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', [0x68]); // 'h'
    ttyService.feed('P1', [0x69]); // 'i'
    ttyService.feed('P1', [0x21]); // '!'
    vi.advanceTimersByTime(16);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('hi!');
    ttyService.detach('P1');
  });

  it('ignores empty byte payloads', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', []);
    vi.advanceTimersByTime(16);
    expect(write).not.toHaveBeenCalled();
    ttyService.detach('P1');
  });
});

describe('ttyService — queue cap before attach', () => {
  it('buffers into the queue while unattached, replaying on attach', () => {
    // issue #11：仅在端口有标签页时「未 attach 入队、attach replay」（挂载前首帧
    // 窗口）；无标签页（标签已关闭、端口仍连接）时数据必须丢弃。
    const tabId = useAppStore.getState().openTab('P1');
    // 未 attach：term 为 null → 只入队不调度
    for (let i = 0; i < 3; i++) ttyService.feed('P1', [0x41]); // 'AAA'
    expect(ttyService.get('P1')?.queue).toEqual(['A', 'A', 'A']);
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    // attach 时一次性 replay
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('AAA');
    expect(ttyService.get('P1')?.queue).toEqual([]);
    ttyService.detach('P1');
    useAppStore.getState().closeTab(tabId);
  });

  it('drops the oldest entries beyond MAX_TTY_QUEUE', () => {
    const tabId = useAppStore.getState().openTab('P1');
    // 前 5 条 'X'（最旧），随后灌满队列 'Y'
    for (let i = 0; i < 5; i++) ttyService.feed('P1', [0x58]);
    for (let i = 0; i < MAX_TTY_QUEUE; i++) ttyService.feed('P1', [0x59]);
    const state = ttyService.get('P1');
    expect(state?.queue.length).toBe(MAX_TTY_QUEUE);
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    const written = write.mock.calls[0][0] as string;
    expect(written.length).toBe(MAX_TTY_QUEUE);
    expect(written).toContain('Y');
    expect(written).not.toContain('X'); // 最旧的 X 已被丢弃
    ttyService.detach('P1');
    useAppStore.getState().closeTab(tabId);
  });

  it('drops RX while the tab is closed even though the port stays connected (issue #11)', () => {
    // 标签页关闭（无 tab + term 未 attach）后数据继续到达：必须丢弃——重开标签页
    // 不 replay 关闭期间积压的数据（「重新开始新一轮输出」语义）。
    ttyService.feed('P1', [0x41]); // 无 tab 无 term → 丢弃
    expect(ttyService.get('P1')?.queue).toEqual([]);
    // 有 tab（挂载前窗口）→ 正常入队等 attach replay
    const tabId = useAppStore.getState().openTab('P1');
    ttyService.feed('P1', [0x42]);
    expect(ttyService.get('P1')?.queue).toEqual(['B']);
    useAppStore.getState().closeTab(tabId);
    ttyService.detach('P1');
  });
});

describe('ttyService — disconnect / clear', () => {
  it('flushes pending queue on disconnect but keeps the term alive', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', [0x68, 0x69]); // 'hi'（有 pending 批写）
    ttyService.disconnect('P1');
    // 同步 flush 队列；保留端口状态与 term（视图跨重连挂载）
    expect(write).toHaveBeenCalledWith('hi');
    expect(ttyService.get('P1')?.term).toBe(term);
    expect(ttyService.get('P1')?.queue).toEqual([]);
    ttyService.detach('P1');
  });

  it('drops the queue on disconnect while keeping the (unattached) state', () => {
    ttyService.feed('P1', [0x68, 0x69]);
    ttyService.disconnect('P1');
    // 状态保留（视图跨重连挂载），队列清空、term 仍为 null
    const state = ttyService.get('P1');
    expect(state).toBeDefined();
    expect(state?.queue).toEqual([]);
    expect(state?.term).toBeNull();
  });

  it('clear() calls term.clear()', () => {
    const { term, clear } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.clear('P1');
    expect(clear).toHaveBeenCalled();
    ttyService.detach('P1');
  });

  it('disconnect resets the streaming decoder (stale partial char cannot corrupt the next connection)', () => {
    const { term, write } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.feed('P1', [0xe4]); // 多字节字符首字节：解码器缓冲，无输出
    ttyService.disconnect('P1'); // 断线：解码器重建
    ttyService.feed('P1', [0x41]); // 重连后新流的首字节 'A'——若解码器未重建，
    // 0xe4 会与 0x41 拼成残缺序列输出 U+FFFD，而非干净的 'A'
    vi.advanceTimersByTime(16);
    expect(write).toHaveBeenCalledWith('A');
    ttyService.detach('P1');
  });

  it('detach preserves lastCols/lastRows for re-open but drops queue/term/decoder', () => {
    const { term } = mockTerm();
    ttyService.attach('P1', term);
    ttyService.resize('P1', 100, 30);
    ttyService.feed('P1', [0x68, 0x69]); // 'hi' 入队（有 pending 批写）
    ttyService.detach('P1');
    const state = ttyService.get('P1');
    // 尺寸保留：同端口再次挂载/打开 GIT:BASH 时以正确尺寸 spawn pty
    expect(state?.lastCols).toBe(100);
    expect(state?.lastRows).toBe(30);
    // Terminal 由视图拥有并 dispose；队列/解码器丢弃，不污染下次挂载
    expect(state?.term).toBeNull();
    expect(state?.queue).toEqual([]);
    expect(state?.decoder).toBeNull();
  });
});

describe('ttyService — send (TX path, P0-2 合批)', () => {
  /** 排空 mock IPC 的 promise 链（fake timers 下微任务不受影响）。 */
  const drainMicrotasks = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('does not invoke IPC until the silent window elapses', () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(2);
    ttyService.send('COM1', 'ab');
    // 窗口内不逐键发送
    expect(serialService.sendSerialData).not.toHaveBeenCalled();
    expect(ttyService.get('COM1')?.txBuffer).toBe('ab');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
  });

  it('coalesces keystrokes within the window into one IPC call, preserving order', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(4);
    ttyService.send('COM1', 'ab');
    ttyService.send('COM1', 'cd'); // 10ms 内到达 → 并入同一批
    ttyService.send('COM1', '\r'); // 回车（换行归一交给后端）
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    expect(serialService.sendSerialData).toHaveBeenCalledWith({
      portId: 'COM1',
      data: 'abcd\r',
      isHex: false,
      appendLineEnding: 'None',
    });
    expect(ttyService.get('COM1')?.txBuffer).toBe('');
  });

  it('drops a keyboard batch when an enhanced flow starts before dispatch', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(serialService.sendSerialData).mockResolvedValue(2);
    ttyService.send('COM1', 'queued');
    setFlowStatus({ portId: 'COM1', runId: 'flow-1', phase: 'running', exclusive: true });
    try {
      vi.advanceTimersByTime(TX_COALESCE_MS);
      await drainMicrotasks();
      expect(serialService.sendSerialData).not.toHaveBeenCalled();
      expect(ttyService.get('COM1')?.txBuffer).toBe('');
    } finally {
      clearFlowStatus('COM1', 'flow-1');
      errorSpy.mockRestore();
    }
  });

  it('starts a new batch after the window (cross-batch order preserved)', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(2);
    ttyService.send('COM1', 'ab');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    ttyService.send('COM1', 'cd');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(2);
    expect(vi.mocked(serialService.sendSerialData).mock.calls[0][0].data).toBe('ab');
    expect(vi.mocked(serialService.sendSerialData).mock.calls[1][0].data).toBe('cd');
  });

  it('waits for the previous IPC before sending another batch, without blocking other ports', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>((resolve) => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ portId, data }) =>
      portId === 'COM1' && data === 'first' ? first : Promise.resolve(data.length));

    ttyService.send('COM1', 'first');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data)).toEqual(['first']);

    ttyService.send('COM1', 'second');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    ttyService.send('COM2', 'other');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) =>
      [args.portId, args.data])).toEqual([['COM1', 'first'], ['COM2', 'other']]);

    finishFirst(5);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) =>
      [args.portId, args.data])).toEqual([
      ['COM1', 'first'], ['COM2', 'other'], ['COM1', 'second'],
    ]);
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(11);
    expect(useSystemStore.getState().trafficStats.COM2?.txTotal).toBe(5);
    expect(ttyService.get('COM1')?.txPending).toBeNull();
  });

  it('orders quick commands between earlier and later keyboard batches without double-counting TX', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>((resolve) => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'typed' ? first : Promise.resolve(data.length));
    useAppStore.setState({ ports: [{ id: 'COM1', name: 'COM1', status: 'connected', mode: 'tty', type: 'real', isHidden: false }] });
    void ttyService.send('COM1', 'typed');
    const quick = sendToPort('COM1', 'quick', false, 'None');
    void ttyService.send('COM1', 'after');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data)).toEqual(['typed']);
    finishFirst(5);
    expect(await quick).toBe(5);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data)).toEqual(['typed', 'quick', 'after']);
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(15);
  });

  it('rechecks explicit send authority before queued I/O starts without stalling later input', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>((resolve) => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'typed' ? first : Promise.resolve(data.length));
    useAppStore.setState({ ports: [{ id: 'COM1', name: 'COM1', status: 'connected', mode: 'tty', type: 'real', isHidden: false }] });
    let authorized = true;
    void ttyService.send('COM1', 'typed');
    const quick = sendToPort('COM1', 'quick', false, 'None', true, () => {
      if (!authorized) throw new Error('permission revoked');
    });
    const rejected = expect(quick).rejects.toThrow('permission revoked');
    void ttyService.send('COM1', 'after');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    authorized = false;
    finishFirst(5);
    await rejected;
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data)).toEqual(['typed', 'after']);
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(10);
  });

  it('continues ordered batches after a failed IPC without unhandled rejections', async () => {
    let failFirst!: (reason: Error) => void;
    const first = new Promise<number>((_, reject) => { failFirst = reject; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'first' ? first : Promise.resolve(data.length));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    ttyService.send('COM1', 'first');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    ttyService.send('COM1', 'second');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    failFirst(new Error('port closed'));
    await drainMicrotasks();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data))
      .toEqual(['first', 'second']);
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(6);
    errorSpy.mockRestore();
  });

  it('sends detach tail only after an in-flight batch settles', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>((resolve) => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'first' ? first : Promise.resolve(data.length));
    ttyService.send('COM1', 'first');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    ttyService.send('COM1', 'tail');
    ttyService.detach('COM1');
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    expect(ttyService.get('COM1')?.txBuffer).toBe('');
    finishFirst(5);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data))
      .toEqual(['first', 'tail']);
  });

  it('keeps reconnect behind pending I/O while dropping old queued batches', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>((resolve) => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'first' ? first : Promise.resolve(data.length));
    ttyService.send('COM1', 'first');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    ttyService.send('COM1', 'detached');
    ttyService.detach('COM1');
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    ttyService.send('COM1', 'queued');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);

    ttyService.disconnect('COM1');
    ttyService.send('COM1', 'fresh');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data))
      .toEqual(['first']);
    finishFirst(5);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data))
      .toEqual(['first', 'fresh']);
  });

  it('drops old keyboard buffers and queued commands on a mode change', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>(resolve => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'first' ? first : Promise.resolve(data.length));
    useAppStore.setState({ ports: [{ id: 'COM1', name: 'COM1', status: 'connected', mode: 'tty', type: 'real', isHidden: false }] });
    ttyService.send('COM1', 'first');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    const queued = ttyService.sendData('COM1', 'queued', false, 'None');
    ttyService.send('COM1', 'old keyboard');
    useAppStore.getState().setPortMode('COM1', 'trx');
    ttyService.detach('COM1');
    useAppStore.getState().setPortMode('COM1', 'tty');
    const fresh = ttyService.sendData('COM1', 'fresh', false, 'None');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    finishFirst(5);
    expect(await queued).toBe(0);
    expect(await fresh).toBe(5);
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data)).toEqual(['first', 'fresh']);
  });

  it('does not recreate traffic when a keyboard send settles after release', async () => {
    let finish!: (bytes: number) => void;
    vi.mocked(serialService.sendSerialData).mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve; }));
    ttyService.send('COM1', 'old');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    trafficStats.release('COM1');
    trafficStats.addTx('COM1', 7, trafficStats.capture('COM1'));
    finish(3);
    await drainMicrotasks();
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(7);
  });

  it('keeps a buffered keyboard batch on its original traffic owner until the coalescing timer fires', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(3);
    ttyService.send('COM1', 'old');
    trafficStats.release('COM1');
    trafficStats.addTx('COM1', 7, trafficStats.capture('COM1'));
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(7);
  });

  it('drains an immediate 64KiB batch behind an unfinished IPC without waiting another 10ms', async () => {
    let finishFirst!: (bytes: number) => void;
    const first = new Promise<number>((resolve) => { finishFirst = resolve; });
    vi.mocked(serialService.sendSerialData).mockImplementation(({ data }) =>
      data === 'first' ? first : Promise.resolve(data.length));
    ttyService.send('COM1', 'first');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    const big = 'x'.repeat(TX_MAX_BATCH_BYTES);
    const sent = ttyService.send('COM1', big);
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    expect(ttyService.get('COM1')?.txTimerId).toBeNull();
    finishFirst(5);
    await sent;
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([args]) => args.data))
      .toEqual(['first', big]);
  });

  it('flushes immediately when the batch exceeds the per-batch cap', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(TX_MAX_BATCH_BYTES);
    // 单次大粘贴超上限：立即发送，不滞留（无需等静默窗口）
    const big = 'x'.repeat(TX_MAX_BATCH_BYTES);
    const promise = ttyService.send('COM1', big);
    await drainMicrotasks();
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    expect(vi.mocked(serialService.sendSerialData).mock.calls[0][0].data.length).toBe(TX_MAX_BATCH_BYTES);
    await promise;
  });

  it('routes through serialService and updates traffic stats (aggregated)', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(2);
    ttyService.send('COM1', 'ab');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    // P1-1：TX 统计经 1s 聚合器——flushNow 前 store 未更新
    expect(useSystemStore.getState().trafficStats.COM1).toBeUndefined();
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(2);
    expect(useSystemStore.getState().trafficStats.COM1?.rxTotal).toBe(0);
  });

  it('accumulates txTotal across batches (totals stay exact)', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(3);
    ttyService.send('COM1', 'abc');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    ttyService.send('COM1', 'def');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    trafficStats.flushNow();
    expect(useSystemStore.getState().trafficStats.COM1?.txTotal).toBe(6);
  });

  it('blocks keyboard sends on loaned or remote observe ports and avoids local TX stats for remote ports', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    useAppStore.setState({
      ports: [
        {
          id: 'COM1',
          name: 'COM1',
          status: 'connected',
          type: 'real',
          mode: 'tty',
          isHidden: false,
          loan: { leaseId: 'l-1', holder: 'esptool', acquiredAtMs: 1, autoReopen: true, connectionBound: true },
        },
        {
          id: 'remote::lab::COM2',
          name: 'COM2 (Lab)',
          status: 'connected',
          type: 'remote',
          remoteRole: 'observe',
          mode: 'tty',
          isHidden: false,
        },
        {
          id: 'remote::lab::COM3',
          name: 'COM3 (Lab)',
          status: 'connected',
          type: 'remote',
          remoteRole: 'write',
          mode: 'tty',
          isHidden: false,
        },
      ],
    });
    vi.mocked(serialService.sendSerialData).mockResolvedValue(4);
    ttyService.send('COM1', 'loan');
    ttyService.send('remote::lab::COM2', 'read');
    ttyService.send('remote::lab::COM3', 'ping');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(vi.mocked(serialService.sendSerialData).mock.calls.map(([a]) => a.portId)).toEqual(['remote::lab::COM3']);
    trafficStats.flushNow();
    // Remote TX traffic is accounted via host serial:external-tx, not locally duplicated.
    expect(useSystemStore.getState().trafficStats['remote::lab::COM3']).toBeUndefined();
    errorSpy.mockRestore();
  });

  it('logs and swallows send errors (no toast / no throw)', async () => {
    vi.mocked(serialService.sendSerialData).mockRejectedValue(new Error('port closed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ttyService.send('COM1', 'x')).resolves.toBeUndefined();
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(errorSpy).toHaveBeenCalled();
    // 失败后缓冲已清空——后续合批不受影响
    expect(ttyService.get('COM1')?.txBuffer).toBe('');
    errorSpy.mockRestore();
  });

  it('no-ops on empty text', async () => {
    await ttyService.send('COM1', '');
    expect(serialService.sendSerialData).not.toHaveBeenCalled();
  });

  it('detach flushes pending TX (port may stay connected, keys must not be lost)', async () => {
    vi.mocked(serialService.sendSerialData).mockResolvedValue(2);
    ttyService.send('COM1', 'ab');
    ttyService.detach('COM1');
    await drainMicrotasks();
    expect(serialService.sendSerialData).toHaveBeenCalledTimes(1);
    expect(serialService.sendSerialData).toHaveBeenCalledWith({
      portId: 'COM1',
      data: 'ab',
      isHex: false,
      appendLineEnding: 'None',
    });
    // detach 后状态重建，TX 字段归零
    expect(ttyService.get('COM1')?.txBuffer).toBe('');
    expect(ttyService.get('COM1')?.txTimerId).toBeNull();
  });

  it('disconnect drops pending TX (port is gone, sending would only fail)', async () => {
    ttyService.send('COM1', 'ab');
    ttyService.disconnect('COM1');
    vi.advanceTimersByTime(TX_COALESCE_MS);
    await drainMicrotasks();
    expect(serialService.sendSerialData).not.toHaveBeenCalled();
    expect(ttyService.get('COM1')?.txBuffer).toBe('');
  });
});

describe('ttyService — resize', () => {
  beforeEach(() => {
    useAppStore.setState({ ports: [] });
  });

  it('routes resize to git bash sim backend for GIT: ports', () => {
    useAppStore.setState({
      ports: [{ id: 'GIT:BASH', name: 'GIT:BASH', status: 'disconnected', type: 'sim', isHidden: false }],
    });
    ttyService.resize('GIT:BASH', 80, 24);
    expect(gitBashSimService.resizeGitBashSim).toHaveBeenCalledWith('GIT:BASH', 80, 24);
  });

  it('does not touch the backend for real serial ports', () => {
    useAppStore.setState({
      ports: [{ id: 'COM1', name: 'COM1', status: 'disconnected', type: 'real', isHidden: false }],
    });
    ttyService.resize('COM1', 80, 24);
    expect(gitBashSimService.resizeGitBashSim).not.toHaveBeenCalled();
  });

  it('does nothing when the port is unknown', () => {
    ttyService.resize('NOPE', 80, 24);
    expect(gitBashSimService.resizeGitBashSim).not.toHaveBeenCalled();
  });

  it('stores the last known size for reuse at open/resync', () => {
    ttyService.feed('COM1', [0x68]); // create state
    ttyService.resize('COM1', 132, 43);
    const state = ttyService.get('COM1');
    expect(state?.lastCols).toBe(132);
    expect(state?.lastRows).toBe(43);
  });

  it('ignores invalid sizes (NaN / non-positive) and does not store them', () => {
    ttyService.feed('COM1', [0x68]);
    ttyService.resize('COM1', Number.NaN, 43);
    ttyService.resize('COM1', 0, -1);
    ttyService.resize('COM1', 132, 43);
    const state = ttyService.get('COM1');
    expect(state?.lastCols).toBe(132); // 仅最后一次合法尺寸被记录
    expect(state?.lastRows).toBe(43);
    expect(gitBashSimService.resizeGitBashSim).not.toHaveBeenCalled();
  });

  it('resync pushes the stored size to the backend for GIT: ports', () => {
    useAppStore.setState({
      ports: [{ id: 'GIT:BASH', name: 'GIT:BASH', status: 'disconnected', type: 'sim', isHidden: false }],
    });
    ttyService.feed('GIT:BASH', [0x68]);
    ttyService.resize('GIT:BASH', 100, 30);
    vi.clearAllMocks();
    ttyService.resync('GIT:BASH');
    expect(gitBashSimService.resizeGitBashSim).toHaveBeenCalledWith('GIT:BASH', 100, 30);
  });

  it('resync is a no-op without a stored size or for non-GIT ports', () => {
    useAppStore.setState({
      ports: [
        { id: 'GIT:BASH', name: 'GIT:BASH', status: 'disconnected', type: 'sim', isHidden: false },
        { id: 'COM1', name: 'COM1', status: 'disconnected', type: 'real', isHidden: false },
      ],
    });
    ttyService.resync('GIT:BASH'); // 无 stored size
    ttyService.feed('COM1', [0x68]);
    ttyService.resize('COM1', 80, 24);
    vi.clearAllMocks();
    ttyService.resync('COM1'); // 非 GIT: 端口
    expect(gitBashSimService.resizeGitBashSim).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  ttyService.reset();
  trafficStats.reset();
  useSystemStore.setState({ trafficStats: {} });
  useAppStore.setState({ ports: [] });
});

afterEach(() => {
  ttyService.reset();
  vi.useRealTimers();
});