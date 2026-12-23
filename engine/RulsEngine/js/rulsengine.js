import './rulsengine-core.mjs';
import { svgToDocument } from '../../shared/svg-adapter.js';
const core = globalThis.RulsEngine;
if (!core || typeof core.trace !== 'function') throw new Error('Ruls Engine core gagal dimuat');
export default {
 id:'RulsEngine', name:'Ruls Engine', version:core.VERSION||'1.0.0',
 description:'Ultra-precise vector tracing with detail preservation, gradients and geometry checks.',
 capabilities:['multi-color','gradients','micro-detail','sharp-corners','quality-check','transparency'],
 defaults:{detail:'high',minRegionArea:1.5,simplifyTolerance:0.6,curveError:0.7,cornerAngle:34,gradients:true,gradientStops:6,bgTolerance:18,holeMinArea:1,alphaThreshold:16},
 trace(imageData, options={}, onProgress=()=>{}) {
   onProgress(0.05,'Ruls Engine: tracing');
   const result=core.trace(imageData,options);
   onProgress(0.9,'Ruls Engine: converting vectors');
   const doc=svgToDocument(result.svg,'Ruls Engine',imageData.width,imageData.height,result.stats||{});
   onProgress(1,'done'); return doc;
 }
};
