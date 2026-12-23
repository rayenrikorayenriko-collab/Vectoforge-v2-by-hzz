import './geminiengine-core.mjs';
import { svgToDocument } from '../../shared/svg-adapter.js';
const core = globalThis.GeminiEngine || globalThis.RayenrikoEngine;
if (!core || typeof core.traceImageData !== 'function') throw new Error('Gemini Engine core gagal dimuat');
export default {
 id:'GeminiEngine', name:'Gemini Engine', version:'1.0.0',
 description:'Micro-detail vector tracing with sharp-corner handling and multi-stop gradients.',
 capabilities:['multi-color','linear-gradient','micro-detail','thin-strokes','corner-preservation','background-detection'],
 defaults:{cornerAngleThresholdDeg:128,curveFitTolerance:1.15,minComponentAreaPx:4,thinLineMaxWidthPx:8,backgroundDominanceRatio:0.34,backgroundColorTol:14,gradientVarianceThreshold:420,maxGradientStops:6,holeMinAreaPx:6,targetSoftParts:40,hardMaxParts:220,strokeModeThreshold:0.58,enableQualityLoop:true,svgPrecision:2},
 trace(imageData, options={}, onProgress=()=>{}) {
   onProgress(0.05,'Gemini Engine: analyzing');
   const result=core.traceImageData(imageData,options);
   onProgress(0.9,'Gemini Engine: converting vectors');
   const doc=svgToDocument(result.svg,'Gemini Engine',imageData.width,imageData.height,result.stats||{});
   onProgress(1,'done'); return doc;
 }
};
