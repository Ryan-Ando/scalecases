import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { reportStatus, reportRows, matchReports, outsideIndex } from '../mva/nativeLeads.js';
import { assembleDashboard } from '../mva/metrics.js';
import { computeStateTotals } from '../mva/stateTotals.js';
import { allWindows } from '../mva/time.js';

const config = JSON.parse(fs.readFileSync(new URL('../mva/config.default.json', import.meta.url)));
const now = new Date('2026-12-13T23:00:00Z');
const windows = allWindows(now);
const set = {id:'120256392443040119',accountId:'act_398928359758242',campaignId:'c'};
const metric = result => ({metricDTO:{name:'Leads Acc Con',id:54670},result});
const row = {id:1,adspendType:'FACEBOOK',adSpendId:set.id,customMetrics:[metric(0)]};
const read = (rows,totalRows=rows.length) => reportRows(windows.d5,'SOURCE',async path =>
  path==='generate'?'id':{status:'SUCCESSFUL',report:{rows,totalRows}},async()=>{});

test('zero is authoritative, missing columns and incomplete windows fall back',async()=>{
  const rows = await read([row]);
  assert.equal(matchReports({d5:rows},[set]).get(set.id).d5,0);
  assert.equal(matchReports({d5:rows,d3:new Map()},[set]).size,0);
  assert.equal(matchReports({d5:rows},[{...set,accountId:'act_758516163121709'}]).size,0);
  await assert.rejects(read([row],2));
  await assert.rejects(read([row,{...row,id:2}]));
  await assert.rejects(read([{...row,customMetrics:[metric(-1)]}]));
});
test('reports require distinct pages and a successful poll',async()=>{
  let count=0;
  const rows=await reportRows(windows.d5,'SOURCE',async (path,data)=>{
    if(data){assert.equal(data.configuration.reportAttribution.attributionModel,'LAST_CLICK');return 'id'}
    if(!count++)return {status:'IN_PROGRESS'};
    const offset=Number(path.split('=').at(-1))*250;
    return {status:'SUCCESSFUL',report:{totalRows:251,rows:Array.from({length:offset?1:250},(_,i)=>({...row,id:i+offset,adSpendId:String(i+offset)}))}};
  },async()=>{});
  assert.equal(rows.size,251);
});
test('native reports drive CPL and action; unindexed conversions count once in state totals',async()=>{
  const metrics=Object.fromEntries(Object.keys(windows).map(k=>[k,{spend:600}]));
  const campaigns=[{id:'c',name:'LSS CA',accountId:set.accountId,spend:{d5:600}}];
  const adsets=[{...set,metrics,name:'Same'}];
  const data={now,config,windows,adsets,campaigns,ads:[]};
  const native={sets:new Map([[set.id,{d3:2,d5:2,d14:2,d30:2,complete:2}]]),ads:new Map()};
  assert.equal(assembleDashboard(data).adsets[0].action,'Kill');
  const result=assembleDashboard({...data,native}).adsets[0];
  assert.equal(result.action,'Keep');
  assert.equal(result.windows.d5.cpl,300);
  assert.equal(result.leadSource,'native');
  const raw={account:'accident connect',campaign:'LSS CA','Leads Acc Con':1};
  native.extra=outsideIndex({d5:new Map([[set.id,raw],['paused',raw]])},adsets);
  const totals=computeStateTotals({native,windows,hyros:{a:{status:"pending",pending:16}},totals:{campaigns,adsets},leads:[{id:'p',clicks:[{trackedUrl:'/next-steps',date:'2026-12-13',adsetId:set.id}]}]});
  assert.equal(totals.all.d5.hyrosLeads,3);
  assert.equal(totals.all.d5.cpl,200);
  assert.equal(totals.complete,true);
  const backup={complete:false,pending:16};
  assert.equal(reportStatus(native,backup,now).complete,true);
  assert.equal(reportStatus(native,backup,now).backup.pending,16);
  assert.equal(reportStatus(null,backup,now).complete,false);
});
