import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MediaBudgetStore } from "../../examples/companion/media-budget-store";

test("media budget persists reservations and charges failed/fallback attempts separately", () => {
  const dir = mkdtempSync(join(tmpdir(), "nemos-media-budget-")); const db = join(dir,"budget.db");
  const key = { provider:"fake-provider", modality:"image" as const, taskId:"task-1", owner:"owner-1" };
  try {
    let store = new MediaBudgetStore(db);
    store.reserve(key,"attempt-1",1,{unit:"images",amount:2,policyVersion:"test-v1"}); store.start(key,"attempt-1");
    store.close(); store = new MediaBudgetStore(db);
    assert.equal(store.get(key,"attempt-1")?.state,"started");
    store.markAmbiguous(key,"attempt-1");
    store.reserve(key,"fallback-2",1,{unit:"images",amount:2,policyVersion:"test-v1"}); store.start(key,"fallback-2"); store.finish(key,"fallback-2");
    assert.throws(()=>store.reserve(key,"fallback-3",1,{unit:"images",amount:2,policyVersion:"test-v1"}),/预算已用完/);
    store.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("SQLite immediate transactions serialize concurrent admissions and only pre-start cancel refunds", async () => {
  const dir=mkdtempSync(join(tmpdir(),"nemos-media-budget-race-")); const db=join(dir,"budget.db");
  const a=new MediaBudgetStore(db), b=new MediaBudgetStore(db); const key={provider:"fake",modality:"tts" as const,taskId:"t",owner:"o"};
  try {
    a.reserve(key,"cancel-me",5,{unit:"characters",amount:5}); a.cancelBeforeStart(key,"cancel-me");
    const results=await Promise.allSettled([
      Promise.resolve().then(()=>a.reserve(key,"one",5,{unit:"characters",amount:5})),
      Promise.resolve().then(()=>b.reserve(key,"two",5,{unit:"characters",amount:5})),
    ]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
    assert.equal(results.filter(r=>r.status==="rejected").length,1);
    const id=results[0].status==="fulfilled"?"one":"two"; a.start(key,id);
    assert.throws(()=>a.cancelBeforeStart(key,id),/不允许/);
  } finally { a.close(); b.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("unknown ASR length can be admitted using a request-count cap", () => {
  const dir=mkdtempSync(join(tmpdir(),"nemos-media-budget-asr-")); const store=new MediaBudgetStore(join(dir,"budget.db"));
  try {
    const key={provider:"fake",modality:"asr" as const,taskId:"t",owner:"o"};
    assert.equal(store.reserve(key,"unknown-duration",undefined,{unit:"requests",amount:1,policyVersion:"test-v1"}).unit,"requests");
    assert.throws(()=>store.reserve(key,"another-request",undefined,{unit:"requests",amount:1}),/预算已用完/);
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test("unknown duration fails closed unless request-count mode is configured", () => {
  const dir=mkdtempSync(join(tmpdir(),"nemos-media-budget-unknown-")); const store=new MediaBudgetStore(join(dir,"budget.db"));
  try {
    const key={provider:"fake",modality:"video" as const,taskId:"t",owner:"o"};
    assert.throws(()=>store.reserve(key,"unknown-seconds"),/使用 request-count/);
    assert.equal(store.reserve(key,"request-cap",undefined,{unit:"requests",amount:2}).amount,1);
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});
