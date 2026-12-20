import './rayenriko-engine.js';

const core = globalThis.RayenrikoTrace;
if (!core || typeof core.traceSync !== 'function') throw new Error('RAYENRIKO core failed to initialize');

function parsePath(d) {
  const tokens = d.match(/[MLCZ]|[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?/ig) || [];
  let i=0, cmd='', start=null, current=null, segs=[], paths=[];
  const num=()=>Number(tokens[i++]);
  const finish=(closed=false)=>{ if(start && segs.length) paths.push({start,closed,segs}); start=null; segs=[]; };
  while(i<tokens.length) {
    if(/[MLCZ]/i.test(tokens[i])) cmd=tokens[i++].toUpperCase();
    if(cmd==='M') {
      const x=num(),y=num(); finish(false); start=[x,y]; current=[x,y]; cmd='L';
    } else if(cmd==='L') {
      const p=[num(),num()]; if(!start){start=current||p.slice();} segs.push({t:'L',p}); current=p;
    } else if(cmd==='C') {
      const c1=[num(),num()],c2=[num(),num()],p=[num(),num()];
      if(!start) start=current||p.slice(); segs.push({t:'C',c1,c2,p}); current=p;
    } else if(cmd==='Z') { finish(true); current=null; cmd=''; }
    else { break; }
  }
  finish(false);
  return paths;
}
function parseAttrs(s) {
  const a={}; s.replace(/([\w:-]+)="([^"]*)"/g,(_,k,v)=>(a[k]=v)); return a;
}
function svgToDocument(svg, width, height, stats) {
  const objects=[];
  const re=/<path\b([^>]*)\/>/g; let m, z=0;
  while((m=re.exec(svg))) {
    const a=parseAttrs(m[1]); if(!a.d) continue;
    const paths=parsePath(a.d); if(!paths.length) continue;
    const gmref=(a.fill||'').match(/^url\\(#([^)]*)\\)$/);
    let fill=gmref && gradients.has(gmref[1]) ? gradients.get(gmref[1]) :
      {type:'solid',color:a.fill && a.fill[0]==='#' ? a.fill : '#000000',opacity:Number(a['fill-opacity']||1)};
    const op=Number(a.opacity||1);
    objects.push({id:`ray_${++z}`,name:`RAYENRIKO ${z}`,z:z-1,visible:true,opacity:op,fill,paths,meta:{engine:'RAYENRIKO Trace'}});
  }
  return {format:'studio-trace-vector',version:1,width,height,background:null,objects,groups:[],
    stats:{...stats,nodes:stats.nodes||0,engineName:'RAYENRIKO Trace'}};
}
export default {
 id:'RAYENRIKO', name:'RAYENRIKO Trace', version:'1.0.0',
 description:'Precision tracing with gradient analysis, micro-detail preservation and subpixel vector contours.',
 capabilities:['color','gradient-analysis','micro-detail','subpixel','corner-preservation'],
 defaults:{colorCount:48,detail:0.9,minRegionArea:1,detectGradients:true},
 trace(imageData, options={}, onProgress=()=>{}) {
   onProgress(0.05,'RAYENRIKO: analyzing image');
   const result=core.traceSync(imageData,options);
   onProgress(0.9,'RAYENRIKO: converting vector paths');
   const doc=svgToDocument(result.svg,imageData.width,imageData.height,result.stats);
   if(!doc.objects.length) throw new Error('RAYENRIKO produced no compatible vector paths');
   onProgress(1,'done');
   return doc;
 }
};
