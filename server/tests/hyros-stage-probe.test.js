import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {receiveStage,stageStatus} from '../hyrosStageProbe.js';

test('rejects unsigned and tampered events, deduplicates signed deliveries, returns field types only',()=>{
 process.env.DATA_DIR=mkdtempSync(path.join(tmpdir(),'hyros-test-'));
 process.env.HYROS_STAGE_SECRET='local-fixture';
 const raw=Buffer.from(JSON.stringify({type:'lead.stage.changed',eventId:'private-id',body:{email:'private',lead:{id:'private-lead',lastSource:{adSource:{adSourceId:'private-ad'}}}}}));
 const sig=createHmac('sha256',process.env.HYROS_STAGE_SECRET).update(raw).digest('hex');
 const res={sendStatus:s=>s,set(){return this},json:v=>v};
 const send=(body,header)=>receiveStage({body,get:()=>header},res);
 assert.equal(send(raw,''),401);
 assert.equal(send(Buffer.concat([raw,Buffer.from(' ')]),sig),401);
 assert.equal(send(raw,sig),200);
 assert.equal(send(raw,sig),200);
 const result=stageStatus({},res);
 assert.equal(result.count,1);
 assert.equal(result.rejected[0].reason,'signature');
 assert.equal(result.rejected[1].reason,'missing signature');
 assert.ok(!JSON.stringify(result).includes(sig));
 assert.equal(result.samples[0].fields.body.lead.lastSource.adSource.adSourceId,'string');
 assert.doesNotMatch(JSON.stringify(result),/private|email/);
});
