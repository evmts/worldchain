// The page only requests operations. WebAuthn credentials stay in the authenticator.
import { passkeySupport, LIMITS } from './wallet.mjs';
import { Scope, hex } from './world.mjs';
import { $, button, element } from './arcade.mjs';

export async function account({client,wallet,flow,notify}) {
  const support=await passkeySupport();
  const main=element('article',''), grants=element('article','');
  $('keys').append(main,grants);
  const label=element('h3',''),key=element('code','');
  const name=element('input','',{id:'wallet-name',placeholder:'Player name',required:true,pattern:'[!-~]+',maxLength:16});
  const form=element('form','');
  const duration=element('select','');
  for(const value of [10,30,60])duration.add(new Option(value+' minutes',value));
  duration.value='60';
  const term=element('label','Access key lifetime');term.append(duration);
  const allow=element('input','',{type:'checkbox',id:'allow-publish'});
  const publish=element('label','Allow game publishing without another prompt');publish.append(allow);
  const submit=element('button','',{className:'primary',id:'unlock'});
  const lock=button('Lock wallet',()=>act(()=>wallet.lock()));lock.id='lock';
  const note=element('p','');
  const player=element('label','Player name');player.append(name);
  main.append(label,key,form,lock,note);
  form.append(player,term,element('p','Movement, avatars and matches · 1,000 actions · 0 credits'),publish,submit);
  form.onsubmit=e=>{
    e.preventDefault();
    const options={world:client.raw.predicted,limits:{minutes:Number(duration.value),scopes:LIMITS.scopes|(allow.checked?Scope.MAP:0)}};
    act(()=>wallet.status==='none'?wallet.create({...options,name:name.value}):wallet.login(options));
  };
  if(!support.ok){
    form.hidden=true;
    note.textContent='This wallet needs a passkey with PRF support.';
    if(support.url)note.append(' ',element('a','Open localhost',{href:support.url+'#chain='+hex(client.chain)}));
  }
  let busy=false, last='';
  function act(request){
    if(busy)return;
    return flow(async()=>{
      busy=true;refresh();
      try{
        const result=await request();
        client.key=wallet.key;
        client.refresh();
        for(const tx of result?.txs??[])client.submit(tx);
        notify(result?'Submitted to validators':'Wallet locked');
      }finally{busy=false;refresh();}
    });
  }
  function refresh(){
    const list=wallet.grants(client.final);
    const stamp=JSON.stringify([wallet.status,list.map(g=>[g.serial,g.current,g.actions,g.expires<=client.height]),busy,!!client.me,!!client.match]);
    if(stamp===last)return;
    last=stamp;
    const first=wallet.status==='none';
    label.textContent=first?'Create wallet':wallet.status==='open'?'Unlocked':'Locked';
    player.hidden=!first;name.required=first;
    key.hidden=first;key.textContent=hex(wallet.key);
    lock.hidden=wallet.status!=='open'&&!client.match;
    lock.disabled=submit.disabled=busy;
    submit.textContent=busy?'Waiting…':first?'Create passkey':wallet.status==='open'?'Replace access key':'Unlock with passkey';
    if(support.ok)note.textContent=first?'Keep this browser’s data and your passkey. Both are needed to recover your account.':'Locking removes the local access key. Revoke it to close its on-chain grant.';
    grants.replaceChildren(element('h3','Access keys'));
    if(!list.length)grants.append(element('p','No finalized grants'));
    for(const g of list){
      const revoke=button('Revoke',()=>act(()=>wallet.revoke({world:client.raw.predicted,serial:g.serial})));
      revoke.disabled=busy;
      grants.append(element('strong',(g.current?'This browser · ':'')+'Key #'+g.serial),
        element('p',Object.entries(Scope).filter(([,v])=>v&g.scopes).map(([k])=>k.toLowerCase()).join(' · ')),
        element('p',g.actions+' actions left · '+g.credits+' credits · '+(client.height>=g.expires?'Expired':'Expires at block '+g.expires)),revoke);
    }
  }
  return {refresh};
}
