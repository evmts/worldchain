// Byte bindings for the Blood predictor. The channel session is always a
// separate argument and these operations never replace it.
import { LAG, Reader, Refused, blob, cat, list, u8, u32 } from './world.mjs';

const metrics = ['confirmed', 'predicted', 'lead', 'window', 'rollbacks', 'replayed',
  'maxDepth', 'lastDepth', 'queued', 'inFlight', 'dropped', 'stalls', 'networkDropped'];

function word(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new Refused('OutOfBounds');
  return u32(n);
}

function byte(n) {
  if (!Number.isInteger(n) || n < 0 || n > 255) throw new Refused('OutOfBounds');
  return u8(n);
}

const view = (engine, r) => ({
  tick: r.u32(), finished: r.u8() === 1, root: r.take(32), ...engine.match(r.blob()),
});

export class Rollback {
  constructor(engine, options) {
    this.engine = engine;
    this.configure({ window: LAG + 1, tickMs: 100, delayMs: 0, dropEvery: 0, ...options });
  }

  configure(options) {
    const settings = { ...this.settings, ...options };
    const { window, tickMs, delayMs, dropEvery } = settings;
    this.engine.call(34, word(window), word(tickMs), word(delayMs), word(dropEvery));
    this.settings = Object.freeze(settings);
  }

  read(m, bytes) {
    const r = new Reader(bytes);
    const prediction = r.blob();
    const shown = view(this.engine, r);
    const sent = r.many((r) => ({ base: r.u32(), action: r.u8(), sig: r.take(64) }));
    const rollback = Object.fromEntries(metrics.map(name => [name, r.u32()]));
    const effect = r.u8(), action = r.u8();
    Object.assign(m, { prediction, shown, sent, rollback });
    return { send: effect === 1 ? sent.at(-1) : null, drop: effect === 2,
      request: action ? { base: rollback.confirmed, action } : null };
  }

  load(m) {
    const saved = m.prediction ?? new Uint8Array();
    const pending = saved.length ? [] : [list((m.sent ?? []).map(o => cat(word(o.base), byte(o.action), o.sig)))];
    return this.read(m, this.engine.call(25, blob(m.session), byte(m.seat), word(this.settings.window), blob(saved), ...pending));
  }

  update(m, op, ...parts) { return this.read(m, this.engine.call(op, blob(m.prediction), ...parts)); }
  input(m, action) { return this.update(m, 26, byte(action)); }
  confirm(m) { return this.update(m, 27, blob(m.session)); }
  signed(m, { base, action }, sig) { return this.update(m, 35, blob(m.session), word(base), byte(action), sig); }
  cancelDrafts(m) { return this.update(m, 36); }
  advance(m) { return this.update(m, 28); }
  resize(m) { return this.update(m, 29, word(this.settings.window)); }
  close(m) { return this.update(m, 30); }
  scrub(m, tick) { return view(this.engine, new Reader(this.engine.call(31, blob(m.prediction), blob(m.session), word(tick)))); }
  timeline(m) {
    const r = new Reader(this.engine.call(32, blob(m.prediction), blob(m.session)));
    return Array.from({ length: r.u32() }, (_, tick) => ({
      tick, a: r.u8(), b: r.u8(), confirmed: tick < m.rollback.confirmed,
    }));
  }

  packet(m) { return this.update(m, 33, word(this.settings.dropEvery)); }
}
