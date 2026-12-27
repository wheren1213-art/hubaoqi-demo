/* 户外地表 · WebGL 2 正交高度场，使用逻辑地图的格坐标。只画底色，迷雾仍由 UI 合成。
 * 输入边界为 tileBase/isForest、营地矩形和相机。不会读取敌我位置或改变任何推演状态。 */
(()=>{
'use strict';
if(typeof document==='undefined'||!document.documentElement||typeof WebGL2RenderingContext==='undefined')return;
const root=globalThis.HBQ_TERRAIN_ROOT||'vendor/terrain/';
const asset=name=>root+name+'?v='+encodeURIComponent(globalThis.BUILD||'');
const Q=new URLSearchParams(location.search);
if(Q.get('art')==='classic'||Q.get('terrain')==='0')return;
const header=`#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform vec2 start,span,grid;
uniform highp sampler2D field,noiseMap;
uniform highp sampler2DArray soil,grain;
uniform float clock,tilt,pixels;
const vec3 sun=vec3(-.513,-.436,.740);
float N(vec2 p){return textureLod(noiseMap,p/256.,0.).x;}
float fb(vec2 p){return .55*N(p)+.265*N(p*2.47)+.125*N(p*5.61)+.060*N(p*13.02);}
vec4 cell(vec2 p){return textureLod(field,p/grid,0.);}
float highland(vec4 v){return max(0.,(v.g-.502)*2.008);}
float elevation(vec2 p){
 vec4 v=cell(p);
 float upland=highland(v),river=v.r;
 // 桥和可走的地面同高。只在林地、丘陵及河床细分高度。
 float rock=fb(p*.43);
 return (1.-smoothstep(.1,.75,river))*(.085*(rock-.5)+upland*(.65+.96*rock))-.067*smoothstep(.18,.7,river);
}
vec4 projectPoint(vec3 p){
 vec2 pos=(p.xy-vec2(0.,tilt*p.z)-start)/span;
 return vec4(pos*vec2(2.,-2.)+vec2(-1.,1.),.51-p.z*.105-p.y/grid.y*.45,1.);
}
`;
const groundVS=header+`
layout(location=0) in vec2 ij;
out vec3 point;
uniform vec2 corner,patchSize;
void main(){
 vec2 p=corner+ij*patchSize;
 point=vec3(p,elevation(p));
 gl_Position=projectPoint(point);
}
`;
const groundFS=header+`
in vec3 point;
out vec4 color;
vec3 mat(vec2 uv,float i){return texture(soil,vec3(uv,i)).rgb;}
vec3 bump(vec2 uv,float i){return texture(grain,vec3(uv,i)).xyz*2.-1.;}
vec3 water(vec2 p,float depth,float shore,float path){
 vec2 uv=p*vec2(.94,2.15);
 float t=clock;
 vec2 slow=vec2(t*.71,t*.14);
 vec2 swirl=vec2(fb(p*.72+slow*.42),fb(p*.63-slow*.55))-.5;
 uv+=swirl*.69;
 float a=N(uv-slow);
 float b=N(uv*vec2(2.77,3.1)+slow*vec2(-1.1,.6)+a);
 float l=sin(uv.y*6.+uv.x*.81+a*5.7+b*.67-t*.58);
 float z=N(uv*vec2(5.4,6.3)+vec2(-t*3.9,t*.83)+swirl*5.);
 float ripples=a*.50+b*.3+z*.20+l*.054;
 vec2 normal=(vec2(dFdx(ripples),dFdy(ripples))*min(120.,pixels)*vec2(.041,.067));
 vec3 n=normalize(vec3(normal,1.));
 vec3 bed=mat(p/2.9+normal*.08,2.);
 vec3 deep=vec3(.073,.202,.220),shallow=vec3(.369,.546,.464);
 vec3 w=mix(deep,shallow,clamp(1.-depth*.85+(fb(p*.39)-.5)*.78,0.,1.));
 w=mix(w,bed*vec3(.68,1.03,.91),.38*(1.-depth));
 vec3 view=normalize(vec3(.12,.67,1.));
 float shine=pow(max(0.,dot(n,normalize(sun+view))),72.) * smoothstep(.36,.81,a+.28*swirl.x);
 float fres=pow(1.-max(.0,dot(view,n)),3.);
 w+=vec3(.21,.25,.24)*(ripples-.40)+vec3(.57,.65,.69)*(fres+.062)+vec3(1.,.96,.78)*shine*.485;
 float lace=smoothstep(.41,.71,z*.60+a*.4);
 float froth=N(uv*vec2(12.,16.)+vec2(-t*4.,0.)+swirl*2.);
 float foam=pow(max(1.-shore,0.),1.63)*(.11+1.12*lace)*(.42+froth)
  +.32*smoothstep(.72,.97,b)*smoothstep(.36,.86,l)*smoothstep(.32,.65,froth);
 float glitter=smoothstep(.69,.92,z*.52+froth*.48)*smoothstep(.42,.87,l);
 w+=.31*glitter*vec3(.96,1.,.85);
 w=mix(w,vec3(.79,.88,.8),clamp(foam,0.,.90));
 return w*(1.-.46*path);
}
void main(){
 vec2 p=point.xy;
 vec2 drift=vec2(N(p*1.47),N(p*1.7+4.75))-.5;
 vec4 state=cell(p+drift*.22+vec2(fb(p*.73),fb(p*.81+5.3))*.48-.24);
 float wet=state.r, forest=state.a;
 float hill=highland(state);
 float marsh=max(0.,(.502-state.g)*1.99);
 float swirl=fb(p*.31+drift*.20);
 float veins=fb(p*1.16+25.);
 float nearShore=smoothstep(.09,.72,wet+(veins-.5)*.2);
 float bank=smoothstep(.002,.21,wet+max(0.,wet*.67)*(veins-.50));
 float road=smoothstep(.12,.75,state.b+(veins-.48)*.28);
 float variation=fb(p*.124+7.13);
 vec2 soilUV=mat2(.88,.47,-.47,.88)*p/9.8+swirl*.068;
 vec2 stoneUV=p/4.31+veins*.042;
 float cover=smoothstep(.25,.69,swirl*.56+veins*.33+variation*.26-.044);
 float dry=smoothstep(.495,.733,veins*.43+swirl*.31+variation*.34);
 vec3 pad=mat(soilUV,0.);
 float gray=dot(pad,vec3(.29,.56,.15));
 vec3 turf=mix(vec3(.338,.402,.245),vec3(.576,.569,.341),clamp(variation*1.7-.27,0.,1.))*(.45+gray*1.50);
 vec3 blade=mat(p/3.83,4.);
 turf*=mix(vec3(.8,.78,.70)+blade*.68,vec3(.79,.82,.73)+pad*.60,.48);
 turf=mix(turf,turf*vec3(.58,.77,.73),.68*cover);
 vec3 sand=mat(p/5.3,1.)*vec3(1.21,1.25,1.22);
 vec3 rock=mat(stoneUV,2.)*vec3(1.14,1.23,1.27);
 vec3 base=mix(turf,sand,clamp(dry*.83+road*.96,0.,1.));
 float stony=clamp(bank+.87*hill*smoothstep(.25,.78,veins)+.37*smoothstep(.60,.72,swirl),0.,1.);
 base=mix(base,rock,stony);
 base=mix(base,base*vec3(.60,.74,.69),forest*.8);
 base=mix(base,vec3(.23,.31,.207)*(.84+veins*.34),marsh*.78);
 base*=1.-.24*bank*nearShore;
 vec3 n1=mix(bump(p/3.83,4.),bump(p/5.3,1.),max(dry,road));
 vec3 n2=mix(n1,bump(stoneUV,2.),stony);
 vec3 face=normalize(cross(dFdy(point),dFdx(point)));
 face.z=abs(face.z);
 vec3 norm=normalize(face+vec3(n2.x,-n2.y,.0)*(.56+stony*.38));
 float diffuse=max(0.,dot(norm,sun));
 float light=.635+.515*diffuse;
 vec3 sky=mix(vec3(.76,.851,.963),vec3(1.09,1.044,.938),smoothstep(.265,.595,variation));
 base*=light*sky*(.85+.241*veins)*vec3(.976,.976,1.088);
 vec3 rgb=base;
 if(wet>.075) {
  float shore=smoothstep(.37,.87,wet+(veins-.5)*.31);
  float edge=smoothstep(.32,.50,wet+(veins-.5)*.31);
  float depth=clamp(shore*.84+.53*(swirl-.5),0.,1.);
  rgb=mix(base,water(p,depth,shore,state.b),edge);
 }
 color=vec4(rgb,1.);
}
`;
const objectVS=header+`
layout(location=0) in vec3 xyz;
layout(location=1) in vec3 north;
layout(location=2) in vec3 tone;
layout(location=3) in vec3 mapping;
out vec3 normal,col,point;
out vec2 uv;flat out int material;
void main(){
 vec3 p=xyz;
 int k=int(mapping.z+.5);
 if(k!=1&&k!=7&&k!=8&&k!=9)p.z+=elevation(p.xy);
 if(k==4||k==3)p.x+=.015*xyz.z*sin(clock*1.81+p.y*2.11+p.x*.92);
 gl_Position=projectPoint(p);
 uv=mapping.xy;
 material=k;
 col=tone;
 point=p;
 normal=north;
}
`;
const objectFS=header+`
in vec3 normal,col,point;
in vec2 uv; flat in int material;
out vec4 color;
void main(){
 vec3 n=normalize(normal);vec3 base=col;
 int k=material;
 if(k==5){
  float d=length(uv);float alpha=1.-smoothstep(.15,1.,d);
  color=vec4(.061,.087,.085,alpha*col.r);
  return;
 }
 // 木纹顺横梁拉开。边缘积垢，中段有两条较淡的磨损带，西侧栏柱投影留在桥面上。
 if(k==9){
  float key=floor(dot(point.xy,vec2(.067,5.)))*37.13;
  vec2 p=vec2(uv.x*.78,uv.y*.094)+vec2(N(vec2(key,1.)),N(vec2(key,2.)));
  float twist=N(p*vec2(5.,45.));
  float age=fb(point.xy*2.6);
  p.y+=.008*twist;
  float grainAmt=dot(texture(soil,vec3(p,3.)).rgb,vec3(.63,.28,.09));
  float cuts=N(p*vec2(22.,250.));
  float edge=min(uv.x,1.-uv.x);
  float rim=.60+.4*smoothstep(.04,.20,edge);
  float wear=(1.-smoothstep(.028,.113,abs(edge-.31+age*.037)));
  float pole=abs(fract(point.y-.085)-.5);
  float stripe=smoothstep(.009,.054,abs(uv.x-.131+.017*sin(point.y*6.28)));
  float shadow=min(stripe,smoothstep(.036,.088,length(vec2(uv.x*1.84-.173,.50-pole))));
  base*=(.18+grainAmt*2.74+cuts*.22+twist*.16+age*.28)*rim*(.52+.48*shadow);
  base*=.83+.17*smoothstep(0.,.15,1.-uv.y);
  base=mix(base,base*vec3(1.12,1.20,1.27),wear*age);
  base+=.052*(1.-smoothstep(.0,.125,uv.y));
  n=normalize(n+vec3(texture(grain,vec3(p,3.)).rg-.5,0.)*1.38);
 } else if(k==1||k==7){
  vec2 q=uv;
  if(k==7)q=vec2(length(uv-.5)*5.,.55+uv.y*.027);
  vec3 albedo=texture(soil,vec3(q,3.)).xyz;
  float grainAmt=dot(albedo,vec3(.70,.24,.06));
  float rings=sin(q.x*107.+8.*N(q*10.5))*N(q*19.);
  float dirt=fb(point.xy*5.22);
  base*=.39+grainAmt*2.58+rings*.08+dirt*.18;
  n=normalize(n+vec3(1.,1.,0.)*rings*.13);
 } else if(k==2||k==8){
  vec2 p=point.xy/1.4+vec2(0.,point.z*.8);
  vec3 rock=texture(soil,vec3(p,2.)).rgb;
  base*=.34+rock*1.64;
  n=normalize(n+vec3(texture(grain,vec3(p,2.)).rg-.5,0.)*.9);
 } else if(k==3){
  // 叶丛由枝干上数层体积冠片构成。局部法线受斑驳透光影响，边缘留空。
  vec2 q=uv*2.-1.;float r=dot(q,q);
  float leaves=N(point.xy*37.+point.z*6.5);
  float group=N(point.xy*12.53+point.z*16.);
  if(r>.54+.70*leaves+.41*(group-.45)||leaves+.6*group<.38)discard;
  n=normalize(vec3(q.x,q.y,sqrt(max(.01,1.-r)))+(leaves-.5)*vec3(-.96,.48,.53));
  base*=.57+leaves*.66+group*.34;
 } else if(k==4){
  base*=mix(.53,1.31,uv.y);
 } else if(k==6){
  base*=.81+.32*N(uv*41.);
 }
 float ndl=max(dot(n,sun),0.);
 vec3 light=mix(vec3(.44,.52,.58),vec3(1.235,1.157,.99),ndl);
 if(k==4)light=mix(light,vec3(1.04,1.,.90),.50);
 if(k==3)light+=.055;
 color=vec4(base*light,1.);
}
`;
function program(gl,vertex,fragment){
 const link=gl.createProgram();
 for(const [stage,src] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
   const sh=gl.createShader(stage);gl.shaderSource(sh,src);gl.compileShader(sh);
   if(!gl.getShaderParameter(sh,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(sh));
   gl.attachShader(link,sh);gl.deleteShader(sh);
 }
 gl.linkProgram(link);
 if(!gl.getProgramParameter(link,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(link));
 const loc={};
 for(const k of ['start','span','grid','clock','tilt','pixels','field','noiseMap','soil','grain','patchSize','corner'])loc[k]=gl.getUniformLocation(link,k);
 gl.useProgram(link);
 ['field','noiseMap','soil','grain'].forEach((k,i)=>gl.uniform1i(loc[k],i));
 return {link,loc};
}
function texture(gl,unit,w,h,data,repeat=false,layers=0){
 const target=layers?gl.TEXTURE_2D_ARRAY:gl.TEXTURE_2D;
 const tex=gl.createTexture();
 gl.activeTexture(gl.TEXTURE0+unit);gl.bindTexture(target,tex);
 if(layers){
  gl.texImage3D(target,0,gl.RGBA8,w,h,layers,0,gl.RGBA,gl.UNSIGNED_BYTE,data);
  gl.generateMipmap(target);
 }else gl.texImage2D(target,0,gl.RGBA8,w,h,0,gl.RGBA,gl.UNSIGNED_BYTE,data);
 gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,layers?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR);
 gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
 for(const k of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T])gl.texParameteri(target,k,repeat?gl.REPEAT:gl.CLAMP_TO_EDGE);
}
function mapData(s){
 const w=s.COLS,h=s.ROWS,data=new Uint8Array(w*h*4);
 for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  const k=s.tileBase(x,y),i=(y*w+x)*4;
  data[i]=k==='river'||k==='bridge'?255:0;
  data[i+1]=k==='hill'?255:k==='marsh'?0:128;
  data[i+2]=k==='road'||k==='bridge'?255:0;
  data[i+3]=s.isForest(x,y)?255:0;
 }
 return data;
}
function vbo(gl,data,world=false){
 const vao=gl.createVertexArray(),buffer=gl.createBuffer();gl.bindVertexArray(vao);
 gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STATIC_DRAW);
 for(let i=0;i<(world?4:1);i++){
  gl.enableVertexAttribArray(i);
  gl.vertexAttribPointer(i,world?3:2,gl.FLOAT,false,world?48:8,i*12);
 }
 gl.bindVertexArray(null);
 return {vao,buffer,count:data.length/(world?12:2)};
}
function gridShape(gl){
 const nx=152,ny=100,pts=[];
 for(let y=0;y<ny;y++)for(let x=0;x<nx;x++){
  const a=x/nx,b=y/ny,c=(x+1)/nx,d=(y+1)/ny;
  pts.push(a,b,c,b,c,d,a,b,c,d,a,d);
 }
 return vbo(gl,new Float32Array(pts));
}
async function load(url){
 const img=new Image();img.src=url;
 await img.decode();return img;
}
function create(s,options={}){
 const canvas=document.createElement('canvas');
 const opts={alpha:false,antialias:options.hq||!options.mobile,depth:true,stencil:false,preserveDrawingBuffer:true,powerPreference:'high-performance'};
 const stats={ready:false,fail:'',frames:0,batches:0,triangles:0,ms:0,uploaded:0,renderer:''};
 let scene,ground,gl,pile,shape,previous='',region=0,clockKey=-1;
 const cache=new Map(),N=6;
 const abort=e=>{
   stats.fail=String(e.message||e).slice(0,500);
   stats.ready=false;
   console.warn('[terrain] 保留二维地图',stats.fail);
 };
 function init(soil,grain){
  gl=canvas.getContext('webgl2',opts);
  if(!gl){stats.fail='WebGL2 unavailable';return}
  const adapter=gl.getExtension('WEBGL_debug_renderer_info');
  stats.renderer=adapter?gl.getParameter(adapter.UNMASKED_RENDERER_WEBGL):gl.getParameter(gl.RENDERER);
  stats.software=/swiftshader|llvmpipe|software|basic render/i.test(stats.renderer);
  ground=program(gl,groundVS,groundFS);scene=program(gl,objectVS,objectFS);
  shape=gridShape(gl);pile=globalThis.HBQ_MESH(s);
  texture(gl,0,s.COLS,s.ROWS,mapData(s));
  let n=38901;
  const bits=new Uint8Array(256*256*4);
  for(let i=0;i<bits.length;i++){n=(Math.imul(n,1664525)+1013904223)>>>0;bits[i]=n>>>24}
  texture(gl,1,256,256,bits,true);
  [soil,grain].forEach((im,k)=>{
    const temp=document.createElement('canvas');
    temp.width=im.naturalWidth;temp.height=im.naturalHeight;
    const dx=temp.getContext('2d',{willReadFrequently:true});
    dx.drawImage(im,0,0);
    const data=dx.getImageData(0,0,temp.width,temp.height);
    texture(gl,2+k,temp.width,temp.height/5,new Uint8Array(data.data.buffer),true,5);
    temp.width=temp.height=1;
  });
  gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);
  gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
  const error=gl.getError();if(error)throw Error('texture initialization '+error);
  stats.ready=true;
  if(options.ready)options.ready();
 }
 const promise=Promise.all([load(asset('soil.webp')),load(asset('grain.webp'))]).then(([a,b])=>init(a,b)).catch(abort);
 canvas.addEventListener('webglcontextlost',e=>{e.preventDefault();stats.ready=false;stats.fail='WebGL context lost'});
 canvas.addEventListener('webglcontextrestored',()=>{
   cache.clear();previous='';stats.fail='';
   Promise.all([load(asset('soil.webp')),load(asset('grain.webp'))]).then(([a,b])=>init(a,b)).catch(abort);
 });
 function visible(x,y,w,h){
  const list=[];region++;
  for(let b=Math.floor((y-1)/N);b<Math.ceil((y+h+2.6)/N);b++)for(let a=Math.floor((x-1)/N);a<Math.ceil((x+w+1)/N);a++){
   if(a<0||b<0||a*N>=s.COLS||b*N>=s.ROWS)continue;
   const key=a+':'+b;let part=cache.get(key);
   if(!part){
    const obj=pile.chunk(a*N,b*N,N);
    part={water:obj.water};
    for(const pass of ['dark','solid'])if(obj[pass].length)part[pass]=vbo(gl,obj[pass],true);
    cache.set(key,part);stats.uploaded++;
   }
   part.stamp=region;list.push(part);
  }
  if(cache.size>Math.max(list.length+25,64))for(const [id,part] of cache){
   if(part.stamp>=region-3)continue;
   for(const obj of [part.dark,part.solid])if(obj){gl.deleteBuffer(obj.buffer);gl.deleteVertexArray(obj.vao)}
   cache.delete(id);
  }
  return list;
 }
 function render(x,y,w,h,px,py,time,tilt=.48){
  if(!stats.ready||!gl||gl.isContextLost()||w<=0||h<=0||w>120||h>100)return false;
  const key=[x,y,w,h,px,py,tilt].join(' ');
  const tick=Math.floor(time*(options.hq?60:stats.software?8:24)+1e-5);
  if(key===previous&&(!stats.water||tick===clockKey))return true;
  const start=performance.now();
  const scale=Math.min(1,(options.hq?4096:stats.software?1160:2560)/Math.max(px,py));
  const rw=Math.max(1,Math.round(px*scale)),rh=Math.max(1,Math.round(py*scale));
  if(canvas.width!==rw||canvas.height!==rh){canvas.width=rw;canvas.height=rh}
  const parts=visible(x,y,w,h);
  stats.water=parts.some(p=>p.water);
  stats.triangles=0;stats.batches=0;
  function use({link,loc}){
    gl.useProgram(link);
    gl.uniform2f(loc.start,x,y);gl.uniform2f(loc.span,w,h);
    gl.uniform2f(loc.grid,s.COLS,s.ROWS);
    gl.uniform1f(loc.clock,time);gl.uniform1f(loc.tilt,tilt);gl.uniform1f(loc.pixels,rw/w);
  }
  function draw(part){
    if(!part)return;
    gl.bindVertexArray(part.vao);gl.drawArrays(gl.TRIANGLES,0,part.count);
    stats.triangles+=part.count/3;stats.batches++;
  }
  gl.viewport(0,0,rw,rh);gl.clearColor(.27,.32,.23,1.);
  gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
  use(ground);
  const cornerX=Math.floor(x)-1,cornerY=Math.floor(y)-1;
  gl.uniform2f(ground.loc.corner,cornerX,cornerY);gl.uniform2f(ground.loc.patchSize,Math.ceil(w)+3,Math.ceil(h)+5);
  draw(shape);use(scene);
  gl.enable(gl.BLEND);gl.depthMask(false);gl.disable(gl.DEPTH_TEST);
  for(const part of parts)draw(part.dark);
  gl.depthMask(true);gl.enable(gl.DEPTH_TEST);gl.disable(gl.BLEND);
  for(const part of parts)draw(part.solid);
  gl.bindVertexArray(null);
  if(!stats.frames||options.debug){const err=gl.getError();if(err)throw Error('render '+err)}
  previous=key;clockKey=tick;stats.frames++;
  stats.ms=+(performance.now()-start).toFixed(2);
  return true;
 }
 function paint(ctx,vr,zoom,t){
  if(!stats.ready)return false;
  try{
    const px=ctx.canvas.width,py=ctx.canvas.height,T=s.TILE;
    if(!render(vr.x/T,vr.y/T,px/(T*zoom),py/(T*zoom),px,py,t))return false;
    ctx.save();ctx.setTransform(1,0,0,1,0,0);ctx.imageSmoothingEnabled=true;
    ctx.drawImage(canvas,0,0,px,py);ctx.restore();return true;
  }catch(e){abort(e);return false}
 }
 return {paint,render,canvas,stats,promise};
}
globalThis.HBQ_TERRAIN={create};
})();
