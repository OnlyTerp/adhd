// Pure-DOM, zero-network, CSP-safe SVG renderers for declarative Vega-Lite charts
// and Mermaid diagrams. Uses createElementNS only (no eval, no innerHTML, no inline style).

const SVG_NS='http://www.w3.org/2000/svg';
const PALETTE=['#fbbf24','#34d399','#60a5fa','#f472b6','#a78bfa','#fb923c'];

function svgEl(tag,attrs={},text){
  const el=document.createElementNS(SVG_NS,tag);
  for(const [k,v] of Object.entries(attrs))if(v!==undefined&&v!==null)el.setAttribute(k,String(v));
  if(text!==undefined)el.textContent=String(text);
  return el;
}

function niceTicks(minVal,maxVal,count=4){
  if(!Number.isFinite(minVal)||!Number.isFinite(maxVal))return [0,1];
  if(minVal===maxVal){const pad=Math.abs(minVal)||1;minVal-=pad;maxVal+=pad;}
  const lo=minVal>0&&minVal<maxVal*0.25?0:minVal;
  const span=maxVal-lo,rawStep=span/Math.max(1,count);
  const mag=Math.pow(10,Math.floor(Math.log10(rawStep)));
  const norm=rawStep/mag;
  const step=(norm<=1?1:norm<=2?2:norm<=5?5:10)*mag;
  const start=Math.floor(lo/step)*step,end=Math.ceil(maxVal/step)*step;
  const ticks=[];
  for(let v=start;v<=end+step*0.001&&ticks.length<12;v+=step)ticks.push(Math.round(v*1e6)/1e6);
  return ticks.length>=2?ticks:[lo,maxVal];
}

function formatTick(v){
  if(typeof v==='number'){
    if(Math.abs(v)>=1e6)return (v/1e6).toFixed(1).replace(/\.0$/,'')+'M';
    if(Math.abs(v)>=1e3)return (v/1e3).toFixed(1).replace(/\.0$/,'')+'k';
    return String(Math.round(v*100)/100);
  }
  return String(v??'');
}

export function parseVegaLite(source){
  const spec=typeof source==='string'?JSON.parse(source):source;
  if(!spec||typeof spec!=='object'||Array.isArray(spec))throw new Error('Vega-Lite spec must be a JSON object');
  const layers=Array.isArray(spec.layer)&&spec.layer.length?spec.layer:[spec];
  const rootValues=Array.isArray(spec.data?.values)?spec.data.values:[];
  const rootEnc=spec.encoding||{};
  const series=[];
  const title=typeof spec.title==='string'?spec.title:spec.title?.text||'';
  let xTitle='',yTitle='';
  for(const layer of layers){
    const values=Array.isArray(layer.data?.values)?layer.data.values:rootValues;
    if(!values.length)continue;
    const mark=typeof layer.mark==='string'?layer.mark:(layer.mark?.type||'line');
    const enc={...rootEnc,...(layer.encoding||{})};
    const xField=enc.x?.field,yField=enc.y?.field;
    if(!xField||!yField)continue;
    if(!xTitle)xTitle=enc.x?.title||xField;
    if(!yTitle)yTitle=enc.y?.title||yField;
    const colorField=enc.color?.field;
    const colorFixed=typeof enc.color?.value==='string'?enc.color.value:null;
    const groups=new Map();
    for(const row of values){
      const key=colorField?String(row[colorField]??'Series'):(layer.name||enc.y?.title||yField);
      const list=groups.get(key)||[];
      const yNum=Number(row[yField]);
      if(!Number.isFinite(yNum))continue;
      list.push({x:row[xField],y:yNum,raw:row});
      groups.set(key,list);
    }
    for(const [name,pts] of groups){
      series.push({name,mark,color:colorFixed,points:pts,xType:enc.x?.type||(pts.every(p=>typeof p.x==='number')?'quantitative':'nominal'),showPoints:Boolean(layer.mark?.point)||mark==='line'});
    }
  }
  if(!series.length)throw new Error('Vega-Lite spec needs data.values and x/y encodings');
  return {title,xTitle,yTitle,series};
}

