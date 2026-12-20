import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import studioHTML from '../worker/ui.js';
import {readSeed} from './tools.mjs';
import {configuration as validateConfiguration} from './runtime.mjs';
import {DEFAULT_TRANSPORT_LIMIT,SEED_START_TRANSPORT_LIMIT,EVIDENCE_HTTP_TRANSPORT_LIMIT} from './fs-io.mjs';

const script=readFileSync(new URL('./browser.js',import.meta.url),'utf8');
// The shared view exposes an explicit native adapter; it never rewrites its DOM.
if(!studioHTML.includes('globalThis.goalLoopNative'))throw new Error('Rebuild the Studio view with its native adapter interface.');
const nativeTemplate=studioHTML;
const html=nativeTemplate.replace('</head>','<link rel="stylesheet" href="/native-assets/katex.min.css"><script src="/native-assets/renderer.js"></script></head>').replace('</body>','<script>'+script+'</script></body>');
export async function serve(runtime,{port=0,catalogTtlMs=60000}={}){
  let origin,catalogPromise=null,catalogAt=null,closing=false,closePromise=null;
  const inflight=new Set();
  const server=createServer(async(req,res)=>{
    let release;const done=new Promise(r=>{release=r;});inflight.add(done);
    const send=(status,body,type='application/json')=>{if(res.writableEnded||res.destroyed)return;res.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; connect-src 'self'"});res.end(type==='application/json'?JSON.stringify(body):body);};
    try{
      if(closing||runtime.closing||runtime.closed)return send(503,{error:'Server is shutting down'});
      if(req.headers.host!==new URL(origin).host||(req.headers.origin&&req.headers.origin!==origin))return send(403,{error:'Origin not permitted'});
      const url=new URL(req.url,origin);
      if(req.method==='GET'&&/^\/native-assets\/(renderer\.js|katex\.min\.css|fonts\/[a-zA-Z0-9_.-]+\.woff2?)$/.test(url.pathname)){
        const name=url.pathname.slice('/native-assets/'.length),content=readFileSync(new URL('./assets/'+name,import.meta.url));
        return send(200,content,name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'font/woff2');
      }
      if(req.method==='GET'&&/^\/api\/runtime\/asset\/([a-zA-Z0-9-]+)\/([a-zA-Z0-9_-]+\.(png|jpg|webp))$/.test(url.pathname)){
        const parts=url.pathname.slice('/api/runtime/asset/'.length).split('/');
        const asset=runtime.store.readAsset(decodeURIComponent(parts[0]),decodeURIComponent(parts[1]));
        return send(200,asset.bytes,asset.mimeType);
      }
      if(req.method==='GET'&&url.pathname==='/'){
        runtime.store.workspace(url.searchParams.get('session'));return send(200,html,'text/html;charset=utf-8');
      }
      if(req.method==='GET'&&url.pathname==='/api/runtime/catalog'){
        const now=(runtime.now??Date.now)();
        const forceRefresh=url.searchParams.get('refresh')==='1';
        const expired=catalogAt!==null&&now-catalogAt>=catalogTtlMs;
        if(!catalogPromise||(catalogAt!==null&&(expired||forceRefresh))){
          const p=runtime.catalog().then(
            cat=>{if(catalogPromise===p)catalogAt=(runtime.now??Date.now)();return cat;},
            e=>{if(catalogPromise===p){catalogPromise=null;catalogAt=null;}throw e;}
          );
          catalogPromise=p;
          catalogAt=null;
        }
        return send(200,await catalogPromise);
      }
      if(req.method!=='POST')return send(404,{error:'Not found'});
      if(req.headers.origin!==origin||!req.headers['content-type']?.includes('application/json'))return send(403,{error:'Same-origin JSON requests required'});
      const maxBody=url.pathname==='/api/runtime/evidence-upload'?EVIDENCE_HTTP_TRANSPORT_LIMIT:url.pathname==='/api/runtime/start'?SEED_START_TRANSPORT_LIMIT:DEFAULT_TRANSPORT_LIMIT;
      const chunks=[];let receivedBytes=0;for await(const chunk of req){receivedBytes+=chunk.length;if(receivedBytes>maxBody)throw new Error('Request too large');chunks.push(chunk);}
      const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,receivedBytes)));let result;
      if(url.pathname==='/api/tools'&&input.name==='session_status')result=runtime.status(input.arguments?.sessionId,{includeDrafts:true});
      else if(url.pathname==='/api/runtime/start'){
        if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Invalid start payload');
        if(input.goalFile!==undefined)throw new Error('goalFile is not allowed over HTTP; supply inline goal instead.');
        if(input.contextFile!==undefined)throw new Error('contextFile is not allowed over HTTP; supply inline context instead.');
        const hasSessionId=input.sessionId!==undefined&&input.sessionId!==null&&input.sessionId!=='';
        if(!hasSessionId){
          runtime.ensureOpen?.();
          const seed=readSeed(input,{allowFilePath:false});
          const validated=validateConfiguration(input.configuration);
          runtime.ensureOpen?.();
          const targetId=runtime.store.prepare(seed);
          result=runtime.start(targetId,validated);
        }else{
          result=runtime.start(input.sessionId,input.configuration);
        }
      }
      else if(url.pathname==='/api/runtime/control')result=await runtime.control(input.sessionId,input.action,{trackerContextBytes:input.trackerContextBytes});
      else if(url.pathname==='/api/runtime/evidence'||url.pathname==='/api/runtime/evidence-upload')result=runtime.evidence(input.sessionId,input.evidence,{allowFilePath:false});
      else if(url.pathname==='/api/runtime/content')result=runtime.store.content(input.sessionId);
      else if(url.pathname==='/api/runtime/sections')result=runtime.store.sections(input.sessionId);
      else if(url.pathname==='/api/runtime/search')result=runtime.store.search(input);
      else if(url.pathname==='/api/runtime/sources')result=runtime.store.sourcePage(input.sessionId,input.after,input.limit);
      else if(url.pathname==='/api/runtime/source'){runtime.store.workspace(input.sessionId);result=runtime.store.db.prepare('SELECT * FROM sources WHERE session_id=? AND uid=?').get(input.sessionId,input.sourceId);if(!result)throw new Error('Unknown source reference');}
      else if(url.pathname==='/api/runtime/revisions')result=runtime.store.revisionPage(input.sessionId,input.after,input.limit);
      else if(url.pathname==='/api/runtime/export')result=runtime.store.package(input.sessionId);
      else if(url.pathname==='/api/runtime/document')result={markdown:runtime.store.document(input.sessionId)};
      else return send(404,{error:'Unknown operation'});
      return send(200,result);
    }catch(e){send(e?.code==='RUNTIME_CLOSED'?503:400,{error:e.message});}
    finally{inflight.delete(done);release();}
  });
  server.requestTimeout=30000;server.keepAliveTimeout=30000;server.headersTimeout=35000;
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  origin=`http://127.0.0.1:${server.address().port}`;
  const close=()=>{
    if(closePromise)return closePromise;
    closing=true;
    closePromise=(async()=>{await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});await Promise.allSettled([...inflight]);})();
    return closePromise;
  };
  return {origin,url:id=>`${origin}/?session=${encodeURIComponent(id)}`,close};
}
