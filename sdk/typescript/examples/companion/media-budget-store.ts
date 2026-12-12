import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";

export type MediaModality = "image" | "video" | "tts" | "asr";
export type MediaUnit = "requests" | "images" | "seconds" | "characters";
export type MediaAttemptState = "reserved" | "started" | "cancelled_before_start" | "finished" | "ambiguous";
export interface MediaBudgetKey { provider: string; modality: MediaModality; taskId: string; owner: string }
export interface MediaBudgetLimit { unit: MediaUnit; amount: number; policyVersion?: string }
export interface MediaReservation extends MediaBudgetKey { attemptId: string; unit: MediaUnit; amount: number; state: MediaAttemptState }

const SCHEMA = 1;
const DEFAULTS: Record<MediaModality, MediaBudgetLimit> = {
  image: { unit: "images", amount: 20, policyVersion: "media-v1" },
  video: { unit: "seconds", amount: 120, policyVersion: "media-v1" },
  tts: { unit: "characters", amount: 20_000, policyVersion: "media-v1" },
  asr: { unit: "seconds", amount: 3_600, policyVersion: "media-v1" },
};
const MAX = 1_000_000_000;
function validText(s: string, name: string) { if (!s || s.length > 256 || /[\u0000-\u001f]/.test(s)) throw new Error(`${name} 无效。`); }
function validAmount(n: number) { if (!Number.isSafeInteger(n) || n < 1 || n > MAX) throw new Error("媒体额度必须是有效正整数。"); }
function unitFor(modality: MediaModality): MediaUnit { return modality === "image" ? "images" : modality === "video" ? "seconds" : modality === "tts" ? "characters" : "seconds"; }

/** Durable conservative unit ledger. A started attempt is never refunded, including errors and crashes. */
export class MediaBudgetStore {
  private db: Database.Database;
  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("busy_timeout = 5000"); this.db.pragma("journal_mode = WAL"); this.db.pragma("synchronous = FULL");
    const version = this.db.pragma("user_version", { simple: true }) as number;
    if (version > SCHEMA) { this.db.close(); throw new Error(`不支持较新的媒体预算数据库版本 ${version}。`); }
    if (version === 0) {
      this.db.exec(`BEGIN IMMEDIATE; CREATE TABLE media_attempts (attempt_id TEXT PRIMARY KEY, provider TEXT NOT NULL, modality TEXT NOT NULL, task_id TEXT NOT NULL, owner TEXT NOT NULL, unit TEXT NOT NULL, amount INTEGER NOT NULL, policy_version TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','started','cancelled_before_start','finished','ambiguous')), created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, UNIQUE(provider,modality,task_id,owner,attempt_id)); CREATE INDEX media_attempt_budget ON media_attempts(provider,modality,task_id,owner,state); PRAGMA user_version = 1; COMMIT;`);
    }
  }
  close() { this.db.close(); }
  private key(k: MediaBudgetKey) { for (const [n,v] of Object.entries(k)) validText(v,n); }
  /** Each call represents one payable attempt. Defaults are conservative, versioned and may be overridden by config. */
  reserve(k: MediaBudgetKey, attemptId: string = randomUUID(), amount?: number, configured: MediaBudgetLimit = DEFAULTS[k.modality]): MediaReservation {
    this.key(k); validText(attemptId,"尝试身份");
    const unit = configured.unit; const unitsCompatible = unit === unitFor(k.modality) || unit === "requests";
    if (!unitsCompatible) throw new Error("媒体额度单位与类型不匹配。");
    if (amount === undefined && unit !== "requests" && k.modality !== "image") throw new Error("缺少媒体计量长度；未知长度请使用 request-count 限额。");
    const charge = amount ?? 1; validAmount(charge); validAmount(configured.amount);
    const policyVersion = configured.policyVersion ?? "media-v1"; validText(policyVersion,"策略版本");
    return this.immediate(() => {
      const old = this.get(k, attemptId);
      if (old) { if (old.unit !== unit || old.amount !== charge) throw new Error("重复媒体尝试与原额度不符。"); return old; }
      const used = (this.db.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM media_attempts WHERE provider=? AND modality=? AND task_id=? AND owner=? AND state <> 'cancelled_before_start'").get(k.provider,k.modality,k.taskId,k.owner) as {n:number}).n;
      if (used + charge > configured.amount) throw new Error("媒体调用单位预算已用完。");
      this.db.prepare("INSERT INTO media_attempts(attempt_id,provider,modality,task_id,owner,unit,amount,policy_version,state,created_at) VALUES(?,?,?,?,?,?,?,?, 'reserved', ?)").run(attemptId,k.provider,k.modality,k.taskId,k.owner,unit,charge,policyVersion,Date.now());
      return this.get(k,attemptId)!;
    });
  }
  get(k: MediaBudgetKey, attemptId: string): MediaReservation | undefined {
    this.key(k); const r = this.db.prepare("SELECT attempt_id attemptId,provider,modality,task_id taskId,owner,unit,amount,state FROM media_attempts WHERE attempt_id=? AND provider=? AND modality=? AND task_id=? AND owner=?").get(attemptId,k.provider,k.modality,k.taskId,k.owner) as MediaReservation|undefined; return r;
  }
  start(k: MediaBudgetKey,id:string) { return this.transition(k,id,"start"); }
  cancelBeforeStart(k: MediaBudgetKey,id:string) { return this.transition(k,id,"cancel"); }
  finish(k: MediaBudgetKey,id:string) { return this.transition(k,id,"finish"); }
  markAmbiguous(k: MediaBudgetKey,id:string) { return this.transition(k,id,"ambiguous"); }
  private transition(k:MediaBudgetKey,id:string,action:"start"|"cancel"|"finish"|"ambiguous"):MediaReservation {
    return this.immediate(()=>{ const row=this.get(k,id); if(!row) throw new Error("媒体预算预留不存在。"); const target=action==="start"?"started":action==="cancel"?"cancelled_before_start":action==="finish"?"finished":"ambiguous";
      if(row.state===target) return row;
      const valid=(action==="start"&&row.state==="reserved")||(action==="cancel"&&row.state==="reserved")||((action==="finish"||action==="ambiguous")&&row.state==="started");
      if(!valid) throw new Error(`媒体尝试状态 ${row.state} 不允许 ${action}。`);
      const now=Date.now(); this.db.prepare("UPDATE media_attempts SET state=?,started_at=CASE WHEN ?='started' THEN ? ELSE started_at END,finished_at=CASE WHEN ? IN ('finished','ambiguous','cancelled_before_start') THEN ? ELSE finished_at END WHERE attempt_id=?").run(target,target,now,target,now,id); return this.get(k,id)!;
    });
  }
  private immediate<T>(f:()=>T):T { this.db.exec("BEGIN IMMEDIATE"); try{const r=f();this.db.exec("COMMIT");return r;}catch(e){this.db.exec("ROLLBACK");throw e;} }
}

export const DEFAULT_MEDIA_BUDGETS = DEFAULTS;
