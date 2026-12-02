/**
 * 教案分段時間：同一場演出中，各教案可有不同的演出時段（例：A 教案只演 1 小時、B 教案演 2 小時）。
 * 只記錄「與整場演出時間不同」的教案，存於排程的「教案時段」欄，格式可直接在試算表閱讀：
 *   「胸痛病史詢問 08:30-09:30；腹痛 08:30-10:30」
 * 沒有記錄的教案沿用整場的演出開始／結束時間。
 */
import { diffMinutes } from './time';

export interface CaseTime {
  topic: string;
  start: string;
  end: string;
}

const SEP = '；';
const ITEM_RE = /^(.*\S)\s+(\d{2}:\d{2})\s*[-–~～]\s*(\d{2}:\d{2})$/;

export function parseCaseTimes(text: string | undefined): CaseTime[] {
  return String(text || '')
    .split(SEP)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => ITEM_RE.exec(x))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ topic: m[1].trim(), start: m[2], end: m[3] }));
}

export function formatCaseTimes(list: CaseTime[]): string {
  return list.filter((x) => x.topic && x.start && x.end).map((x) => `${x.topic} ${x.start}-${x.end}`).join(SEP);
}

type SessionTimes = { topic: string; startTime: string; endTime: string; caseTimes?: string };

/** 某教案的預定演出時段；沒有分段設定時為整場時間 */
export function caseTimeOf(topic: string, s: SessionTimes): { start: string; end: string; custom: boolean } {
  const hit = parseCaseTimes(s.caseTimes).find((x) => x.topic === topic);
  return hit ? { start: hit.start, end: hit.end, custom: true } : { start: s.startTime, end: s.endTime, custom: false };
}

/** 某位 SP（明細）的預定演出時段 */
export function plannedTimeOf(a: { topic?: string }, s: SessionTimes): { start: string; end: string; custom: boolean } {
  return caseTimeOf(a.topic || s.topic, s);
}

/** 某位 SP（明細）的預定演出分鐘數 */
export function plannedMinutesOf(a: { topic?: string }, s: SessionTimes): number {
  const t = plannedTimeOf(a, s);
  return Math.max(0, diffMinutes(t.start, t.end));
}

export const hasCaseTimes = (s: { caseTimes?: string }) => parseCaseTimes(s.caseTimes).length > 0;
