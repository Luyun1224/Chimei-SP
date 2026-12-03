/**
 * SP 演出費計算
 * 規則（可在系統設定調整）：每滿 1 小時 500 元；未滿 1 小時的部分「超過 15 分鐘」加計 250 元，15 分鐘（含）以內不計。
 * 例：2 小時 30 分 → 2×500 + 250 = 1,250；1 小時 15 分 → 500；1 小時 16 分 → 750。
 * 依據：已核定者用「核定分鐘數」；尚未核定者以「預定演出時間」預估，並標示為預估。缺席、取消不列入。
 *
 * 共識演練費：單位約 SP 提前做共識演練時另計，每小時 200 元（可在系統設定調整），依排程中填寫的共識演練時數按比例計算
 * （例：1.5 小時 → 300 元）。共識演練在演出前進行，演出當天缺席仍列入；排程取消或刪除則不列入。
 */
import type { Assignment, Session, Settings } from './types';
import { diffMinutes } from './time';
import { isCountable, topicOf } from './stats';
import { plannedTimeOf } from './caseTimes';

export interface FeeRule {
  hourly: number;
  half: number;
  threshold: number;
  /** 共識演練費每小時金額 */
  rehearsalHourly: number;
}

export function feeRule(s: Partial<Settings> | undefined): FeeRule {
  return {
    hourly: Number.isFinite(s?.feeHourly) ? Number(s!.feeHourly) : 500,
    half: Number.isFinite(s?.feeHalf) ? Number(s!.feeHalf) : 250,
    threshold: Number.isFinite(s?.feeThresholdMinutes) ? Number(s!.feeThresholdMinutes) : 15,
    rehearsalHourly: Number.isFinite(s?.rehearsalHourly) ? Number(s!.rehearsalHourly) : 200,
  };
}

export function feeFor(minutes: number, rule: FeeRule): number {
  const m = Math.max(0, Math.round(minutes || 0));
  const hours = Math.floor(m / 60);
  const rest = m % 60;
  return hours * rule.hourly + (rest > rule.threshold ? rule.half : 0);
}

/** 共識演練費：依分鐘數按比例計算，四捨五入到元 */
export function rehearsalFeeFor(minutes: number, rule: FeeRule): number {
  return Math.round((Math.max(0, Math.round(minutes || 0)) * rule.rehearsalHourly) / 60);
}

export type FeeBasis = 'verified' | 'estimated';
/** performance：演出費；rehearsal：共識演練費 */
export type FeeKind = 'performance' | 'rehearsal';
export const FEE_KIND_LABEL: Record<FeeKind, string> = { performance: '演出費', rehearsal: '共識演練費' };

export interface FeeLine {
  kind: FeeKind;
  assignmentId: string;
  sessionId: string;
  spId: string;
  spName: string;
  date: string;
  unit: string;
  topic: string;
  location: string;
  start: string;
  end: string;
  minutes: number;
  fee: number;
  /** 預定演出分鐘與其金額（核定版用來比較差異） */
  plannedMinutes: number;
  plannedFee: number;
  basis: FeeBasis;
}

/**
 * 單筆明細的演出費；缺席、取消、刪除回傳 null（不列入）
 * mode：
 *  - auto：已核定用核定時數，未核定用預定時間（預估）
 *  - estimate：預估請領版，一律依「預定演出時間」
 *  - final：核定請領版，只列「已出席且已核定」者，依核定實際時數
 */
export function feeLine(a: Assignment, s: Session | undefined, spName: string, rule: FeeRule, mode: 'auto' | 'estimate' | 'final' = 'auto'): FeeLine | null {
  if (!s || s.isDeleted || s.status === 'cancelled' || a.isDeleted) return null;
  if (a.attendance === 'absent' || a.attendance === 'cancelled') return null;
  const verified = isCountable(a, s);
  if (a.verifyStatus === 'verified' && !verified) return null;
  if (mode === 'final' && !verified) return null;
  const pt = plannedTimeOf(a, s);
  const planned = Math.max(0, diffMinutes(pt.start, pt.end));
  const useActual = mode === 'final' || (mode === 'auto' && verified);
  const minutes = useActual ? (a.approvedMinutes as number) : planned;
  return {
    kind: 'performance',
    assignmentId: a.assignmentId,
    sessionId: s.sessionId,
    spId: a.spId,
    spName,
    date: s.date,
    unit: s.unit,
    topic: topicOf(a, s),
    location: s.location,
    start: useActual && a.actualStart ? a.actualStart : pt.start,
    end: useActual && a.actualEnd ? a.actualEnd : pt.end,
    minutes,
    plannedMinutes: planned,
    plannedFee: feeFor(planned, rule),
    fee: feeFor(minutes, rule),
    basis: useActual ? 'verified' : 'estimated',
  };
}

/**
 * 單筆明細的共識演練費；沒有共識演練、明細取消或排程取消／刪除時回傳 null。
 * 共識演練時數由管理員於排程時直接填寫，視為確定時數（預估版與核定版皆列入）。
 */
export function rehearsalLine(a: Assignment, s: Session | undefined, spName: string, rule: FeeRule): FeeLine | null {
  const minutes = Math.max(0, Math.round(Number(a.rehearsalMinutes) || 0));
  if (!minutes || !s || s.isDeleted || s.status === 'cancelled' || a.isDeleted || a.attendance === 'cancelled') return null;
  const pt = plannedTimeOf(a, s);
  const fee = rehearsalFeeFor(minutes, rule);
  return {
    kind: 'rehearsal',
    assignmentId: a.assignmentId,
    sessionId: s.sessionId,
    spId: a.spId,
    spName,
    date: s.date,
    unit: s.unit,
    topic: topicOf(a, s),
    location: s.location,
    // 沿用演出時段，排序時緊接在同一位 SP 的演出費之後
    start: pt.start,
    end: pt.end,
    minutes,
    plannedMinutes: minutes,
    plannedFee: fee,
    fee,
    basis: 'verified',
  };
}

export const fmtMoney = (n: number) => n.toLocaleString('zh-TW');
