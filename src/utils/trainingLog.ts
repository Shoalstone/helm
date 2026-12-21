// The training log: while recording is on, what happens in a tree is appended to training.jsonl in the tree's
// folder, so a model can later be trained on the choices made there. Format and meaning: docs/training-log.md.

const LOG_FILE = 'training.jsonl';
const LOG_VERSION = 1;

// Who did something: 'user', 'copilot', 'auto-bookmark', or '<agent type>:<agent name>' (e.g. 'scout:Explorer')
export type Actor = string;

export const agentActor = (config: { type: string; name: string }): Actor => `${config.type.toLowerCase()}:${config.name}`;

export interface GenOutput {
  node: string; // the child node holding this continuation
  h: string; // its text as generated
  finish?: string; // finish_reason, when the API gave one ('stop' means the model ended the text itself)
  promptTokens?: number; // usage, when the API gave it
  tokens?: number;
}

export type TrainingEvent =
  | { t: 'gen'; by: Actor; node: string; path: string[]; via: 'tinker' | 'openrouter' | 'custom'; format: 'raw' | 'chat'; model: string; temperature: number; top_p: number; max_tokens: number; out: GenOutput[]; failed: number }
  | { t: 'cull'; by: Actor; node: string; h: string; removed: string[] }
  | { t: 'add'; by: Actor; node: string; parent: string }
  | { t: 'edit'; by: Actor; node: string; h: string }
  | { t: 'bookmark'; by: Actor; node: string; on: boolean }
  | { t: 'split'; by: Actor; node: string; h: string; at: number; child: string }
  | { t: 'merge'; by: Actor; node: string; into: string }
  | { t: 'prune'; by: Actor; removed: string[]; merges: [string, string][] };

// Texts an event refers to, by hash; each is written to the log once
export class TextRefs {
  readonly texts = new Map<string, string>();
  ref(text: string): string {
    const h = hashText(text);
    this.texts.set(h, text);
    return h;
  }
}

// Two 53-bit cyrb53 hashes: enough to tell a tree's texts apart, and synchronous
export function hashText(text: string): string {
  const half = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < text.length; i++) {
      const ch = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
  };
  return half(0) + half(1);
}

// What the Training panel shows for a tree
export interface TrainingStats {
  generations: number;
  continuations: number;
  pairs: number; // kept vs culled siblings from one Tinker raw-text generation, both judged by the user
  culls: number; // the user's
  bookmarks: number; // the user's
  edits: number;
  ownNodes: number;
}

interface TreeState {
  fileExists: boolean;
  cutOff: boolean; // the file ends partway through a line, after a crash
  hashes: Set<string>;
  // For the counts
  genChildren: Map<number, { onPolicy: boolean; children: string[] }>;
  childGen: Map<string, number>;
  kept: Set<string>;
  culled: Set<string>;
  counts: Omit<TrainingStats, 'pairs'>;
  nextGen: number;
}

const newState = (): TreeState => ({
  fileExists: false,
  cutOff: false,
  hashes: new Set(),
  genChildren: new Map(),
  childGen: new Map(),
  kept: new Set(),
  culled: new Set(),
  counts: { generations: 0, continuations: 0, culls: 0, bookmarks: 0, edits: 0, ownNodes: 0 },
  nextGen: 0,
});

function applyEvent(state: TreeState, e: any) {
  const c = state.counts;
  const byUser = e.by === 'user';
  switch (e.t) {
    case 'text':
      state.hashes.add(e.h);
      break;
    case 'gen': {
      const id = state.nextGen++;
      const children = (e.out ?? []).map((o: GenOutput) => o.node);
      state.genChildren.set(id, { onPolicy: e.via === 'tinker' && e.format === 'raw', children });
      children.forEach((n: string) => state.childGen.set(n, id));
      c.generations++;
      c.continuations += children.length;
      if (byUser) state.kept.add(e.node);
      break;
    }
    case 'cull':
      if (byUser) { state.culled.add(e.node); c.culls++; }
      break;
    case 'add':
      if (byUser) { state.kept.add(e.parent); c.ownNodes++; }
      break;
    case 'edit':
      c.edits++;
      break;
    case 'bookmark':
      if (byUser && e.on) { state.kept.add(e.node); c.bookmarks++; }
      break;
  }
}

function statsOf(state: TreeState): TrainingStats {
  let pairs = 0;
  state.genChildren.forEach(({ onPolicy, children }) => {
    if (!onPolicy) return;
    let kept = 0, culled = 0;
    for (const n of children) {
      if (state.culled.has(n)) culled++;
      else if (state.kept.has(n)) kept++;
    }
    pairs += kept * culled;
  });
  return { ...state.counts, pairs };
}

const isElectron = () => typeof window !== 'undefined' && !!window.electronAPI;
const states = new Map<string, Promise<TreeState>>();
let queue: Promise<void> = Promise.resolve();
const listeners = new Set<(treeId: string) => void>();
let onError: (message: string) => void = (m) => console.error(m);

export const trainingLogAvailable = isElectron;

