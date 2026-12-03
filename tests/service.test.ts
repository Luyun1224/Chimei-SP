/**
 * 驗收情境自動化測試：與 Apps Script 共用同一份 service，僅替換 Repo / Calendar 為記憶體實作。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createService } from '../server/service';
import { createMemoryEnv, createMemoryRepo, createMockCalendar, emptyState, type MemoryState } from '../server/mock/memory';
import { computeProfile, computeStats } from '../shared/stats';
import { latestNotifications, notifyState, renderIndividual } from '../shared/template';
import type { ApiResponse, MutationResult, SessionInput } from '../shared/types';

const TODAY = '2026-11-10';
let state: MemoryState;
let cal: ReturnType<typeof createMockCalendar>;
let env: ReturnType<typeof createMemoryEnv>;
let svc: ReturnType<typeof createService>;

function ok<T>(r: ApiResponse<T>): T {
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.data;
}

beforeEach(() => {
  state = emptyState();
  cal = createMockCalendar();
  env = createMemoryEnv({ user: 'admin@chimei.org.tw', admins: ['admin@chimei.org.tw'], today: () => TODAY, now: () => `${TODAY}T09:00:00+08:00` });
  svc = createService({ repo: createMemoryRepo(state), env, calendar: cal.gateway });
  ok(svc.dispatch('settings.save', { patch: { calendarId: 'sp-hub@group.calendar.google.com' } }));
});

function addSp(name: string) {
  return ok(svc.dispatch('sp.save', { input: { name } })).sps![0];
}
function input(spIds: string[], over: Partial<SessionInput> = {}): SessionInput {
  return { date: '2026-11-11', unit: '醫學系 UGY', topic: '胸痛病史詢問', checkinTime: '08:00', startTime: '08:30', endTime: '11:30', location: '技能中心 3F 第二考場', spIds, ...over };
}
function createSession(spIds: string[], over: Partial<SessionInput> = {}, requestId = 'req-' + Math.random()) {
  return ok(svc.dispatch('session.save', { input: input(spIds, over), requestId })) as MutationResult;
}

describe('排程與 Sheets 資料結構', () => {
  it('新增 1 場、多名 SP：產生 1 筆 Session 與每位 SP 各 1 筆 Assignment', () => {
    const a = addSp('王小明'), b = addSp('李美華'), c = addSp('陳志強');
    const r = createSession([a.spId, b.spId, c.spId]);
    expect(state.tables.sessions).toHaveLength(1);
    expect(state.tables.assignments).toHaveLength(3);
    expect(state.tables.assignments.every((x) => x.sessionId === r.sessions![0].sessionId)).toBe(true);
    expect(state.tables.assignments.every((x) => x.verifyStatus === 'unverified' && x.approvedMinutes === null)).toBe(true);
    expect(state.tables.audit.some((x) => x.action === 'create' && x.entity === 'session')).toBe(true);
  });

  it('Calendar 僅建立 1 個事件，格式正確、使用 Asia/Taipei', () => {
    const a = addSp('王小明');
    const r = createSession([a.spId]);
    expect(cal.events).toHaveLength(1);
    const ev = cal.events[0];
    expect(ev.title).toBe('【SP演出】胸痛病史詢問｜醫學系 UGY');
    expect(ev.startIso).toBe('2026-11-11T08:30:00+08:00');
    expect(ev.endIso).toBe('2026-11-11T11:30:00+08:00');
    expect(ev.description).toContain('王小明');
    expect(ev.description).toContain('報到時間：08:00');
    expect(ev.description).toContain(r.sessions![0].sessionId);
    expect(r.sessions![0].syncStatus).toBe('synced');
    expect(r.sessions![0].calendarEventId).toBe(ev.eventId);
  });

  it('編輯時間會更新原事件，不重複建立', () => {
    const a = addSp('王小明');
    const s = createSession([a.spId]).sessions![0];
    const r = ok(svc.dispatch('session.save', { sessionId: s.sessionId, input: input([a.spId], { startTime: '09:00', endTime: '12:00' }), expectedVersion: s.version, requestId: 'edit-1' }));
    expect(cal.events).toHaveLength(1);
    expect(cal.ctl.calls.create).toBe(1);
    expect(cal.ctl.calls.update).toBe(1);
    expect(cal.events[0].startIso).toBe('2026-11-11T09:00:00+08:00');
    expect(r.sessions![0].calendarEventId).toBe(s.calendarEventId);
  });

  it('同一 requestId 重送不會產生重複排程（網路重試冪等）', () => {
    const a = addSp('王小明');
    createSession([a.spId], {}, 'same-req');
    createSession([a.spId], {}, 'same-req');
    expect(state.tables.sessions).toHaveLength(1);
    expect(cal.events).toHaveLength(1);
  });

  it('Google API 失敗：保留資料、標記失敗、重試後只有 1 個事件', () => {
    const a = addSp('王小明');
    cal.ctl.failNext = 1;
    const s = createSession([a.spId], {}, 'req-fail').sessions![0];
    expect(s.syncStatus).toBe('failed');
    expect(state.tables.sessions).toHaveLength(1);
    expect(cal.events).toHaveLength(0);
    // 使用者重送同一請求 → 不重複建立排程，且重試同步
    const again = createSession([a.spId], {}, 'req-fail').sessions![0];
    expect(state.tables.sessions).toHaveLength(1);
    expect(again.syncStatus).toBe('synced');
    expect(cal.events).toHaveLength(1);
  });

  it('事件已建立但回應逾時：重試以 sessionId 找回原事件，不重複建立', () => {
    const a = addSp('王小明');
    cal.ctl.failAfterCreate = 1;
    const s = createSession([a.spId]).sessions![0];
    expect(s.syncStatus).toBe('failed');
    expect(cal.events).toHaveLength(1);
    const r = ok(svc.dispatch('session.resync', { sessionId: s.sessionId })).sessions![0];
    expect(r.syncStatus).toBe('synced');
    expect(cal.events).toHaveLength(1);
  });

  it('取消排程：刪除 Calendar 事件、保留系統取消紀錄', () => {
    const a = addSp('王小明');
    const s = createSession([a.spId]).sessions![0];
    const r = ok(svc.dispatch('session.cancel', { sessionId: s.sessionId, reason: '課程延期', expectedVersion: s.version }));
    expect(cal.events).toHaveLength(0);
    expect(r.sessions![0].status).toBe('cancelled');
    expect(r.sessions![0].syncStatus).toBe('removed');
    expect(state.tables.sessions).toHaveLength(1);
    expect(state.tables.assignments[0].attendance).toBe('cancelled');
  });

  it('版本衝突：他人已修改時拒絕覆寫', () => {
    const a = addSp('王小明');
    const s = createSession([a.spId]).sessions![0];
    ok(svc.dispatch('session.save', { sessionId: s.sessionId, input: input([a.spId], { note: 'A' }), expectedVersion: s.version, requestId: 'x1' }));
    const r = svc.dispatch('session.save', { sessionId: s.sessionId, input: input([a.spId], { note: 'B' }), expectedVersion: s.version, requestId: 'x2' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('VERSION_CONFLICT');
  });

  it('日期與時間邏輯檢查', () => {
    const a = addSp('王小明');
    const r = svc.dispatch('session.save', { input: input([a.spId], { startTime: '10:00', endTime: '09:00' }), requestId: 'bad' });
    expect(r.ok).toBe(false);
    const r2 = svc.dispatch('session.save', { input: input([a.spId], { checkinTime: '09:00', startTime: '08:30' }), requestId: 'bad2' });
    expect(r2.ok).toBe(false);
    const r3 = svc.dispatch('session.save', { input: input([a.spId], { date: '2026-02-30' }), requestId: 'bad3' });
    expect(r3.ok).toBe(false);
  });
});

describe('排程中直接輸入 SP 姓名', () => {
  it('未建檔姓名自動建立 SP；同名既有 SP 沿用；同一天可有多場不同教案', () => {
    const a = addSp('王小明');
    const r = ok(svc.dispatch('session.save', { input: { ...input([]), newSpNames: ['郭志鴻', '王小明', '郭志鴻'] }, requestId: 'n-1' }));
    expect(state.tables.sps.map((p) => p.name).sort()).toEqual(['王小明', '郭志鴻']);
    expect(r.assignments).toHaveLength(2);
    expect(r.assignments!.some((x) => x.spId === a.spId)).toBe(true);
    expect(r.sps!.some((p) => p.name === '郭志鴻')).toBe(true);
    // 同一天、不同教案、不同時段
    ok(svc.dispatch('session.save', { input: { ...input([]), topic: '糖尿病衛教', checkinTime: '13:00', startTime: '13:30', endTime: '15:00', newSpNames: ['郭志鴻', '林小華'] }, requestId: 'n-2', confirm: true }));
    expect(state.tables.sessions).toHaveLength(2);
    expect(state.tables.sps).toHaveLength(3);
    // 沒有任何 SP 時仍需提示
    expect(svc.dispatch('session.save', { input: { ...input([]), newSpNames: [] }, requestId: 'n-3' }).ok).toBe(false);
  });
});

describe('同一場次多個教案', () => {
  it('每個教案各自的 SP 產生明細並記錄教案；編輯可增減教案；統計依明細教案', () => {
    const r = ok(svc.dispatch('session.save', { input: { ...input([]), topic: undefined, cases: [
      { topic: '胸痛病史詢問', spIds: [], newSpNames: ['甲', '乙'] },
      { topic: '腹痛身體檢查', spIds: [], newSpNames: ['丙'] },
    ] }, requestId: 'm-1' }));
    const s = r.sessions![0];
    expect(s.topic).toBe('胸痛病史詢問、腹痛身體檢查');
    expect(state.tables.assignments.map((a) => `${a.spNameSnapshot}:${a.topic}`).sort()).toEqual(['丙:腹痛身體檢查', '乙:胸痛病史詢問', '甲:胸痛病史詢問']);
    expect(cal.events).toHaveLength(1);
    expect(cal.events[0].description).toContain('・腹痛身體檢查：丙');

    // 編輯：乙改演腹痛、刪除甲、新增第三個教案
    const ids = Object.fromEntries(state.tables.sps.map((p) => [p.name, p.spId]));
    ok(svc.dispatch('session.save', { sessionId: s.sessionId, expectedVersion: s.version, requestId: 'm-2', input: { ...input([]), topic: undefined, cases: [
      { topic: '腹痛身體檢查', spIds: [ids['丙'], ids['乙']] },
      { topic: '壞消息告知', spIds: [], newSpNames: ['丁'] },
    ] } }));
    const live = state.tables.assignments.filter((a) => !a.isDeleted).map((a) => `${a.spNameSnapshot}:${a.topic}`).sort();
    expect(live).toEqual(['丁:壞消息告知', '丙:腹痛身體檢查', '乙:腹痛身體檢查']);
    expect(cal.events).toHaveLength(1);
    expect(state.tables.sessions[0].topic).toBe('腹痛身體檢查、壞消息告知');

    // 同一場次重複教案名稱 → 驗證錯誤
    expect(svc.dispatch('session.save', { input: { ...input([]), cases: [{ topic: 'A', spIds: [ids['甲']] }, { topic: 'A', spIds: [ids['乙']] }] }, requestId: 'm-3' }).ok).toBe(false);
  });

  it('日曆未設定時儲存為「未設定」，設定後可批次排入', () => {
    ok(svc.dispatch('settings.save', { patch: { calendarId: '' } }));
    const a = addSp('甲');
    createSession([a.spId]);
    ok(svc.dispatch('session.save', { input: input([a.spId], { checkinTime: '13:00', startTime: '13:30', endTime: '15:00', topic: '糖尿病衛教' }), requestId: 'cal-2', confirm: true }));
    expect(state.tables.sessions.every((x) => x.syncStatus === 'disabled')).toBe(true);
    expect(svc.dispatch('session.resyncAll', {}).ok).toBe(false);
    ok(svc.dispatch('settings.save', { patch: { calendarId: 'primary' } }));
    const r = ok(svc.dispatch('session.resyncAll', {}));
    expect(r.synced).toBe(2);
    expect(r.remaining).toBe(0);
    expect(cal.events).toHaveLength(2);
    expect(ok(svc.dispatch('session.resyncAll', {})).synced).toBe(0); // 已同步者不重複建立
    // 過去的排程（如歷史匯入）不補排
    ok(svc.dispatch('settings.save', { patch: { calendarId: '' } }));
    createSession([a.spId], { date: '2026-11-01', topic: '過去' });
    ok(svc.dispatch('settings.save', { patch: { calendarId: 'primary' } }));
    expect(ok(svc.dispatch('session.resyncAll', {})).synced).toBe(0);
    expect(cal.events).toHaveLength(2);
  });
});

describe('一次建立多個日期', () => {
  it('相同時間、教案與 SP 建立多個日期；重送不重複；日曆各一個事件', () => {
    const a = addSp('甲');
    const req = { input: input([a.spId], { date: '2026-11-12' }), requestId: 'md-1', extraDates: ['2026-11-19', '2026-11-26', '2026-11-12'] };
    const r = ok(svc.dispatch('session.save', req));
    expect(r.sessions!.map((x) => x.date)).toEqual(['2026-11-12', '2026-11-19', '2026-11-26']);
    expect(state.tables.sessions).toHaveLength(3);
    expect(state.tables.assignments).toHaveLength(3);
    expect(cal.events).toHaveLength(3);
    ok(svc.dispatch('session.save', req));
    expect(state.tables.sessions).toHaveLength(3);
    expect(cal.events).toHaveLength(3);
  });

  it('多日期中有衝突時列出日期；deferSync 先寫入不同步，之後 resync', () => {
    const a = addSp('甲');
    createSession([a.spId], { date: '2026-11-19' });
    const res = svc.dispatch('session.save', { input: input([a.spId], { date: '2026-11-12', topic: '另一個教案' }), requestId: 'md-2', extraDates: ['2026-11-19'] });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(JSON.stringify(res.error.details)).toContain('11/19');
    const r = ok(svc.dispatch('session.save', { input: input([a.spId], { date: '2026-11-12', topic: '另一個教案' }), requestId: 'md-2', extraDates: ['2026-11-19'], confirm: true, deferSync: true }));
    expect(r.sessions!.every((x) => x.syncStatus === 'pending')).toBe(true);
    expect(cal.events).toHaveLength(1);
    for (const x of r.sessions!) ok(svc.dispatch('session.resync', { sessionId: x.sessionId }));
    expect(cal.events).toHaveLength(3);
    expect(svc.dispatch('session.save', { input: input([a.spId]), requestId: 'md-3', extraDates: ['2026-13-01'] }).ok).toBe(false);
  });
});

describe('衝突與重複偵測', () => {
  it('同一 SP 同時段排程衝突需確認', () => {
    const a = addSp('王小明');
    createSession([a.spId]);
    const r = svc.dispatch('session.save', { input: input([a.spId], { unit: '護理部', topic: '糖尿病衛教', checkinTime: '10:30', startTime: '11:00', endTime: '12:00' }), requestId: 'c1' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('NEEDS_CONFIRMATION');
      expect(JSON.stringify(r.error.details)).toContain('conflict');
    }
    const r2 = svc.dispatch('session.save', { input: input([a.spId], { unit: '護理部', topic: '糖尿病衛教', checkinTime: '10:30', startTime: '11:00', endTime: '12:00' }), requestId: 'c1', confirm: true });
    expect(r2.ok).toBe(true);
  });

  it('不同時段不視為衝突（但會提醒同日多場）；相同內容重複登錄會提醒', () => {
    const a = addSp('王小明'), b = addSp('李美華');
    createSession([a.spId]);
    const later = input([a.spId], { checkinTime: '13:00', startTime: '13:30', endTime: '15:00' });
    const r1 = svc.dispatch('session.save', { input: later, requestId: 'n1' });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      const ws = (r1.error.details as { warnings: { type: string; message: string }[] }).warnings;
      expect(ws.map((w) => w.type)).toEqual(['same_day']);
      expect(ws[0].message).toContain('王小明 當天另有一場');
      expect(ws[0].message).toContain('08:30–11:30');
    }
    expect(svc.dispatch('session.save', { input: later, requestId: 'n1', confirm: true }).ok).toBe(true);
    const dup = svc.dispatch('session.save', { input: input([b.spId]), requestId: 'd1' });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(JSON.stringify(dup.error.details)).toContain('duplicate');
  });
});

describe('LINE 人工提醒', () => {
  it('複製文字不會改變狀態；人工標記會保存，排程異動後提示重新通知', () => {
    const a = addSp('王小明');
    const s = createSession([a.spId]).sessions![0];
    const asg = state.tables.assignments[0];
    const text = renderIndividual(svc.getSettings().individualTemplate, s, '王小明', TODAY);
    expect(text).toContain('明日');
    expect(text).toContain('08:30–11:30');
    expect(state.tables.notifications).toHaveLength(0); // 產生文字不寫入任何紀錄

    ok(svc.dispatch('notify.mark', { assignmentIds: [asg.assignmentId], status: 'notified' }));
    let latest = latestNotifications(state.tables.notifications).get(asg.assignmentId);
    expect(latest?.markedBy).toBe('admin@chimei.org.tw');
    expect(notifyState(latest, state.tables.sessions[0], state.tables.assignments[0])).toBe('notified');

    ok(svc.dispatch('session.save', { sessionId: s.sessionId, input: input([a.spId], { checkinTime: '07:30' }), expectedVersion: s.version, requestId: 'e' }));
    latest = latestNotifications(state.tables.notifications).get(asg.assignmentId);
    expect(notifyState(latest, state.tables.sessions[0], state.tables.assignments[0])).toBe('needs_renotify');
  });
});

describe('出席與時數核定', () => {
  it('3 名 SP 各 3 小時：1 場、3 人次、9 人時；排程本身不計入實績', () => {
    const ids = ['甲', '乙', '丙'].map((n) => addSp(n).spId);
    const s = createSession(ids, { date: '2026-11-09', startTime: '09:00', endTime: '12:00' }).sessions![0];
    const data = () => ({ sessions: state.tables.sessions, assignments: state.tables.assignments, sps: state.tables.sps });
    expect(computeStats(data(), { year: 2026 }, TODAY).personTimes).toBe(0);

    // 未標記完成不可核定
    const a0 = state.tables.assignments[0];
    const bad = svc.dispatch('assignment.verify', { assignmentId: a0.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '12:00', approvedMinutes: 180, expectedVersion: a0.version });
    expect(bad.ok).toBe(false);

    ok(svc.dispatch('session.complete', { sessionId: s.sessionId, expectedVersion: s.version }));
    for (const a of [...state.tables.assignments])
      ok(svc.dispatch('assignment.verify', { assignmentId: a.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '12:00', approvedMinutes: 180, expectedVersion: a.version }));
    const st = computeStats(data(), { year: 2026 }, TODAY);
    expect(st.sessions).toBe(1);
    expect(st.personTimes).toBe(3);
    expect(st.minutes).toBe(540);
    expect(st.activeSps).toBe(3);
    expect(computeProfile(data(), ids[0], 2026).yearMinutes).toBe(180);
  });

  it('缺席與取消不計入成果；同場次不同 SP 可有不同時數；更正需原因並留稽核', () => {
    const ids = ['甲', '乙', '丙'].map((n) => addSp(n).spId);
    const s = createSession(ids, { date: '2026-11-09', startTime: '09:00', endTime: '12:00' }).sessions![0];
    ok(svc.dispatch('session.complete', { sessionId: s.sessionId, expectedVersion: s.version }));
    const [a, b, c] = state.tables.assignments;
    ok(svc.dispatch('assignment.verify', { assignmentId: a.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '12:00', approvedMinutes: 180, expectedVersion: a.version }));
    ok(svc.dispatch('assignment.verify', { assignmentId: b.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '10:30', approvedMinutes: 90, expectedVersion: b.version }));
    ok(svc.dispatch('assignment.verify', { assignmentId: c.assignmentId, attendance: 'absent', expectedVersion: c.version }));
    const data = () => ({ sessions: state.tables.sessions, assignments: state.tables.assignments, sps: state.tables.sps });
    let st = computeStats(data(), { year: 2026 }, TODAY);
    expect(st.personTimes).toBe(2);
    expect(st.minutes).toBe(270);

    const cur = state.tables.assignments.find((x) => x.assignmentId === b.assignmentId)!;
    const noReason = svc.dispatch('assignment.verify', { assignmentId: cur.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '11:00', approvedMinutes: 120, expectedVersion: cur.version });
    expect(noReason.ok).toBe(false);
    ok(svc.dispatch('assignment.verify', { assignmentId: cur.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '11:00', approvedMinutes: 120, expectedVersion: cur.version, reason: '簽到表更正' }));
    st = computeStats(data(), { year: 2026 }, TODAY);
    expect(st.minutes).toBe(300);
    expect(state.tables.audit.some((x) => x.action === 'correct' && x.note === '簽到表更正')).toBe(true);

    // 核定分鐘不可超過實際時間
    const over = state.tables.assignments.find((x) => x.assignmentId === a.assignmentId)!;
    expect(svc.dispatch('assignment.verify', { assignmentId: over.assignmentId, attendance: 'present', actualStart: '09:00', actualEnd: '10:00', approvedMinutes: 90, expectedVersion: over.version, reason: 'x' }).ok).toBe(false);
  });

  it('已取消排程不計入；未到日期不可完成', () => {
    const a = addSp('甲');
    const future = createSession([a.spId], { date: '2026-12-01' }).sessions![0];
    expect(svc.dispatch('session.complete', { sessionId: future.sessionId, expectedVersion: future.version }).ok).toBe(false);
    ok(svc.dispatch('session.cancel', { sessionId: future.sessionId, reason: '取消', expectedVersion: future.version }));
    const st = computeStats({ sessions: state.tables.sessions, assignments: state.tables.assignments, sps: state.tables.sps }, { year: 2026 }, TODAY);
    expect(st.personTimes).toBe(0);
    expect(st.statusCounts.cancelled).toBe(1);
  });

  it('SP 改名不影響歷史關聯', () => {
    const a = addSp('王小明');
    createSession([a.spId], { date: '2026-11-09' });
    ok(svc.dispatch('sp.save', { spId: a.spId, input: { name: '王曉明' }, expectedVersion: a.version }));
    expect(state.tables.assignments[0].spId).toBe(a.spId);
    expect(state.tables.sps[0].name).toBe('王曉明');
  });
});

describe('SP 名冊欄位', () => {
  it('名冊欄位存取與年齡／年資計算', async () => {
    const r = ok(svc.dispatch('sp.save', { input: { name: '黃 惠玲', gender: '女', birthday: '52/11/12', firstCertYear: '101', assocCert: '113-115', certNo: '(113)0377', role: 'SP', level: 'SP2', certStatus: '符合', isMember: '是' } }));
    const p = r.sps![0];
    expect(p.name).toBe('黃惠玲');
    expect(p.birthday).toBe('52.11.12');
    const { ageOf, seniorityOf } = await import('../shared/validate');
    expect(ageOf(p.birthday, '2026-11-10')).toBe('63'); // 115 − 52
    expect(seniorityOf(p.firstCertYear, '2026-11-10')).toBe('14');
    expect(svc.dispatch('sp.save', { input: { name: 'X', birthday: '1963-11-12x' } }).ok).toBe(false);
  });
});

describe('認證到期篩選', () => {
  it('到期年與分類', async () => {
    const { certExpiryYear, expiryBucket, isCertified } = await import('../shared/validate');
    expect(certExpiryYear('113-115')).toBe(115);
    expect(certExpiryYear('')).toBeNull();
    expect(expiryBucket('110-112', '2026-11-10')).toBe('expired');
    expect(expiryBucket('113-115', '2026-11-10')).toBe('thisYear');
    expect(expiryBucket('114-116', '2026-11-10')).toBe('nextYear');
    expect(expiryBucket('115-117', '2026-11-10')).toBe('later');
    expect(isCertified({ assocCert: '113-115', certNo: '', certStatus: '符合' })).toBe(true);
    expect(isCertified({ assocCert: '', certNo: '', certStatus: '尚未認證' })).toBe(false);
  });

  it('認證期間：115-117 視為民國 115～117 三年；只填到期年時往前推三年', async () => {
    const { certPeriod } = await import('../shared/validate');
    expect(certPeriod('115-117')).toEqual({ start: 115, end: 117 });
    expect(certPeriod('115～117')).toEqual({ start: 115, end: 117 });
    expect(certPeriod('117')).toEqual({ start: 115, end: 117 });
    expect(certPeriod('')).toBeNull();
  });

  it('核定時數依學會認證期間三年合計，達 4 小時即符合', async () => {
    const { computeCertHours } = await import('../shared/stats');
    const sp = (spId: string, assocCert: string) => ({ spId, assocCert }) as never;
    const ses = (sessionId: string, date: string) => ({ sessionId, date, status: 'completed', isDeleted: false }) as never;
    const asg = (spId: string, sessionId: string, approvedMinutes: number) =>
      ({ spId, sessionId, approvedMinutes, verifyStatus: 'verified', attendance: 'present', isDeleted: false }) as never;
    const data = {
      sps: [sp('A', '115-117'), sp('B', '115-117'), sp('C', '')],
      // 2025＝民國 114（期間外）、2026＝115、2028＝117、2029＝118（期間外）
      sessions: [ses('s114', '2025-06-01'), ses('s115', '2026-03-01'), ses('s117', '2028-05-01'), ses('s118', '2029-01-01')],
      assignments: [
        asg('A', 's114', 600), asg('A', 's115', 120), asg('A', 's117', 120), asg('A', 's118', 600),
        asg('B', 's115', 180),
        asg('C', 's114', 300), asg('C', 's115', 60),
      ],
    };
    const r = computeCertHours(data, '2026-11-10');
    expect(r.get('A')).toMatchObject({ start: 115, end: 117, fromCert: true, minutes: 240, personTimes: 2, met: true });
    expect(r.get('B')).toMatchObject({ minutes: 180, met: false });
    // 無認證期間：以今年（115）計，不判斷是否達標
    expect(r.get('C')).toMatchObject({ start: 115, end: 115, fromCert: false, minutes: 60, met: null });
  });
});

describe('權限', () => {
  it('未登入與未授權帳號無法存取資料', () => {
    env.setUser('');
    const r1 = svc.dispatch('bootstrap', {});
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.code).toBe('UNAUTHENTICATED');
    env.setUser('stranger@gmail.com');
    const r2 = svc.dispatch('bootstrap', {});
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('FORBIDDEN');
    const r3 = svc.dispatch('sp.save', { input: { name: 'x' } });
    expect(r3.ok).toBe(false);
  });
});

describe('演出費計算', () => {
  it('每滿 1 小時 500；未滿 1 小時超過 15 分加 250', async () => {
    const { feeFor, feeRule } = await import('../shared/fee');
    const r = feeRule({});
    expect(feeFor(60, r)).toBe(500);
    expect(feeFor(75, r)).toBe(500);
    expect(feeFor(76, r)).toBe(750);
    expect(feeFor(150, r)).toBe(1250);
    expect(feeFor(170, r)).toBe(1250);
    expect(feeFor(14, r)).toBe(0);
    expect(feeFor(30, r)).toBe(250);
    expect(feeFor(270, r)).toBe(2250);
    expect(feeFor(90, feeRule({ feeHourly: 600, feeHalf: 300, feeThresholdMinutes: 0 }))).toBe(900);
  });
});

describe('SP 尋找中', () => {
  it('教案可只標記尋找中（尚無 SP）；之後編輯加入 SP 並清除尋找中', () => {
    const r = ok(svc.dispatch('session.save', { input: { ...input([]), cases: [
      { topic: '氣切', spIds: [], seeking: 1 },
      { topic: '心導管', spIds: [], newSpNames: ['陳英斌'], seeking: 1 },
    ] }, requestId: 'sk-1' }));
    const s = r.sessions![0];
    expect(s.seeking).toBe('氣切×1、心導管×1');
    expect(s.topic).toBe('氣切、心導管');
    expect(state.tables.assignments).toHaveLength(1);
    expect(cal.events[0].description).toContain('SP 尋找中：氣切×1、心導管×1');
    // 沒有 SP 也沒勾尋找中 → 驗證錯誤
    expect(svc.dispatch('session.save', { input: { ...input([]), cases: [{ topic: 'X', spIds: [] }] }, requestId: 'sk-2' }).ok).toBe(false);
    // 找到 SP 後編輯
    const ids = Object.fromEntries(state.tables.sps.map((p) => [p.name, p.spId]));
    const r2 = ok(svc.dispatch('session.save', { sessionId: s.sessionId, expectedVersion: s.version, requestId: 'sk-3', input: { ...input([]), cases: [
      { topic: '氣切', spIds: [], newSpNames: ['郭志鴻'] },
      { topic: '心導管', spIds: [ids['陳英斌']] },
    ] } }));
    expect(r2.sessions![0].seeking).toBe('');
    expect(state.tables.assignments.filter((a) => !a.isDeleted)).toHaveLength(2);
  });
});

describe('演出類型', () => {
  it('排程記錄演出類型；新類型自動加入選項；年度統計依類型計算場次，舊資料為「未分類」', () => {
    const a = addSp('王小明'), b = addSp('李美華');
    expect(svc.getSettings().categories).toEqual(['OSCE', '醫病溝通', '影片拍攝', '急診演習', 'TRM急救訓練', '超音波演練', '院外演出', '其他']);
    const s1 = createSession([a.spId, b.spId], { date: '2026-11-03', category: 'OSCE' }).sessions![0];
    const s2 = createSession([a.spId], { date: '2026-11-04', category: 'OSCE', startTime: '13:00', endTime: '15:00', checkinTime: '12:30' }).sessions![0];
    const s3 = createSession([b.spId], { date: '2026-11-05', category: '醫病溝通' }).sessions![0];
    const s4 = createSession([a.spId], { date: '2026-11-06', category: '高擬真模擬' }).sessions![0];
    const s5 = createSession([b.spId], { date: '2026-11-07' }).sessions![0];
    expect(s1.category).toBe('OSCE');
    expect(state.tables.sessions.find((x) => x.sessionId === s3.sessionId)?.category).toBe('醫病溝通');
    expect(svc.getSettings().categories).toContain('高擬真模擬');
    expect(cal.events.find((e) => e.description.includes(s1.sessionId))?.description).toContain('演出類型：OSCE');
    for (const s of [s1, s2, s3, s4, s5]) ok(svc.dispatch('session.verifyAllAsScheduled', { sessionId: s.sessionId }));

    const st = computeStats({ sessions: state.tables.sessions, assignments: state.tables.assignments, sps: state.tables.sps }, { year: 2026 }, TODAY);
    const row = (k: string) => st.byCategory.find((r) => r.key === k);
    expect(row('OSCE')).toMatchObject({ sessions: 2, personTimes: 3, minutes: 180 * 2 + 120 });
    expect(row('醫病溝通')).toMatchObject({ sessions: 1, personTimes: 1 });
    expect(row('高擬真模擬')?.sessions).toBe(1);
    expect(row('未分類')?.sessions).toBe(1);
    expect(st.byCategory[0].key).toBe('OSCE');
    expect(computeStats({ sessions: state.tables.sessions, assignments: state.tables.assignments, sps: state.tables.sps }, { year: 2026, category: 'OSCE' }, TODAY).sessions).toBe(2);

    // 編輯可更改類型
    const cur = state.tables.sessions.find((x) => x.sessionId === s5.sessionId)!;
    const r = ok(svc.dispatch('session.save', { sessionId: cur.sessionId, input: input([b.spId], { date: '2026-11-07', category: '院外演出' }), expectedVersion: cur.version, requestId: 'edit-cat' }));
    expect(r.sessions![0].category).toBe('院外演出');
  });
});

describe('教案分段時間（同一場各教案演出時間不同）', () => {
  function multi(over: Record<string, unknown> = {}) {
    const a = addSp('王小明'), b = addSp('李美華');
    const r = ok(svc.dispatch('session.save', { requestId: 'ct-' + Math.random(), input: { ...input([]), topic: undefined, startTime: '08:30', endTime: '11:30', cases: [
      { topic: '胸痛', spIds: [a.spId], startTime: '08:30', endTime: '09:30' },
      { topic: '腹痛', spIds: [b.spId], startTime: '08:30', endTime: '10:30' },
      { topic: '頭痛', spIds: [a.spId], startTime: '08:30', endTime: '11:30' },
    ], ...over } }));
    return { a, b, s: r.sessions![0] };
  }

  it('只記錄與整場不同的教案時段，並寫入日曆說明', () => {
    const { s } = multi();
    expect(s.caseTimes).toBe('胸痛 08:30-09:30；腹痛 08:30-10:30');
    expect(cal.events[0].description).toContain('胸痛（08:30–09:30）：王小明');
    expect(cal.events[0].description).toContain('頭痛：王小明');
  });

  it('依預定時間批次核定時，各教案以自己的時段計算分鐘數', () => {
    const { s } = multi({ date: TODAY });
    ok(svc.dispatch('session.verifyAllAsScheduled', { sessionId: s.sessionId }));
    const mins = Object.fromEntries(state.tables.assignments.map((x) => [x.topic, x.approvedMinutes]));
    expect(mins).toEqual({ 胸痛: 60, 腹痛: 120, 頭痛: 180 });
    const chest = state.tables.assignments.find((x) => x.topic === '胸痛')!;
    expect([chest.actualStart, chest.actualEnd]).toEqual(['08:30', '09:30']);
  });

  it('個別 LINE 通知帶入該教案的時段', () => {
    const { s } = multi();
    const text = renderIndividual(svc.getSettings().individualTemplate, s, '王小明', TODAY, '胸痛');
    expect(text).toContain('08:30–09:30');
  });

  it('教案時段超出整場時間或結束早於開始時拒絕', () => {
    const a = addSp('王小明');
    const bad = (startTime: string, endTime: string) =>
      svc.dispatch('session.save', { requestId: 'ct-bad-' + startTime + endTime, input: { ...input([]), topic: undefined, cases: [{ topic: 'X', spIds: [a.spId], startTime, endTime }] } });
    expect(bad('08:00', '09:00').ok).toBe(false);
    expect(bad('10:00', '12:00').ok).toBe(false);
    expect(bad('10:00', '09:00').ok).toBe(false);
    expect(bad('10:00', '').ok).toBe(false);
  });

  it('沒有分段的排程，通知指紋與原本相同（不會誤判需重新通知）', () => {
    const a = addSp('王小明');
    const s = createSession([a.spId]).sessions![0];
    expect(s.caseTimes).toBe('');
    const asg = state.tables.assignments[0];
    ok(svc.dispatch('notify.mark', { assignmentIds: [asg.assignmentId], status: 'notified' }));
    const latest = latestNotifications(state.tables.notifications).get(asg.assignmentId);
    expect(notifyState(latest, s, asg)).toBe('notified');
  });
});

describe('同一 SP 同日多場提醒', () => {
  it('不同 SP 同一天不提醒；關閉設定後不再提醒（時段重疊仍提醒）', () => {
    const a = addSp('王小明'), b = addSp('李美華');
    createSession([a.spId]);
    expect(svc.dispatch('session.save', { input: input([b.spId], { checkinTime: '13:00', startTime: '13:30', endTime: '15:00' }), requestId: 'sd-1' }).ok).toBe(true);
    ok(svc.dispatch('settings.save', { patch: { sameDayWarning: false } }));
    expect(svc.dispatch('session.save', { input: input([a.spId], { checkinTime: '16:00', startTime: '16:00', endTime: '17:00', topic: 'X' }), requestId: 'sd-2' }).ok).toBe(true);
    const overlap = svc.dispatch('session.save', { input: input([a.spId], { checkinTime: '09:00', startTime: '09:00', endTime: '10:00', topic: 'Y' }), requestId: 'sd-3' });
    expect(overlap.ok).toBe(false);
    if (!overlap.ok) expect(JSON.stringify(overlap.error.details)).toContain('conflict');
  });

  it('已取消的場次不列入同日提醒', () => {
    const a = addSp('王小明');
    const s = createSession([a.spId]).sessions![0];
    ok(svc.dispatch('session.cancel', { sessionId: s.sessionId, reason: '單位取消', expectedVersion: s.version }));
    expect(svc.dispatch('session.save', { input: input([a.spId], { checkinTime: '13:00', startTime: '13:30', endTime: '15:00' }), requestId: 'sd-4' }).ok).toBe(true);
  });
});

describe('共識演練費（單位約 SP 提前共識演練）', () => {
  it('每小時 200 元，依時數按比例計算；可在設定調整', async () => {
    const { feeRule, rehearsalFeeFor } = await import('../shared/fee');
    const r = feeRule({});
    expect(r.rehearsalHourly).toBe(200);
    expect(rehearsalFeeFor(60, r)).toBe(200);
    expect(rehearsalFeeFor(90, r)).toBe(300);
    expect(rehearsalFeeFor(120, r)).toBe(400);
    expect(rehearsalFeeFor(0, r)).toBe(0);
    expect(rehearsalFeeFor(60, feeRule({ rehearsalHourly: 300 }))).toBe(300);
    expect(svc.getSettings().rehearsalHourly).toBe(200);
  });

  it('新增排程時逐位設定共識演練時數（含直接輸入的新 SP），未填者為 0', () => {
    const a = addSp('王小明'), b = addSp('李美華');
    ok(svc.dispatch('session.save', { requestId: 'rh-1', input: { ...input([]), topic: undefined, cases: [
      { topic: '胸痛', spIds: [a.spId, b.spId], newSpNames: ['張新人'], rehearsal: { [a.spId]: 120, 張新人: 90 } },
    ] } }));
    const byName = Object.fromEntries(state.tables.assignments.map((x) => [x.spNameSnapshot, x.rehearsalMinutes]));
    expect(byName).toEqual({ 王小明: 120, 李美華: 0, 張新人: 90 });
    const log = state.tables.audit.find((x) => x.entity === 'session' && x.action === 'create')!;
    expect(log.after).toContain('王小明 120 分鐘');
  });

  it('編輯排程可修改或移除共識演練時數，不會重建明細', () => {
    const a = addSp('王小明');
    const s = ok(svc.dispatch('session.save', { requestId: 'rh-2', input: { ...input([]), topic: undefined, cases: [{ topic: '胸痛', spIds: [a.spId], rehearsal: { [a.spId]: 60 } }] } })).sessions![0];
    const before = state.tables.assignments[0];
    const s2 = ok(svc.dispatch('session.save', { sessionId: s.sessionId, expectedVersion: s.version, requestId: 'rh-2e', input: { ...input([]), topic: undefined, cases: [{ topic: '胸痛', spIds: [a.spId], rehearsal: { [a.spId]: 150 } }] } })).sessions![0];
    expect(state.tables.assignments).toHaveLength(1);
    expect(state.tables.assignments[0].assignmentId).toBe(before.assignmentId);
    expect(state.tables.assignments[0].rehearsalMinutes).toBe(150);
    ok(svc.dispatch('session.save', { sessionId: s.sessionId, expectedVersion: s2.version, requestId: 'rh-2f', input: { ...input([]), topic: undefined, cases: [{ topic: '胸痛', spIds: [a.spId] }] } }));
    expect(state.tables.assignments[0].rehearsalMinutes).toBe(0);
  });

  it('共識演練時數不合法時拒絕', () => {
    const a = addSp('王小明');
    const bad = (m: unknown) => svc.dispatch('session.save', { requestId: 'rh-bad-' + String(m), input: { ...input([]), topic: undefined, cases: [{ topic: 'X', spIds: [a.spId], rehearsal: { [a.spId]: m as number } }] } });
    expect(bad(-30).ok).toBe(false);
    expect(bad(2000).ok).toBe(false);
    expect(bad(12.5).ok).toBe(false);
    expect(bad(60).ok).toBe(true);
  });

  it('請款清單：共識演練費另列一筆；演出缺席仍列入，排程取消不列入', async () => {
    const { feeLine, feeRule, rehearsalLine } = await import('../shared/fee');
    const rule = feeRule(svc.getSettings());
    const a = addSp('王小明'), b = addSp('李美華');
    const s = ok(svc.dispatch('session.save', { requestId: 'rh-3', input: { ...input([]), topic: undefined, date: TODAY, cases: [{ topic: '胸痛', spIds: [a.spId, b.spId], rehearsal: { [a.spId]: 90 } }] } })).sessions![0];
    const [x, y] = state.tables.assignments;
    const r = rehearsalLine(x, s, '王小明', rule)!;
    expect(r).toMatchObject({ kind: 'rehearsal', minutes: 90, fee: 300, topic: '胸痛' });
    expect(feeLine(x, s, '王小明', rule)!.kind).toBe('performance');
    expect(rehearsalLine(y, s, '李美華', rule)).toBeNull();
    // 演出當天缺席：演出費不列入，共識演練費仍列入
    expect(feeLine({ ...x, attendance: 'absent' }, s, '', rule)).toBeNull();
    expect(rehearsalLine({ ...x, attendance: 'absent' }, s, '', rule)?.fee).toBe(300);
    expect(rehearsalLine(x, { ...s, status: 'cancelled' }, '', rule)).toBeNull();
    expect(rehearsalLine(x, { ...s, isDeleted: true }, '', rule)).toBeNull();
  });
});
