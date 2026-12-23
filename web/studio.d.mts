// TypeScript bindings only. The implementation is compiled from Blood.
export type Action = 0 | 1 | 2 | 3 | 4
export type Pair = readonly [Action, Action]
export interface Engine {
  call(op: number, ...args: Uint8Array[]): Uint8Array
  contentDigest(bytes: Uint8Array): Uint8Array
  match(bytes: Uint8Array): Board
  systems: { match: { id: number; name: string }[] }
  types: { id: number; name: string }[]
}
export interface Board {
  tiles: Uint8Array
  pawns: { x: number; y: number; gems: number }[]
  gems: { x: number; y: number }[]
}
export interface Rules {
  motion: 'walk' | 'slide' | 'wrap'
  meet: 'block' | 'pass' | 'chase'
  marks: 'collect' | 'hold' | 'contest'
  refill: boolean
  points: number
  rival: boolean
  caught: number
  finale: number
  target: number
}
export interface Spec extends Partial<Rules> {
  name: string
  version?: number
  tiles: number[]
}
export interface Problem { fatal: boolean; cell: number | null; text: string }
export type Edit =
  | { [K in keyof Rules]: { set: K; to: Rules[K] } }[keyof Rules]
  | { paint: 0 | 1 | 2 | 3 | 4; cells: number[] }
  | { name: string } | { version: number } | { mirror: true } | { undo: true } | { redo: true }
export interface Change { system: string; table: string; entity: number; data: Uint8Array | null }
export interface Frame extends Board { tick: number; root: Uint8Array }
export function templates(engine: Engine): Uint8Array[]
export function describe(engine: Engine, bytes: Uint8Array): {
  name: string; version: number; tiles: number[]; kind: 'classic' | 'cartridge'
  spec: Required<Spec> | null; digest: Uint8Array; rules: string[]; size: number; cost: number
}
export function build(engine: Engine, spec: Spec): Uint8Array
export function check(engine: Engine, spec: Spec): Problem[]
export function practice(engine: Engine, bytes: Uint8Array, pairs?: readonly Pair[], seed?: number): Frame & {finished: boolean}
export function trace(engine: Engine, bytes: Uint8Array, pairs: readonly Pair[], seed?: number): (Frame & {actions: Pair; changes: Change[]})[]
export function suggest(engine: Engine, bytes: Uint8Array, pairs: readonly Pair[], seat: 0 | 1, seed?: number): Action
export function open(engine: Engine, bytes: Uint8Array): Uint8Array
export function edit(engine: Engine, draft: Uint8Array, command: Edit): Uint8Array
export function inspect(engine: Engine, draft: Uint8Array): {
  spec: Required<Spec>; problems: Problem[]; bytes: Uint8Array | null; digest: Uint8Array | null; undo: number; redo: number
}
