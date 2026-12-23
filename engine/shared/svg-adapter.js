// Converts engine SVG output into Studio Trace's shared vector document format.
const TOKEN = /([a-zA-Z])|([-+]?(?:\d*\.?\d+)(?:e[-+]?\d+)?)/g;
function parsePath(d) {
  TOKEN.lastIndex = 0;
  const tokens = []; let m;
  while ((m = TOKEN.exec(d || ''))) tokens.push(m[1] || Number(m[2]));
  let i = 0, cmd = '', cur = [0,0], start = [0,0], sub = null, paths = [];
  const n = () => Number(tokens[i++]);
  const point = () => [n(), n()];
  const push = (seg) => { if (!sub) { sub = {start:cur.slice(),closed:false,segs:[]}; } sub.segs.push(seg); cur = seg.p.slice(); };
  const finish = (closed=false) => { if (sub && sub.segs.length) { sub.closed=closed; paths.push(sub); } sub=null; };
  let guard=0;
  while (i < tokens.length && guard++ < 100000) {
    if (typeof tokens[i] === 'string') cmd = tokens[i++];
    if (!cmd) break;
    const rel = cmd === cmd.toLowerCase(), c = cmd.toUpperCase();
    const xy = () => { const p=point(); return rel ? [p[0]+cur[0],p[1]+cur[1]] : p; };
    if (c==='M') {
      const p=xy(); finish(false); cur=p; start=p.slice(); sub={start:p.slice(),closed:false,segs:[]}; cmd=rel?'l':'L';
    } else if (c==='L') { const p=xy(); push({t:'L',p}); }
    else if (c==='H') { const x=n()+(rel?cur[0]:0), p=[x,cur[1]]; push({t:'L',p}); }
    else if (c==='V') { const y=n()+(rel?cur[1]:0), p=[cur[0],y]; push({t:'L',p}); }
    else if (c==='C') {
      const a=point(),b=point(),p=point();
      const off=rel?cur:[0,0];
      push({t:'C',c1:[a[0]+off[0],a[1]+off[1]],c2:[b[0]+off[0],b[1]+off[1]],p:rel?[p[0]+off[0],p[1]+off[1]]:p});
    } else if (c==='S') {
      const b=point(),p=point(), off=rel?cur:[0,0];
      push({t:'C',c1:cur.slice(),c2:[b[0]+off[0],b[1]+off[1]],p:rel?[p[0]+off[0],p[1]+off[1]]:p});
    } else if (c==='Q') {
      const a=point(),p=point(),off=rel?cur:[0,0];
      const c1=[a[0]+off[0],a[1]+off[1]], end=rel?[p[0]+off[0],p[1]+off[1]]:p;
      const cA=[cur[0]+(2/3)*(c1[0]-cur[0]),cur[1]+(2/3)*(c1[1]-cur[1])];
      const cB=[end[0]+(2/3)*(c1[0]-end[0]),end[1]+(2/3)*(c1[1]-end[1])];
      push({t:'C',c1:cA,c2:cB,p:end});
    } else if (c==='T') { const p=xy(); push({t:'L',p}); }
    else if (c==='Z') { finish(true); cur=start.slice(); cmd=''; }
    else if (c==='A') { // Arc fallback: retain endpoint as a straight segment.
      i += 5; const p=xy(); push({t:'L',p});
    } else break;
  }
  finish(false);
  return paths;
}
function attrs(s) {
  const out={}; (s.match(/[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*')/g)||[]).forEach(x=>{
    const m=x.match(/^([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')$/); if(m) out[m[1]]=m[2]??m[3];
  }); return out;
}
function parseStops(xml) {
  const map={}; const re=/<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/gi; let m;
  while((m=re.exec(xml))) {
    const a=attrs(m[2]), stops=[]; let sm;
    const sr=/<stop\b([^>]*)\/?>/gi;
    while((sm=sr.exec(m[3]))) { const x=attrs(sm[1]); const style=x.style||'';
      const color=x['stop-color'] || ((style.match(/stop-color:\s*([^;]+)/)||[])[1]) || '#000000';
      const off=x.offset||'0'; stops.push({offset:parseFloat(off)/ (String(off).includes('%')?100:1),color,opacity:Number(x['stop-opacity']||1)});
    }
    map[a.id]={type:m[1].toLowerCase()==='radialgradient'?'radial':'linear',stops,
      x1:num(a.x1,0),y1:num(a.y1,0),x2:num(a.x2,1),y2:num(a.y2,0),units:a.gradientUnits||'objectBoundingBox'};
  }
  return map;
}
function num(v,d){ if(v==null)return d; const x=parseFloat(v); return Number.isFinite(x)?x:d; }
export function svgToDocument(svg, engineName, widthHint, heightHint, statsHint={}) {
  const xml=String(svg||''), root=(xml.match(/<svg\b([^>]*)>/i)||[])[1]||'', ra=attrs(root);
  const vb=(ra.viewBox||'').trim().split(/[ ,]+/).map(Number);
  const width=num(ra.width, vb.length===4?vb[2]:widthHint||1), height=num(ra.height,vb.length===4?vb[3]:heightHint||1);
  const gradients=parseStops(xml), objects=[]; const re=/<path\b([^>]*)\/?\s*>/gi; let m,z=0;
  while((m=re.exec(xml))) {
    const a=attrs(m[1]); if(!a.d) continue;
    const paths=parsePath(a.d); if(!paths.length) continue;
    let fill={type:'solid',color:a.fill&&a.fill[0]==='#'?a.fill:'#000000',opacity:num(a['fill-opacity'],1)};
    const gm=(a.fill||'').match(/^url\(#([^)]+)\)$/);
    if(gm && gradients[gm[1]]) {
      const g=gradients[gm[1]], b={minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity};
      for(const sp of paths) for(const p of [sp.start,...sp.segs.map(s=>s.p)]) {b.minX=Math.min(b.minX,p[0]);b.minY=Math.min(b.minY,p[1]);b.maxX=Math.max(b.maxX,p[0]);b.maxY=Math.max(b.maxY,p[1]);}
      const w=Math.max(1,b.maxX-b.minX),h=Math.max(1,b.maxY-b.minY);
      const cv=(v,min,span)=>g.units==='userSpaceOnUse'? (v-min)/span : v;
      fill={type:g.type,stops:g.stops,x1:cv(g.x1,b.minX,w),y1:cv(g.y1,b.minY,h),x2:cv(g.x2,b.minX,w),y2:cv(g.y2,b.minY,h)};
    }
    const opacity=num(a.opacity,1);
    objects.push({id:a.id||`obj_${++z}`,name:a['data-name']||`${engineName} ${z||objects.length+1}`,z:objects.length,visible:true,opacity,fill,paths,meta:{engine:engineName}});
  }
  if(!objects.length) throw new Error(engineName+' tidak menghasilkan path SVG yang dapat diedit.');
  const background=(xml.match(/<rect\b[^>]*fill=["'](#[0-9a-f]{3,8})["']/i)||[])[1]||null;
  let nodes=0; objects.forEach(o=>o.paths.forEach(p=>nodes+=1+p.segs.length));
  return {format:'studio-trace-vector',version:1,width,height,background,objects,groups:[],
    stats:{...statsHint,engine:engineName,engineName,objects:objects.length,nodes}};
}
