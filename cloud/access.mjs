import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

const hash = data => createHash('sha256').update(data).digest();

export function authorized(request,env) {
  if(env.LOCAL==='true' && ['localhost','127.0.0.1'].includes(new URL(request.url).hostname)) return true;
  if(!env.PLAYTEST_PASSWORD || new URL(request.url).protocol!=='https:') return false;
  const expected='Basic '+Buffer.from('player:'+env.PLAYTEST_PASSWORD).toString('base64');
  return timingSafeEqual(hash(request.headers.get('authorization')??''),hash(expected));
}
