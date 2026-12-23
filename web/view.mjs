// Canvas only. No game logic. Positions here are interpolated pixels.
export function cover(canvas, tiles, theme = 0) {
  const ctx = canvas.getContext('2d');
  const palettes = [
    ['#fce2cd','#fff4d8','#e1aa74','#b47857','#63998b','#397562','#2d594e'],
    ['#cce4ef','#f5f5eb','#b4c5cc','#89a4af','#718acf','#4b65ad','#34477b'],
    ['#d7e8c6','#fff3cf','#dab17e','#ba885e','#f78959','#d15f42','#964231'],
    ['#e6defa','#fff2f5','#e1bdd5','#b886b8','#8868ba','#694895','#4d397d'],
  ];
  const [bg,top,left,right,wall,front,side] = palettes[theme % palettes.length];
  const hero = canvas.id === 'art';
  ctx.save();
  ctx.clearRect(0,0,canvas.width,canvas.height);
  if (!hero) { ctx.fillStyle=bg; ctx.fillRect(0,0,canvas.width,canvas.height); }
  ctx.translate(canvas.width / 2, canvas.height * (hero ? .11 : .12));
  ctx.scale(canvas.height / 580, canvas.height / 580);
  const poly = (color, ...points) => {
    ctx.fillStyle=color;ctx.beginPath();
    for (let i=0; i<points.length; i+=2) ctx.lineTo(points[i],points[i+1]);
    ctx.closePath();ctx.fill();
  };
  const cube = (x,y,w,h,t,l,r) => {
    const a=w*.54;
    poly(l,x-w,y,x,y+a,x,y+a+h,x-w,y+h);
    poly(r,x+w,y,x,y+a,x,y+a+h,x+w,y+h);
    poly(t,x,y-a,x+w,y,x,y+a,x-w,y);
  };
  ctx.save();ctx.shadowBlur=38;ctx.shadowColor='#60371955';ctx.shadowOffsetY=30;
  poly('#744638',0,42,396,256,0,470,-396,256);ctx.restore();
  cube(0,216,400,46,'#93654b',right,'#764f46');
  for(let i=0;i<64;i++) {
    const x=(i%8-(i>>3))*50, y=((i%8)+(i>>3)+1)*27, tile=tiles[i];
    cube(x,y,49,13,(i+(i>>3))%2 ? top : '#fffafb',left,right);
    if(tile===1) {
      cube(x,y-48,48,49,wall,front,side);
      poly('#ffffff33',x,y-73,x+47,y-48,x,y-59,x-47,y-48);
    }
    if(tile===4) {
      poly('#74463833',x-18,y,x,y-9,x+18,y,x,y+9);
      poly('#e47e0a',x,y-5,x-22,y-32,x,y-28,x+22,y-32);
      poly('#ffb000',x,y-5,x-22,y-32,x,y-28);
      poly('#ffd140',x-22,y-32,x-11,y-46,x+11,y-46,x+22,y-32,x,y-28);
      poly('#fff4ac',x-22,y-32,x-11,y-46,x+4,y-46,x-5,y-30);
    }
    if(tile===2 || tile===3) {
      const red=tile===3;
      cube(x,y-45,36,46,...(red?['#ff9975','#fb663e','#bc4428']:['#8cbdff','#5089ec','#355cc3']));
      ctx.fillStyle='#202845';
      for(const dx of [10,24]) {
        ctx.beginPath();ctx.ellipse(x+(red?-dx:dx),y-14-dx*.54,4,8,0,0,7);ctx.fill();
      }
    }
  }
  ctx.restore();
}

