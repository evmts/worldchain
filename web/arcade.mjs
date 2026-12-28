// Browser bindings for the Blood studio. The draft (including undo and redo),
// decisions about legal edits, compiler, validation and preview run inside WASM.
import { templates, describe, open, edit, inspect } from './studio.mjs';
import { hex, same } from './world.mjs';
import { arena } from './view.mjs';

export const $ = (id) => document.getElementById(id);
export function element(tag,text,props={}) {
  return Object.assign(document.createElement(tag),{textContent:text},props);
}
export function button(text,onclick) { return element('button',text,{type:'button',onclick}); }

export async function editor(engine, store, { play, publish, notify }) {
  const inputs = new Map();
  const canvas = $('editor');
  let draft, cursor=0, brush=1, stroke, current, saving=Promise.resolve();
  const library = templates(engine);
  const template = $('template');
  const draftOption = new Option('Custom draft','');
  draftOption.disabled=true;
  const fields = {
    name:'Name', version:['Version',1,65535], motion:['Movement','walk','slide','wrap'],
    meet:['Contact','block','pass','chase'], marks:['Scoring','collect','hold','contest'],
    points:['Points',1,5], caught:['Catch bonus',1,5], finale:['Double last ticks',0,32],
    target:['Target score',0,99], refill:'Refill', rival:'Pay rival',
  };
  for (const [k,def] of Object.entries(fields)) {
    const choices=Array.isArray(def) && typeof def[1]==='string';
    const label=element('label',Array.isArray(def)?def[0]:def);
    const input=element(choices?'select':'input','',{id:'field-'+k});
    if(choices) for(const value of def.slice(1))input.add(new Option(value,value));
    else if(Array.isArray(def)) Object.assign(input,{type:'number',min:def[1],max:def[2]});
    else if(k==='name') input.maxLength=16;
    else input.type='checkbox';
    if(k==='name')input.onkeydown=e=>{if(e.key==='Enter')input.blur();};
    input.onchange=()=> {
      const to=input.type==='number'?input.valueAsNumber:input.type==='checkbox'?input.checked:input.value;
      if(!input.checkValidity() || typeof to==='number' && !Number.isInteger(to)){notify('Check '+def[0]);return render();}
      change(k==='name'||k==='version'?{[k]:to}:{set:k,to});
    };
    inputs.set(k,input);label.append(input);$('fields').append(label);
  }
  const tools=['Floor','Wall','Blue','Red','Gem'].map((text,i)=>button(text,()=>{brush=i;render();}));
  const undo=button('Undo',()=>change({undo:true})),redo=button('Redo',()=>change({redo:true}));
  $('tools').append(...tools,button('Mirror',()=>change({mirror:true})),undo,redo);

  function draw(){
    const {tiles}=current.spec;
    const cells=(id)=>tiles.flatMap((t,i)=>t===id?[{x:i%8,y:i>>3}]:[]);
    arena(canvas,{tiles,pawns:[...cells(2),...cells(3)],gems:cells(4)},0,undefined,canvas===document.activeElement?cursor:-1);
  }
  function render(cartridge) {
    const custom=!!cartridge;
    current=cartridge??inspect(engine,draft);
    $('custom').hidden=!custom;
    $('fields').hidden=$('tools').hidden=custom;
    canvas.inert=custom;
    if(custom)$('custom').textContent=cartridge.spec.name+' · Custom code. Read only.';
    const {spec,bytes,problems}=current;
    const match=bytes?library.findIndex(game=>same(game,bytes)):-1;
    draftOption.hidden=match!==-1;
    draftOption.text=custom?'Imported game':'Custom draft';
    template.selectedIndex=match===-1?library.length:match;
    for (const [k,field] of inputs) {
      if(field.type==='checkbox')field.checked=!!spec[k];
      else field.value=spec[k]??'';
      field.disabled=k==='caught' && spec.meet!=='chase'||k==='refill' && spec.marks!=='collect';
    }
    undo.disabled=!current.undo;redo.disabled=!current.redo;
    tools.forEach((b,i)=>b.classList.toggle('active',i===brush));
    $('validation').textContent=problems.map(p=>p.text).join(' ') || 'Valid build';
    $('digest').textContent=bytes?bytes.length+' bytes · '+hex(engine.contentDigest(bytes)):'Build unavailable';
    for(const id of ['preview','download','deploy'])$(id).disabled=!bytes;
    draw();
  }
  function save(){
    const snapshot=draft;
    $('validation').dataset.saved='false';
    saving=saving.then(()=>store.put('draft',snapshot)).then(()=>{
      if(draft===snapshot)$('validation').dataset.saved='true';
    }).catch(e=>notify(e.message));
  }
  function change(command, from=draft) {
    try { draft=edit(engine,from,command);if(!stroke)save(); }
    catch(e){ notify(e.why??e.message); }
    render();
  }
  function drag(e){
    if(!stroke)return;
    const r=canvas.getBoundingClientRect();
    const x=Math.floor((e.clientX-r.left)*8/r.width),y=Math.floor((e.clientY-r.top)*8/r.height);
    if(x<0||y<0||x>=8||y>=8)return;
    cursor=x+y*8;
    if(stroke.cells.has(cursor))return;
    stroke.cells.add(cursor);
    change({paint:brush,cells:[...stroke.cells]},stroke.from);
  }
  canvas.onpointerdown=e=>{
    canvas.focus();canvas.setPointerCapture(e.pointerId);
    stroke={from:draft,cells:new Set()};drag(e);
  };
  canvas.onpointermove=drag;
  canvas.onlostpointercapture=()=>{stroke=null;save();};
  canvas.onfocus=canvas.onblur=draw;
  canvas.onkeydown=e=>{
    if(e.key===' ')change({paint:brush,cells:[cursor]});
    else if(e.key.startsWith('Arrow')) {
      const delta={ArrowUp:-8,ArrowDown:8,ArrowRight:1,ArrowLeft:-1}[e.key];
      cursor=(cursor+delta+64)%64;draw();
    }else return;
    e.preventDefault();
  };
  function load(bytes) {
    try {
      const description=describe(engine,bytes);
      if(description.kind==='cartridge'&&!description.spec){
        render({spec:description,bytes,problems:[]});
      }else{
        draft=open(engine,bytes);render();save();
      }
    }
    catch(e){ notify('Cannot open game · '+(e.why??e.message)); }
  }
  library.forEach((b,i)=>template.add(new Option(describe(engine,b).name,String(i))));
  template.add(draftOption);
  template.onchange=()=>load(library[template.value]);
  $('import').onclick=()=>$('file').click();
  $('file').onchange=async()=>{
    const file=$('file').files[0];
    $('file').value='';
    if(!file)return;
    if(file.size>512)return notify('The maximum game size is 512 bytes.');
    load(new Uint8Array(await file.arrayBuffer()));
  };
  $('preview').onclick=()=>play(current.bytes);
  $('deploy').onclick=()=>publish(current.bytes);
  $('download').onclick=()=>{
    const a=element('a','',{download:'game-v'+current.spec.version+'.wasm',
      href:URL.createObjectURL(new Blob([current.bytes],{type:'application/wasm'}))});
    a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  };
  draft=await store.get('draft');
  if(!draft)load(library[0]);
  else {
    try{render();}
    catch{
      await store.put('draft-recovery',draft);
      draft=open(engine,library[0]);render();
      notify('Incompatible draft preserved. Opened a template.');
    }
  }
  return {library,load};
}