export function setTrainingLogErrorHandler(handler: (message: string) => void) {
  onError = handler;
}

export function onTrainingLogChange(listener: (treeId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

async function logPath(treeId: string): Promise<string> {
  const userData = await window.electronAPI.getUserDataPath();
  return window.electronAPI.joinPath(userData, 'trees', treeId, LOG_FILE);
}

function loadState(treeId: string): Promise<TreeState> {
  let p = states.get(treeId);
  if (!p) {
    p = (async () => {
      const state = newState();
      const path = await logPath(treeId);
      if (await window.electronAPI.exists(path)) {
        state.fileExists = true;
        const data: string = await window.electronAPI.readFile(path);
        state.cutOff = data.length > 0 && !data.endsWith('\n');
        for (const line of data.split('\n')) {
          if (!line) continue;
          try { applyEvent(state, JSON.parse(line)); } catch { /* a line cut off by a crash */ }
        }
      }
      return state;
    })();
    p.catch(() => states.delete(treeId));
    states.set(treeId, p);
  }
  return p;
}

function linesFor(state: TreeState | null, event: TrainingEvent, refs: TextRefs, ts: number): string {
  let out = '';
  refs.texts.forEach((s, h) => {
    if (state?.hashes.has(h)) return;
    out += JSON.stringify({ t: 'text', h, s }) + '\n';
  });
  out += JSON.stringify({ ...event, ts }) + '\n';
  return out;
}

// Append an event (and any texts it refers to that the log doesn't have yet). Returns at once; writes are in order.
export function recordTrainingEvent(treeId: string, event: TrainingEvent, refs: TextRefs) {
  if (!isElectron()) return;
  const ts = Date.now();
  queue = queue.then(async () => {
    try {
      const state = await loadState(treeId);
      const path = await logPath(treeId);
      const header = state.cutOff ? '\n' : state.fileExists ? '' : JSON.stringify({ t: 'log', v: LOG_VERSION, ts }) + '\n';
      await window.electronAPI.appendFile(path, header + linesFor(state, event, refs, ts));
      state.fileExists = true;
      state.cutOff = false;
      refs.texts.forEach((_s, h) => state.hashes.add(h));
      applyEvent(state, event);
      listeners.forEach((l) => l(treeId));
    } catch (error) {
      onError(`Training log: failed to record ${event.t} in "${treeId}": ${error instanceof Error ? error.message : error}`);
    }
  });
}

// For the window closing, when async writes would never finish. Texts may repeat in the log; readers take the first.
export function recordTrainingEventSync(logFilePath: string, event: TrainingEvent, refs: TextRefs) {
  if (!isElectron()) return;
  window.electronAPI.appendFileSync(logFilePath, linesFor(null, event, refs, Date.now()));
}

export function trainingLogIdle(): Promise<void> {
  return queue;
}

// After a rename or delete: the next use reads the log from the tree's new folder
export function forgetTrainingLog(treeId: string) {
  states.delete(treeId);
}

export async function trainingStats(treeId: string): Promise<TrainingStats> {
  await queue;
  return statsOf(await loadState(treeId));
}

export async function treesWithTrainingLogs(): Promise<string[]> {
  const userData = await window.electronAPI.getUserDataPath();
  const treesDir = await window.electronAPI.joinPath(userData, 'trees');
  if (!(await window.electronAPI.exists(treesDir))) return [];
  const names: string[] = await window.electronAPI.readDir(treesDir);
  const found: string[] = [];
  for (const name of names) {
    if (await window.electronAPI.exists(await window.electronAPI.joinPath(treesDir, name, LOG_FILE))) found.push(name);
  }
  return found;
}

// Copies every tree's training log, with the tree as it is now, into a new folder inside `destination`.
// The copy stands alone: the log holds every text it refers to, and tree.json is there for the tree's present state.
export async function exportTrainingData(destination: string): Promise<{ folder: string; trees: string[] }> {
  await queue;
  const api = window.electronAPI;
  const treesDir = await api.joinPath(await api.getUserDataPath(), 'trees');
  const trees = await treesWithTrainingLogs();

  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  let folder = await api.joinPath(destination, `helm-training-${stamp}`);
  for (let i = 2; await api.exists(folder); i++) {
    folder = await api.joinPath(destination, `helm-training-${stamp}-${i}`);
  }

  for (const name of trees) {
    await api.copyFile(await api.joinPath(treesDir, name, LOG_FILE), await api.joinPath(folder, name, LOG_FILE));
    const treeFile = await api.joinPath(treesDir, name, 'tree.json');
    if (await api.exists(treeFile)) {
      await api.copyFile(treeFile, await api.joinPath(folder, name, 'tree.json'));
    }
  }
  await api.mkdir(folder);
  await api.writeFile(await api.joinPath(folder, 'manifest.json'), JSON.stringify({
    format: 'helm-training-log',
    version: LOG_VERSION,
    exported: d.toISOString(),
    trees,
  }, null, 2));
  return { folder, trees };
}

export const TRAINING_LOG_FILE = LOG_FILE;
