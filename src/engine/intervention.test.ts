/**
 * 实时接管注册表单测（阶段 D）。
 *
 * 覆盖：requestIntervention 挂起+事件、resolve 放行（resolved）、reject 放行（cancelled）、
 * 重复请求取代、cancelInterventionsForRun 按运行清理、reset 测试隔离。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  cancelInterventionsForRun,
  getPendingInterventions,
  hasPendingInterventions,
  rejectIntervention,
  requestIntervention,
  resetInterventions,
  resolveIntervention,
} from './intervention';
import { getRunBus, resetRunBus, type RunEvent } from './runEvents';

const req = {
  projectId: 'project-a',
  wfId: 'wfA',
  runId: 7,
  nodeId: 'n1',
  label: '节点一',
  typeId: 'ai.chat',
  message: '需要你审阅这个草稿',
  defaultResult: 'draft',
};

describe('requestIntervention 挂起与放行', () => {
  beforeEach(() => {
    resetRunBus();
    resetInterventions();
  });

  it('请求时 emit node.intervene 事件，resolve 放行出 resolved', async () => {
    const events: RunEvent[] = [];
    getRunBus().subscribe((e) => events.push(e));

    const p = requestIntervention(req);
    // 事件应带 wfId/runId/nodeId 三元组 + message 负载
    const ev = events.find((e) => e.kind === 'node.intervene');
    expect(ev).toBeTruthy();
    expect(ev!.wfId).toBe('wfA');
    expect(ev!.runId).toBe(7);
    expect(ev!.nodeId).toBe('n1');
    expect(ev!.payload?.message).toBe('需要你审阅这个草稿');
    expect(hasPendingInterventions()).toBe(true);
    expect(getPendingInterventions()[0]?.defaultResult).toBe('draft');

    const done = resolveIntervention(getPendingInterventions()[0]!, '用户改好的结果');
    expect(done).toBe(true);
    const r = await p;
    expect(r).toEqual({ kind: 'resolved', result: '用户改好的结果' });
    expect(hasPendingInterventions()).toBe(false);
  });

  it('reject 放行出 cancelled（带错误信息）', async () => {
    const p = requestIntervention(req);
    rejectIntervention(getPendingInterventions()[0]!, '人工取消');
    const r = await p;
    expect(r).toEqual({ kind: 'cancelled', error: '人工取消' });
  });

  it('对不存在的复合键 resolve/reject 返回 false', () => {
    expect(resolveIntervention({ ...req, requestId: 'missing' }, 'x')).toBe(false);
    expect(rejectIntervention({ ...req, requestId: 'missing' })).toBe(false);
  });

  it('重复请求取代旧请求：旧 Promise 被 reject，新请求保留', async () => {
    const p1 = requestIntervention(req);
    const p2 = requestIntervention({ ...req, message: '第二次请求' });
    await expect(p1).rejects.toThrow(/取代/);
    expect(getPendingInterventions().length).toBe(1);
    resolveIntervention(getPendingInterventions()[0]!, 'ok');
    const r2 = await p2;
    expect(r2).toEqual({ kind: 'resolved', result: 'ok' });
  });

  it('cancelInterventionsForRun 只取消指定运行，以 cancelled 正常放行', async () => {
    const pA = requestIntervention(req);
    const pB = requestIntervention({ ...req, wfId: 'wfB', nodeId: 'm1' });
    cancelInterventionsForRun(req.projectId, 'wfA', 7);
    const rA = await pA;
    expect(rA.kind).toBe('cancelled');
    // wfB 的请求仍在
    expect(getPendingInterventions().length).toBe(1);
    resolveIntervention(getPendingInterventions()[0]!, 'ok');
    const rB = await pB;
    expect(rB).toEqual({ kind: 'resolved', result: 'ok' });
  });

  it('复合键：两个工作流同 nodeId 并行挂起互不覆盖', async () => {
    const p1 = requestIntervention(req); // wfA/7/n1
    const p2 = requestIntervention({ ...req, wfId: 'wfB', runId: 8 }); // wfB/8/n1 同 nodeId
    expect(getPendingInterventions().length).toBe(2);
    resolveIntervention(getPendingInterventions()[0]!, 'A 的结果');
    resolveIntervention(getPendingInterventions()[0]!, 'B 的结果');
    expect(await p1).toEqual({ kind: 'resolved', result: 'A 的结果' });
    expect(await p2).toEqual({ kind: 'resolved', result: 'B 的结果' });
  });

  it('isolates equal workflow, run and node identifiers across projects', async () => {
    const a = requestIntervention(req);
    const b = requestIntervention({ ...req, projectId: 'project-b' });
    const [addressA, addressB] = getPendingInterventions();
    expect(addressA.requestId).not.toBe(addressB.requestId);
    expect(resolveIntervention({ ...addressA, projectId: 'project-b' }, 'wrong')).toBe(false);
    cancelInterventionsForRun('project-a', req.wfId, req.runId);
    expect((await a).kind).toBe('cancelled');
    expect(getPendingInterventions()).toEqual([addressB]);
    expect(resolveIntervention(addressB, 'right')).toBe(true);
    expect(await b).toEqual({ kind: 'resolved', result: 'right' });
  });

  it('cancels at abort and refuses an already aborted request', async () => {
    const controller = new AbortController();
    const result = requestIntervention(req, controller.signal);
    expect(getPendingInterventions()).toHaveLength(1);
    controller.abort();
    expect(getPendingInterventions()).toEqual([]);
    expect((await result).kind).toBe('cancelled');
    expect((await requestIntervention(req, controller.signal)).kind).toBe('cancelled');
    expect(getPendingInterventions()).toEqual([]);
  });

  it('reset 清空全部 pending 并 reject', async () => {
    const p = requestIntervention(req);
    resetInterventions();
    await expect(p).rejects.toThrow(/重置/);
    expect(hasPendingInterventions()).toBe(false);
  });
});
