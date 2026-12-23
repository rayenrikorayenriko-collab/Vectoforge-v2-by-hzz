import './claudetrace-core.mjs';
import { svgToDocument } from '../../shared/svg-adapter.js';
const core = globalThis.RulsEngine;
if (!core || typeof core.trace !== 'function') throw new Error('Claude Trace core gagal dimuat');
export default {
 id:'ClaudeTrace', name:'Claude Trace', version:'1.0.0',
 description:'Precision SVG tracing with adaptive Bézier curves and image similarity checking.',
 capabilities:['multi-color','gradients','sharp-corners','quality-check','micro-detail'],
 defaults:{cornerAngle:34,tolerance:0.6,lineTolerance:0.45,detail:0.35,colorStep:7,bgTolerance:4,minArea:1.5,maxStops:16},
 async trace(imageData, options={}, onProgress=()=>{}) {
   onProgress(0.04,'Claude Trace: analyzing');
   const result=core.trace(imageData,options);
   onProgress(0.88,'Claude Trace: converting vectors');
   const doc=svgToDocument(result.svg,'Claude Trace',imageData.width,imageData.height,{similarity:result.error!=null?Math.max(0,1-result.error/255):undefined});
   onProgress(1,'done'); return doc;
 }
};
