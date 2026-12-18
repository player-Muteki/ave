import {expect,it} from "vitest";
import {placement,applyPlacement} from "../src/cut/placement.js";

const original={kind:"video",from:0,to:10,length:10};
const media={kind:"video",from:0,to:3,length:3};
const doc={parts:[[0,10,original]],duration:10,fps:30,layers:[],locks:[],markers:[4],captions:[],transitions:[]};
const apply=(mode:string,t:number,opts?:object)=>applyPlacement(doc,media,placement(doc,media,mode,t,opts));

it("appends at the end regardless of playhead",()=>{
  expect(apply("拼接",2).parts).toEqual([...doc.parts,[10,13,media]]);
});
it("snaps within the magnetic window and ripples later content",()=>{
  const patch=apply("插入",4.08,{snapWindow:.1});
  expect(patch.parts.map(([a,b]:number[])=>[a,b])).toEqual([[0,4],[4,7],[7,13]]);
  expect(patch.parts[2][2].from).toBe(4);
  expect(patch.markers).toEqual([7]);
  expect(placement(doc,media,"插入",4.08).t).toBe(4.08);
});
it("snaps to joins without creating slivers",()=>{
  const split={...doc,parts:[[0,6,original],[6,10,original]]};
  expect(placement(split,media,"插入",5.94,{snapWindow:.1}).t).toBe(6);
});
it("trims or holds replacements without shifting the ending",()=>{
  const short=apply("替换",2,{selection:[2,8]});
  expect(short.parts.map(([a,b]:number[])=>[a,b])).toEqual([[0,2],[2,5],[5,8],[8,10]]);
  expect(short.parts[2][2].freeze).toBe(true);
  expect(apply("替换",2,{selection:[2,3]}).parts[1][2].to).toBe(1);
});
it("keeps overlays within duration and protects locked ranges",()=>{
  expect(apply("叠加",9).layers[0].slice(0,2)).toEqual([9,10]);
  expect(placement({...doc,locks:[[4,5]]},media,"替换",1).reason).toBeTruthy();
});
