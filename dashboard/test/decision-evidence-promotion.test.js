'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs');
const os=require('os');
const path=require('path');
const Database=require('better-sqlite3');
const { createDecisionLedger }=require('../lib/decision-ledger');
const { createBridgeJobStore }=require('../lib/bridge-job-store');

test('verified Bridge results promote idempotently into immutable self-contained Decision Evidence',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'decision-promotion-'));
  const paperPath=path.join(dir,'paper.db');
  const ledger=createDecisionLedger({ dbPath:paperPath });
  const bridge=createBridgeJobStore({ dbPath:path.join(dir,'bridge.db') });
  try {
    const job=bridge.createJob({
      action:'headlines',input:{ mode:'cn',limit:3 },idempotencyKey:'promotion-bridge-job'
    }).job;
    bridge.startJob(job.id,'promotion-worker');
    bridge.completeJob(job.id,{ items:[{ title:'公告',url:'https://example.test/item' }] });
    const verified=bridge.getVerifiedResultSnapshot(job.id,{ expectedMode:'cn' });
    const first=ledger.promoteVerifiedEvidence({
      idempotencyKey:'promotion-command-0001',verified,
      mode:'cn',evidenceType:'NEWS',title:'已验证公告',summary:'Bridge verified',actor:'desktop-user'
    });
    const replay=ledger.promoteVerifiedEvidence({
      idempotencyKey:'promotion-command-0001',verified,
      mode:'cn',evidenceType:'NEWS',title:'已验证公告',summary:'Bridge verified',actor:'desktop-user'
    });
    assert.equal(replay.id,first.id);
    assert.equal(replay.idempotencyReplayed,true);
    assert.equal(first.evidence.source_kind,'BRIDGE');
    assert.equal(first.evidence.content_sha256,verified.artifactSha256);
    const verify=new Database(paperPath);
    assert.equal(verify.prepare('SELECT COUNT(*) AS count FROM decision_evidence_promotions').get().count,1);
    assert.throws(
      ()=>verify.prepare('UPDATE decision_evidence_promotions SET actor=?').run('tamper'),
      /IMMUTABLE_EVIDENCE_PROMOTION/
    );
    assert.throws(
      ()=>verify.prepare('DELETE FROM decision_evidence_promotions').run(),
      /IMMUTABLE_EVIDENCE_PROMOTION/
    );
    verify.close();
  } finally {
    bridge.close();ledger.close();fs.rmSync(dir,{ recursive:true,force:true });
  }
});