export function renderVegaLiteSVG(source){
  const parsed=parseVegaLite(source);
  const {title,xTitle,yTitle,series}=parsed;
  const wrap=document.createElement('figure');
  wrap.className='nb-visual nb-vegalite';
  const head=document.createElement('div');
  head.className='nb-visual-head';
  if(title){const h=document.createElement('div');h.className='nb-visual-title';h.textContent=title;head.append(h);}
  if(series.length>1||(series.length===1&&series[0].name&&series[0].name!==yTitle)){
    const legend=document.createElement('div');legend.className='nb-visual-legend';
    series.forEach((s,i)=>{
      const color=s.color||PALETTE[i%PALETTE.length];
      const item=document.createElement('span');item.className='nb-legend-item';
      const swatch=svgEl('svg',{width:12,height:6,viewBox:'0 0 12 6','aria-hidden':'true'});
      swatch.append(svgEl('rect',{x:0,y:2,width:12,height:2.5,rx:1.25,fill:color}));
      const lbl=document.createElement('span');lbl.textContent=s.name;
      item.append(swatch,lbl);legend.append(item);
    });
    head.append(legend);
  }
  if(head.childNodes.length)wrap.append(head);

  const W=560,H=200,padL=46,padR=20,padT=16,padB=34;
  const plotW=W-padL-padR,plotH=H-padT-padB;
  const svg=svgEl('svg',{viewBox:`0 0 ${W} ${H}`,class:'nb-chart-svg',role:'img','aria-label':title||'Vega-Lite chart'});

  const allPts=series.flatMap(s=>s.points);
  const allY=allPts.map(p=>p.y);
  const yTicks=niceTicks(Math.min(...allY),Math.max(...allY),4);
  const yMin=yTicks[0],yMax=yTicks[yTicks.length-1];
  const yScale=v=>padT+plotH-((v-yMin)/(yMax-yMin||1))*plotH;

  const isQuantX=series.every(s=>s.xType==='quantitative'&&s.points.every(p=>typeof p.x==='number'));
  let xCategories=[],xMin=0,xMax=1,xScale;
  if(isQuantX){
    const xs=allPts.map(p=>p.x);xMin=Math.min(...xs);xMax=Math.max(...xs);
    if(xMin===xMax){xMin-=1;xMax+=1;}
    xScale=v=>padL+((v-xMin)/(xMax-xMin))*plotW;
  }else{
    const seen=new Set();
    for(const p of allPts){const k=String(p.x);if(!seen.has(k)){seen.add(k);xCategories.push(k);}}
    const hasBar=series.some(s=>s.mark==='bar');
    xScale=v=>{
      const idx=xCategories.indexOf(String(v));
      if(hasBar||xCategories.length===1)return padL+((idx+0.5)/Math.max(1,xCategories.length))*plotW;
      return padL+(idx/Math.max(1,xCategories.length-1))*plotW;
    };
  }

  // Gridlines & Y labels
  const grid=svgEl('g',{class:'nb-chart-grid'});
  const yLabels=svgEl('g',{class:'nb-chart-axis-text','text-anchor':'end'});
  for(const t of yTicks){
    const y=yScale(t);
    grid.append(svgEl('line',{x1:padL,x2:W-padR,y1:y,y2:y,'stroke-dasharray':'2,3'}));
    yLabels.append(svgEl('text',{x:padL-8,y:y+3.5},formatTick(t)));
  }
  svg.append(grid,yLabels);

  // Axes
  const axes=svgEl('g',{class:'nb-chart-axes'});
  axes.append(svgEl('line',{x1:padL,x2:padL,y1:padT,y2:padT+plotH}));
  axes.append(svgEl('line',{x1:padL,x2:W-padR,y1:padT+plotH,y2:padT+plotH}));
  svg.append(axes);

  // X labels
  const xLabels=svgEl('g',{class:'nb-chart-axis-text','text-anchor':'middle'});
  if(isQuantX){
    for(const t of niceTicks(xMin,xMax,5))xLabels.append(svgEl('text',{x:xScale(t),y:H-10},formatTick(t)));
  }else{
    const step=Math.max(1,Math.ceil(xCategories.length/8));
    xCategories.forEach((cat,i)=>{if(i%step===0||i===xCategories.length-1)xLabels.append(svgEl('text',{x:xScale(cat),y:H-10},cat.length>14?cat.slice(0,13)+'…':cat));});
  }
  svg.append(xLabels);

  // Series marks
  const barSeries=series.filter(s=>s.mark==='bar');
  series.forEach((s,si)=>{
    const color=s.color||PALETTE[si%PALETTE.length];
    const g=svgEl('g',{class:'nb-chart-series'});
    if(s.mark==='bar'){
      const bi=barSeries.indexOf(s),totalBars=Math.max(1,barSeries.length);
      const slotW=plotW/Math.max(1,isQuantX?s.points.length:xCategories.length);
      const bw=Math.max(4,Math.min(36,(slotW*0.72)/totalBars));
      const base=yScale(Math.max(yMin,Math.min(yMax,0)));
      for(const p of s.points){
        const cx=xScale(p.x)+(bi-(totalBars-1)/2)*bw;
        const y=yScale(p.y),h=Math.max(1,Math.abs(base-y));
        const rect=svgEl('rect',{x:cx-bw/2,y:Math.min(y,base),width:bw,height:h,rx:2.5,fill:color,opacity:0.9});
        rect.append(svgEl('title',{},`${s.name}: ${p.x} → ${p.y}`));
        g.append(rect);
      }
    }else if(s.mark==='point'||s.mark==='circle'){
      for(const p of s.points){
        const c=svgEl('circle',{cx:xScale(p.x),cy:yScale(p.y),r:3.5,fill:color});
        c.append(svgEl('title',{},`${s.name}: ${p.x} → ${p.y}`));
        g.append(c);
      }
    }else{
      const pts=s.points.map(p=>[xScale(p.x),yScale(p.y)]);
      if(s.mark==='area'&&pts.length>=2){
        const baseY=padT+plotH;
        const d=`M ${pts[0][0]} ${baseY} `+pts.map(([x,y])=>`L ${x} ${y}`).join(' ')+` L ${pts[pts.length-1][0]} ${baseY} Z`;
        g.append(svgEl('path',{d,fill:color,opacity:0.16}));
      }
      if(pts.length>=2){
        g.append(svgEl('polyline',{fill:'none',stroke:color,'stroke-width':2.2,'stroke-linecap':'round','stroke-linejoin':'round',points:pts.map(([x,y])=>`${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}));
      }
      if(s.showPoints||pts.length===1){
        for(const p of s.points){
          const c=svgEl('circle',{cx:xScale(p.x),cy:yScale(p.y),r:2.8,fill:color});
          c.append(svgEl('title',{},`${s.name}: ${p.x} → ${p.y}`));
          g.append(c);
        }
      }
    }
    svg.append(g);
  });

  wrap.append(svg);
  return wrap;
}

export function parseMermaid(source){
  const lines=String(source||'').split(/\r?\n/).map(l=>l.trim()).filter(l=>l&&!l.startsWith('%%'));
  if(!lines.length)throw new Error('Empty Mermaid diagram');
  const first=lines[0];
  if(/^sequenceDiagram\b/i.test(first)){
    const participants=[],pSet=new Set(),messages=[];
    const addP=id=>{if(!pSet.has(id)){pSet.add(id);participants.push({id,label:id});}};
    for(const line of lines.slice(1)){
      let m=/^(?:participant|actor)\s+([\w-]+)(?:\s+as\s+(.+))?$/i.exec(line);
      if(m){if(!pSet.has(m[1])){pSet.add(m[1]);participants.push({id:m[1],label:(m[2]||m[1]).trim()});}continue;}
      m=/^([\w-]+?)\s*(--?>>?|--?>|->)\s*([\w-]+)\s*:\s*(.*)$/.exec(line);
      if(m){addP(m[1]);addP(m[3]);messages.push({from:m[1],to:m[3],dashed:m[2].startsWith('--'),label:m[4].trim()});}
    }
    if(!participants.length)throw new Error('No participants found in sequenceDiagram');
    return {type:'sequence',participants,messages};
  }
  if(/^pie\b/i.test(first)){
    const titleMatch=/^pie\s+(?:showData\s+)?(?:title\s+(.+))?$/i.exec(first);
    let title=titleMatch?.[1]?.trim()||'';
    const slices=[];
    for(const line of lines.slice(1)){
      const tm=/^title\s+(.+)$/i.exec(line);if(tm){title=tm[1].trim();continue;}
      const sm=/^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line);
      if(sm)slices.push({label:sm[1],value:Number(sm[2])});
    }
    if(!slices.length)throw new Error('No slices found in pie diagram');
    return {type:'pie',title,slices};
  }
  const dirMatch=/^(?:flowchart|graph)\s+(TD|TB|LR|RL|BT)\b/i.exec(first);
  if(dirMatch){
    const dir=dirMatch[1].toUpperCase();
    const nodes=new Map(),edges=[];
    const parseNode=token=>{
      const t=token.trim();
      const shapes=[
        [/^([\w-]+)\(\((.+)\)\)$/,'circle'],
        [/^([\w-]+)\(\[(.+)\]\)$/,'stadium'],
        [/^([\w-]+)\[\((.+)\)\]$/,'cylinder'],
        [/^([\w-]+)\{(.+)\}$/,'diamond'],
        [/^([\w-]+)\((.+)\)$/,'round'],
        [/^([\w-]+)\[(.+)\]$/,'rect']
      ];
      for(const [re,shape] of shapes){
        const m=re.exec(t);
        if(m){const id=m[1],label=m[2].replace(/^["']|["']$/g,'').trim();if(!nodes.has(id))nodes.set(id,{id,label,shape});return id;}
      }
      const m=/^([\w-]+)$/.exec(t);
      if(m){if(!nodes.has(m[1]))nodes.set(m[1],{id:m[1],label:m[1],shape:'rect'});return m[1];}
      return null;
    };
    for(const line of lines.slice(1)){
      if(/^(?:subgraph\b|end\b|classDef\b|class\b|style\b|linkStyle\b)/i.test(line))continue;
      const em=/^(.+?)\s*(-->|---|-\.->|==>|--\s+([^->]+?)\s+-->)\s*(?:\|([^|]+)\|\s*)?(.+)$/.exec(line);
      if(em){
        const from=parseNode(em[1]),to=parseNode(em[5]);
        if(from&&to)edges.push({from,to,label:(em[4]||em[3]||'').trim(),dashed:em[2].includes('.'),thick:em[2].includes('==')});
      }else{
        parseNode(line);
      }
    }
    if(!nodes.size)throw new Error('No nodes found in flowchart');
    return {type:'flowchart',dir,nodes:[...nodes.values()],edges};
  }
  throw new Error('Unsupported Mermaid diagram header: '+first);
}

export function renderMermaidSVG(source){
  const parsed=parseMermaid(source);
  const wrap=document.createElement('figure');
  wrap.className='nb-visual nb-mermaid';

  if(parsed.type==='pie'){
    if(parsed.title){const h=document.createElement('div');h.className='nb-visual-title';h.textContent=parsed.title;wrap.append(h);}
    const total=parsed.slices.reduce((a,b)=>a+b.value,0)||1;
    const W=460,H=200,cx=100,cy=100,r=72;
    const svg=svgEl('svg',{viewBox:`0 0 ${W} ${H}`,class:'nb-chart-svg',role:'img','aria-label':parsed.title||'Mermaid pie chart'});
    let angle=-Math.PI/2;
    parsed.slices.forEach((s,i)=>{
      const frac=s.value/total,sweep=frac*Math.PI*2,color=PALETTE[i%PALETTE.length];
      const x1=cx+r*Math.cos(angle),y1=cy+r*Math.sin(angle);
      angle+=sweep;
      const x2=cx+r*Math.cos(angle),y2=cy+r*Math.sin(angle);
      const large=sweep>Math.PI?1:0;
      const d=frac>=0.999?`M ${cx-r} ${cy} A ${r} ${r} 0 1 0 ${cx+r} ${cy} A ${r} ${r} 0 1 0 ${cx-r} ${cy} Z`:`M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
      const path=svgEl('path',{d,fill:color});
      path.append(svgEl('title',{},`${s.label}: ${s.value} (${Math.round(frac*100)}%)`));
      svg.append(path);
      const ly=34+i*22;
      svg.append(svgEl('rect',{x:210,y:ly-9,width:10,height:10,rx:2,fill:color}));
      svg.append(svgEl('text',{x:228,y:ly,class:'nb-mermaid-text'},`${s.label} (${Math.round(frac*100)}%)`));
    });
    wrap.append(svg);return wrap;
  }

  if(parsed.type==='sequence'){
    const {participants,messages}=parsed;
    const colW=140,padX=30,topY=24,rowH=42;
    const W=Math.max(320,participants.length*colW+padX*2);
    const H=topY+50+messages.length*rowH+24;
    const svg=svgEl('svg',{viewBox:`0 0 ${W} ${H}`,class:'nb-chart-svg',role:'img','aria-label':'Mermaid sequence diagram'});
    const defs=svgEl('defs');
    const marker=svgEl('marker',{id:'nb-seq-arrow',viewBox:'0 0 10 10',refX:8,refY:5,markerWidth:6,markerHeight:6,orient:'auto-start-reverse'});
    marker.append(svgEl('path',{d:'M 0 1 L 10 5 L 0 9 z',class:'nb-mermaid-arrow'}));
    defs.append(marker);svg.append(defs);
    const xPos=new Map();
    participants.forEach((p,i)=>{
      const x=padX+i*colW+colW/2;xPos.set(p.id,x);
      svg.append(svgEl('line',{x1:x,x2:x,y1:topY+32,y2:H-16,class:'nb-mermaid-lifeline','stroke-dasharray':'4,4'}));
      svg.append(svgEl('rect',{x:x-54,y:topY,width:108,height:30,rx:8,class:'nb-mermaid-node'}));
      svg.append(svgEl('text',{x,y:topY+19,'text-anchor':'middle',class:'nb-mermaid-text'},p.label.slice(0,16)));
    });
    messages.forEach((m,i)=>{
      const y=topY+62+i*rowH,x1=xPos.get(m.from),x2=xPos.get(m.to);
      const line=svgEl('line',{x1,x2:x2+(x2>x1?-4:4),y1:y,y2:y,class:'nb-mermaid-edge','marker-end':'url(#nb-seq-arrow)',...(m.dashed?{'stroke-dasharray':'5,4'}:{})});
      svg.append(line);
      if(m.label)svg.append(svgEl('text',{x:(x1+x2)/2,y:y-7,'text-anchor':'middle',class:'nb-mermaid-edge-label'},m.label.slice(0,32)));
    });
    wrap.append(svg);return wrap;
  }

  // Flowchart layout (layered topological rank)
  const {dir,nodes,edges}=parsed;
  const horiz=dir==='LR'||dir==='RL';
  const rank=new Map(nodes.map(n=>[n.id,0]));
  for(let iter=0;iter<nodes.length;iter++){
    let changed=false;
    for(const e of edges){
      const next=(rank.get(e.from)??0)+1;
      if(next>(rank.get(e.to)??0)&&next<=nodes.length){rank.set(e.to,next);changed=true;}
    }
    if(!changed)break;
  }
  const layers=new Map();
  for(const n of nodes){const r=rank.get(n.id)??0;const list=layers.get(r)||[];list.push(n);layers.set(r,list);}
  const maxRank=Math.max(0,...layers.keys());
  const maxCols=Math.max(1,...[...layers.values()].map(l=>l.length));
  const hasEdgeLabels=edges.some(e=>e.label);
  const nodeW=132,nodeH=40,gapX=horiz?(hasEdgeLabels?104:64):36,gapY=horiz?32:(hasEdgeLabels?64:54),pad=28;
  const W=horiz?(maxRank+1)*(nodeW+gapX)-gapX+pad*2:Math.max(320,maxCols*(nodeW+gapX)-gapX+pad*2);
  const H=horiz?Math.max(140,maxCols*(nodeH+gapY)-gapY+pad*2):(maxRank+1)*(nodeH+gapY)-gapY+pad*2;

  const pos=new Map();
  for(const [r,list] of layers){
    const rIdx=(dir==='RL'||dir==='BT')?(maxRank-r):r;
    list.forEach((n,i)=>{
      if(horiz){
        const totalH=list.length*(nodeH+gapY)-gapY;
        const startY=(H-totalH)/2;
        pos.set(n.id,{x:pad+rIdx*(nodeW+gapX)+nodeW/2,y:startY+i*(nodeH+gapY)+nodeH/2,node:n});
      }else{
        const totalW=list.length*(nodeW+gapX)-gapX;
        const startX=(W-totalW)/2;
        pos.set(n.id,{x:startX+i*(nodeW+gapX)+nodeW/2,y:pad+rIdx*(nodeH+gapY)+nodeH/2,node:n});
      }
    });
  }

  const svg=svgEl('svg',{viewBox:`0 0 ${W} ${H}`,class:'nb-chart-svg',role:'img','aria-label':'Mermaid flowchart diagram'});
  const defs=svgEl('defs');
  const marker=svgEl('marker',{id:'nb-flow-arrow',viewBox:'0 0 10 10',refX:8,refY:5,markerWidth:6,markerHeight:6,orient:'auto'});
  marker.append(svgEl('path',{d:'M 0 1 L 10 5 L 0 9 z',class:'nb-mermaid-arrow'}));
  defs.append(marker);svg.append(defs);

  for(const e of edges){
    const a=pos.get(e.from),b=pos.get(e.to);if(!a||!b)continue;
    let x1=a.x,y1=a.y,x2=b.x,y2=b.y;
    if(horiz){x1=a.x+(b.x>=a.x?nodeW/2:-nodeW/2);x2=b.x+(b.x>=a.x?-nodeW/2-3:nodeW/2+3);}
    else{y1=a.y+(b.y>=a.y?nodeH/2:-nodeH/2);y2=b.y+(b.y>=a.y?-nodeH/2-3:nodeH/2+3);}
    const mx=(x1+x2)/2,my=(y1+y2)/2;
    const d=horiz?`M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`:`M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
    svg.append(svgEl('path',{d,fill:'none',class:'nb-mermaid-edge','marker-end':'url(#nb-flow-arrow)',...(e.dashed?{'stroke-dasharray':'5,4'}:{}),...(e.thick?{'stroke-width':2.4}:{})}));
    if(e.label){
      const lw=Math.min(110,e.label.length*6.5+12);
      svg.append(svgEl('rect',{x:mx-lw/2,y:my-9,width:lw,height:18,rx:4,class:'nb-mermaid-label-bg'}));
      svg.append(svgEl('text',{x:mx,y:my+3.5,'text-anchor':'middle',class:'nb-mermaid-edge-label'},e.label.slice(0,18)));
    }
  }

  for(const {x,y,node} of pos.values()){
    if(node.shape==='diamond'){
      const hw=nodeW/2,hh=nodeH/2+4;
      svg.append(svgEl('polygon',{points:`${x},${y-hh} ${x+hw},${y} ${x},${y+hh} ${x-hw},${y}`,class:'nb-mermaid-node'}));
    }else if(node.shape==='circle'){
      svg.append(svgEl('circle',{cx:x,cy:y,r:nodeH/2+4,class:'nb-mermaid-node'}));
    }else{
      const rx=node.shape==='stadium'?nodeH/2:node.shape==='round'?12:7;
      svg.append(svgEl('rect',{x:x-nodeW/2,y:y-nodeH/2,width:nodeW,height:nodeH,rx,class:'nb-mermaid-node'}));
    }
    const label=node.label.length>19?node.label.slice(0,18)+'…':node.label;
    const text=svgEl('text',{x,y:y+4,'text-anchor':'middle',class:'nb-mermaid-text'},label);
    if(node.label.length>19)text.append(svgEl('title',{},node.label));
    svg.append(text);
  }
  wrap.append(svg);
  return wrap;
}

export function renderVisualBlocks(container,localAssets=[]){
  if(typeof document==='undefined'||!container?.querySelectorAll)return;
  // Hydrate verified same-origin local evidence image tokens
  if(localAssets.length){
    const walker=document.createTreeWalker(container,NodeFilter.SHOW_TEXT);
    const nodes=[];
    for(let n=walker.nextNode();n;n=walker.nextNode())if(localAssets.some(a=>n.nodeValue?.includes(a.token)))nodes.push(n);
    for(const textNode of nodes){
      let parts=[textNode.nodeValue];
      for(const asset of localAssets){
        const next=[];
        for(const part of parts){
          if(typeof part!=='string'){next.push(part);continue;}
          const segs=part.split(asset.token);
          segs.forEach((seg,idx)=>{
            if(seg)next.push(seg);
            if(idx<segs.length-1)next.push(asset);
          });
        }
        parts=next;
      }
      const frag=document.createDocumentFragment();
      for(const part of parts){
        if(typeof part==='string')frag.append(document.createTextNode(part));
        else{
          const fig=document.createElement('figure');fig.className='nb-visual nb-evidence-img';
          const img=document.createElement('img');img.src=part.url;img.alt=part.alt||'Evidence image';img.loading='lazy';
          fig.append(img);
          if(part.alt){const cap=document.createElement('figcaption');cap.textContent=part.alt;fig.append(cap);}
          frag.append(fig);
        }
      }
      textNode.parentNode?.replaceChild(frag,textNode);
    }
  }
  // Replace fenced mermaid and vega-lite code blocks after sanitization
  for(const code of [...container.querySelectorAll('pre > code')]){
    const cls=code.className||'';
    const isMermaid=/\blanguage-mermaid\b/i.test(cls);
    const isVega=/\blanguage-(?:vega-lite|vegalite)\b/i.test(cls);
    if(!isMermaid&&!isVega)continue;
    const pre=code.parentElement;if(!pre)continue;
    const raw=code.textContent||'';
    try{
      const el=isMermaid?renderMermaidSVG(raw):renderVegaLiteSVG(raw);
      pre.replaceWith(el);
    }catch(err){
      const note=document.createElement('div');note.className='nb-visual-error';
      note.textContent=(isMermaid?'Mermaid':'Vega-Lite')+' preview unavailable: '+err.message;
      pre.after(note);
    }
  }
}
