import {marked} from 'marked';
import DOMPurify from 'dompurify';
import renderMathInElement from 'katex/contrib/auto-render';
import {renderVisualBlocks} from './visuals.mjs';

const LOCAL_ASSET_IMG=/!\[([^\]\n]*)\]\((\/api\/runtime\/asset\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+\.(?:png|jpg|webp))\)/g;

// Protect TeX delimiters from Markdown's backslash escaping. Source HTML is
// sanitized before math and declarative visuals are rendered; KaTeX trust is disabled explicitly.
globalThis.renderResearchMarkdown=(container,source)=>{
  try {
  const math=[],localAssets=[];
  let prefix='GLMATH'+crypto.randomUUID().replaceAll('-','')+'TOKEN';
  while(source.includes(prefix))prefix+='X';
  let assetPrefix='GLASSET'+crypto.randomUUID().replaceAll('-','')+'TOKEN';
  while(source.includes(assetPrefix))assetPrefix+='X';
  const protectedSource=source.replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)|(\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$\$[\s\S]*?\$\$|\$(?!\s)[^$\n]+?\$)|(!\[[^\]\n]*\]\(\/api\/runtime\/asset\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+\.(?:png|jpg|webp)\))/g,(all,code,formula,localImg)=>{
    if(code)return code;
    if(localImg){
      const m=/^!\[([^\]\n]*)\]\((\/api\/runtime\/asset\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_-]+\.(?:png|jpg|webp))\)$/.exec(localImg);
      if(m){const token=assetPrefix+localAssets.length+'END';localAssets.push({token,alt:m[1],url:m[2]});return token;}
      return localImg;
    }
    const token=prefix+math.length+'END';math.push(formula);return token;
  });
  let html=marked.parse(protectedSource,{gfm:true,breaks:false});
  html=html.replace(new RegExp(prefix+'(\\d+)END','g'),(token,n)=>math[+n]===undefined?token:math[+n].replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'));
  container.innerHTML=DOMPurify.sanitize(html,{USE_PROFILES:{html:true},FORBID_TAGS:['img','style','iframe','form','input','button'],FORBID_ATTR:['style']});
  if(container.firstElementChild?.tagName==='H1'&&container.firstElementChild.textContent==='Research notebook')container.firstElementChild.remove();
  renderMathInElement(container,{delimiters:[{left:'$$',right:'$$',display:true},{left:'\\[',right:'\\]',display:true},{left:'\\(',right:'\\)',display:false},{left:'$',right:'$',display:false}],throwOnError:false,trust:false,strict:'warn'});
  if(typeof renderVisualBlocks==='function'&&typeof document!=='undefined')renderVisualBlocks(container,localAssets);
  for(const a of container.querySelectorAll('a')){if(!a.getAttribute('href')?.startsWith('#')){a.rel='noopener noreferrer';a.target='_blank';}}
  }catch(error){container.textContent=source;container.dataset.renderError=error.message;}
};

// Lightweight line-level LCS diff helper for browser revision comparison.
// Trims common prefix/suffix first; falls back gracefully on massive differing blocks.
function computeLineDiff(baseText,targetText){
  const a=baseText?String(baseText).split(/\r?\n/):[];
  const b=targetText?String(targetText).split(/\r?\n/):[];
  let start=0,aEnd=a.length,bEnd=b.length;
  while(start<aEnd&&start<bEnd&&a[start]===b[start])start++;
  while(aEnd>start&&bEnd>start&&a[aEnd-1]===b[bEnd-1]){aEnd--;bEnd--;}
  const out=[];
  for(let i=0;i<start;i++)out.push({type:'same',line:a[i],baseLine:i+1,targetLine:i+1});
  const m=aEnd-start,n=bEnd-start;
  if(m===0){
    for(let j=0;j<n;j++)out.push({type:'add',line:b[start+j],baseLine:null,targetLine:start+j+1});
  }else if(n===0){
    for(let i=0;i<m;i++)out.push({type:'remove',line:a[start+i],baseLine:start+i+1,targetLine:null});
  }else if(m*n>2000000){
    for(let i=0;i<m;i++)out.push({type:'remove',line:a[start+i],baseLine:start+i+1,targetLine:null});
    for(let j=0;j<n;j++)out.push({type:'add',line:b[start+j],baseLine:null,targetLine:start+j+1});
  }else{
    const cols=n+1,dp=new Uint32Array((m+1)*cols);
    for(let i=m-1;i>=0;i--){
      const row=i*cols,next=(i+1)*cols,ai=a[start+i];
      for(let j=n-1;j>=0;j--){
        dp[row+j]=ai===b[start+j]?dp[next+j+1]+1:Math.max(dp[next+j],dp[row+j+1]);
      }
    }
    let i=0,j=0;
    while(i<m||j<n){
      if(i<m&&j<n&&a[start+i]===b[start+j]){
        out.push({type:'same',line:a[start+i],baseLine:start+i+1,targetLine:start+j+1});i++;j++;
      }else if(i<m&&(j===n||dp[(i+1)*cols+j]>=dp[i*cols+j+1])){
        out.push({type:'remove',line:a[start+i],baseLine:start+i+1,targetLine:null});i++;
      }else{
        out.push({type:'add',line:b[start+j],baseLine:null,targetLine:start+j+1});j++;
      }
    }
  }
  for(let k=0;k<a.length-aEnd;k++)out.push({type:'same',line:a[aEnd+k],baseLine:aEnd+k+1,targetLine:bEnd+k+1});
  return out;
}
globalThis.computeLineDiff=computeLineDiff;
