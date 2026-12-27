import { readFileSync } from 'node:fs';
import { Engine } from '../web/world.mjs';
import { build, edit, inspect, open } from '../web/studio.mjs';

export const engine = new Engine(new WebAssembly.Module(readFileSync(new URL('../world.wasm', import.meta.url))));
export const board = (cells = { 0: 2, 1: 4, 62: 4, 63: 3 }) =>
  Array.from({ length: 64 }, (_, i) => cells[i] ?? 0);
export const spec = (changes = {}) => ({ name: 'Corner Run', tiles: board(), ...changes });
export const cart = changes => build(engine, spec(changes));
export const draft = changes => open(engine, cart(changes));
export const change = (before, ...commands) => commands.reduce((d, c) => edit(engine, d, c), before);
export const view = d => inspect(engine, d);
