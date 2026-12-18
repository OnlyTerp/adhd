import {homedir} from 'node:os';
import {join as joinPath} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,readFileSync,existsSync,rmSync} from 'node:fs';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {processIdentity,sameProcess} from './identity.mjs';
import {readBoundedRegularFile,writeFileAtomic} from './fs-io.mjs';

const ownProcess=processIdentity(process.pid);
export const terminalStates=['completed','stopped','failed','interrupted','limited','blocked','recording_failed','restored'];
export const VERDICTS=['supported','unsupported','contradicted','unverified'];
export const SEARCH_RECORD_TYPES=['objective','round','note','evidence'];
const ALLOWED_IMAGE_TYPES={'image/png':'png','image/jpeg':'jpg','image/webp':'webp'};
const ASSET_ID_RE=/^[a-zA-Z0-9_-]{1,128}$/;
const MAX_IMAGE_BYTES=5*1024*1024;
const MAX_IMAGE_BASE64_CHARS=Math.ceil(MAX_IMAGE_BYTES/3)*4;
const MAX_ATTACHMENTS_PER_EVIDENCE=4;
const sanitizeAssetFilename=(raw,fallback)=>String(raw||'').trim().replace(/[/\\<>:"|?*\[\]\x00-\x1f]+/g,'_').slice(0,128)||fallback;
function confinedPath(baseDir,fileName){
  const resolvedBase=path.resolve(baseDir);
  const resolvedTarget=path.resolve(resolvedBase,fileName);
  const prefix=resolvedBase.endsWith(path.sep)?resolvedBase:resolvedBase+path.sep;
  if(!resolvedTarget.startsWith(prefix)||path.dirname(resolvedTarget)!==resolvedBase)throw new Error('Asset path escapes confined directory');
  return resolvedTarget;
}
function decodeImageBase64(raw,{allowDataUrl=false}={}){
  if(typeof raw!=='string')throw new Error('Invalid base64 image data');
  let body=raw;
  if(allowDataUrl){
    if(body.length>MAX_IMAGE_BASE64_CHARS+262144)throw new Error('Image attachment must be 1 byte to 5 MiB');
    body=body.replace(/^data:image\/[a-z+]+;base64,/i,'').replace(/\s+/g,'');
  }else{
    if(body.length>MAX_IMAGE_BASE64_CHARS)throw new Error('Package asset base64 exceeds 5 MiB limit');
  }
  if(!body||body.length>MAX_IMAGE_BASE64_CHARS)throw new Error(body?'Image attachment must be 1 byte to 5 MiB':'Invalid base64 image data');
  if(body.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(body))throw new Error('Invalid base64 image data');
  const buf=Buffer.from(body,'base64');
  if(!buf.length||buf.length>MAX_IMAGE_BYTES)throw new Error('Image attachment must be 1 byte to 5 MiB');
  return buf;
}
export const digest=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const digestBuffer=buf=>createHash('sha256').update(buf).digest('hex');
const iso=()=>new Date().toISOString();
const bounded=(s,label,max)=>{if(typeof s!=='string'||!s.trim()||Buffer.byteLength(s)>max)throw new Error('Invalid '+label);return s;};
const pageSize=n=>Math.max(1,Math.min(20,Number.isInteger(n)?n:5));
function validateImageBuffer(buf,mimeType){
  if(!Buffer.isBuffer(buf)||!buf.length||buf.length>MAX_IMAGE_BYTES)throw new Error('Image attachment must be 1 byte to 5 MiB');
  if(mimeType==='image/png')return buf.length>=8&&buf[0]===0x89&&buf[1]===0x50&&buf[2]===0x4e&&buf[3]===0x47&&buf[4]===0x0d&&buf[5]===0x0a&&buf[6]===0x1a&&buf[7]===0x0a;
  if(mimeType==='image/jpeg')return buf.length>=3&&buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff;
  if(mimeType==='image/webp')return buf.length>=12&&buf.subarray(0,4).toString('ascii')==='RIFF'&&buf.subarray(8,12).toString('ascii')==='WEBP';
  return false;
}
function sanitizeFtsQuery(raw){
  const parts=[];
  for(const m of raw.matchAll(/"([^"]+)"|([^\s]+)/g)){
    const phrase=m[1],word=m[2];
    if(phrase){
      const clean=phrase.replace(/[^\p{L}\p{N}_-]+/gu,' ').trim();
      if(clean)parts.push('"'+clean.replaceAll('"','""')+'"');
    }else if(word){
      const clean=word.replace(/[^\p{L}\p{N}_-]+/gu,' ').trim();
      if(!clean)continue;
      for(const tok of clean.split(/\s+/)){
        if(!tok)continue;
        parts.push('"'+tok.replaceAll('"','""')+'"'+(tok.length>=2?'*':''));
      }
    }
  }
  return parts.join(' ');
}
function formatSnippet(raw){
  if(typeof raw!=='string')return '';
  return raw.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('\u0001','<mark>').replaceAll('\u0002','</mark>');
}
function aggregateVerdict(list){
  if(!list?.length)return null;
  if(list.some(v=>v.verdict==='contradicted'))return 'contradicted';
  if(list.some(v=>v.verdict==='unsupported'))return 'unsupported';
  if(list.some(v=>v.verdict==='supported'))return 'supported';
  return 'unverified';
}
function summarizeVerdicts(list){
  if(!list?.length)return null;
  const counts={supported:0,unsupported:0,contradicted:0,unverified:0};
  for(const v of list)if(v.verdict in counts)counts[v.verdict]++;
  return counts;
}
function searchTrustTier(item){
  if(item.verdict==='contradicted')return 4;
  if(item.superseded)return 3;
  if(item.verdict==='unsupported'||item.evidenceStatus==='stale')return 2;
  if(item.verdict==='supported')return 0;
  return 1;
}
function parseAttachments(attachments,{allowFilePath=true}={}){
  if(attachments===undefined||attachments===null)return [];
  if(!Array.isArray(attachments))throw new Error('attachments must be an array');
  if(attachments.length>MAX_ATTACHMENTS_PER_EVIDENCE)throw new Error('At most '+MAX_ATTACHMENTS_PER_EVIDENCE+' image attachments per evidence record');
  return attachments.map((att,i)=>{
    if(!att||typeof att!=='object')throw new Error('Invalid image attachment at index '+i);
    const mimeType=String(att.mimeType||'').toLowerCase();
    const ext=ALLOWED_IMAGE_TYPES[mimeType];
    if(!ext)throw new Error('Unsupported image attachment type: '+(att.mimeType||'unknown')+'. Only PNG, JPEG, and WebP are allowed.');
    const hasBase64=att.dataBase64!==undefined;
    const hasFilePath=att.filePath!==undefined;
    if(hasFilePath&&!allowFilePath)throw new Error('filePath image attachments are not allowed over HTTP; supply dataBase64 instead');
    if(hasBase64&&hasFilePath)throw new Error('Image attachment must supply either dataBase64 or filePath, not both');
    const rawName=typeof att.filename==='string'&&att.filename.trim()?att.filename.trim():'image-'+(i+1)+'.'+ext;
    const filename=sanitizeAssetFilename(rawName,'image-'+(i+1)+'.'+ext);
    let buf;
    if(typeof att.dataBase64==='string'){
      buf=decodeImageBase64(att.dataBase64,{allowDataUrl:true});
    }else if(typeof att.filePath==='string'&&path.isAbsolute(att.filePath)){
      buf=readBoundedRegularFile(att.filePath,{
        name:'Image attachment filePath',
        minBytes:1,
        maxBytes:MAX_IMAGE_BYTES,
        notRegularMessage:'Image attachment filePath must be a regular file',
        sizeMessage:'Image attachment must be 1 byte to 5 MiB',
        readErrorMessage:e=>'Image attachment filePath could not be read ('+(e?.code??e?.message??'error')+')',
      });
    }else throw new Error(allowFilePath?'Image attachment needs dataBase64 or absolute filePath':'Image attachment needs dataBase64');
    if(!validateImageBuffer(buf,mimeType))throw new Error('Image attachment bytes do not match declared type '+mimeType);
    return {filename,mimeType,ext,bytes:buf.length,sha256:digestBuffer(buf),buffer:buf};
  });
}

export class Store {
  constructor(directory){
    this.directory=directory;this.instance=randomUUID();mkdirSync(directory,{recursive:true});this.db=new DatabaseSync(path.join(directory,'studio.sqlite'));
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;"+
      "CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY,request_id TEXT UNIQUE NOT NULL,goal TEXT NOT NULL,context TEXT NOT NULL,created_at TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS runs(session_id TEXT PRIMARY KEY,config TEXT NOT NULL,state TEXT NOT NULL,owner_pid INTEGER NOT NULL,detail TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS sources(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,event_id TEXT NOT NULL,thinker INTEGER NOT NULL,round INTEGER NOT NULL,thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,model TEXT NOT NULL,text TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(session_id,event_id));"+
      "CREATE TABLE IF NOT EXISTS revisions(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,through_source INTEGER NOT NULL,markdown TEXT NOT NULL,created_at TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS audit(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,role TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS controllers(instance TEXT PRIMARY KEY,pid INTEGER NOT NULL,identity TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS evidence(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,uid TEXT NOT NULL,request_id TEXT NOT NULL,payload TEXT NOT NULL,hash TEXT NOT NULL,input_revision INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(session_id,request_id));"+
      "CREATE TABLE IF NOT EXISTS packets(session_id TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,hash TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(session_id,revision));"+
      "CREATE TABLE IF NOT EXISTS exports(session_id TEXT PRIMARY KEY,source_head INTEGER NOT NULL,revision_head INTEGER NOT NULL,input_revision INTEGER NOT NULL,verification_head INTEGER NOT NULL DEFAULT 0,path TEXT,error TEXT,updated_at TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS reservations(session_id TEXT NOT NULL,operation_id TEXT PRIMARY KEY,epoch INTEGER NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL);"+
      "CREATE TABLE IF NOT EXISTS verifications(sequence INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,revision_sequence INTEGER NOT NULL,claim_id TEXT NOT NULL,verdict TEXT NOT NULL,rationale TEXT NOT NULL,cited_sources TEXT NOT NULL,cited_evidence TEXT NOT NULL,claim_hash TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(session_id,revision_sequence,claim_id));"+
      "CREATE TABLE IF NOT EXISTS evidence_assets(id TEXT NOT NULL,session_id TEXT NOT NULL,evidence_uid TEXT NOT NULL,filename TEXT NOT NULL,mime_type TEXT NOT NULL,ext TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(session_id,id));"+
      "CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(session_id UNINDEXED,record_type UNINDEXED,record_id UNINDEXED,title,body,created_at UNINDEXED,tokenize='unicode61');"+
      "CREATE TABLE IF NOT EXISTS search_index_keys(session_id TEXT NOT NULL,record_type TEXT NOT NULL,record_id TEXT NOT NULL,fts_rowid INTEGER NOT NULL,PRIMARY KEY(session_id,record_type,record_id));"+
      "CREATE INDEX IF NOT EXISTS source_session ON sources(session_id,sequence);CREATE INDEX IF NOT EXISTS revision_session ON revisions(session_id,sequence);CREATE INDEX IF NOT EXISTS audit_session ON audit(session_id,sequence);CREATE INDEX IF NOT EXISTS verification_session ON verifications(session_id,revision_sequence,sequence);CREATE INDEX IF NOT EXISTS asset_session ON evidence_assets(session_id,evidence_uid);");
    for(const [table,columns] of Object.entries({runs:{owner_token:"TEXT NOT NULL DEFAULT ''",epoch:'INTEGER NOT NULL DEFAULT 1'},sources:{uid:"TEXT NOT NULL DEFAULT ''",input_revision:'INTEGER NOT NULL DEFAULT 1',feedback_revision:'INTEGER NOT NULL DEFAULT 0'},revisions:{input_revision:'INTEGER NOT NULL DEFAULT 1',feedback:"TEXT NOT NULL DEFAULT '{}' "},exports:{verification_head:'INTEGER NOT NULL DEFAULT 0'}})){
      const known=this.db.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
      for(const [name,type] of Object.entries(columns))if(!known.includes(name))this.db.exec('ALTER TABLE '+table+' ADD COLUMN '+name+' '+type);
    }
    const assetPkCols=this.db.prepare('PRAGMA table_info(evidence_assets)').all().filter(c=>c.pk>0).map(c=>c.name);
    if(assetPkCols.length!==2||!assetPkCols.includes('session_id')||!assetPkCols.includes('id')){
      this.transaction(()=>{
        this.db.exec("CREATE TABLE evidence_assets_migrated(id TEXT NOT NULL,session_id TEXT NOT NULL,evidence_uid TEXT NOT NULL,filename TEXT NOT NULL,mime_type TEXT NOT NULL,ext TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(session_id,id));"+
          "INSERT INTO evidence_assets_migrated(id,session_id,evidence_uid,filename,mime_type,ext,bytes,sha256,created_at) SELECT id,session_id,evidence_uid,filename,mime_type,ext,bytes,sha256,created_at FROM evidence_assets;"+
          "DROP TABLE evidence_assets;ALTER TABLE evidence_assets_migrated RENAME TO evidence_assets;"+
          "CREATE INDEX IF NOT EXISTS asset_session ON evidence_assets(session_id,evidence_uid);");
      });
    }
    this.db.exec("UPDATE sources SET uid='source-'||sequence WHERE uid=''");
    this.backfillSearchIndex();
    this.db.prepare('INSERT INTO controllers VALUES(?,?,?)').run(this.instance,process.pid,JSON.stringify(ownProcess));
  }
  indexSearch(sessionId,recordType,recordId,title,body,createdAt,{isNew=false}={}){
    if(!isNew){
      const existing=this.db.prepare('SELECT fts_rowid FROM search_index_keys WHERE session_id=? AND record_type=? AND record_id=?').get(sessionId,recordType,recordId);
      if(existing)this.db.prepare('DELETE FROM search_index WHERE rowid=?').run(existing.fts_rowid);
    }
    const ins=this.db.prepare('INSERT INTO search_index(session_id,record_type,record_id,title,body,created_at) VALUES(?,?,?,?,?,?)').run(sessionId,recordType,recordId,title??'',body??'',createdAt??iso());
    this.db.prepare('INSERT INTO search_index_keys(session_id,record_type,record_id,fts_rowid) VALUES(?,?,?,?) ON CONFLICT(session_id,record_type,record_id) DO UPDATE SET fts_rowid=excluded.fts_rowid').run(sessionId,recordType,recordId,Number(ins.lastInsertRowid));
  }
  backfillSearchIndex(){
    const counts=()=>({
      expected:this.db.prepare('SELECT (SELECT count(*) FROM workspaces)+(SELECT count(*) FROM sources)+(SELECT count(*) FROM revisions)+(SELECT count(*) FROM evidence) n').get().n,
      indexed:this.db.prepare('SELECT count(*) n FROM search_index').get().n,
      keys:this.db.prepare('SELECT count(*) n FROM search_index_keys').get().n,
    });
    const pre=counts();
    if(pre.expected===0&&pre.indexed===0&&pre.keys===0)return;
    if(pre.expected===pre.indexed&&pre.expected===pre.keys)return;
    this.transaction(()=>{
      // Re-read counts inside the write transaction so concurrent controller startups never race into duplicate inserts.
      const {expected,indexed,keys}=counts();
      if(expected===0&&indexed===0&&keys===0)return;
      if(expected===indexed&&expected===keys)return;
      if(indexed===0){
        this.db.exec('DELETE FROM search_index_keys');
      }else{
        this.db.exec('DELETE FROM search_index_keys WHERE fts_rowid NOT IN (SELECT rowid FROM search_index)');
        this.db.exec('INSERT OR IGNORE INTO search_index_keys(session_id,record_type,record_id,fts_rowid) SELECT session_id,record_type,record_id,max(rowid) FROM search_index GROUP BY session_id,record_type,record_id');
        const dedupedKeys=this.db.prepare('SELECT count(*) n FROM search_index_keys').get().n;
        if(indexed>dedupedKeys)this.db.exec('DELETE FROM search_index WHERE rowid NOT IN (SELECT fts_rowid FROM search_index_keys)');
      }
      for(const w of this.db.prepare("SELECT w.* FROM workspaces w WHERE NOT EXISTS (SELECT 1 FROM search_index_keys k WHERE k.session_id=w.id AND k.record_type='objective' AND k.record_id=w.id)").all()){
        this.indexSearch(w.id,'objective',w.id,'Objective',w.goal+(w.context?'\n'+w.context:''),w.created_at,{isNew:true});
      }
      for(const s of this.db.prepare("SELECT s.* FROM sources s WHERE NOT EXISTS (SELECT 1 FROM search_index_keys k WHERE k.session_id=s.session_id AND k.record_type='round' AND k.record_id=s.uid) ORDER BY s.sequence").all()){
        this.indexSearch(s.session_id,'round',s.uid,'Thinker '+s.thinker+' · Round '+s.round,s.text,s.created_at,{isNew:true});
      }
      const missingRevCount=this.db.prepare("SELECT count(*) n FROM revisions r WHERE NOT EXISTS (SELECT 1 FROM search_index_keys k WHERE k.session_id=r.session_id AND k.record_type='note' AND k.record_id=('revision-'||r.sequence))").get().n;
      if(missingRevCount>0){
        const numbered=this.db.prepare("SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r.session_id ORDER BY r.sequence) AS rev_num FROM revisions r ORDER BY r.sequence").all();
        const existingNotes=new Set(this.db.prepare("SELECT session_id||':'||record_id k FROM search_index_keys WHERE record_type='note'").all().map(x=>x.k));
        for(const r of numbered){
          const recId='revision-'+r.sequence;
          if(existingNotes.has(r.session_id+':'+recId))continue;
          const fb=JSON.parse(r.feedback||'{}'),extra=(fb.findings??[]).map(f=>f.summary).join('\n');
          this.indexSearch(r.session_id,'note',recId,'Tracker notes · Revision '+r.rev_num,r.markdown+(extra?'\n'+extra:''),r.created_at,{isNew:true});
        }
      }
      for(const e of this.db.prepare("SELECT e.* FROM evidence e WHERE NOT EXISTS (SELECT 1 FROM search_index_keys k WHERE k.session_id=e.session_id AND k.record_type='evidence' AND k.record_id=e.uid) ORDER BY e.sequence").all()){
        const p=JSON.parse(e.payload||'{}');
        this.indexSearch(e.session_id,'evidence',e.uid,(p.status||'')+' · '+(p.provenance||''),(p.text||'')+'\n'+(p.provenance||''),e.created_at,{isNew:true});
      }
    });
  }
  search({query,sessionId,recordType,since,until,limit=20}={}){
    bounded(query,'search query',500);
    const fts=sanitizeFtsQuery(query);
    if(!fts)return {query,total:0,results:[],groups:[]};
    if(recordType!==undefined&&recordType!==null&&recordType!==''&&!SEARCH_RECORD_TYPES.includes(recordType))throw new Error('Invalid recordType; expected one of '+SEARCH_RECORD_TYPES.join(', '));
    if(since!==undefined&&since!==null&&since!==''&&!Number.isFinite(Date.parse(since)))throw new Error('Invalid since date');
    if(until!==undefined&&until!==null&&until!==''&&!Number.isFinite(Date.parse(until)))throw new Error('Invalid until date');
    const max=Math.max(1,Math.min(50,Number.isInteger(limit)?limit:20));
    const where=['search_index MATCH ?'],params=[fts];
    if(sessionId){where.push('search_index.session_id = ?');params.push(sessionId);}
    if(recordType){where.push('search_index.record_type = ?');params.push(recordType);}
    if(since){where.push('search_index.created_at >= ?');params.push(new Date(since).toISOString());}
    if(until){where.push('search_index.created_at <= ?');params.push(new Date(until).toISOString());}
    // Phase 1: score and trust-rank every FTS5 match before applying LIMIT so verified/supported hits
    // are never dropped behind a large block of lower-trust text matches.
    const metaSql="SELECT search_index.rowid AS fts_rowid, search_index.session_id, search_index.record_type, search_index.record_id, search_index.created_at, "+
      "bm25(search_index) AS score FROM search_index WHERE "+where.join(' AND ');
    const rows=this.db.prepare(metaSql).all(...params);
    if(!rows.length)return {query,total:0,results:[],groups:[]};
    const sessionMeta=new Map();
    const getSessionMeta=sid=>{
      let m=sessionMeta.get(sid);
      if(m)return m;
      const allVer=this.verifications(sid);
      const effectiveVer=this.effectiveVerifications(sid);
      const verByRev=new Map(),verBySource=new Map(),verByEvidence=new Map();
      for(const v of allVer){
        const list=verByRev.get(v.revision_sequence)??[];list.push(v);verByRev.set(v.revision_sequence,list);
      }
      for(const v of effectiveVer){
        for(const s of v.citedSources??[]){const list=verBySource.get(s)??[];list.push(v);verBySource.set(s,list);}
        for(const e of v.citedEvidence??[]){const list=verByEvidence.get(e)??[];list.push(v);verByEvidence.set(e,list);}
      }
      const evRows=this.db.prepare('SELECT uid,payload FROM evidence WHERE session_id=? ORDER BY sequence').all(sid);
      const evByUid=new Map(),supersededBy=new Map();
      for(const er of evRows){
        const ep=JSON.parse(er.payload||'{}');
        evByUid.set(er.uid,ep);
        if(typeof ep.supersedes==='string'&&ep.supersedes){
          const list=supersededBy.get(ep.supersedes)??[];list.push(er.uid);supersededBy.set(ep.supersedes,list);
        }
      }
      const revBySeq=new Map();
      for(const rr of this.db.prepare('SELECT sequence,feedback FROM revisions WHERE session_id=?').all(sid)){
        revBySeq.set(rr.sequence,JSON.parse(rr.feedback||'{}'));
      }
      m={verByRev,verBySource,verByEvidence,evByUid,supersededBy,revBySeq};
      sessionMeta.set(sid,m);
      return m;
    };
    const toPublicVer=list=>list.map(v=>({claimId:v.claim_id,verdict:v.verdict,rationale:v.rationale,citedSources:v.citedSources??[],citedEvidence:v.citedEvidence??[]}));
    const ranked=rows.map(r=>{
      const m=getSessionMeta(r.session_id);
      let matchedVer=[],sourceIds=new Set(),evidenceIds=new Set(),evidenceStatus=null,supersedes=null,supersededByList=[];
      if(r.record_type==='note'){
        const revSeq=Number(String(r.record_id||'').replace(/^revision-/,''));
        matchedVer=Number.isInteger(revSeq)?(m.verByRev.get(revSeq)??[]):[];
        const fb=Number.isInteger(revSeq)?m.revBySeq.get(revSeq):null;
        for(const item of [...(fb?.findings??[]),...(fb?.questions??[])]){
          for(const s of item.sourceIds??[])sourceIds.add(s);
          for(const e of item.evidenceIds??[])evidenceIds.add(e);
        }
        for(const v of matchedVer){
          for(const s of v.citedSources??[])sourceIds.add(s);
          for(const e of v.citedEvidence??[])evidenceIds.add(e);
        }
      }else if(r.record_type==='round'){
        matchedVer=m.verBySource.get(r.record_id)??[];
        sourceIds.add(r.record_id);
        for(const v of matchedVer){
          for(const s of v.citedSources??[])sourceIds.add(s);
          for(const e of v.citedEvidence??[])evidenceIds.add(e);
        }
      }else if(r.record_type==='evidence'){
        const ep=m.evByUid.get(r.record_id);
        evidenceStatus=ep?.status??null;
        supersedes=typeof ep?.supersedes==='string'&&ep.supersedes?ep.supersedes:null;
        supersededByList=m.supersededBy.get(r.record_id)??[];
        matchedVer=m.verByEvidence.get(r.record_id)??[];
        evidenceIds.add(r.record_id);
        if(supersedes)evidenceIds.add(supersedes);
        for(const sb of supersededByList)evidenceIds.add(sb);
        for(const v of matchedVer){
          for(const s of v.citedSources??[])sourceIds.add(s);
          for(const e of v.citedEvidence??[])evidenceIds.add(e);
        }
      }
      return {
        ftsRowid:r.fts_rowid,
        sessionId:r.session_id,
        recordType:r.record_type,
        recordId:r.record_id,
        score:r.score,
        createdAt:r.created_at,
        verdict:aggregateVerdict(matchedVer),
        verdictSummary:summarizeVerdicts(matchedVer),
        verifications:toPublicVer(matchedVer),
        citations:{sourceIds:[...sourceIds],evidenceIds:[...evidenceIds]},
        evidenceStatus,
        supersedes,
        supersededBy:supersededByList,
        superseded:supersededByList.length>0,
      };
    });
    ranked.sort((a,b)=>(searchTrustTier(a)-searchTrustTier(b))||(a.score-b.score)||b.createdAt.localeCompare(a.createdAt));
    const winners=ranked.slice(0,max);
    // Phase 2: fetch title, highlighted snippets, and session goal only for the winning <=max rows.
    const placeholders=winners.map(()=>'?').join(',');
    const detailSql="SELECT search_index.rowid AS fts_rowid, search_index.title, "+
      "snippet(search_index, 4, '\u0001', '\u0002', '…', 24) AS body_snippet, "+
      "snippet(search_index, 3, '\u0001', '\u0002', '…', 16) AS title_snippet, "+
      "workspaces.goal AS session_goal "+
      "FROM search_index LEFT JOIN workspaces ON workspaces.id = search_index.session_id "+
      "WHERE search_index MATCH ? AND search_index.rowid IN ("+placeholders+")";
    const details=new Map(this.db.prepare(detailSql).all(fts,...winners.map(w=>w.ftsRowid)).map(d=>[d.fts_rowid,d]));
    const results=winners.map(({ftsRowid,...item})=>{
      const d=details.get(ftsRowid);
      const rawSnippet=d?.body_snippet&&d.body_snippet.includes('\u0001')?d.body_snippet:(d?.title_snippet&&d.title_snippet.includes('\u0001')?d.title_snippet:d?.body_snippet||d?.title||'');
      return {
        sessionId:item.sessionId,
        sessionGoal:d?.session_goal??'',
        recordType:item.recordType,
        recordId:item.recordId,
        title:d?.title??'',
        snippet:formatSnippet(rawSnippet),
        score:item.score,
        createdAt:item.createdAt,
        verdict:item.verdict,
        verdictSummary:item.verdictSummary,
        verifications:item.verifications,
        citations:item.citations,
        evidenceStatus:item.evidenceStatus,
        supersedes:item.supersedes,
        supersededBy:item.supersededBy,
        superseded:item.superseded,
      };
    });
    const groupMap=new Map();
    for(const item of results){
      let g=groupMap.get(item.sessionId);
      if(!g){g={sessionId:item.sessionId,sessionGoal:item.sessionGoal,matches:[]};groupMap.set(item.sessionId,g);}
      g.matches.push(item);
    }
    return {query,total:results.length,results,groups:[...groupMap.values()]};
  }
  transaction(fn,readOnly=false){this.db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');try{const r=fn();this.db.exec('COMMIT');return r;}catch(e){this.db.exec('ROLLBACK');throw e;}}
  prepare({goal,context='',requestId}){
    bounded(goal,'goal',20000);if(typeof context!=='string'||Buffer.byteLength(context)>500000)throw new Error('Provide bounded project context');bounded(requestId,'requestId',128);
    const old=this.db.prepare('SELECT * FROM workspaces WHERE request_id=?').get(requestId);
    if(old){if(old.goal!==goal||old.context!==context)throw new Error('Request ID was reused with different input');return old.id;}
    return this.transaction(()=>{const id=randomUUID(),now=iso();this.db.prepare('INSERT INTO workspaces VALUES(?,?,?,?,?)').run(id,requestId,goal,context,now);this.makePacket(id);this.indexSearch(id,'objective',id,'Objective',goal+(context?'\n'+context:''),now,{isNew:true});return id;});
  }
  workspace(id){const row=this.db.prepare('SELECT * FROM workspaces WHERE id=?').get(id);if(!row)throw new Error('Unknown workspace');return row;}
  packet(id){this.workspace(id);let p=this.db.prepare('SELECT * FROM packets WHERE session_id=? ORDER BY revision DESC LIMIT 1').get(id);if(!p){this.makePacket(id);p=this.db.prepare('SELECT * FROM packets WHERE session_id=? ORDER BY revision DESC LIMIT 1').get(id);}return {...p,data:JSON.parse(p.data)};}
  makePacket(id){const w=this.workspace(id),revision=(this.db.prepare('SELECT max(revision) n FROM packets WHERE session_id=?').get(id).n??0)+1;const data={objectiveHash:digest(w.goal),contextHash:digest(w.context),evidence:this.evidence(id).map(e=>({id:e.uid,hash:e.hash,status:e.payload.status,supersedes:e.payload.supersedes??null,...(e.assets?.length?{assetHashes:e.assets.map(a=>a.sha256)}:{})}))};this.db.prepare('INSERT INTO packets VALUES(?,?,?,?,?)').run(id,revision,JSON.stringify(data),digest(data),iso());return revision;}
  assets(id,evidenceUid=null){
    const rows=evidenceUid?this.db.prepare('SELECT * FROM evidence_assets WHERE session_id=? AND evidence_uid=? ORDER BY rowid').all(id,evidenceUid):this.db.prepare('SELECT * FROM evidence_assets WHERE session_id=? ORDER BY rowid').all(id);
    return rows.map(a=>({...a,url:'/api/runtime/asset/'+encodeURIComponent(id)+'/'+encodeURIComponent(a.id+'.'+a.ext)}));
  }
  readAsset(sessionId,assetFile){
    if(typeof sessionId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId))throw new Error('Invalid session path');
    const m=/^([a-zA-Z0-9_-]{1,128})\.(png|jpg|webp)$/.exec(assetFile);
    if(!m)throw new Error('Invalid asset path');
    const row=this.db.prepare('SELECT * FROM evidence_assets WHERE session_id=? AND id=? AND ext=?').get(sessionId,m[1],m[2]);
    if(!row)throw new Error('Unknown evidence asset');
    if(!ASSET_ID_RE.test(row.id)||ALLOWED_IMAGE_TYPES[row.mime_type]!==row.ext)throw new Error('Invalid evidence asset metadata');
    const sessionDir=confinedPath(this.directory,sessionId);
    const assetDir=confinedPath(sessionDir,'assets');
    const filePath=confinedPath(assetDir,row.id+'.'+row.ext);
    if(!existsSync(filePath))throw new Error('Evidence asset file missing');
    const bytes=readFileSync(filePath);
    if(digestBuffer(bytes)!==row.sha256)throw new Error('Evidence asset integrity mismatch: '+row.id);
    return {mimeType:row.mime_type,bytes,sha256:row.sha256,filename:row.filename};
  }
  evidence(id){
    const allAssets=this.assets(id),byUid=new Map();
    for(const a of allAssets){const list=byUid.get(a.evidence_uid)??[];list.push(a);byUid.set(a.evidence_uid,list);}
    return this.db.prepare('SELECT * FROM evidence WHERE session_id=? ORDER BY sequence').all(id).map(e=>{
      const list=byUid.get(e.uid);
      return {...e,payload:JSON.parse(e.payload),...(list?.length?{assets:list}:{})};
    });
  }
  // batchBytes bounds a tracker batch by source text size; the first pending source is always included.
  inputSnapshot(id,batchLimit=0,batchBytes=Infinity){
    this.packet(id); // Complete any legacy packet initialization before the read transaction.
    return this.transaction(()=>{
      const packet=this.packet(id),latest=this.latest(id),feedbackRevision=this.head(id).revision,evidence=this.evidence(id);
      const batch=batchLimit?this.sources(id,latest?.through_source??0,batchLimit):[];
      // Keep a contiguous prefix so the recorded `through` never skips a source.
      for(let i=0,total=0;i<batch.length;i++){total+=Buffer.byteLength(batch[i].text);if(i>0&&total>batchBytes){batch.length=i;break;}}
      const through=batch.at(-1)?.sequence??latest?.through_source??0;
      const validSourceIds=batchLimit?this.db.prepare('SELECT uid FROM sources WHERE session_id=? AND sequence<=?').all(id,through).map(s=>s.uid):[];
      const verifications=this.effectiveVerifications(id);
      const verificationSequence=verifications.reduce((max,v)=>Math.max(max,v.eventSequence??v.sequence),0);
      return {packet,evidence,latest,feedbackRevision,batch,through,validSourceIds,verifications,verificationSequence};
    },true);
  }
  submitEvidence(id,{requestId,expectedInputRevision,attachments,...payload},{allowFilePath=true}={}){
    this.workspace(id);
    // Name the field at fault: a caller that guesses a field name (say "evidence" for "text") should learn the right one from the error.
    const fields=['text','provenance','sourceRevision','observedAt','status','supersedes'],unknown=Object.keys(payload).filter(k=>!fields.includes(k));
    if(unknown.length)throw new Error('Unknown evidence field '+unknown.join(', ')+'; evidence fields are text, provenance, sourceRevision, observedAt, status and optional supersedes');
    bounded(requestId,'evidence requestId (a retry key, at most 128 bytes)',128);bounded(payload.text,'evidence text (the measurement or correction itself, at most 100,000 bytes)',100000);bounded(payload.provenance,'provenance (how the evidence was obtained, at most 4,000 bytes)',4000);bounded(payload.sourceRevision,'source revision (the commit, version or build measured, at most 256 bytes)',256);
    if(!['observed','reported','hypothesis','stale'].includes(payload.status)||typeof payload.observedAt!=='string'||!Number.isFinite(Date.parse(payload.observedAt)))throw new Error('Evidence needs status (observed, reported, hypothesis or stale) and observedAt (an ISO time)');
    const parsedAssets=parseAttachments(attachments,{allowFilePath});
    const storedPayload=parsedAssets.length?{...payload,attachmentHashes:parsedAssets.map(a=>({filename:a.filename,mimeType:a.mimeType,sha256:a.sha256,bytes:a.bytes}))}:payload;
    const hash=digest(storedPayload);
    const writtenFiles=[];
    try{
      return this.transaction(()=>{
        const old=this.db.prepare('SELECT * FROM evidence WHERE session_id=? AND request_id=?').get(id,requestId);
        if(old){if(!isDeepStrictEqual(JSON.parse(old.payload),JSON.parse(JSON.stringify(storedPayload))))throw new Error('Evidence request ID conflicts with an existing payload');const existingAssets=this.assets(id,old.uid);return {evidenceId:old.uid,inputRevision:old.input_revision,hash:old.hash,replayed:true,...(existingAssets.length?{assets:existingAssets}:{})};}
        const packet=this.packet(id);if(expectedInputRevision!==packet.revision)throw new Error('Stale input revision; current is '+packet.revision);
        const all=this.evidence(id);if(payload.supersedes&&!all.some(e=>e.uid===payload.supersedes))throw new Error('Unknown superseded evidence');
        if(all.length>=100||all.reduce((n,e)=>n+Buffer.byteLength(JSON.stringify(e.payload)),0)+Buffer.byteLength(JSON.stringify(storedPayload))>250000)throw new Error('Evidence packet capacity reached');
        const uid='evidence-'+randomUUID(),revision=packet.revision+1,now=iso();
        this.db.prepare('INSERT INTO evidence(session_id,uid,request_id,payload,hash,input_revision,created_at) VALUES(?,?,?,?,?,?,?)').run(id,uid,requestId,JSON.stringify(storedPayload),hash,revision,now);
        const savedAssets=[];
        if(parsedAssets.length){
          const assetDir=confinedPath(confinedPath(this.directory,id),'assets');mkdirSync(assetDir,{recursive:true});
          for(const a of parsedAssets){
            const assetId='asset-'+randomUUID().replaceAll('-','');
            const filePath=confinedPath(assetDir,assetId+'.'+a.ext);
            writeFileAtomic(filePath,a.buffer);
            writtenFiles.push(filePath);
            this.db.prepare('INSERT INTO evidence_assets(id,session_id,evidence_uid,filename,mime_type,ext,bytes,sha256,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(assetId,id,uid,a.filename,a.mimeType,a.ext,a.bytes,a.sha256,now);
            savedAssets.push({id:assetId,session_id:id,evidence_uid:uid,filename:a.filename,mime_type:a.mimeType,ext:a.ext,bytes:a.bytes,sha256:a.sha256,created_at:now,url:'/api/runtime/asset/'+encodeURIComponent(id)+'/'+encodeURIComponent(assetId+'.'+a.ext)});
          }
        }
        this.makePacket(id);
        this.indexSearch(id,'evidence',uid,payload.status+' · '+payload.provenance,payload.text+'\n'+payload.provenance,now,{isNew:true});
        this.audit(id,'controller','evidence',{evidenceId:uid,inputRevision:revision,hash,...(savedAssets.length?{assetCount:savedAssets.length}:{})});
        return {evidenceId:uid,inputRevision:revision,hash,replayed:false,...(savedAssets.length?{assets:savedAssets}:{})};
      });
    }catch(e){
      for(const f of writtenFiles){try{rmSync(f,{force:true});}catch{}}
      throw e;
    }
  }
  reserve(id,config){this.workspace(id);this.packet(id);const json=JSON.stringify(config);const r=this.db.prepare("INSERT INTO runs(session_id,config,state,owner_pid,detail,owner_token,epoch) VALUES(?,?,'starting',?,'{}',?,1) ON CONFLICT DO NOTHING").run(id,json,process.pid,this.instance);if(JSON.stringify(this.run(id).config)!==json)throw new Error('Workspace already has a different immutable run configuration.');return r.changes===1;}
  run(id){const r=this.db.prepare('SELECT * FROM runs WHERE session_id=?').get(id);return r?{...r,config:JSON.parse(r.config),detail:JSON.parse(r.detail)}:null;}
  claimRecording(id){return this.transaction(()=>{
    const r=this.run(id);if(!r||!terminalStates.includes(r.state))throw new Error('Recording is still owned by an active controller');
    if(r.detail.termination?.status!=='confirmed'){
      const identityState=sameProcess(r.detail.host);
      if(identityState!=='dead')throw new Error('Prior host termination is not confirmed; recording recovery is blocked (identity '+identityState+')');
      r.detail.termination={status:'confirmed',basis:'captured host identity observed dead during explicit recording recovery',checkedAt:iso()};
      this.db.prepare('UPDATE runs SET detail=? WHERE session_id=?').run(JSON.stringify(r.detail),id);
      this.audit(id,'host','termination_rechecked',{host:r.detail.host,termination:r.detail.termination});
    }
    this.db.prepare("UPDATE runs SET owner_pid=?,owner_token=?,epoch=epoch+1,state='recovering' WHERE session_id=?").run(process.pid,this.instance,id);this.db.prepare('DELETE FROM reservations WHERE session_id=?').run(id);return this.run(id);
  });}
  save(id,state,detail,epoch){const r=this.db.prepare('UPDATE runs SET state=?,detail=? WHERE session_id=? AND owner_token=? AND epoch=?').run(state,JSON.stringify(detail),id,this.instance,epoch??this.run(id)?.epoch);if(r.changes!==1)throw new Error('Controller ownership changed');}
  audit(id,role,type,data){this.db.prepare('INSERT INTO audit(session_id,role,type,data,created_at) VALUES(?,?,?,?,?)').run(id,role,type,JSON.stringify(data),iso());}
  reserveSource(id,operationId,epoch,maxPending,maxBytes){
    return this.transaction(()=>{const r=this.run(id);if(r.owner_token!==this.instance||r.epoch!==epoch)throw new Error('Admission ownership changed');const held=this.db.prepare('SELECT coalesce(sum(bytes),0) bytes FROM reservations WHERE session_id=?').get(id);
      // Recorder backlog is durable data, never a thinker-admission semaphore.
      if(this.counts(id).bytes+held.bytes+2097152>67108864)return false;
      this.db.prepare('INSERT INTO reservations VALUES(?,?,?,?,?)').run(id,operationId,epoch,2097152,iso());return true;});
  }
  releaseSource(operationId){this.db.prepare('DELETE FROM reservations WHERE operation_id=?').run(operationId);}
  source(id,s){
    if(Buffer.byteLength(s.text)>2097152)throw new Error('Published output exceeded the 2 MiB per-turn limit');
    const old=this.db.prepare('SELECT * FROM sources WHERE session_id=? AND event_id=?').get(id,s.turnId);if(old){if(old.text!==s.text)throw new Error('Source identity conflict');return old;}
    if(this.counts(id).bytes+Buffer.byteLength(s.text)>67108864)throw new Error('Workspace source limit reached (64 MiB)');
    return this.transaction(()=>{const uid='source-'+randomUUID(),now=iso();this.db.prepare('INSERT INTO sources(session_id,event_id,thinker,round,thread_id,turn_id,model,text,created_at,uid,input_revision,feedback_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,s.turnId,s.thinker,s.round,s.threadId,s.turnId,s.model,s.text,now,uid,s.inputRevision??1,s.feedbackRevision??0);if(s.operationId)this.releaseSource(s.operationId);this.indexSearch(id,'round',uid,'Thinker '+s.thinker+' · Round '+s.round,s.text,now,{isNew:true});this.audit(id,'thinker','checkpoint',{sourceId:uid,thinker:s.thinker,round:s.round,turnId:s.turnId});return this.db.prepare('SELECT * FROM sources WHERE session_id=? AND uid=?').get(id,uid);});
  }
  sources(id,after=0,limit=100000){return this.db.prepare('SELECT * FROM sources WHERE session_id=? AND sequence>? ORDER BY sequence LIMIT ?').all(id,after,limit);}
  counts(id,after=0){return this.db.prepare('SELECT count(*) n,coalesce(max(sequence),0) head,coalesce(sum(length(CAST(text AS BLOB))),0) bytes,min(created_at) oldest FROM sources WHERE session_id=? AND sequence>?').get(id,after);}
  latest(id){const r=this.db.prepare('SELECT * FROM revisions WHERE session_id=? ORDER BY sequence DESC LIMIT 1').get(id);return r?{...r,feedback:JSON.parse(r.feedback)}:undefined;}
  head(id){return this.db.prepare('SELECT count(*) revision,coalesce(max(sequence),0) sequence FROM revisions WHERE session_id=?').get(id);}
  pending(id){const r=this.db.prepare('SELECT through_source,input_revision FROM revisions WHERE session_id=? ORDER BY sequence DESC LIMIT 1').get(id),c=this.counts(id,r?.through_source??0);return {...c,evidencePending:this.counts(id).n>0&&(r?.input_revision??0)<this.packet(id).revision};}
  recorderStatus(id,recorder={}){const pending=this.pending(id);return {...recorder,status:recorder.status==='current'&&(pending.n||pending.evidencePending)?'pending':recorder.status,pendingSources:pending.n,pendingBytes:pending.bytes,oldestPendingMs:pending.oldest?Math.max(0,Date.now()-Date.parse(pending.oldest)):0,evidencePending:pending.evidencePending};}
  // What a tracker revision covering sources up to `through` and evidence up to `inputRevision` may cite.
  citable(id,through,inputRevision){
    return {sources:new Set(this.db.prepare('SELECT uid FROM sources WHERE session_id=? AND sequence<=?').all(id,through).map(s=>s.uid)),evidence:new Set(this.evidence(id).filter(e=>e.input_revision<=inputRevision).map(e=>e.uid))};
  }
  // A tracker turn citing an ID it cannot cite (a relayed ID from another run, a typo, a later round) loses only
  // that citation: ledger references are dropped and Markdown links become plain text. Returns what was dropped.
  pruneCitations(id,through,inputRevision,markdown,feedback){
    const {sources,evidence}=this.citable(id,through,inputRevision),dropped=new Set(),known=ref=>ref.startsWith('source-')?sources.has(ref):evidence.has(ref);
    let ledger=feedback;
    if(feedback&&Array.isArray(feedback.findings)&&Array.isArray(feedback.questions)){
      // Trackers without schema enforcement may omit a reference list or write one ID as a string.
      const keep=(list,set)=>{const refs=list===undefined||list===null?[]:typeof list==='string'?[list]:list;return Array.isArray(refs)?refs.filter(x=>{if(set.has(x))return true;dropped.add(String(x));return false;}):refs;};
      const fix=item=>item&&typeof item==='object'?{...item,sourceIds:keep(item.sourceIds,sources),evidenceIds:keep(item.evidenceIds,evidence)}:item;
      ledger={...feedback,findings:feedback.findings.map(fix),questions:feedback.questions.map(fix)};
    }
    let text=markdown;
    if(typeof markdown==='string'){
      text=markdown.replace(/\[([^\]\n]*)\]\(#((?:source|evidence)-[\w-]+)\)/g,(m,label,ref)=>{if(known(ref))return m;dropped.add(ref);return label;})
        .replace(/\]\(#((?:source|evidence)-[\w-]+)\)/g,(m,ref)=>{if(known(ref))return m;dropped.add(ref);return ']';});
    }
    return {markdown:text,feedback:ledger,dropped:[...dropped]};
  }
  validateFeedback(id,feedback,through,inputRevision){
    if(!feedback||!Array.isArray(feedback.findings)||!Array.isArray(feedback.questions)||!Array.isArray(feedback.nextDirections)||feedback.findings.length>24||feedback.questions.length>16||feedback.nextDirections.length>8||Buffer.byteLength(JSON.stringify(feedback))>32000)throw new Error('Invalid bounded feedback ledger');
    const ids=new Set(),{sources,evidence}=this.citable(id,through,inputRevision);
    for(const item of [...feedback.findings,...feedback.questions]){bounded(item.id,'claim ID',128);if(ids.has(item.id))throw new Error('Duplicate feedback ID');ids.add(item.id);bounded(item.summary??item.question,'feedback text',2000);if(!Array.isArray(item.sourceIds)||!Array.isArray(item.evidenceIds)||item.sourceIds.some(s=>!sources.has(s))||item.evidenceIds.some(e=>!evidence.has(e)))throw new Error('Unresolved feedback citation');}
    for(const f of feedback.findings)if(!['new','correction','disagreement','repetition','uncertainty'].includes(f.kind))throw new Error('Invalid finding kind');
    for(const q of feedback.questions){bounded(q.decision,'evidence decision',2000);if(!['open','answered'].includes(q.status))throw new Error('Invalid evidence request status');}
    for(const d of feedback.nextDirections)bounded(d,'next direction',2000);
  }
  record(id,through,markdown,feedback={findings:[],questions:[],nextDirections:[]},inputRevision=this.packet(id).revision,{exportNow=true}={}){
    bounded(markdown,'tracker document',1048576);const last=this.latest(id);
    if((last&&through<last.through_source)||(last&&through===last.through_source&&inputRevision<=last.input_revision)||!this.db.prepare('SELECT 1 FROM sources WHERE session_id=? AND sequence=?').get(id,through))throw new Error('Tracker revision did not advance source/evidence coverage');
    if(inputRevision>this.packet(id).revision||(last&&inputRevision<last.input_revision))throw new Error('Invalid tracker packet revision');
    this.validateFeedback(id,feedback,through,inputRevision);
    const refs=new Set([...this.db.prepare('SELECT uid FROM sources WHERE session_id=? AND sequence<=?').all(id,through).map(s=>s.uid),...this.evidence(id).filter(e=>e.input_revision<=inputRevision).map(e=>e.uid)]);
    for(const match of markdown.matchAll(/\]\(#((?:source|evidence)-[\w-]+)\)/g))if(!refs.has(match[1]))throw new Error('Unresolved Markdown citation');
    this.transaction(()=>{
      const now=iso();
      const ins=this.db.prepare('INSERT INTO revisions(session_id,through_source,markdown,created_at,input_revision,feedback) VALUES(?,?,?,?,?,?)').run(id,through,markdown,now,inputRevision,JSON.stringify(feedback));
      const revSeq=Number(ins.lastInsertRowid),revNum=this.head(id).revision;
      const findingText=(feedback.findings??[]).map(f=>f.summary).join('\n');
      this.indexSearch(id,'note','revision-'+revSeq,'Tracker notes · Revision '+revNum,markdown+(findingText?'\n'+findingText:''),now,{isNew:true});
      this.audit(id,'tracker','document',{throughSource:through,inputRevision,revisionSequence:revSeq});
    });if(exportNow)this.export(id);
  }
  saveVerifications(id,revisionSequence,items){
    this.workspace(id);
    if(!Array.isArray(items))throw new Error('Verifications must be an array');
    const validated=items.map(item=>{
      bounded(item.claimId,'claimId',128);
      if(!VERDICTS.includes(item.verdict))throw new Error('Invalid verdict: '+item.verdict);
      bounded(item.rationale,'rationale',2000);
      const citedSources=Array.isArray(item.citedSources)?item.citedSources:[];
      const citedEvidence=Array.isArray(item.citedEvidence)?item.citedEvidence:[];
      const claimHash=typeof item.claimHash==='string'&&item.claimHash?item.claimHash:digest({claimId:item.claimId,citedSources,citedEvidence});
      return {claimId:item.claimId,verdict:item.verdict,rationale:item.rationale,citedSources,citedEvidence,claimHash};
    });
    const now=iso();
    this.transaction(()=>{
      for(const v of validated){
        this.db.prepare('DELETE FROM verifications WHERE session_id=? AND revision_sequence=? AND claim_id=?').run(id,revisionSequence,v.claimId);
        this.db.prepare('INSERT INTO verifications(session_id,revision_sequence,claim_id,verdict,rationale,cited_sources,cited_evidence,claim_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id,revisionSequence,v.claimId,v.verdict,v.rationale,JSON.stringify(v.citedSources),JSON.stringify(v.citedEvidence),v.claimHash,now);
      }
      if(validated.length){
        const summary=Object.fromEntries(VERDICTS.map(k=>[k,validated.filter(v=>v.verdict===k).length]));
        this.audit(id,'verifier','verified',{revisionSequence,count:validated.length,summary});
      }
    });
    return validated;
  }
  verifications(id,revisionSequence=null){
    const rows=revisionSequence!==null?this.db.prepare('SELECT * FROM verifications WHERE session_id=? AND revision_sequence=? ORDER BY sequence').all(id,revisionSequence):this.db.prepare('SELECT * FROM verifications WHERE session_id=? ORDER BY sequence').all(id);
    return rows.map(r=>({...r,citedSources:JSON.parse(r.cited_sources),citedEvidence:JSON.parse(r.cited_evidence)}));
  }
  effectiveVerifications(id){
    const latest=this.latest(id);
    if(!latest)return [];
    const all=this.verifications(id);
    if(!all.length)return [];
    const latestFindings=Array.isArray(latest.feedback?.findings)?latest.feedback.findings:[];
    const activeIds=new Set(latestFindings.map(f=>f.id));
    const latestHasVerdicts=all.some(v=>v.revision_sequence===latest.sequence);
    if(latestFindings.length>0&&!latestHasVerdicts){
      let latestVerifiedSeq=0;
      for(const v of all)if(v.revision_sequence>latestVerifiedSeq)latestVerifiedSeq=v.revision_sequence;
      if(latestVerifiedSeq>0){
        const revRow=this.db.prepare('SELECT feedback FROM revisions WHERE session_id=? AND sequence=?').get(id,latestVerifiedSeq);
        const revFindings=revRow?JSON.parse(revRow.feedback||'{}').findings:[];
        if(Array.isArray(revFindings))for(const f of revFindings)activeIds.add(f.id);
      }
    }
    if(!activeIds.size)return [];
    const latestByClaim=new Map();
    for(const v of all){
      const prev=latestByClaim.get(v.claim_id);
      if(!prev||v.revision_sequence>prev.revision_sequence||(v.revision_sequence===prev.revision_sequence&&v.sequence>=prev.sequence)){
        const sameOutcome=Boolean(prev&&prev.claim_hash===v.claim_hash&&prev.verdict===v.verdict&&prev.rationale===v.rationale);
        latestByClaim.set(v.claim_id,{...v,eventSequence:sameOutcome?prev.eventSequence:v.sequence});
      }
    }
    return [...latestByClaim.values()].filter(v=>activeIds.has(v.claim_id)).sort((a,b)=>a.eventSequence-b.eventSequence);
  }
  latestVerifications(id){
    const rev=this.latest(id);
    if(!rev)return [];
    return this.verifications(id,rev.sequence);
  }
  document(id){
    const w=this.workspace(id),sources=this.sources(id),revisions=this.db.prepare('SELECT * FROM revisions WHERE session_id=? ORDER BY sequence').all(id);if(!sources.length&&!revisions.length)return '';
    const verByRev=new Map();
    for(const v of this.verifications(id)){const list=verByRev.get(v.revision_sequence)??[];list.push(v);verByRev.set(v.revision_sequence,list);}
    const notes=new Map();
    for(const [i,r] of revisions.entries()){
      const list=notes.get(r.through_source)??[];
      const rv=verByRev.get(r.sequence)??[];
      const verMd=rv.length?'\n#### Claim verifications\n\n'+rv.map(v=>{
        const refs=[...(v.citedSources??[]).map(s=>'['+s+'](#'+s+')'),...(v.citedEvidence??[]).map(e=>'['+e+'](#'+e+')')];
        return '- **'+v.claim_id+'** ('+v.verdict+'): '+v.rationale+(refs.length?' — '+refs.join(', '):'');
      }).join('\n')+'\n':'';
      list.push('### Tracker notes · Revision '+(i+1)+'\n\n'+r.markdown+'\n'+verMd);
      notes.set(r.through_source,list);
    }
    const evidenceMd=this.evidence(id).map(e=>{
      const imgs=(e.assets??[]).map(a=>'\n!['+sanitizeAssetFilename(a.filename,a.id+'.'+a.ext)+']('+a.url+')').join('\n');
      return '<a id="'+e.uid+'"></a>\n### '+e.uid+'\n\n'+e.payload.status+' · '+e.payload.provenance+' · source revision '+e.payload.sourceRevision+' · '+e.payload.observedAt+'\n\n'+e.payload.text+(imgs?'\n'+imgs:'')+'\n';
    }).join('\n');
    return '# Research notebook\n\n## Objective\n\n'+w.goal+'\n\n## Published research\n\n'+sources.map(s=>'<a id="'+s.uid+'"></a>\n### Thinker '+s.thinker+' · Round '+s.round+'\n\n'+s.model+' · '+s.created_at+'\nThread: '+s.thread_id+' · Turn: '+s.turn_id+'\nInput revision: '+s.input_revision+' · Feedback revision: '+s.feedback_revision+'\n\n'+s.text+'\n\n'+(notes.get(s.sequence)??[]).join('\n')).join('\n')+'\n## Evidence record\n\n'+evidenceMd;
  }
  sections(id){
    const w=this.workspace(id),sources=this.sources(id),revisions=this.db.prepare('SELECT * FROM revisions WHERE session_id=? ORDER BY sequence').all(id).map(r=>({...r,feedback:JSON.parse(r.feedback)}));
    const evidence=this.evidence(id),allVerifications=this.verifications(id);
    const verByRev=new Map();
    for(const v of allVerifications){const list=verByRev.get(v.revision_sequence)??[];list.push(v);verByRev.set(v.revision_sequence,list);}
    const notesBySource=new Map();
    for(const [i,r] of revisions.entries()){const list=notesBySource.get(r.through_source)??[];list.push({index:i+1,rev:r});notesBySource.set(r.through_source,list);}
    const sections=[];
    let wordCount=0;
    const countWords=s=>String(s||'').trim().split(/\s+/).filter(Boolean).length;
    if(sources.length||revisions.length){
      const objMd='## Objective\n\n'+w.goal;
      wordCount+=countWords(w.goal);
      sections.push({id:'objective',kind:'objective',title:'Objective',subtitle:'',markdown:objMd,hash:digest(objMd),collapsible:false,defaultOpen:true,meta:{}});
      for(const [si,s] of sources.entries()){
        const roundMd=s.text;
        wordCount+=countWords(s.text);
        const subtitle=s.model+' · '+s.created_at;
        sections.push({id:s.uid,kind:'round',title:'Round '+s.round+' · Thinker '+s.thinker,subtitle,markdown:roundMd,hash:digest({id:s.uid,text:s.text}),collapsible:true,defaultOpen:si>=sources.length-2,meta:{thinker:s.thinker,round:s.round,model:s.model,createdAt:s.created_at,sequence:s.sequence}});
        for(const {index,rev} of (notesBySource.get(s.sequence)??[])){
          wordCount+=countWords(rev.markdown);
          const revVer=verByRev.get(rev.sequence)??[];
          const findings=rev.feedback?.findings??[];
          sections.push({id:'revision-'+rev.sequence,kind:'note',title:'Tracker notes · Revision '+index,subtitle:rev.created_at,markdown:rev.markdown,hash:digest({id:rev.sequence,markdown:rev.markdown,findings,verifications:revVer}),collapsible:true,defaultOpen:index===revisions.length,meta:{revision:index,revisionSequence:rev.sequence,createdAt:rev.created_at,findings,verifications:revVer}});
        }
      }
      for(const e of evidence){
        const imgs=(e.assets??[]).map(a=>'\n!['+sanitizeAssetFilename(a.filename,a.id+'.'+a.ext)+']('+a.url+')').join('\n');
        const evMd=e.payload.status+' · '+e.payload.provenance+' · source revision '+e.payload.sourceRevision+' · '+e.payload.observedAt+'\n\n'+e.payload.text+(imgs?'\n'+imgs:'');
        wordCount+=countWords(e.payload.text);
        sections.push({id:e.uid,kind:'evidence',title:'Evidence · '+e.payload.status+' · '+e.payload.provenance,subtitle:e.payload.observedAt,markdown:evMd,hash:digest({id:e.uid,text:evMd,assets:e.assets??[]}),collapsible:true,defaultOpen:true,meta:{status:e.payload.status,provenance:e.payload.provenance,observedAt:e.payload.observedAt,assets:e.assets??[]}});
      }
    }
    const latestRev=revisions.at(-1);
    const latestVer=latestRev?(verByRev.get(latestRev.sequence)??[]):[];
    return {revision:revisions.length,sections,wordCount,roundCount:sources.length,feedback:latestRev?.feedback??null,verifications:latestVer,inputRevision:latestRev?.input_revision??0,throughSource:latestRev?.through_source??0,evidence};
  }
  export(id){const dir=path.join(this.directory,id),file=path.join(dir,'research.md'),head=this.head(id),verSeq=this.db.prepare('SELECT coalesce(max(sequence),0) seq FROM verifications WHERE session_id=?').get(id).seq;let error=null;try{mkdirSync(dir,{recursive:true});writeFileAtomic(file,this.document(id));}catch(e){error=e.message;}this.db.prepare('INSERT INTO exports(session_id,source_head,revision_head,input_revision,verification_head,path,error,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET source_head=excluded.source_head,revision_head=excluded.revision_head,input_revision=excluded.input_revision,verification_head=excluded.verification_head,path=excluded.path,error=excluded.error,updated_at=excluded.updated_at').run(id,this.counts(id).head,head.sequence,this.packet(id).revision,verSeq,file,error,iso());return {path:file,error};}
  sourcePage(id,after=0,limit=5){this.workspace(id);const rows=this.sources(id,after,pageSize(limit)+1);return {items:rows.slice(0,pageSize(limit)),hasMore:rows.length>pageSize(limit),nextCursor:rows.slice(0,pageSize(limit)).at(-1)?.sequence??after};}
  revisionPage(id,after=0,limit=5){this.workspace(id);const rows=this.db.prepare('SELECT * FROM revisions WHERE session_id=? AND sequence>? ORDER BY sequence LIMIT ?').all(id,after,pageSize(limit)+1).map(r=>({...r,feedback:JSON.parse(r.feedback)}));return {items:rows.slice(0,pageSize(limit)),hasMore:rows.length>pageSize(limit),nextCursor:rows.slice(0,pageSize(limit)).at(-1)?.sequence??after};}
  content(id){this.workspace(id);const r=this.latest(id);return {revision:this.head(id).revision,markdown:this.document(id),feedback:r?.feedback??null,verifications:this.latestVerifications(id),inputRevision:r?.input_revision??0,throughSource:r?.through_source??0,evidence:this.evidence(id)};}
  snapshot(id,{includeDocument=false,includeDrafts=false}={}){
    const w=this.workspace(id),r=this.run(id),count=this.counts(id),rev=this.db.prepare('SELECT sequence,through_source,input_revision FROM revisions WHERE session_id=? ORDER BY sequence DESC LIMIT 1').get(id),head=this.head(id),packet=this.packet(id);
    const verHead=this.db.prepare('SELECT count(*) n,coalesce(max(sequence),0) seq FROM verifications WHERE session_id=?').get(id);
    const events=this.db.prepare('SELECT sequence,role,type,created_at FROM audit WHERE session_id=? ORDER BY sequence DESC LIMIT 8').all(id).reverse(),exp=this.db.prepare('SELECT * FROM exports WHERE session_id=?').get(id);
    const detail={...r?.detail};if(!includeDrafts)delete detail.drafts;if(detail.receipts){detail.receiptCount=detail.receipts.length;detail.receipts=detail.receipts.slice(-8);}if(detail.archivedRun)delete detail.archivedRun;
    if(r)detail.recorder=this.recorderStatus(id,detail.recorder);
    if(r)detail.controllerInstance=r.owner_token;
    const latestFindings=rev?((JSON.parse(this.db.prepare('SELECT feedback FROM revisions WHERE sequence=?').get(rev.sequence)?.feedback||'{}')).findings??[]).length:0;
    const latestVerified=rev?this.db.prepare('SELECT count(*) n FROM verifications WHERE session_id=? AND revision_sequence=?').get(id,rev.sequence).n:0;
    if(r&&!detail.verifier)detail.verifier={status:latestFindings&&latestVerified>=latestFindings?'current':'waiting',verifiedCount:latestVerified,totalCount:latestFindings,error:null};
    return {id,goal:w.goal,revision:head.revision,contentVersion:head.sequence+':'+packet.revision+':'+count.head+':'+verHead.n+':'+verHead.seq,inputRevision:packet.revision,eventCount:this.db.prepare('SELECT count(*) n FROM audit WHERE session_id=?').get(id).n,events,state:r?.state??'ready',export:{...exp,fresh:Boolean(exp&&!exp.error&&exp.source_head===count.head&&exp.revision_head===head.sequence&&exp.input_revision===packet.revision&&(exp.verification_head??0)===verHead.seq)},run:r?{...detail,config:r.config,state:r.state,ownerPid:r.owner_pid,epoch:r.epoch,sourceCount:count.n,sourceBytes:count.bytes,recordedThrough:rev?.through_source??0,recordedCount:this.db.prepare('SELECT count(*) n FROM sources WHERE session_id=? AND sequence<=?').get(id,rev?.through_source??0).n,recordedInputRevision:rev?.input_revision??0}:null,launchRequest:null,...(includeDocument?{document:this.document(id)}:{})};
  }
  recover(){for(const r of this.db.prepare('SELECT * FROM runs').all()){
    if(terminalStates.includes(r.state)||(r.owner_token===this.instance&&r.owner_pid===process.pid))continue;
    const owner=this.db.prepare('SELECT * FROM controllers WHERE instance=?').get(r.owner_token);let state;
    if(owner)state=sameProcess({...JSON.parse(owner.identity),pid:r.owner_pid});else{try{process.kill(r.owner_pid,0);state='unknown';}catch{state='dead';}}
    if(state==='dead'){const detail=JSON.parse(r.detail),hostState=sameProcess(detail.host);detail.termination={status:hostState==='dead'?'confirmed':'unknown',basis:'controller identity lost; host identity checked'};detail.error='Previous controller exited. No thinker was relaunched.';detail.recoveredAt=iso();this.db.prepare("UPDATE runs SET state='interrupted',detail=? WHERE session_id=?").run(JSON.stringify(detail),r.session_id);}
  }}
  package(id){
    this.packet(id);
    const snap=this.transaction(()=>({
      workspace:this.workspace(id),
      run:this.run(id),
      sources:this.sources(id),
      revisions:this.db.prepare('SELECT * FROM revisions WHERE session_id=? ORDER BY sequence').all(id),
      evidence:this.db.prepare('SELECT * FROM evidence WHERE session_id=? ORDER BY sequence').all(id),
      packets:this.db.prepare('SELECT * FROM packets WHERE session_id=? ORDER BY revision').all(id),
      verifications:this.db.prepare('SELECT * FROM verifications WHERE session_id=? ORDER BY sequence').all(id),
      assetRows:this.db.prepare('SELECT * FROM evidence_assets WHERE session_id=? ORDER BY rowid').all(id),
      audit:this.db.prepare('SELECT * FROM audit WHERE session_id=? ORDER BY sequence').all(id),
      markdown:this.document(id),
    }),true);
    const assetDir=confinedPath(confinedPath(this.directory,id),'assets');
    const rawAssets=snap.assetRows.map(a=>{
      if(!ASSET_ID_RE.test(a.id)||ALLOWED_IMAGE_TYPES[a.mime_type]!==a.ext)throw new Error('Invalid evidence asset metadata: '+a.id);
      const filePath=confinedPath(assetDir,a.id+'.'+a.ext);
      if(!existsSync(filePath))throw new Error('Evidence asset file missing: '+a.id);
      const bytes=readFileSync(filePath);
      if(bytes.length!==a.bytes||digestBuffer(bytes)!==a.sha256)throw new Error('Evidence asset integrity mismatch: '+a.id);
      return {...a,dataBase64:bytes.toString('base64')};
    });
    const payload={schemaVersion:1,workspace:snap.workspace,run:snap.run,sources:snap.sources,revisions:snap.revisions,evidence:snap.evidence,packets:snap.packets,verifications:snap.verifications,assets:rawAssets,audit:snap.audit,markdown:snap.markdown};
    const manifest=Object.fromEntries(Object.entries(payload).map(([k,v])=>[k,digest(v)])),bundle={format:'goal-loop-research-package-v1',manifest,payload},dir=path.join(this.directory,id);Store.verifyPackage(bundle);mkdirSync(dir,{recursive:true});const file=path.join(dir,'research.goal-loop.json');writeFileAtomic(file,JSON.stringify(bundle,null,2));return {path:file,hash:digest(bundle),sourceCount:payload.sources.length,revisionCount:payload.revisions.length,verificationCount:payload.verifications.length,assetCount:payload.assets.length};
  }
  static verifyPackage(bundle){
    if(bundle?.format!=='goal-loop-research-package-v1'||!bundle.payload||bundle.payload.schemaVersion!==1)throw new Error('Unsupported research package');
    for(const [k,v] of Object.entries(bundle.payload))if(bundle.manifest?.[k]!==digest(v))throw new Error('Package hash mismatch: '+k);
    const p=bundle.payload,sourceIds=new Set(p.sources.map(s=>s.uid)),evidenceIds=new Set(p.evidence.map(e=>e.uid));if(sourceIds.size!==p.sources.length||evidenceIds.size!==p.evidence.length)throw new Error('Duplicate package identities');
    for(const e of p.evidence)if(digest(JSON.parse(e.payload))!==e.hash)throw new Error('Evidence hash mismatch');
    for(const packet of p.packets)if(digest(JSON.parse(packet.data))!==packet.hash)throw new Error('Packet hash mismatch');
    for(const r of p.revisions){if(!p.sources.some(s=>s.sequence===r.through_source)||!p.packets.some(x=>x.revision===r.input_revision))throw new Error('Unresolved package coverage');const f=JSON.parse(r.feedback);for(const item of [...(f.findings??[]),...(f.questions??[])])if(item.sourceIds.some(x=>!sourceIds.has(x))||item.evidenceIds.some(x=>!evidenceIds.has(x)))throw new Error('Unresolved package citation');}
    if(Array.isArray(p.verifications)){
      const revSeqs=new Set(p.revisions.map(r=>r.sequence));
      for(const v of p.verifications){if(!VERDICTS.includes(v.verdict)||!revSeqs.has(v.revision_sequence))throw new Error('Invalid package verification record');}
    }
    if(p.assets!==undefined&&!Array.isArray(p.assets))throw new Error('Invalid package assets');
    const assetsList=p.assets??[],seenAssetIds=new Set(),assetsByEvidence=new Map();
    for(const a of assetsList){
      if(!a||typeof a!=='object')throw new Error('Invalid package asset entry');
      if(typeof a.id!=='string'||!ASSET_ID_RE.test(a.id))throw new Error('Invalid package asset id');
      if(seenAssetIds.has(a.id))throw new Error('Duplicate package asset id: '+a.id);
      seenAssetIds.add(a.id);
      if(!evidenceIds.has(a.evidence_uid))throw new Error('Unresolved package asset evidence');
      if(typeof a.mime_type!=='string'||!Object.hasOwn(ALLOWED_IMAGE_TYPES,a.mime_type)||a.ext!==ALLOWED_IMAGE_TYPES[a.mime_type])throw new Error('Invalid package asset type or extension: '+a.id);
      const buf=decodeImageBase64(a.dataBase64,{allowDataUrl:false});
      if(!validateImageBuffer(buf,a.mime_type))throw new Error('Package asset bytes do not match declared type: '+a.id);
      if(!Number.isInteger(a.bytes)||buf.length!==a.bytes)throw new Error('Package asset byte length mismatch: '+a.id);
      if(typeof a.sha256!=='string'||digestBuffer(buf)!==a.sha256)throw new Error('Asset hash mismatch: '+a.id);
      const list=assetsByEvidence.get(a.evidence_uid)??[];list.push(a);assetsByEvidence.set(a.evidence_uid,list);
    }
    for(const e of p.evidence){
      const ep=JSON.parse(e.payload);
      const expected=Array.isArray(ep.attachmentHashes)?ep.attachmentHashes:[];
      const actual=assetsByEvidence.get(e.uid)??[];
      if(actual.length!==expected.length)throw new Error('Package asset hash chain mismatch for evidence: '+e.uid);
      for(let i=0;i<expected.length;i++){
        const act=actual[i],exp=expected[i];
        if(act.sha256!==exp.sha256||act.bytes!==exp.bytes||act.mime_type!==exp.mimeType||act.filename!==exp.filename)throw new Error('Package asset hash chain mismatch for evidence: '+e.uid);
      }
    }
    for(const packet of p.packets){
      const pd=JSON.parse(packet.data);
      for(const pe of pd.evidence??[]){
        const actual=assetsByEvidence.get(pe.id)??[];
        const expectedHashes=Array.isArray(pe.assetHashes)?pe.assetHashes:[];
        const actualHashes=actual.map(a=>a.sha256);
        if(expectedHashes.length!==actualHashes.length||expectedHashes.some((h,i)=>h!==actualHashes[i]))throw new Error('Package packet assetHashes mismatch for evidence: '+pe.id);
      }
    }
    return {valid:true,hash:digest(bundle),sources:p.sources.length,revisions:p.revisions.length,verifications:(p.verifications??[]).length,assets:assetsList.length};
  }
  restore(bundle,requestId){
    const verified=Store.verifyPackage(bundle);bounded(requestId,'restore requestId',128);const old=this.db.prepare('SELECT * FROM workspaces WHERE request_id=?').get(requestId);if(old){if(this.run(old.id)?.detail?.packageHash!==verified.hash)throw new Error('Restore request ID conflict');return {id:old.id,replayed:true,...verified};}
    const id=randomUUID(),p=bundle.payload;
    const writtenFiles=[];let createdSessionDir=null;
    try{
      this.transaction(()=>{
        const now=iso();
        this.db.prepare('INSERT INTO workspaces VALUES(?,?,?,?,?)').run(id,requestId,p.workspace.goal,p.workspace.context,now);
        this.indexSearch(id,'objective',id,'Objective',p.workspace.goal+(p.workspace.context?'\n'+p.workspace.context:''),now,{isNew:true});
        for(const packet of p.packets)this.db.prepare('INSERT INTO packets VALUES(?,?,?,?,?)').run(id,packet.revision,packet.data,packet.hash,packet.created_at);
        for(const e of p.evidence){
          this.db.prepare('INSERT INTO evidence(session_id,uid,request_id,payload,hash,input_revision,created_at) VALUES(?,?,?,?,?,?,?)').run(id,e.uid,e.request_id,e.payload,e.hash,e.input_revision,e.created_at);
          const ep=JSON.parse(e.payload||'{}');
          this.indexSearch(id,'evidence',e.uid,(ep.status||'')+' · '+(ep.provenance||''),(ep.text||'')+'\n'+(ep.provenance||''),e.created_at,{isNew:true});
        }
        if(Array.isArray(p.assets)&&p.assets.length){
          const sessionDir=confinedPath(this.directory,id);
          const assetDir=confinedPath(sessionDir,'assets');
          mkdirSync(assetDir,{recursive:true});
          createdSessionDir=sessionDir;
          for(const a of p.assets){
            const fp=confinedPath(assetDir,a.id+'.'+a.ext);
            const buf=decodeImageBase64(a.dataBase64,{allowDataUrl:false});
            writeFileAtomic(fp,buf);
            writtenFiles.push(fp);
            this.db.prepare('INSERT INTO evidence_assets(id,session_id,evidence_uid,filename,mime_type,ext,bytes,sha256,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(a.id,id,a.evidence_uid,a.filename,a.mime_type,a.ext,a.bytes,a.sha256,a.created_at);
          }
        }
        const map=new Map();for(const s of p.sources){const r=this.db.prepare('INSERT INTO sources(session_id,event_id,thinker,round,thread_id,turn_id,model,text,created_at,uid,input_revision,feedback_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,s.event_id,s.thinker,s.round,s.thread_id,s.turn_id,s.model,s.text,s.created_at,s.uid,s.input_revision,s.feedback_revision);map.set(s.sequence,Number(r.lastInsertRowid));this.indexSearch(id,'round',s.uid,'Thinker '+s.thinker+' · Round '+s.round,s.text,s.created_at,{isNew:true});}
        const revMap=new Map();
        for(const [ri,r] of p.revisions.entries()){
          const ins=this.db.prepare('INSERT INTO revisions(session_id,through_source,markdown,created_at,input_revision,feedback) VALUES(?,?,?,?,?,?)').run(id,map.get(r.through_source),r.markdown,r.created_at,r.input_revision,r.feedback);
          const newSeq=Number(ins.lastInsertRowid);revMap.set(r.sequence,newSeq);
          const fb=JSON.parse(r.feedback||'{}'),extra=(fb.findings??[]).map(f=>f.summary).join('\n');
          this.indexSearch(id,'note','revision-'+newSeq,'Tracker notes · Revision '+(ri+1),r.markdown+(extra?'\n'+extra:''),r.created_at,{isNew:true});
        }
        if(Array.isArray(p.verifications)){
          for(const v of p.verifications){
            const newRevSeq=revMap.get(v.revision_sequence);
            if(newRevSeq)this.db.prepare('INSERT INTO verifications(session_id,revision_sequence,claim_id,verdict,rationale,cited_sources,cited_evidence,claim_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id,newRevSeq,v.claim_id,v.verdict,v.rationale,v.cited_sources,v.cited_evidence,v.claim_hash,v.created_at);
          }
        }
        for(const a of p.audit)this.db.prepare('INSERT INTO audit(session_id,role,type,data,created_at) VALUES(?,?,?,?,?)').run(id,a.role,a.type,a.data,a.created_at);
        this.db.prepare("INSERT INTO runs(session_id,config,state,owner_pid,detail,owner_token,epoch) VALUES(?,?,'restored',?,?,?,1)").run(id,JSON.stringify(p.run?.config??{}),process.pid,JSON.stringify({originalSessionId:p.workspace.id,packageHash:verified.hash,archivedRun:p.run?.detail,termination:{status:'confirmed',basis:'offline restoration; no inference admitted'}}),this.instance);this.audit(id,'controller','restored',{packageHash:verified.hash});
      });
    }catch(e){
      for(const f of writtenFiles){try{rmSync(f,{force:true});}catch{}}
      if(createdSessionDir){try{rmSync(createdSessionDir,{recursive:true,force:true});}catch{}}
      throw e;
    }
    this.export(id);return {id,replayed:false,...verified};
  }
  close(){this.db.close();}
}

// Local data lives in the user's home folder unless --data or GOAL_LOOP_DATA says otherwise.
export function defaultDataDir(){return joinPath(homedir(),'.adhd','data');}
