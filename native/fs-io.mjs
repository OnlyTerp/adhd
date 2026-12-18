import {closeSync,constants as fsConstants,fstatSync,openSync,readSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';

export const DEFAULT_TRANSPORT_LIMIT=600000;
export const SEED_START_TRANSPORT_LIMIT=4*1024*1024;
export const EVIDENCE_HTTP_TRANSPORT_LIMIT=28*1024*1024;
export const EVIDENCE_MCP_TRANSPORT_LIMIT=30*1024*1024;

const WIN32_RENAME_RETRY_CODES=new Set(['EPERM','EACCES','EBUSY']);
const SLEEP_BUF=new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms){
  Atomics.wait(SLEEP_BUF,0,0,ms);
}

// Single-descriptor non-blocking bounded reader for local regular files.
// Rejects directories, FIFOs, devices, sockets, and files growing past maxBytes.
export function readBoundedRegularFile(filePath,{
  name='file',
  minBytes=0,
  maxBytes,
  readAllowance=0,
  notRegularMessage,
  sizeMessage,
  readErrorMessage,
  fsOps,
}={}){
  if(!Number.isSafeInteger(maxBytes)||maxBytes<0)throw new Error('Invalid maxBytes bound');
  const maxRead=maxBytes+Math.max(0,readAllowance);
  const ops={openSync,fstatSync,readSync,closeSync,...fsOps};
  const makeNotRegular=()=>Object.assign(
    new Error(notRegularMessage??(name+' must be a regular file.')),
    {boundedReadError:true}
  );
  const makeSizeError=size=>Object.assign(
    new Error(typeof sizeMessage==='function'?sizeMessage(size,maxBytes):(sizeMessage??(name+' is '+size+' bytes; the limit is '+maxBytes+'.'))),
    {boundedReadError:true}
  );
  const makeReadError=e=>new Error(
    typeof readErrorMessage==='function'
      ?readErrorMessage(e)
      :name+' could not be read ('+(e?.code??e?.message??'error')+').'
  );
  let fd;
  try{
    const flags=fsConstants.O_RDONLY|(process.platform!=='win32'&&fsConstants.O_NONBLOCK?fsConstants.O_NONBLOCK:0);
    fd=ops.openSync(filePath,flags);
    const fstats=ops.fstatSync(fd);
    if(!fstats.isFile())throw makeNotRegular();
    if(fstats.size<minBytes||fstats.size>maxRead)throw makeSizeError(fstats.size);
    const chunks=[];let total=0;
    const buf=Buffer.allocUnsafe(Math.min(65536,maxRead+1));
    for(;;){
      const n=ops.readSync(fd,buf,0,Math.min(buf.length,maxRead+1-total),null);
      if(n<=0)break;
      total+=n;
      if(total>maxRead)throw makeSizeError(total);
      chunks.push(Buffer.from(buf.subarray(0,n)));
    }
    if(total<minBytes)throw makeSizeError(total);
    return Buffer.concat(chunks,total);
  }catch(e){
    if(e?.boundedReadError)throw e;
    if(e?.code==='EISDIR')throw makeNotRegular();
    throw makeReadError(e);
  }finally{
    if(fd!==undefined){try{ops.closeSync(fd);}catch{}}
  }
}

// Atomically writes data to targetPath via a unique PID + UUID temporary file,
// cleaning up the staged temp file on any write or rename failure.
export function writeFileAtomic(targetPath,data){
  const tmpPath=`${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try{
    writeFileSync(tmpPath,data);
    let lastErr=null;
    const maxAttempts=process.platform==='win32'?10:1;
    for(let attempt=0;attempt<maxAttempts;attempt++){
      try{
        renameSync(tmpPath,targetPath);
        return targetPath;
      }catch(e){
        lastErr=e;
        if(process.platform==='win32'&&WIN32_RENAME_RETRY_CODES.has(e?.code)&&attempt+1<maxAttempts){
          sleepSync(5*(attempt+1));
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  }catch(e){
    try{rmSync(tmpPath,{force:true});}catch{}
    throw e;
  }
}
