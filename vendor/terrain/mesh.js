/* 静态地物和遮蔽投影。坐标单位为原逻辑格，桥从连通的 bridge 格反推，不依赖地图名字。 */
(()=>{
'use strict';
if(typeof document==='undefined'||!document.documentElement)return;
const {sin,cos,PI,floor,min,max,hypot}=Math,TAU=2*PI;
const mix=(a,b,t)=>a.map((v,i)=>v+(b[i]-v)*t);
const mult=(a,t)=>a.map(x=>x*t);
const sub=(a,b)=>a.map((v,i)=>v-b[i]);
const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const norm=a=>mult(a,1/(hypot(...a)||1));
const vector=(a,d,t)=>a.map((x,i)=>x+d[i]*t);
const up=[0,0,1],olive=[.48,.51,.245],straw=[.747,.637,.345],brown=[.465,.325,.215];
function hash(x,y,k=0){
 let t=(Math.imul(x,1597334677)^Math.imul(y,3812015801)^Math.imul(k+13,344556061))>>>0;
 t=Math.imul(t^(t>>>16),0x7feb352d);t=Math.imul(t^(t>>>15),0x846ca68b);
 return ((t^(t>>>16))>>>0)/4294967296;
}
function mesh(s){
 const inside=(x,y)=>x>=0&&y>=0&&x<s.COLS&&y<s.ROWS;
 const cell=(x,y)=>inside(x,y)?s.tileBase(x,y):'outside';
 const forest=(x,y)=>inside(x,y)&&s.isForest(x,y);
 const bank=(x,y)=>['river','bridge'].includes(cell(x,y));
 const seed=s.scenario?.id?1029:(+s.SEED||187);
 let solid,dark,cursor,ix,iy;
 const random=()=>hash(ix,iy,seed+cursor++);
 function tri(a,b,c,ink,k=0,uv=[0,0,1,0,0,1],n=norm(cross(sub(b,a),sub(c,a)))){
  if(n[2]<0)n=mult(n,-1);
  const ar=k===5?dark:solid;
  for(const [i,p] of [[0,a],[2,b],[4,c]])ar.push(p[0],p[1],p[2],n[0],n[1],n[2],ink[0],ink[1],ink[2],uv[i],uv[i+1],k);
 }
 function quad(a,b,c,d,ink,k=0,u=1,v=1,ox=0,oy=0){
  const n=norm(cross(sub(b,a),sub(c,a)));
  tri(a,b,c,ink,k,[ox,oy,u+ox,oy,u+ox,v+oy],n);
  tri(a,c,d,ink,k,[ox,oy,u+ox,v+oy,ox,v+oy],n);
 }
 function shadow(x,y,w,h,opacity,angle=0,z=.009){
  const sa=sin(angle),ca=cos(angle),ink=[opacity,0,0];
  const p=(dx,dy)=>[x+w*dx*ca-h*dy*sa,y+w*dx*sa+h*dy*ca,z];
  quad(p(-1,-1),p(1,-1),p(1,1),p(-1,1),ink,5,2,2,-1,-1);
 }
 function rod(a,b,w,rgb,k=0,n=5,end=w){
  const unit=norm(sub(b,a)),side=norm(cross(unit,Math.abs(unit[2])>.84?[1,0,0]:up)),along=cross(unit,side);
  let last;
  for(let i=0;i<=n;i++){
   const q=i*TAU/n,v=vector(mult(side,cos(q)),along,sin(q));
   const va=vector(a,v,w),vb=vector(b,v,end);
   if(last){
    quad(last[0],va,vb,last[1],rgb,k,.14,.72,i*.14,.13);
    if(k===1)tri(last[1],vb,b,mult(rgb,1.32),7,[0,.5,.5,0,.5,.5]);
   }
   last=[va,vb];
  }
 }
 function rock(x,y,r,h,z=.015){
  const sides=5+floor(random()*3),tint=random();
  const tone=mix([.31,.315,.27],[.67,.642,.564],tint);
  const ratio=.57+random()*.55,skew=random()*.57;
  const top=[x+r*(.34-random()*.59),y+r*(.3-random()*.62),z+h];
  const offset=random()*5;
  let first,last;
  for(let i=0;i<=sides;i++){
   const c=cos(i*TAU/sides+offset),d=sin(i*TAU/sides+offset),width=r*(.81+.4*random());
   const a=(i===sides)?first[0]:[x+width*(c+d*skew),y+width*d*ratio,z-.06];
   const b=i===sides?first[1]:mix(a,top,.26+.33*random());
   if(i!==sides)b[2]=z+h*(.62+.28*random());
   if(!first)first=[a,b];
   if(last){
    quad(last[0],a,b,last[1],mult(tone,.91),2);
    tri(last[1],b,top,tone,2);
   }
   last=[a,b];
  }
  shadow(x+h*.39,y+h*.25,r*1.73,r*ratio*1.49,.69,.47);
 }
 function tuft(x,y,h,ink,count,reed=false){
  shadow(x+.3*h,y+.12*h,h*.92,h*.45,.35,.38);
  const lean=(random()-.3)*.39;
  for(let i=0;i<count;i++){
   const v=random()*TAU,s=random(),stalk=h*(.52+random()*.68);
   const a=x+h*.34*cos(v)*s,b=y+h*.24*sin(v)*s;
   const dx=(.08+.68*s)*cos(v)+lean,dy=.44*sin(v);
   const w=h*(reed?.038:.075)*(.45+random());
   const f=[a+stalk*dx,b+stalk*dy,stalk*(1-s*.4)];
   const tone=mult(ink,.73+random()*.53);
   tri([a-w,b-.36*w,0],[a+w,b+.36*w,0],f,tone,4,[0,0,1,0,.5,1],up);
   if(reed&&i%5===0){
     const e=vector(f,[dx,dy,1],h*.29);
     tri([f[0]-.018,f[1],f[2]],[f[0]+.016,f[1],f[2]],e,[.965,.843,.593],4,[0,.4,1,.55,.6,1],up);
   }
  }
 }
 function crown(x,y,z,r,tone){
  const dx=random()*.26-.13;
  const h=r*(.70+random()*.42);
  quad([x-r,y-h,z+dx],[x+r,y-h,z+dx],[x+r,y+h,z],[x-r,y+h,z],tone,3);
 }
 function tree(x,y,height){
  const r=height*(.36+.19*random()),tint=random();
  const leaf=mix([.167,.283,.202],[.494,.538,.244],tint);
  const bark=[.305,.228,.141],joint=[x,y,.49*height];
  shadow(x+.38*height,y+.3*height,r*1.75,r*1.2,.60,.54);
  shadow(x,y,r*.93,r*.76,.67);
  rod([x,y,0],joint,.06*height,bark,0,5,.033*height);
  const shift=TAU*random();
  for(let i=0;i<6;i++){
    const q=shift+i*2.4,h=height*(.61+i*.071);
    const a=x+r*cos(q)*(.62-i*.05),b=y+r*sin(q)*(.62-i*.05);
    const end=[a,b,h];
    rod(joint,end,.027*height,bark,0,4,.009*height);
    crown(a,b,h,.71*r,mult(leaf,.65+i*.105));
    crown(a-.04,b-.032,h+r*.21,r*.49,mult(leaf,.85+i*.084));
    if(i%2===0)shadow(a+.51*height,b+.36*height,r*.94,r*.65,.28,.42);
  }
 }
function bridge(x,y){
  // 一格一段，桥梁纵横两种朝向。横梁、桥板和绳柱都不改变可通行的宽度。
  let l=x,r=x,t=y,b=y;
  while(cell(l-1,y)==='bridge')l--;
  while(cell(r+1,y)==='bridge')r++;
  while(cell(x,t-1)==='bridge')t--;
  while(cell(x,b+1)==='bridge')b++;
  const vert=b-t>=r-l;
  if(vert?x!==l:y!==t)return;
  const span=vert?r-l+1:b-t+1;
  const top=vert?y===t:x===l,bottom=vert?y===b:x===r;
  const p=(i,j,z)=>vert?[l+i,y+j,z]:[x+j,t+i,z];
  const count=5;
  function box(left,near,right,far,base,z,ink){
    const a=p(left,near,z),b=p(right,near,z),c=p(right,far,z),d=p(left,far,z);
    const off=random()*.85;
    if(z>.055&&z<.09)quad(a,b,c,d,ink,9);
    else quad(a,b,c,d,ink,1,.84,.08,off,random());
    quad(d,c,p(right,far,base),p(left,far,base),mult(ink,.62),1);
    quad(b,c,p(right,far,base),p(right,near,base),mult(ink,.55),1);
  }
  const side=[.255,.166,.099];
  box(.023,-.008,span-.023,1.008,-.054,.017,side);
  for(let j=0;j<count;j++){
    const tone=mult([.456,.356,.248],.86+.31*random());
    const left=random()*.049,right=span-random()*.043;
    const start=j/count+.006+.009*random(),end=(j+1)/count;
    box(left,start,right,end,.017,.065+.012*random(),tone);
    for(const x of [.21,span-.21]){
      const z=.086;
      const pt=p(x,(start+end)*.5,z);
      rod(p(x,(start+end)*.5,z-.022),pt,.024,[.168,.144,.101],1,5);
    }
  }
  for(const edge of [0,span]){
    const sign=edge===0?1:-1,center=edge+.066*sign;
    box(center-.066,-.012,center+.066,1.012,.018,.15,[.395,.274,.161]);
    // 两段垂索沿格边接续。柱在原通行格内，绳影落在板上，不向河道加路。
    const rope=[.64,.512,.35];
    for(const z of [.31,.49]){
     let prev=p(center,0,z);
     for(let k=1;k<=6;k++){
       const t=k/6,next=p(center,t,z-.32*t*(1-t));
       rod(prev,next,z>.45?.022:.014,rope,1,5);
       prev=next;
     }
    }
    const pole=f=>{
      const base=p(center,f,-.075);
      rod(base,p(center,f,.561),.093,[.351,.248,.16],1,9,.079);
      for(const z of [.27,.304,.418,.452,.488])
        rod(p(center,f,z),p(center,f,z+.026),.091,rope,1,8);
      const pos=p(center,f,0);
      shadow(pos[0]+.15,pos[1]+.09,.38,.155,.72,.54);
    };
    pole(top?.067:.0);
    if(bottom)pole(.933);
    const mid=p(center,.5,0);
    shadow(mid[0]+.09,mid[1]+.10,vert?.32:1.036,vert?1.048:.34,.74);
     shadow(mid[0]+.37,mid[1]+.29,vert?.51:1.04,vert?1.07:.54,.37);
  }
 }
 function tent(x,y){
  const a=[x-.41,y-.38,0],b=[x+.41,y-.38,0],c=[x+.41,y+.38,0],d=[x-.41,y+.38,0];
  const e=[x-.23,y,.52],f=[x+.23,y,.52],tone=[.718,.619,.425];
  shadow(x+.28,y+.19,.93,.54,.63,.35);
  quad(a,b,f,e,tone,6);quad(e,f,c,d,tone,6);
  tri(a,e,d,[.403,.325,.214],6);tri(b,c,f,[.34,.236,.14],6);
  rod([x-.28,y,.53],[x+.28,y,.53],.025,brown,0,5);
 }
 function chunk(x0,y0,n){
   solid=[];dark=[];let water=false;
   for(let y=y0;y<min(s.ROWS,y0+n);y++)for(let x=x0;x<min(s.COLS,x0+n);x++){
    ix=x;iy=y;cursor=0;
    const k=cell(x,y);
    if(k==='bridge'||k==='river'){
      water=true;
      if(k==='bridge')bridge(x,y);
      continue;
    }
    const reed=bank(x+1,y)||bank(x-1,y)||bank(x,y-1)||bank(x,y+1),wood=forest(x,y);
    const camp=(s.SITES||[]).find(c=>x>=c.x1&&x<=c.x2&&y>=c.y1&&y<=c.y2);
    if(camp){
      if((x===camp.x1||x===camp.x2)&&y%2===0)tent(x+.5,y+.5);
      continue;
    }
    if(reed){
     if(cell(x,y-1)==='bridge'||cell(x,y+1)==='bridge'||cell(x-1,y)==='bridge'||cell(x+1,y)==='bridge')continue;
     const dx=bank(x+1,y)?1:bank(x-1,y)?-1:0,dy=bank(x,y+1)?1:bank(x,y-1)?-1:0;
     const spread=.21+.51*hash(floor(x/3),floor(y/3),308);
     for(let j=0;j<9;j++){
      const q=.39+(random()-.38)*spread;
      const a=x+.5+(dx?dx*q:random()-.5);
      const b=y+.5+(dy?dy*q:random()-.5);
      const size=.038+.33*random()**2;
      if(q>.56||random()<.59)rock(a,b,size,.69*size);
      else tuft(a,b,.25+.27*random(),mix(olive,straw,random()),11,true);
     }
    }
    if(wood)tree(x+.18+.64*random(),y+.27+random()*.56,.71+random()*.94);
    if(k==='hill'&&random()>.45){
      const r=.18+.39*random();rock(x+random(),y+random(),r,r*(.54+random()*.56));
    }
    const patch=hash(floor(x/3),floor(y/3),seed+251);
    const tufts=k==='road'||wood?0:k==='marsh'?4:1+floor(5*random()*patch);
    for(let j=0;j<tufts;j++){
     const h=k==='marsh'?.2+.19*random():.07+.135*random();
     tuft(x+random(),y+random(),h,mix(olive,straw,random()*.55),5+floor(random()*4),k==='marsh');
    }
    if(!wood&&!reed&&random()>.80){
     const a=x+random(),b=y+random(),w=.036+.078*random();
     rock(a,b,w,w*.67);
     if(random()<.62)rock(a+w,b+w*.95,w*.55,w*.35);
    }
   }
   const result={dark:new Float32Array(dark),solid:new Float32Array(solid),water};
   dark=null;solid=null;return result;
 }
 return {chunk};
}
globalThis.HBQ_MESH=mesh;
})();
