/*
 * Free.ai Unlimited-SVG adapter for Studio Trace.
 * API key stays in the Cloudflare Worker secret, never in this browser module.
 */
function parseSvgToDocument(svgText, fallbackW, fallbackH) {
  const xml = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (xml.querySelector('parsererror')) throw new Error('Free.ai returned invalid SVG.');
  const root = xml.documentElement;
  if (root.localName.toLowerCase() !== 'svg') throw new Error('Response is not an SVG document.');
  const vb = (root.getAttribute('viewBox') || `0 0 ${fallbackW} ${fallbackH}`).trim().split(/[ ,]+/).map(Number);
  const W = vb.length === 4 && vb[2] > 0 ? vb[2] : fallbackW;
  const H = vb.length === 4 && vb[3] > 0 ? vb[3] : fallbackH;
  const ns = 'http://www.w3.org/2000/svg';
  const elements = [...root.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon')];
  if (!elements.length) throw new Error('SVG has no editable vector shapes.');
  const objects = [];
  let z = 0;
  const temp = document.createElementNS(ns, 'svg');
  temp.setAttribute('width', W); temp.setAttribute('height', H);
  temp.style.cssText = 'position:fixed;left:-100000px;top:-100000px;visibility:hidden';
  document.body.appendChild(temp);
  try {
    for (const original of elements) {
      const el = original.cloneNode(true);
      // Ignore defs/clip paths; preserve supported primitive geometry by browser path conversion.
      const tag = el.localName.toLowerCase();
      let d = '';
      if (tag === 'path') d = el.getAttribute('d') || '';
      else if (tag === 'rect') {
        const x=+(el.getAttribute('x')||0), y=+(el.getAttribute('y')||0);
        const w=+(el.getAttribute('width')||0), h=+(el.getAttribute('height')||0);
        const rx=Math.min(+(el.getAttribute('rx')||0),w/2), ry=Math.min(+(el.getAttribute('ry')||rx),h/2);
        d = rx||ry ? `M${x+rx},${y} H${x+w-rx} Q${x+w},${y} ${x+w},${y+ry} V${y+h-ry} Q${x+w},${y+h} ${x+w-rx},${y+h} H${x+rx} Q${x},${y+h} ${x},${y+h-ry} V${y+ry} Q${x},${y} ${x+rx},${y} Z` : `M${x},${y} H${x+w} V${y+h} H${x} Z`;
      } else if (tag === 'circle' || tag === 'ellipse') {
        const cx=+(el.getAttribute('cx')||0), cy=+(el.getAttribute('cy')||0);
        const rx=tag==='circle'?+(el.getAttribute('r')||0):+(el.getAttribute('rx')||0);
        const ry=tag==='circle'?rx:+(el.getAttribute('ry')||0);
        d=`M${cx-rx},${cy} A${rx},${ry} 0 1 0 ${cx+rx},${cy} A${rx},${ry} 0 1 0 ${cx-rx},${cy} Z`;
      } else if (tag === 'line') {
        d=`M${el.getAttribute('x1')||0},${el.getAttribute('y1')||0} L${el.getAttribute('x2')||0},${el.getAttribute('y2')||0}`;
      } else {
        const pts=(el.getAttribute('points')||'').trim();
        d=`${tag==='polygon'?'M':''}${pts.replace(/[\s,]+/g,' ')}${tag==='polygon'?' Z':''}`;
        const nums=pts.trim().split(/[\s,]+/).map(Number);
        if(nums.length<4 || nums.some(n=>!Number.isFinite(n))) continue;
        d=(tag==='polygon'?'M':'M')+nums.reduce((s,n,i)=>s+(i%2===0?(i?' L':'')+n:','+n),'')+(tag==='polygon'?' Z':'');
      }
      if (!d) continue;
      const p=document.createElementNS(ns,'path'); p.setAttribute('d',d);
      const transform=el.getAttribute('transform'); if(transform) p.setAttribute('transform',transform);
      temp.appendChild(p);
      let points=[];
      try {
        const total=p.getTotalLength();
        if (!Number.isFinite(total) || total<=0) continue;
        const count=Math.max(2,Math.min(1500,Math.ceil(total/2)));
        for(let i=0;i<=count;i++){const q=p.getPointAtLength(total*i/count);points.push([q.x+(vb.length===4?vb[0]:0),q.y+(vb.length===4?vb[1]:0)]);}
      } catch (_) { continue; } finally { p.remove(); }
      if(points.length<2) continue;
      const fill=el.getAttribute('fill') || '#000000';
      const color=/^#[0-9a-f]{3,8}$/i.test(fill)?fill:'#000000';
      const xs=points.map(q=>q[0]),ys=points.map(q=>q[1]);
      const x=Math.min(...xs),y=Math.min(...ys),maxX=Math.max(...xs),maxY=Math.max(...ys);
      const closed=/z\s*$/i.test(d.trim());
      const start=points[0],segs=points.slice(1).map(q=>({t:'L',p:q}));
      objects.push({id:`freeai-${++z}`,name:`SVG Object ${z}`,z,visible:true,
        fill:{type:'solid',color,opacity:Number(el.getAttribute('fill-opacity')||1)},
        opacity:Number(el.getAttribute('opacity')||1),
        paths:[{start,closed,segs}],bbox:{x,y,w:maxX-x,h:maxY-y},
        meta:{engine:'FreeAIUnlimitedSVG',category:'shape'}});
    }
  } finally { temp.remove(); }
  if(!objects.length) throw new Error('Could not convert SVG shapes into Studio Trace objects.');
  return {format:'studio-trace-vector',version:1,width:W,height:H,background:null,objects,
    stats:{engine:'FreeAIUnlimitedSVG',objects:objects.length,nodes:objects.reduce((n,o)=>n+o.paths.reduce((m,p)=>m+p.segs.length+1,0),0),ms:0}};
}

export default {
  id:'FreeAIUnlimitedSVG',
  name:'Free.ai — Baidu Unlimited-SVG',
  version:'1.0.0',
  description:'Image-to-SVG using Free.ai hosted Baidu Unlimited-SVG. API key is stored in the proxy.',
  capabilities:['AI vectorization','SVG','multi-colour','smooth paths'],
  mainThreadOnly:true,
  defaults:{proxyUrl:'https://baidu-svg-proxy.rayenrikorayenriko.workers.dev/',mode:'detail'},
  async trace(imageData, options={}, onProgress=()=>{}) {
    const proxyUrl=String(options.proxyUrl||'').trim();
    if(!proxyUrl) throw new Error('Set proxyUrl to your deployed Cloudflare Worker URL in Engine options.');
    onProgress(0.08,'Preparing image');
    const canvas=document.createElement('canvas');
    canvas.width=imageData.width;canvas.height=imageData.height;
    const ctx=canvas.getContext('2d');
    const pixels=imageData.data instanceof Uint8ClampedArray?imageData.data:new Uint8ClampedArray(imageData.data);
    ctx.putImageData(new ImageData(pixels,imageData.width,imageData.height),0,0);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    if(!blob) throw new Error('Could not prepare PNG image.');
    if(blob.size>12*1024*1024) throw new Error('Image exceeds 12 MB. Reduce its dimensions or file size.');
    const form=new FormData();
    form.append('image',blob,'studiotrace.png');
    form.append('mode',options.mode==='photo'?'photo':'detail');
    onProgress(0.2,'Sending image to Free.ai');
    const response=await fetch(proxyUrl,{method:'POST',body:form});
    const data=await response.json().catch(()=>({}));
    if(!response.ok) throw new Error(data.error||`Free.ai proxy error (${response.status}).`);
    let svg=data.svg;
    if(!svg && data.svg_url){
      const r=await fetch(data.svg_url);
      if(!r.ok) throw new Error('Could not download SVG returned by Free.ai.');
      svg=await r.text();
    }
    if(typeof svg!=='string'||!/<svg[\s>]/i.test(svg)) throw new Error('Proxy response did not contain SVG.');
    onProgress(0.9,'Converting SVG to editable objects');
    const doc=parseSvgToDocument(svg,imageData.width,imageData.height);
    onProgress(1,'Free.ai vectorization complete');
    return doc;
  }
};
