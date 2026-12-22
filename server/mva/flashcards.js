import {californiaReport} from './california.js';
import {report as leadReport} from './leadSnapshots.js';
import {researchFinding} from './leadResearch.js';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readJson,writeJson} from './store.js';
import {isoDatePT} from './time.js';
import {replay} from './health.js';

const choices=['Kill','Cut 20%','Watch','Keep','Scale','Scale hard'];
const file=root=>path.join(root,'flashcards.json');
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,24);
const usable=r=>r.hyrosStatus==='ready' && !r.alreadyOff && !r.leadMismatch && r.goal>0 &&
  r.state && r.rule!=='hard-cap' && r.rule!=='data' && r.windows?.d5?.spend>0 &&
  [r.windows.d5,r.windows.d3].every(w=>Number.isFinite(w?.spend)&&Number.isInteger(w.hyrosLeads));

function context(r){
  const {d5,d3}=r.windows;
  return [r.state,r.goal,r.rule,r.action,!!r.proven,!!r.cbo,Math.min(d5.hyrosLeads,3),
    d5.spend<=r.goal*(d5.hyrosLeads+1),d3.spend>r.goal*d3.hyrosLeads].join('|');
}

// One vote per distinct example. The case being scored cannot vote for itself.
export function preference(row,answers){
  if(!usable(row)) return null;
  const key=context(row), votes=new Map();
  for(const a of answers) if(a.key===key && a.set!==row.id && a.choice!=='Skip') votes.set(a.set,a.choice);
  const counts=new Map();
  for(const vote of votes.values()) counts.set(vote,(counts.get(vote)||0)+1);
  const [choice,n]=[...counts].sort((a,b)=>b[1]-a[1])[0]||[];
  return n>=3 && n/votes.size>=0.75 ? {choice,n,total:votes.size} : null;
}

export function addPreferences(root,doc){
  const answers=readJson(file(root),[]);
  if(answers.length) for(const row of doc.adsets||[]) row.preference=preference(row,answers);
}

function finding(row,rows,groups){
  const d=row.windows.d5;
  const key=[row.state,row.proven?'Proven':'Unproven',row.goal*(d.hyrosLeads+1)-d.spend<=.2*row.goal?'Tight':'Room'].join(' / ');
  const g=groups[key];
  if(row.action==='Watch' && d.spend>row.goal*d.hyrosLeads && row.windows.d3.spend>row.goal*row.windows.d3.hyrosLeads && g?.n>=5){
    return g.hit+' of '+g.n+' comparable '+row.state+' Watch cases were back at goal 24–36 hours later. '+(g.total-g.n)+' of '+g.total+' lacked a usable follow-up. This is an observed rate, not a prediction.';
  }
  const peers=rows.filter(r=>r.id!==row.id && r.state===row.state && r.goal===row.goal);
  if(peers.length<4) return null;
  const wins=peers.filter(r=>r.windows.d5.hyrosLeads>0 && r.windows.d5.spend<=r.goal*r.windows.d5.hyrosLeads);
  const spent=peers.reduce((n,r)=>n+r.windows.d5.spend,0);
  const leads=peers.reduce((n,r)=>n+r.windows.d5.hyrosLeads,0);
  return wins.length+' of '+peers.length+' other eligible '+row.state+' ad sets met goal in the same five days. Combined '+(leads?'CPL was $'+(spent/leads).toFixed(2):'spend was $'+spent.toFixed(2)+' with zero leads')+'. Excludes hard cuts and incomplete rows.';
}

export function deck(doc,answers,calls,now,study={}){
  const day=isoDatePT(now), today=answers.filter(a=>a.day===day);
  const trained=answers.filter(a=>a.choice!=='Skip');
  const rows=(doc?.adsets||[]).filter(usable);
  const groups=replay(calls,now);
  const completed=today.filter(a=>a.choice!=='Skip').length;
  const recentAnswers=trained.slice(-5).reverse().map(({id,name,choice,action,note,day})=>({id,name,choice,action,note,day}));
  const stats={day,recentAnswers,completed,total:trained.length,research:trained.filter(a=>a.finding).length,at:doc?.generatedAt};
  if(completed>=5 || !doc?.generatedAt || +now-Date.parse(doc.generatedAt)>12*3600000) return stats;
  const recent=new Set(answers.filter(a=>a.choice==='Skip'?a.day===day:+now-a.at<7*86400000).map(a=>a.set));
  const available=rows.filter(r=>!recent.has(r.id));
  const wantsResearch=[1,5,8].includes(trained.length%10);
  const priority=r=>r.leadWatch?.flag?-1:['Watch','Cut 20%','Kill'].includes(r.action)?0:1;
  available.sort((a,b)=>priority(a)-priority(b)||hash(day+a.id).localeCompare(hash(day+b.id)));
  let row, insight;
  if(wantsResearch){
    for(const candidate of available){
      const result=researchFinding(study.byState?.[candidate.state],candidate.state,study.stateTrends?.[candidate.state]);
      if(result){row=candidate;insight=result;break;}
    }
    if(!row) for(const candidate of available){
      const text=finding(candidate,rows,groups);
      if(text){row=candidate;insight=text;break;}
    }
  }
  row ||= available[0];
  if(!row) return stats;
  const {id:set,state,name,goal,proven,cbo,action,reason,windows:{d5,d3,d30}}=row;
  const id=hash(JSON.stringify([day,doc.generatedAt,set,insight,trained.length]));
  return {...stats,card:{id,set,state,name,goal,proven,cbo,action,reason,d5,d3,d30,leadWatch:row.leadWatch,
    finding:insight,preference:preference(row,answers),key:context(row)}};
}

export function installCards(router,root,clock){
  router.get('/california-study',(_req,res)=>{
    const doc=readJson(path.join(root(),'dashboard.json'));
    if(!doc?.stateTotals?.campaigns)return res.status(503).json({pending:true});
    return res.set('Cache-Control','no-store').json(californiaReport(root(),doc));
  });
  router.get('/lead-snapshots',(req,res)=>res.set('Cache-Control','no-store').json(leadReport(root(),clock(),req.query)));
  function handle(req,res){
    res.set('Cache-Control','no-store');
    const dir=root(), now=new Date(clock()), target=file(dir);
    const answers=readJson(target,[]), doc=readJson(path.join(dir,'dashboard.json'),null);
    const calls=readJson(path.join(dir,'audit.json'),{}).calls||[];
    const study=leadReport(dir,+now);
    let result=deck(doc,answers,calls,now,study);
    if(req.method==='POST'){
      const {id,choice,note=''}=req.body||{};
      if(![...choices,'Skip'].includes(choice)||typeof note!=='string'||note.length>600) return res.sendStatus(400);
      if(!result.card || result.card.id!==id) return res.status(409).json({error:'Card changed. Reload to review the current example.'});
      answers.push(choice==='Skip'?{set:result.card.set,choice,day:result.day}:
        {...result.card,choice,note:note.trim(),day:result.day,at:+now});
      writeJson(target,answers);
      result=deck(doc,answers,calls,now,study);
    }
    res.json(result);
  }
  router.get('/flashcards',handle);
  router.post('/flashcards',handle);
}