export function arena(canvas, view, seat = 0, ease = (_,p) => p, cursor = -1) {
  const ctx=canvas.getContext('2d'), size=canvas.width/8;
  ctx.save();ctx.scale(size/80,size/80);
  const box=(x,y,w,h,r,color)=>{
    ctx.fillStyle=color;ctx.beginPath();ctx.roundRect(x,y,w,h,r);ctx.fill();
  };
  view.tiles.forEach((t, i) => {
    const x=(i%8)*80,y=(i>>3)*80;
    box(x,y,80,80,0,(i+(i>>3))%2 ? '#192838' : '#203143');
    if(t===1) {box(x+2,y+3,76,76,10,'#39566e');box(x+2,y+1,76,68,10,'#557992');}
  });
  for (const g of view.gems) {
    ctx.save();ctx.translate((g.x+.5)*80,(g.y+.5)*80);ctx.rotate(Math.PI/4);
    ctx.shadowBlur=13;ctx.shadowColor='#fcab3466';box(-14,-14,28,28,4,'#ffaf21');box(-12,-12,15,15,2,'#ffe799');ctx.restore();
  }
  view.pawns.forEach((p,i)=>{
    const {x,y}=ease(i,p);
    box(x*80+12,y*80+12,56,56,14,i===seat?'#75afff':'#ff7955');
    for(const dx of [27,45])box(x*80+dx,y*80+30,7,13,3,'#192438');
  });
  if(cursor>=0){ctx.strokeStyle='white';ctx.lineWidth=4;ctx.strokeRect(cursor%8*80+3,(cursor>>3)*80+3,74,74);}
  ctx.restore();
}

export function court(canvas, v, thumbnail=false) {
  const c=canvas.getContext('2d'),w=canvas.width,h=canvas.height;
  c.save();c.fillStyle='#192b2c';c.fillRect(0,0,w,h);
  const scale=Math.min(w/v.width,h/v.height)*(thumbnail?.82:.92);
  c.translate((w-v.width*scale)/2,(h-v.height*scale)/2);c.scale(scale,scale);
  c.strokeStyle='#ffffff66';c.lineWidth=3;c.strokeRect(0,0,v.width,v.height);
  c.setLineDash([8,8]);c.beginPath();c.moveTo(v.width/2,0);c.lineTo(v.width/2,v.height);c.stroke();
  c.font='bold 42px monospace';c.textAlign='center';
  v.paddles.forEach((p,i)=>{
    c.fillStyle=i?'#ff9068':'#aaf1c6';c.fillRect(p.x,p.y,p.w,p.h);
    c.fillText(v.scores[i],v.width*(i?.65:.35),54);
  });
  c.fillStyle='#ffe787';c.beginPath();c.arc(v.ball.x,v.ball.y,v.ball.r,0,7);c.fill();c.restore();
}

export function platform(canvas,v){
  const c=canvas.getContext('2d'),w=canvas.width,h=canvas.height;
  const scale=Math.min(w/v.width,h/v.height);
  c.save();c.fillStyle='#313d61';c.fillRect(0,0,w,h);
  c.translate((w-v.width*scale)/2,(h-v.height*scale)/2);c.scale(scale,scale);
  const sky=c.createLinearGradient(0,0,0,v.height);
  sky.addColorStop(0,'#9ddede');sky.addColorStop(1,'#ffe08f');
  c.fillStyle=sky;c.fillRect(0,0,v.width,v.height);
  function fill({x,y,w,h},color,r=3){c.fillStyle=color;c.beginPath();c.roundRect(x,y,w,h,r);c.fill();}
  for(const p of v.platforms) {
    fill(p,'#38455c',0);fill({...p,h:6},'#579873',0);
  }
  for(const p of v.hazards)fill(p,'#de432e');
  for(const p of v.coins){fill(p,'#e5861c',9);fill({...p,w:p.w-3,h:p.h-3},'#ffdf49',9);}
  for(const p of v.goals)fill(p,'#58ad9a');
  fill(v.drone,'#d84343');fill(v.player,'#2264c4');
  for(const p of [v.drone,v.player]){
    c.fillStyle='white';c.fillRect(p.x+5,p.y+6,3,6);c.fillRect(p.x+12,p.y+6,3,6);
  }
  c.restore();
}
