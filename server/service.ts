/**
 * 業務邏輯（與執行環境無關）。Apps Script 與本機示範模式共用同一份程式，確保行為一致、可單元測試。
 */
import type {
  ActionName, ApiActions, ApiResponse, Assignment, AuditEntry, NotificationEntry, SP, Session,
  Settings, Warning,
} from '../shared/types';
import { AppError, clean, validateSessionInput, validateSpInput, validateVerifyInput, type NormalizedSession } from '../shared/validate';
import { topicOf } from '../shared/stats';
import { API_VERSION } from '../shared/version';
import { DEFAULT_SETTINGS, sessionFingerprint } from '../shared/template';
import { diffMinutes, fmtDateShort, isValidDate, toMinutes, toZonedIso } from '../shared/time';
import { computeStats } from '../shared/stats';
import { caseTimeOf, plannedTimeOf } from '../shared/caseTimes';
import type { CalendarGateway, Env, Repo } from './ports';
import type { TableName, RowTypes } from './schema';

const AUDIT_MAX = 45000; // Sheets 單格上限 50,000 字元

export interface Deps {
  repo: Repo;
  env: Env;
  calendar: CalendarGateway;
}

export function createService({ repo, env, calendar }: Deps) {
  // ---------- 小工具 ----------
  const id = (prefix: string) => `${prefix}-${env.today().replace(/-/g, '')}-${env.randomId()}`;

  function find<K extends TableName>(t: K, key: string): RowTypes[K] {
    const idKey = ({ sps: 'spId', sessions: 'sessionId', assignments: 'assignmentId', notifications: 'notificationId', audit: 'auditId' } as const)[t];
    const row = repo.all(t).find((r) => (r as unknown as Record<string, string>)[idKey] === key);
    if (!row) throw new AppError('NOT_FOUND', '找不到資料，可能已被他人刪除，請重新整理');
    return row;
  }

  function audit(entity: AuditEntry['entity'], entityId: string, action: string, before: unknown, after: unknown, note = '') {
    const j = (v: unknown) => (v === undefined || v === null ? '' : JSON.stringify(v).slice(0, AUDIT_MAX));
    repo.insert('audit', [{ auditId: id('L'), at: env.nowIso(), actor: env.user(), entity, entityId, action, before: j(before), after: j(after), note: clean(note, 1000) }]);
  }

  function checkVersion(current: { version: number }, expected: number | undefined) {
    if (expected !== undefined && current.version !== expected)
      throw new AppError('VERSION_CONFLICT', '這筆資料剛剛已被其他人修改，請重新載入後再操作', { current });
  }

  function getSettings(): Settings {
    const raw = repo.getSettings();
    const out = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
    for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
      if (!(k in raw) || raw[k] === '') continue;
      try {
        out[k] = typeof def === 'string' ? raw[k] : JSON.parse(raw[k]);
      } catch {
        out[k] = def;
      }
    }
    return out as unknown as Settings;
  }

  /** 自動把新的單位／教案／地點加入常用選項 */
  function rememberOptions(input: NormalizedSession) {
    const st = getSettings();
    const patch: Record<string, string> = {};
    const add = (key: 'categories' | 'units' | 'topics' | 'locations', v: string) => {
      if (v && !st[key].includes(v)) {
        st[key] = [...st[key], v].slice(-300);
        patch[key] = JSON.stringify(st[key]);
      }
    };
    add('categories', input.category);
    add('units', input.unit);
    for (const c of input.cases) add('topics', c.topic);
    add('locations', input.location);
    if (Object.keys(patch).length) repo.setSettings(patch);
  }

  const liveAssignmentsOf = (sessionId: string) => repo.all('assignments').filter((a) => a.sessionId === sessionId && !a.isDeleted);

  // ---------- 衝突／重複偵測 ----------
  function detectWarnings(input: NormalizedSession, selfId?: string): Warning[] {
    const warnings: Warning[] = [];
    const sps = new Map(repo.all('sps').map((p) => [p.spId, p]));
    const others = repo.all('sessions').filter((s) => s.sessionId !== selfId && !s.isDeleted && s.status !== 'cancelled' && s.date === input.date);
    const s1 = toMinutes(input.checkinTime), e1 = toMinutes(input.endTime);
    const sameDayOn = getSettings().sameDayWarning !== false;
    for (const o of others) {
      const overlap = s1 < toMinutes(o.endTime) && toMinutes(o.checkinTime) < e1;
      if (o.unit === input.unit && o.topic === input.topic && o.startTime === input.startTime)
        warnings.push({ type: 'duplicate', otherSessionId: o.sessionId, message: `已有相同日期、單位、教案與開始時間的排程（${o.startTime}–${o.endTime}），可能重複登錄` });
      const busy = liveAssignmentsOf(o.sessionId).filter((a) => a.attendance !== 'cancelled' && input.spIds.includes(a.spId));
      if (!overlap) {
        // 時間沒重疊，但同一位 SP 當天已有另一場（可在系統設定關閉此提醒）
        if (sameDayOn)
          for (const spId of new Set(busy.map((a) => a.spId))) {
            const a = busy.find((x) => x.spId === spId)!;
            warnings.push({
              type: 'same_day', spId, otherSessionId: o.sessionId,
              message: `${sps.get(spId)?.name || a.spNameSnapshot} 當天另有一場：${o.checkinTime} 報到、${plannedTimeOf(a, o).start}–${plannedTimeOf(a, o).end}「${topicOf(a, o)}」（${o.unit}，${o.location}）`,
            });
          }
        continue;
      }
      for (const a of busy)
        warnings.push({
          type: 'conflict', spId: a.spId, otherSessionId: o.sessionId,
          message: `${sps.get(a.spId)?.name || a.spNameSnapshot} 在 ${o.checkinTime}–${o.endTime} 已排定「${o.topic}」（${o.unit}）`,
        });
    }
    for (const spId of input.spIds) {
      const p = sps.get(spId);
      if (!p) throw new AppError('VALIDATION', '選擇的 SP 不存在，請重新整理');
      if (p.status !== 'active') warnings.push({ type: 'sp_inactive', spId, message: `${p.name} 目前狀態為「${p.status === 'paused' ? '暫停' : '停用'}」` });
    }
    return warnings;
  }

  // ---------- Calendar 同步（在鎖外呼叫 Google API，結果再於鎖內寫回） ----------
  function buildEvent(s: Session) {
    const live = liveAssignmentsOf(s.sessionId).filter((a) => a.attendance !== 'cancelled');
    const byTopic = new Map<string, string[]>();
    for (const a of live) {
      const t = topicOf(a, s);
      byTopic.set(t, [...(byTopic.get(t) || []), a.spNameSnapshot]);
    }
    const st = getSettings();
    const caseLines = [...byTopic.entries()].map(([t, names]) => {
      const ct = caseTimeOf(t, s);
      return `・${t}${ct.custom ? `（${ct.start}–${ct.end}）` : ''}：${names.join('、')}`;
    });
    return {
      sessionId: s.sessionId,
      title: `【SP演出】${s.topic}｜${s.unit}`,
      location: s.location,
      startIso: toZonedIso(s.date, s.startTime),
      endIso: toZonedIso(s.date, s.endTime),
      date: s.date,
      reminderMinutes: st.adminReminderEnabled ? st.adminReminderMinutes : null,
      description: [
        s.category ? `演出類型：${s.category}` : '',
        `報到時間：${s.checkinTime}`,
        `演出時間：${s.startTime}–${s.endTime}`,
        `申請單位：${s.unit}`,
        `演出地點：${s.location}`,
        `教案與 SP（共 ${live.length} 人次）：`,
        ...(caseLines.length ? caseLines : ['（未指派）']),
        s.seeking ? `SP 尋找中：${s.seeking}` : '',
        s.note ? `備註：${s.note}` : '',
        '',
        `系統排程 ID：${s.sessionId}`,
        '（本事件由 SP Performance Hub 管理，請勿直接修改；此提醒僅供管理員，不代替 LINE 人工通知）',
      ].filter((x) => x !== '').join('\n'),
    };
  }

  function syncCalendar(sessionId: string): Session {
    const s = find('sessions', sessionId);
    const st = getSettings();
    let patch: Partial<Session>;
    if (!st.calendarId) {
      patch = { syncStatus: 'disabled', syncError: '尚未設定 Calendar ID' };
    } else {
      try {
        if (s.isDeleted || s.status === 'cancelled') {
          calendar.remove(st.calendarId, s.calendarEventId, s.sessionId, s.date);
          patch = { calendarEventId: '', syncStatus: 'removed', syncError: '', syncedAt: env.nowIso() };
        } else {
          const eventId = calendar.upsert(st.calendarId, s.calendarEventId, buildEvent(s));
          patch = { calendarEventId: eventId, syncStatus: 'synced', syncError: '', syncedAt: env.nowIso() };
        }
      } catch (e) {
        patch = { syncStatus: 'failed', syncError: clean((e as Error).message || String(e), 500) };
      }
    }
    // 只寫回同步欄位，不覆蓋同時間其他人的內容修改，也不變更 version
    return env.withLock(() => {
      repo.refresh();
      const latest = find('sessions', sessionId);
      const next = { ...latest, ...patch };
      repo.update('sessions', next);
      if (patch.syncStatus === 'failed') audit('session', sessionId, 'calendar_sync_failed', null, null, patch.syncError);
      return next;
    });
  }

  // ---------- Actions ----------
  type Handler<A extends ActionName> = (req: ApiActions[A]['req']) => ApiActions[A]['res'];
  const handlers: { [A in ActionName]: Handler<A> } = {
    bootstrap: () => ({
      mode: 'gas',
      apiVersion: API_VERSION,
      access: 'full',
      user: { email: env.user(), isAdmin: true },
      today: env.today(),
      serverTime: env.nowIso(),
      sps: repo.all('sps'),
      sessions: repo.all('sessions').filter((s) => !s.isDeleted),
      assignments: repo.all('assignments'),
      notifications: repo.all('notifications'),
      settings: getSettings(),
    }),

    'sp.save': ({ spId, input, expectedVersion }) => {
      const v = validateSpInput(input);
      return env.withLock(() => {
        repo.refresh();
        const now = env.nowIso(), actor = env.user();
        const dup = repo.all('sps').find((p) => p.name === v.name && p.spId !== spId && p.status !== 'inactive');
        if (dup && !spId) throw new AppError('VALIDATION', `已有同名 SP「${v.name}」，若為不同人請在姓名加註區別`);
        if (!spId) {
          const sp: SP = { spId: id('SP'), ...v, createdAt: now, createdBy: actor, updatedAt: now, updatedBy: actor, version: 1 };
          repo.insert('sps', [sp]);
          audit('sp', sp.spId, 'create', null, sp);
          return { sps: [sp] };
        }
        const cur = find('sps', spId);
        checkVersion(cur, expectedVersion);
        const next: SP = { ...cur, ...v, updatedAt: now, updatedBy: actor, version: cur.version + 1 };
        repo.update('sps', next);
        audit('sp', spId, cur.status !== next.status ? `status:${next.status}` : 'update', cur, next);
        return { sps: [next] };
      });
    },

    'session.save': ({ sessionId, input, expectedVersion, requestId, confirm, extraDates, deferSync }) => {
      const v = validateSessionInput(input);
      const reqId = clean(requestId, 80);
      // 新增時可一次建立多個日期（相同時間、教案與 SP）；修改時只處理單一排程
      const dates = sessionId ? [v.date] : [...new Set([v.date, ...(Array.isArray(extraDates) ? extraDates : []).map((d) => clean(d, 10))])];
      if (dates.length > 60) throw new AppError('VALIDATION', '一次最多建立 60 個日期');
      const bad = dates.find((d) => !isValidDate(d));
      if (bad) throw new AppError('VALIDATION', `日期格式不正確：${bad}`, { fields: { extraDates: `日期格式不正確：${bad}` } });
      const reqFor = (date: string) => (date === v.date ? reqId : `${reqId}#${date}`);
      const calendarOn = !!getSettings().calendarId;

      const written = env.withLock(() => {
        repo.refresh();
        // 冪等：同一個 requestId 重送（例如網路逾時重試）不會建立第二筆
        const replayed = new Map<string, Session>();
        if (!sessionId && reqId) {
          for (const d of dates) {
            const prev = repo.all('sessions').find((s) => s.requestId === reqFor(d));
            if (prev) replayed.set(d, prev);
          }
        }
        const todo = dates.filter((d) => !replayed.has(d));
        if (!todo.length) return { sessions: [...replayed.values()], warnings: [] as Warning[] };

        // 直接輸入的姓名：已有同名 SP 就沿用（優先在職者），否則於儲存時建立新的 SP 主檔
        const allSps = repo.all('sps');
        const toCreate = new Set<string>();
        const resolved = new Map<string, string>(); // 姓名 → 既有 spId
        for (const c of v.cases) {
          for (const name of c.newSpNames) {
            const same = allSps.filter((p) => p.name === name).sort((a, b) => (a.status === 'active' ? -1 : 0) - (b.status === 'active' ? -1 : 0));
            const hit = same.find((p) => p.status !== 'inactive') || same[0];
            if (hit) resolved.set(name, hit.spId);
            else toCreate.add(name);
          }
        }
        v.spIds = [...new Set([...v.spIds, ...resolved.values()])];
        const warnings: Warning[] = [];
        for (const d of todo) {
          for (const w of detectWarnings({ ...v, date: d }, sessionId)) {
            // SP 狀態提醒只列一次；多日期時標示日期
            if (w.type === 'sp_inactive' && warnings.some((x) => x.type === 'sp_inactive' && x.spId === w.spId)) continue;
            warnings.push(todo.length > 1 && w.type !== 'sp_inactive' ? { ...w, message: `【${fmtDateShort(d)}】${w.message}` } : w);
          }
        }
        if (warnings.length && !confirm) throw new AppError('NEEDS_CONFIRMATION', '偵測到可能的衝突或重複，請確認', { warnings });
        const now = env.nowIso(), actor = env.user();
        const createdSps: SP[] = [...toCreate].map((name) => ({
          spId: id('SP'), name, phone: '', email: '', lineNote: '', status: 'active', gender: '', birthday: '', firstCertYear: '', assocCert: '', certNo: '', role: 'SP', level: '', certStatus: '', isMember: '', note: '',
          createdAt: now, createdBy: actor, updatedAt: now, updatedBy: actor, version: 1,
        }));
        if (createdSps.length) {
          repo.insert('sps', createdSps);
          for (const p of createdSps) {
            audit('sp', p.spId, 'create', null, p, '排程表單中直接新增');
            resolved.set(p.name, p.spId);
          }
        }
        // 展開為（教案, SP）組合；同一位 SP 可在同一場次演出不同教案
        // 共識演練分鐘數：直接輸入的姓名換成 spId
        const pairs: { topic: string; spId: string; rehearsal: number }[] = [];
        for (const c of v.cases) {
          const rehearsal = new Map<string, number>();
          for (const spId of c.spIds) if (c.rehearsal[spId]) rehearsal.set(spId, c.rehearsal[spId]);
          for (const n of c.newSpNames) if (c.rehearsal[n]) rehearsal.set(resolved.get(n)!, c.rehearsal[n]);
          const ids = [...c.spIds, ...c.newSpNames.map((n) => resolved.get(n)!)];
          for (const spId of new Set(ids)) pairs.push({ topic: c.topic, spId, rehearsal: rehearsal.get(spId) || 0 });
        }
        const keyOf = (x: { topic: string; spId: string }) => `${x.spId}|${x.topic}`;
        const spMap = new Map(repo.all('sps').map((p) => [p.spId, p]));
        const newAssignment = (sid: string, spId: string, topic: string, rehearsal: number): Assignment => ({
          assignmentId: id('A'), sessionId: sid, spId, spNameSnapshot: spMap.get(spId)!.name, topic, attendance: 'pending', actualStart: '', actualEnd: '',
          approvedMinutes: null, minutesNote: '', rehearsalMinutes: rehearsal, verifyStatus: 'unverified', verifiedBy: '', verifiedAt: '', isDeleted: false,
          createdAt: now, updatedAt: now, updatedBy: actor, version: 1,
        });
        const fields = { date: v.date, category: v.category, unit: v.unit, topic: v.topic, checkinTime: v.checkinTime, startTime: v.startTime, endTime: v.endTime, location: v.location, note: v.note, seeking: v.seeking, caseTimes: v.caseTimes };
        const auditCases = v.cases.map((c) => {
          const ps = pairs.filter((p) => p.topic === c.topic);
          const rehearsal = ps.filter((p) => p.rehearsal).map((p) => `${spMap.get(p.spId)?.name} ${p.rehearsal} 分鐘`);
          return { topic: c.topic, sps: ps.map((p) => spMap.get(p.spId)?.name), ...(rehearsal.length && { rehearsal }) };
        });
        const initialSync = calendarOn ? 'pending' : 'disabled';

        if (!sessionId) {
          const created: Session[] = todo.map((d) => ({
            sessionId: id('S'), ...fields, date: d, status: 'scheduled', cancelReason: '', calendarEventId: '', syncStatus: initialSync, syncError: calendarOn ? '' : '尚未設定 Calendar ID', syncedAt: '',
            isDeleted: false, deleteReason: '', requestId: reqFor(d), createdAt: now, createdBy: actor, updatedAt: now, updatedBy: actor, version: 1,
          }));
          repo.insert('sessions', created);
          repo.insert('assignments', created.flatMap((s) => pairs.map((p) => newAssignment(s.sessionId, p.spId, p.topic, p.rehearsal))));
          for (const s of created)
            audit('session', s.sessionId, 'create', null, { ...s, cases: auditCases }, [created.length > 1 ? `一次建立 ${created.length} 個日期` : '', ...warnings.map((w) => w.message)].filter(Boolean).join('；'));
          rememberOptions(v);
          const all = dates.map((d) => replayed.get(d) || created.find((s) => s.date === d)!);
          return { sessions: all, warnings };
        }

        const cur = find('sessions', sessionId);
        if (cur.isDeleted) throw new AppError('STATE', '此排程已刪除');
        if (cur.status === 'cancelled') throw new AppError('STATE', '已取消的排程不可修改');
        checkVersion(cur, expectedVersion);
        const existing = liveAssignmentsOf(sessionId);
        const wanted = new Set(pairs.map(keyOf));
        const existingKey = (a: Assignment) => keyOf({ spId: a.spId, topic: topicOf(a, cur) });
        const removed = existing.filter((a) => !wanted.has(existingKey(a)));
        const locked = removed.filter((a) => a.verifyStatus === 'verified');
        if (locked.length) throw new AppError('STATE', `${locked.map((a) => a.spNameSnapshot).join('、')} 已完成時數核定，請先在「演出核定」取消核定後再移除或更換教案`);
        for (const a of removed) repo.update('assignments', { ...a, isDeleted: true, updatedAt: now, updatedBy: actor, version: a.version + 1 });
        // 保留的明細：舊資料（明細沒有教案）補上教案；共識演練時數有變更者更新
        const pairOf = new Map(pairs.map((p) => [keyOf(p), p]));
        for (const a of existing) {
          const p = pairOf.get(existingKey(a));
          if (!p) continue;
          const patch: Partial<Assignment> = {};
          if (!a.topic) patch.topic = cur.topic;
          if ((a.rehearsalMinutes || 0) !== p.rehearsal) patch.rehearsalMinutes = p.rehearsal;
          if (Object.keys(patch).length) repo.update('assignments', { ...a, ...patch, updatedAt: now, updatedBy: actor, version: a.version + 1 });
        }
        const have = new Set(existing.map(existingKey));
        const added = pairs.filter((p) => !have.has(keyOf(p))).map((p) => newAssignment(sessionId, p.spId, p.topic, p.rehearsal));
        if (added.length) repo.insert('assignments', added);
        const next: Session = { ...cur, ...fields, syncStatus: cur.calendarEventId || calendarOn ? 'pending' : 'disabled', updatedAt: now, updatedBy: actor, version: cur.version + 1 };
        repo.update('sessions', next);
        audit('session', sessionId, 'update', { ...cur, cases: existing.map((a) => ({ topic: topicOf(a, cur), sp: a.spNameSnapshot, ...(a.rehearsalMinutes && { rehearsal: a.rehearsalMinutes }) })) }, { ...next, cases: auditCases }, warnings.map((w) => w.message).join('；'));
        rememberOptions(v);
        return { sessions: [next], warnings };
      });

      // 日曆同步：deferSync 時由前端在背景逐筆呼叫 session.resync，按鈕不必等待 Google 日曆回應
      const result = written.sessions.map((s) => (deferSync || s.syncStatus === 'synced' || (s.syncStatus === 'disabled' && !calendarOn) ? s : syncCalendar(s.sessionId)));
      const ids = new Set(result.map((s) => s.sessionId));
      return {
        sessions: result,
        sps: repo.all('sps'),
        assignments: repo.all('assignments').filter((a) => ids.has(a.sessionId)),
        warnings: written.warnings,
        settings: getSettings(),
      };
    },

    'session.cancel': ({ sessionId, reason, expectedVersion }) => {
      const why = clean(reason, 500);
      if (!why) throw new AppError('VALIDATION', '請填寫取消原因');
      env.withLock(() => {
        repo.refresh();
        const cur = find('sessions', sessionId);
        checkVersion(cur, expectedVersion);
        if (cur.status === 'cancelled') return;
        const now = env.nowIso(), actor = env.user();
        const locked = liveAssignmentsOf(sessionId).filter((a) => a.verifyStatus === 'verified');
        if (locked.length) throw new AppError('STATE', '此排程已有核定時數，請先取消核定再取消排程');
        const next: Session = { ...cur, status: 'cancelled', cancelReason: why, syncStatus: 'pending', updatedAt: now, updatedBy: actor, version: cur.version + 1 };
        repo.update('sessions', next);
        for (const a of liveAssignmentsOf(sessionId))
          repo.update('assignments', { ...a, attendance: 'cancelled', approvedMinutes: 0, updatedAt: now, updatedBy: actor, version: a.version + 1 });
        audit('session', sessionId, 'cancel', cur, next, why);
      });
      const s = syncCalendar(sessionId);
      return { sessions: [s], assignments: repo.all('assignments').filter((a) => a.sessionId === sessionId) };
    },

    'session.delete': ({ sessionId, reason, expectedVersion }) => {
      const why = clean(reason, 500);
      if (!why) throw new AppError('VALIDATION', '請填寫刪除原因（例如：誤建、重複登錄）');
      env.withLock(() => {
        repo.refresh();
        const cur = find('sessions', sessionId);
        checkVersion(cur, expectedVersion);
        if (liveAssignmentsOf(sessionId).some((a) => a.verifyStatus === 'verified'))
          throw new AppError('STATE', '此排程已有核定時數，不可刪除；如需更正請先取消核定');
        const now = env.nowIso(), actor = env.user();
        const next: Session = { ...cur, isDeleted: true, deleteReason: why, syncStatus: 'pending', updatedAt: now, updatedBy: actor, version: cur.version + 1 };
        repo.update('sessions', next);
        audit('session', sessionId, 'soft_delete', cur, next, why);
      });
      const s = syncCalendar(sessionId);
      return { sessions: [s] };
    },

    'session.complete': ({ sessionId, expectedVersion }) =>
      env.withLock(() => {
        repo.refresh();
        const cur = find('sessions', sessionId);
        checkVersion(cur, expectedVersion);
        if (cur.isDeleted || cur.status === 'cancelled') throw new AppError('STATE', '已取消或刪除的排程無法標記完成');
        if (cur.date > env.today()) throw new AppError('STATE', '演出日期尚未到，無法標記為已完成');
        if (cur.status === 'completed') return { sessions: [cur] };
        const now = env.nowIso();
        const next: Session = { ...cur, status: 'completed', updatedAt: now, updatedBy: env.user(), version: cur.version + 1 };
        repo.update('sessions', next);
        audit('session', sessionId, 'complete', cur, next);
        return { sessions: [next] };
      }),

    'session.resync': ({ sessionId }) => ({ sessions: [syncCalendar(sessionId)] }),

    /** 批次同步尚未同步／失敗的排程（例如剛設定好 Calendar ID 後）；每次最多處理 limit 筆，避免執行逾時 */
    'session.resyncAll': ({ limit }) => {
      if (!getSettings().calendarId) throw new AppError('NOT_CONFIGURED', '請先在系統設定填寫 Google 日曆 ID');
      const max = Math.min(Math.max(1, Number(limit) || 30), 60);
      // 只處理今天以後的排程；過去（含歷史匯入）的場次不補排進日曆
      const today = env.today();
      const todo = repo.all('sessions').filter((s) =>
        !s.isDeleted && s.status !== 'cancelled' ? s.syncStatus !== 'synced' && s.date >= today : s.syncStatus !== 'removed' && !!s.calendarEventId,
      );
      const done: Session[] = [];
      for (const s of todo.slice(0, max)) done.push(syncCalendar(s.sessionId));
      return {
        sessions: done,
        synced: done.filter((s) => s.syncStatus === 'synced' || s.syncStatus === 'removed').length,
        failed: done.filter((s) => s.syncStatus === 'failed').length,
        remaining: Math.max(0, todo.length - max),
      };
    },

    'session.verifyAllAsScheduled': ({ sessionId }) =>
      env.withLock(() => {
        repo.refresh();
        const cur = find('sessions', sessionId);
        if (cur.isDeleted || cur.status === 'cancelled') throw new AppError('STATE', '已取消或刪除的排程無法核定');
        if (cur.date > env.today()) throw new AppError('STATE', '演出日期尚未到，無法核定');
        const now = env.nowIso(), actor = env.user();
        let s = cur;
        if (cur.status !== 'completed') {
          s = { ...cur, status: 'completed', updatedAt: now, updatedBy: actor, version: cur.version + 1 };
          repo.update('sessions', s);
          audit('session', sessionId, 'complete', cur, s);
        }
        const changed: Assignment[] = [];
        for (const a of liveAssignmentsOf(sessionId)) {
          if (a.verifyStatus === 'verified' || a.attendance === 'cancelled') continue;
          // 各教案可有自己的預定時段（分段演出）
          const pt = plannedTimeOf(a, cur);
          const next: Assignment = {
            ...a, attendance: 'present', actualStart: pt.start, actualEnd: pt.end, approvedMinutes: Math.max(0, diffMinutes(pt.start, pt.end)),
            verifyStatus: 'verified', verifiedBy: actor, verifiedAt: now, updatedAt: now, updatedBy: actor, version: a.version + 1,
          };
          repo.update('assignments', next);
          audit('assignment', a.assignmentId, 'verify', a, next, '依預定時間批次核定');
          changed.push(next);
        }
        return { sessions: [s], assignments: changed };
      }),

    'assignment.verify': (raw) => {
      const v = validateVerifyInput(raw);
      return env.withLock(() => {
        repo.refresh();
        const cur = find('assignments', v.assignmentId);
        checkVersion(cur, v.expectedVersion);
        if (cur.isDeleted) throw new AppError('STATE', '此明細已移除');
        const s = find('sessions', cur.sessionId);
        if (s.isDeleted || s.status === 'cancelled') throw new AppError('STATE', '排程已取消或刪除，無法核定');
        if (s.status !== 'completed') throw new AppError('STATE', '請先將排程標記為「已完成」再核定時數');
        if (cur.verifyStatus === 'verified' && !v.reason) throw new AppError('VALIDATION', '更正已核定紀錄需填寫更正原因');
        const now = env.nowIso(), actor = env.user();
        const next: Assignment = {
          ...cur, attendance: v.attendance, actualStart: v.actualStart || '', actualEnd: v.actualEnd || '', approvedMinutes: v.approvedMinutes,
          minutesNote: v.minutesNote || '', verifyStatus: 'verified', verifiedBy: actor, verifiedAt: now, updatedAt: now, updatedBy: actor, version: cur.version + 1,
        };
        repo.update('assignments', next);
        audit('assignment', cur.assignmentId, cur.verifyStatus === 'verified' ? 'correct' : 'verify', cur, next, v.reason || '');
        return { assignments: [next] };
      });
    },

    'assignment.unverify': ({ assignmentId, reason, expectedVersion }) => {
      const why = clean(reason, 500);
      if (!why) throw new AppError('VALIDATION', '請填寫取消核定原因');
      return env.withLock(() => {
        repo.refresh();
        const cur = find('assignments', assignmentId);
        checkVersion(cur, expectedVersion);
        if (cur.verifyStatus !== 'verified') return { assignments: [cur] };
        const now = env.nowIso(), actor = env.user();
        const next: Assignment = { ...cur, verifyStatus: 'unverified', verifiedBy: '', verifiedAt: '', updatedAt: now, updatedBy: actor, version: cur.version + 1 };
        repo.update('assignments', next);
        audit('assignment', assignmentId, 'unverify', cur, next, why);
        return { assignments: [next] };
      });
    },

    'notify.mark': ({ assignmentIds, status, note }) => {
      if (!Array.isArray(assignmentIds) || !assignmentIds.length) throw new AppError('VALIDATION', '請選擇要標記的 SP');
      if (status !== 'notified' && status !== 'not_notified') throw new AppError('VALIDATION', '通知狀態不正確');
      return env.withLock(() => {
        repo.refresh();
        const now = env.nowIso(), actor = env.user();
        const rows: NotificationEntry[] = assignmentIds.slice(0, 200).map((aid) => {
          const a = find('assignments', aid);
          const s = find('sessions', a.sessionId);
          return {
            notificationId: id('N'), sessionId: s.sessionId, assignmentId: aid, spId: a.spId, status,
            markedBy: actor, markedAt: now, fingerprint: sessionFingerprint(s, a), note: clean(note, 500),
          };
        });
        repo.insert('notifications', rows);
        audit('notification', rows.map((r) => r.assignmentId).join(','), `mark:${status}`, null, null, `人工標記 ${rows.length} 筆（僅代表管理員確認，非送達/已讀）`);
        return { notifications: rows };
      });
    },

    'settings.save': ({ patch }) =>
      env.withLock(() => {
        repo.refresh();
        const before = getSettings();
        const kv: Record<string, string> = {};
        for (const [k, def] of Object.entries(DEFAULT_SETTINGS)) {
          if (!patch || !(k in patch)) continue;
          const val = (patch as Record<string, unknown>)[k];
          if (typeof def === 'string') kv[k] = clean(val, k.endsWith('Template') ? 4000 : 300);
          else if (typeof def === 'number') {
            const n = Number(val);
            if (!Number.isInteger(n) || n < 0 || n > 40320) throw new AppError('VALIDATION', '數值設定不正確');
            kv[k] = JSON.stringify(n);
          } else if (typeof def === 'boolean') kv[k] = JSON.stringify(!!val);
          else if (Array.isArray(def)) {
            if (!Array.isArray(val)) throw new AppError('VALIDATION', '選項清單格式不正確');
            kv[k] = JSON.stringify([...new Set(val.map((x) => clean(x, 120)).filter(Boolean))].slice(0, 300));
          }
        }
        repo.setSettings(kv);
        const after = getSettings();
        audit('settings', 'System_Settings', 'update', before, after);
        return { settings: after };
      }),

    'audit.list': ({ entityId, limit }) => {
      const all = repo.all('audit');
      const list = entityId ? all.filter((a) => a.entityId === entityId || a.entityId.split(',').includes(entityId)) : all;
      return list.slice(-(Math.min(limit || 200, 1000))).reverse();
    },

    'stats.annual': ({ year }) => {
      if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new AppError('VALIDATION', '年度不正確');
      return computeStats({ sessions: repo.all('sessions'), assignments: repo.all('assignments'), sps: repo.all('sps') }, { year }, env.today());
    },

    'system.backup': () => {
      if (!env.backup) throw new AppError('NOT_CONFIGURED', '此環境不支援雲端備份，請使用匯出 JSON');
      const r = env.backup();
      audit('system', 'backup', 'backup', null, r);
      return r;
    },

    'system.accessCode': ({ rotate }) => {
      if (!env.accessCode) throw new AppError('NOT_CONFIGURED', '此環境不使用存取碼');
      const code = env.accessCode(!!rotate);
      if (rotate) audit('system', 'access-code', 'rotate_access_code', null, null, '更換存取碼，所有已綁定裝置需重新綁定');
      return { code };
    },

    'system.health': () => {
      if (!env.health) throw new AppError('NOT_CONFIGURED', '此環境不支援健康檢查');
      return env.health();
    },
  };

  /** 單一入口：權限檢查 → 執行 → 統一回應格式與錯誤記錄 */
  function dispatch<A extends ActionName>(action: A, payload: ApiActions[A]['req']): ApiResponse<ApiActions[A]['res']> {
    try {
      const email = env.user();
      if (!email) throw new AppError('UNAUTHENTICATED', '無法取得登入身分，請以 Google 帳號登入');
      // public@system：公開檢視的內部讀取，結果會經 publicSnapshot 去識別化，且只允許 bootstrap
      const internalPublic = email === 'public@system' && action === 'bootstrap';
      if (!internalPublic && !email.startsWith('device:') && !email.startsWith('open:') && !env.isAdmin(email)) throw new AppError('FORBIDDEN', `帳號 ${email} 未獲授權使用本系統，請聯絡臨床技能中心管理員`);
      const h = handlers[action] as Handler<A> | undefined;
      if (!h) throw new AppError('VALIDATION', `未知的操作：${String(action)}`);
      return { ok: true, data: h(payload || ({} as ApiActions[A]['req'])) };
    } catch (e) {
      if (e instanceof AppError) return { ok: false, error: { code: e.code, message: e.message, details: e.details } };
      const msg = (e as Error)?.message || String(e);
      if (/lock|鎖/i.test(msg)) return { ok: false, error: { code: 'LOCK_TIMEOUT', message: '系統忙碌中，請稍後再試' } };
      try {
        audit('system', String(action), 'error', null, null, msg);
      } catch {
        /* 記錄失敗不影響回應 */
      }
      return { ok: false, error: { code: 'INTERNAL', message: '系統發生錯誤：' + msg } };
    }
  }

  return { dispatch, handlers, getSettings };
}

export type Service = ReturnType<typeof createService>;
