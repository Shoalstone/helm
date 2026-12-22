import { Tree, ScoutConfig, CopilotConfig, Settings } from '../types';
import { callContinuationModel, callAssistantModel, continuationRequestInfo } from './openrouter';
import { Actor, agentActor, GenOutput, TextRefs } from './trainingLog';
import { getBranchText } from './fileSystem';
import { useStore, TreeHold } from '../store';
import prompts from '../../prompts.json';

type AddNode = (parentId: string, text: string, writer?: Actor, ended?: boolean) => string;

// Get context nodes for vision
function getContextNodes(tree: Tree, nodeId: string, vision: number): string[] {
  const context: string[] = [];
  let currentId: string | null = nodeId;
  let count = 0;

  while (currentId && count < vision) {
    const node = tree.nodes.get(currentId);
    if (!node) break;

    if (node.parentId) {
      const parent = tree.nodes.get(node.parentId);
      if (parent) {
        const parentText = typeof parent.text === 'string' ? parent.text : '';
        context.unshift(parentText);
        count++;
      }
      currentId = node.parentId;
    } else {
      break;
    }
  }

  return context;
}

function buildParentBranchContext(tree: Tree, parentId: string, vision: number): string {
  const branchNodes: { id: string; text: string }[] = [];
  let currentId: string | null = parentId;
  let count = 0;

  // Collect up to `vision` parent nodes, starting from the direct parent upwards
  while (currentId && count < vision) {
    const node = tree.nodes.get(currentId);
    if (!node) break;

    // Prepend to maintain root-first ordering for the combined text
    branchNodes.unshift({
      id: node.id,
      text: node.text || '<empty>',
    });

    currentId = node.parentId;
    count++;
  }

  if (branchNodes.length === 0) {
    return 'No parent context available.';
  }

  const appendedText = branchNodes.map(node => node.text).join('');
  const lineageDetails = branchNodes
    .map((node, index) => {
      const distanceFromParent = branchNodes.length - index - 1;
      const label =
        distanceFromParent === 0
          ? 'Direct parent'
          : `Ancestor ${distanceFromParent} (further back in the branch)`;
      return `${label} (${node.id}):\n${node.text}`;
    })
    .join('\n\n');

  return `Appended parent branch text (root → current parent):\n${
    appendedText || '<empty>'
  }\n\nParent lineage with boundaries:\n${lineageDetails}`;
}

// An empty reply (often a reasoning model that used all its max tokens thinking) is a failure, not a decision
function requireResponse(response: string): string {
  if (!response.trim()) {
    throw new Error('The assistant model returned an empty response. If it is a reasoning model, raise Max Tokens in the Assistant settings.');
  }
  return response;
}

// Read an expand/cull decision; the prompt asks the model to end with the tag, so the last one wins
function parseDecision(response: string): 'expand' | 'cull' {
  const tags = Array.from(response.matchAll(/<decision>\s*(expand|cull)\s*<\/decision>/gi));
  if (tags.length > 0) {
    return tags[tags.length - 1][1].toLowerCase() === 'expand' ? 'expand' : 'cull';
  }

  // Fallback: check for plain text if tags not found
  return response.toLowerCase().includes('expand') ? 'expand' : 'cull';
}

// Helper to check if a node or any of its descendants is bookmarked
function hasBookmarkedDescendant(
  tree: Tree,
  nodeId: string,
  bookmarkedSet: Set<string>
): boolean {
  if (bookmarkedSet.has(nodeId)) return true;

  const node = tree.nodes.get(nodeId);
  if (!node) return false;

  return node.childIds.some(childId =>
    hasBookmarkedDescendant(tree, childId, bookmarkedSet)
  );
}

const liveNode = (nodeId: string) => useStore.getState().currentTree?.nodes.get(nodeId);

// Cull a new continuation an agent judged. A judgement takes a while, and the user can go on with the text meanwhile:
// once it has children or has been edited, it's no longer what was judged, and stays
function cullJudged(nodeId: string, judgedText: string | undefined, deleteNode: (id: string, actor: Actor) => void, actor: Actor) {
  const node = liveNode(nodeId);
  if (!node || node.childIds.length > 0 || node.text !== judgedText) return;
  deleteNode(nodeId, actor);
}

export const isOpen = (hold: TreeHold) => hold.treeId !== null && useStore.getState().currentTree?.id === hold.treeId;

// Expand a node by generating children. If the user opened another tree meanwhile, the continuations are saved to the
// tree they were asked for, and none are returned: there's nothing on screen to go on with
export async function expandNode(
  tree: Tree,
  nodeId: string,
  count: number,
  apiKey: string,
  settings: Settings,
  lockNode: (id: string, reason: 'expanding') => boolean,
  unlockNode: (id: string) => void,
  addNode: AddNode,
  actor: Actor
): Promise<string[]> {
  // An agent that already holds this node keeps holding it; only release a lock taken here
  const alreadyHeld = useStore.getState().currentTree?.nodes.get(nodeId)?.locked ?? false;
  const acquired = lockNode(nodeId, 'expanding');
  if (!acquired) {
    return [];
  }
  const { holdTree, releaseTree, addToHeldTree, recordTraining } = useStore.getState();
  const hold = holdTree();

  try {
    const branchText = getBranchText(tree, nodeId);
    // The prompt is the texts from the root to this node, joined: the training log keeps them as they are now
    const pathTexts: string[] = [];
    for (let id: string | null = nodeId; id; id = tree.nodes.get(id)?.parentId ?? null) {
      const n = tree.nodes.get(id);
      if (!n) break;
      pathTexts.unshift(n.text);
    }
    const request = continuationRequestInfo(settings.continuations);
    const errors: unknown[] = [];

    // Generate continuations in parallel
    const promises = Array.from({ length: count }, async () => {
      try {
        const completion = await callContinuationModel(
          apiKey,
          branchText,
          settings.continuations,
          settings.continuations.assistantMode
        );
        return completion;
      } catch (error) {
        console.error('Error generating continuation:', error);
        errors.push(error);
        return null;
      }
    });

    const results = await Promise.all(promises);

    // If every call failed, let the caller report why instead of silently adding nothing
    if (count > 0 && errors.length === count) {
      throw errors[0];
    }

    // Add successful completions as children
    const completions = results.filter((completion): completion is NonNullable<typeof completion> => !!completion?.text);
    const ids = isOpen(hold)
      ? completions.map((completion) => addNode(nodeId, completion.text, undefined, completion.finish === 'stop'))
      : await addToHeldTree(hold, nodeId, completions.map(({ text, finish }) => ({ text, ended: finish === 'stop' })));
    const childIds = ids.filter(Boolean);
    const refs = new TextRefs();
    const outputs: GenOutput[] = [];
    completions.forEach((completion, i) => {
      if (ids[i]) {
        outputs.push({ node: ids[i], h: refs.ref(completion.text), finish: completion.finish, promptTokens: completion.promptTokens, tokens: completion.tokens });
      }
    });

    if (outputs.length > 0) {
      recordTraining((eventRefs) => {
        refs.texts.forEach((text, h) => eventRefs.texts.set(h, text));
        return {
          t: 'gen',
          by: actor,
          node: nodeId,
          path: pathTexts.map((text) => eventRefs.ref(text)),
          ...request,
          temperature: settings.continuations.temperature,
          top_p: settings.continuations.topP,
          max_tokens: settings.continuations.maxTokens,
          out: outputs,
          failed: count - outputs.length,
        };
      }, hold);
    }

    return isOpen(hold) ? childIds : [];
  } finally {
    // A copy of the tree has nodes with the same ids, so not in whichever tree is open now
    if (!alreadyHeld && isOpen(hold)) {
      unlockNode(nodeId);
    }
    releaseTree(hold);
  }
}

// A judgement, or null once the run is stopped: a stopped run doesn't wait for an answer it won't use, which with a
// model that reasons can take a minute, its nodes locked all the while
function unlessStopped<T>(judgement: Promise<T>, shouldStop: () => boolean): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => { if (shouldStop()) { clearInterval(timer); resolve(null); } }, 200);
    judgement.then(resolve, reject).finally(() => clearInterval(timer));
  });
}

// What an agent reports while it runs; a problem is why it stopped on its own
type OnOutput = (output: string, problem?: boolean) => void;

// Scout decision: expand or cull
export async function scoutDecision(
  tree: Tree,
  nodeId: string,
  config: ScoutConfig,
  apiKey: string,
  settings: Settings
): Promise<{ decision: 'expand' | 'cull'; response: string }> {
  try {
    const node = tree.nodes.get(nodeId);
    if (!node) return { decision: 'cull', response: 'Node not found' };

    const context = getContextNodes(tree, nodeId, config.vision);
    const contextText = context.map((text, i) => `Node ${i + 1}:\n${text}`).join('\n\n');

    // Use fine-tuning prompts if enabled, otherwise use regular prompts
    let systemMessage: string;
    let userMessage: string;

    if (settings.assistant.useFineTuningPrompts) {
      // Fine-tuning prompts (without instructions)
      // The judge layout: a model trained on recorded expand/cull decisions expects exactly this
      systemMessage = 'You are choosing whether to expand or cull text continuations.';
      userMessage = `Choose whether to expand or cull this continuation.\n\nPrevious context:\n${context.join('')}\n\nCurrent node:\n${node.text}\n\nPlease end your response with either <decision>expand</decision> or <decision>cull</decision>.`;
    } else {
      // Regular prompts (with instructions)
      systemMessage = prompts.scout.system;
      userMessage = prompts.scout.userTemplate
        .replace('{instructions}', () => config.instructions)
        .replace('{context}', () => contextText || 'No previous context.')
        .replace('{currentNode}', () => node.text || '<empty>');
    }


    const response = requireResponse(await callAssistantModel(
      apiKey,
      systemMessage,
      userMessage,
      settings.assistant
    ));

    const decision = parseDecision(response);

    return {
      decision,
      response,
    };
  } catch (error) {
    console.error('Error making scout decision:', error);
    throw error; // Leave the node alone rather than culling it because the assistant call failed
  }
}

async function witnessDecision(
  tree: Tree,
  parentId: string,
  candidateIds: string[],
  config: ScoutConfig,
  apiKey: string,
  settings: Settings
): Promise<{ selectedChildId: string | null; response: string }> {
  if (candidateIds.length === 0) {
    return { selectedChildId: null, response: 'No candidates available.' };
  }

  try {
    const parentContext = buildParentBranchContext(tree, parentId, config.vision);
    const choicesText = candidateIds
      .map((childId, index) => {
        const child = tree.nodes.get(childId);
        const body = child?.text || '<empty>';
        return `Choice ${index + 1} (Node ${childId}):\n${body}`;
      })
      .join('\n\n');

    // Use fine-tuning prompts if enabled, otherwise use regular prompts
    let systemMessage: string;
    let userMessage: string;

    if (settings.assistant.useFineTuningPrompts) {
      // Fine-tuning prompts (without instructions)
      // The judge layout: a model trained on recorded expand/cull decisions expects exactly this
      const trainingContext = getContextNodes(tree, candidateIds[0], config.vision).join('');
      const trainingChoices = candidateIds
        .map((childId, index) => `Choice ${index + 1}:\n${tree.nodes.get(childId)?.text ?? ''}`)
        .join('\n\n');
      systemMessage = 'You are choosing the best text continuation.';
      userMessage = `Choose the best continuation.\n\nPrevious context:\n${trainingContext}\n\nContinuations:\n${trainingChoices}\n\nPlease end your response with <choice>X</choice> where X is the number of the best continuation.`;
    } else {
      // Regular prompts (with instructions)
      systemMessage = prompts.witness.system;
      userMessage = prompts.witness.userTemplate
        .replace('{instructions}', () => config.instructions)
        .replace('{parentBranch}', () => parentContext)
        .replace('{choices}', () => choicesText || 'No sibling continuations.');
    }


    const response = requireResponse(await callAssistantModel(
      apiKey,
      systemMessage,
      userMessage,
      settings.assistant
    ));

    // Parse for the last <choice>X</choice> tag
    const tagMatches = Array.from(response.matchAll(/<choice>\s*(\d+)\s*<\/choice>/gi));
    const tagMatch = tagMatches[tagMatches.length - 1];
    if (tagMatch) {
      const index = parseInt(tagMatch[1], 10) - 1;
      if (!Number.isNaN(index) && index >= 0 && index < candidateIds.length) {
        return { selectedChildId: candidateIds[index], response };
      }
    }

    // Fallback: try plain text format "Choice X"
    const plainMatch = response.match(/choice\s*(\d+)/i);
    if (plainMatch) {
      const index = parseInt(plainMatch[1], 10) - 1;
      if (!Number.isNaN(index) && index >= 0 && index < candidateIds.length) {
        return { selectedChildId: candidateIds[index], response };
      }
    }

    // Default to the first option if parsing failed
    return { selectedChildId: candidateIds[0], response };
  } catch (error) {
    console.error('Error making witness decision:', error);
    throw error; // Don't pick a winner (and delete the rest) when the assistant call failed
  }
}

// Copilot decision: expand or cull
export async function copilotDecision(
  tree: Tree,
  nodeId: string,
  config: CopilotConfig,
  apiKey: string,
  settings: Settings
): Promise<{ decision: 'expand' | 'cull'; response: string }> {
  try {
    const node = tree.nodes.get(nodeId);
    if (!node) return { decision: 'cull', response: 'Node not found' };

    const context = getContextNodes(tree, nodeId, config.vision);
    const contextText = context.map((text, i) => `Node ${i + 1}:\n${text}`).join('\n\n');

    // Use fine-tuning prompts if enabled, otherwise use regular prompts
    let systemMessage: string;
    let userMessage: string;

    if (settings.assistant.useFineTuningPrompts) {
      // Fine-tuning prompts (without instructions)
      // The judge layout: a model trained on recorded expand/cull decisions expects exactly this
      systemMessage = 'You are choosing whether to expand or cull text continuations.';
      userMessage = `Choose whether to expand or cull this continuation.\n\nPrevious context:\n${context.join('')}\n\nCurrent node:\n${node.text}\n\nPlease end your response with either <decision>expand</decision> or <decision>cull</decision>.`;
    } else {
      // Regular prompts (with instructions)
      systemMessage = prompts.copilot.system;
      userMessage = prompts.copilot.userTemplate
        .replace('{instructions}', () => config.instructions)
        .replace('{context}', () => contextText || 'No previous context.')
        .replace('{currentNode}', () => node.text || '<empty>');
    }


    const response = requireResponse(await callAssistantModel(
      apiKey,
      systemMessage,
      userMessage,
      settings.assistant
    ));

    const decision = parseDecision(response);

    return { decision, response };
  } catch (error) {
    console.error('Error making copilot decision:', error);
    throw error; // Leave the node alone rather than culling it because the assistant call failed
  }
}

// Scout exploration process
export async function runScout(
  tree: Tree,
  startNodeId: string,
  config: ScoutConfig,
  apiKey: string,
  settings: Settings,
  lockNode: (id: string, reason: 'scout-active') => boolean,
  unlockNode: (id: string) => void,
  addNode: AddNode,
  deleteNode: (id: string, actor: Actor) => void,
  shouldStop: () => boolean,
  onOutput?: OnOutput,
  getTree?: () => Tree
): Promise<void> {
  const actor = agentActor(config);
  let failed = false;

  const processNode = async (nodeId: string, depth: number) => {
    if (failed || shouldStop() || depth > config.depth) return;

    const acquired = lockNode(nodeId, 'scout-active');
    if (!acquired) {
      return;
    }

    try {
      // Get fresh tree reference if available
      const currentTree = getTree ? getTree() : tree;

      // Determine the range to use based on shotgun settings
      let rangeToUse = config.range;
      if (config.shotgunEnabled && config.shotgunLayers && config.shotgunRanges) {
        // Check if current depth is within shotgun layers
        if (depth <= config.shotgunLayers) {
          // Use the shotgun range for this layer (depth is 1-indexed)
          rangeToUse = config.shotgunRanges[depth - 1] || config.range;
        }
      }

      // Expand the node
      const childIds = await expandNode(
        currentTree,
        nodeId,
        rangeToUse,
        apiKey,
        settings,
        (id) => lockNode(id, 'scout-active'),
        unlockNode,
        addNode,
        actor
      );

      if (shouldStop()) {
        // Stopping keeps what was already generated; only the locks are released
        return;
      }

      // Decide on each child
      const decisions = await Promise.all(
        childIds.map(async (childId) => {
          // Get fresh tree for each decision
          const freshTree = getTree ? getTree() : tree;
          const judgedText = liveNode(childId)?.text;
          const result = await unlessStopped(scoutDecision(freshTree, childId, config, apiKey, settings), shouldStop);
          if (!result) return null;

          // Store the output if callback provided
          if (onOutput && result.response) {
            onOutput(result.response);
          }

          return { childId, decision: result.decision, judgedText };
        })
      );
      if (shouldStop()) return;

      // Cull first: exploring a kept child can take minutes, and its culled siblings shouldn't sit there meanwhile
      const judged = decisions.filter((d): d is NonNullable<typeof d> => d !== null);
      for (const { childId, decision, judgedText } of judged) {
        if (decision === 'cull') cullJudged(childId, judgedText, deleteNode, actor);
      }
      for (const { childId, decision } of judged) {
        if (shouldStop()) break;
        if (decision === 'expand' && depth < config.depth) {
          await processNode(childId, depth + 1);
        }
      }
    } catch (error) {
      console.error('Error in scout process:', error);
      if (!failed && onOutput) {
        onOutput(`Scout stopped: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      failed = true;
    } finally {
      if (acquired) {
        unlockNode(nodeId);
      }
    }
  };

  await processNode(startNodeId, 1);
}

// Trident exploration process
export async function runTrident(
  tree: Tree,
  startNodeId: string,
  config: ScoutConfig,
  apiKey: string,
  settings: Settings,
  lockNode: (id: string, reason: 'trident-active') => boolean,
  unlockNode: (id: string) => void,
  addNode: AddNode,
  deleteNode: (id: string, actor: Actor) => void,
  shouldStop: () => boolean,
  onOutput?: OnOutput,
  getTree?: () => Tree
): Promise<void> {
  const actor = agentActor(config);
  const prongs = config.prongs || 2;
  const tries = config.tries || 3;
  let failed = false;

  // Extend a prong by finding children with retries
  // Assumes the input node has already been evaluated and approved
  // depth parameter indicates the depth of nodeId in the tree
  const extendProng = async (nodeId: string, depth: number): Promise<void> => {
    if (failed || shouldStop() || depth >= config.depth) return;

    const acquired = lockNode(nodeId, 'trident-active');
    if (!acquired) {
      return;
    }

    try {
      // Attempt up to `tries` times to find an expandable child
      for (let attempt = 0; attempt < tries; attempt++) {
        if (failed || shouldStop()) break;

        // Get fresh tree before expanding
        const freshTree = getTree ? getTree() : tree;

        // Generate ONE child
        const childIds = await expandNode(
          freshTree,
          nodeId,
          1, // Always generate exactly 1 child
          apiKey,
          settings,
          (id) => lockNode(id, 'trident-active'),
          unlockNode,
          addNode,
          actor
        );

        if (shouldStop() || childIds.length === 0) {
          // Stopping keeps what was already generated; only the locks are released
          break;
        }

        const childId = childIds[0];

        // Evaluate the child
        const childTree = getTree ? getTree() : tree;
        const judgedText = liveNode(childId)?.text;
        const childResult = await unlessStopped(scoutDecision(childTree, childId, config, apiKey, settings), shouldStop);
        if (!childResult) break;

        // Store the output if callback provided
        if (onOutput && childResult.response) {
          onOutput(childResult.response);
        }

        if (shouldStop()) {
          // Stopping keeps what was already generated; only the locks are released
          break;
        }

        if (childResult.decision === 'expand') {
          // Success! Continue with this child to next depth
          await extendProng(childId, depth + 1);
          return; // Exit after successful expansion
        } else {
          // Cull this attempt
          cullJudged(childId, judgedText, deleteNode, actor);

          // If this was not the last attempt, continue to next try
          if (attempt < tries - 1) {
            continue;
          } else {
            // Exhausted all tries, stop this prong
            return;
          }
        }
      }
    } catch (error) {
      console.error('Error in trident process:', error);
      if (!failed && onOutput) {
        onOutput(`Trident stopped: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      failed = true;
    } finally {
      if (acquired) {
        unlockNode(nodeId);
      }
    }
  };

  // Main Trident logic: generate initial prongs, evaluate each once, then extend survivors
  try {
    const acquired = lockNode(startNodeId, 'trident-active');
    if (!acquired) {
      return;
    }

    try {
      // Get fresh tree reference
      const currentTree = getTree ? getTree() : tree;

      // Generate initial prongs (children)
      const prongIds = await expandNode(
        currentTree,
        startNodeId,
        prongs,
        apiKey,
        settings,
        (id) => lockNode(id, 'trident-active'),
        unlockNode,
        addNode,
        actor
      );

      if (shouldStop()) {
        // Stopping keeps what was already generated; only the locks are released
        return;
      }

      // Evaluate each initial prong once (no retries for initial prongs), in parallel like Scout
      const evaluatedProngs = await Promise.all(
        prongIds.map(async (prongId) => {
          // Get fresh tree for each evaluation
          const freshTree = getTree ? getTree() : tree;
          const judgedText = liveNode(prongId)?.text;
          const result = await unlessStopped(scoutDecision(freshTree, prongId, config, apiKey, settings), shouldStop);
          if (!result) return null;

          // Store the output if callback provided
          if (onOutput && result.response) {
            onOutput(result.response);
          }

          return { prongId, decision: result.decision, judgedText };
        })
      );

      if (shouldStop()) {
        // Stopping keeps what was already generated; only the locks are released
        return;
      }

      // Delete culled prongs and extend approved prongs in parallel
      const extensionPromises = evaluatedProngs.map(async (evaluated) => {
        if (!evaluated) return;
        const { prongId, decision, judgedText } = evaluated;
        if (decision === 'cull') {
          cullJudged(prongId, judgedText, deleteNode, actor);
        } else {
          // Extend this prong (prong is at depth 1)
          await extendProng(prongId, 1);
        }
      });

      await Promise.all(extensionPromises);
    } finally {
      if (acquired) {
        unlockNode(startNodeId);
      }
    }
  } catch (error) {
    console.error('Error starting trident:', error);
    if (onOutput) {
      onOutput(`Trident stopped: ${error instanceof Error ? error.message : String(error)}`, true);
    }
  }
}

export async function runWitness(
  tree: Tree,
  startNodeId: string,
  config: ScoutConfig,
  apiKey: string,
  settings: Settings,
  lockNode: (id: string, reason: 'witness-active') => boolean,
  unlockNode: (id: string) => void,
  deleteNode: (id: string, actor: Actor) => void,
  mergeWithParent: (id: string, actor: Actor) => void,
  shouldStop: () => boolean,
  onOutput?: OnOutput
): Promise<void> {
  const actor = agentActor(config);
  // The store replaces the node map on every change, so read the live tree rather than the starting snapshot
  const liveTree = (): Tree => {
    const latest = useStore.getState().currentTree;
    return latest && latest.id === tree.id ? latest : tree;
  };
  // Check if any node in the subtree is locked by another agent or missing
  const checkSubtreeForLocks = (nodeId: string): { hasLocks: boolean; lockReason?: string } => {
    const node = liveTree().nodes.get(nodeId);
    if (!node) {
      return { hasLocks: true, lockReason: 'missing node' };
    }
    if (node.locked && node.lockReason !== 'witness-active') {
      return { hasLocks: true, lockReason: node.lockReason };
    }
    // Recursively check all children
    for (const childId of node.childIds) {
      const childResult = checkSubtreeForLocks(childId);
      if (childResult.hasLocks) {
        return childResult;
      }
    }
    return { hasLocks: false };
  };

  const lockCheck = checkSubtreeForLocks(startNodeId);
  if (lockCheck.hasLocks) {
    if (onOutput) {
      onOutput(`Witness stopped: subtree contains ${lockCheck.lockReason}`, true);
    }
    return;
  }

  const lockedNodes = new Set<string>();

  const safeLock = (id: string) => {
    if (!id || lockedNodes.has(id)) return;

    // Check if node is already locked by another agent before attempting to lock
    const node = liveTree().nodes.get(id);
    if (node?.locked && node.lockReason !== 'witness-active') {
      console.warn(`[Witness] Cannot lock node ${id.substring(0, 16)} - already locked with ${node.lockReason}`);
      return;
    }

    try {
      const acquired = lockNode(id, 'witness-active');
      if (acquired) {
        lockedNodes.add(id);
      }
    } catch (error) {
      console.error('Failed to lock node for witness:', error);
    }
  };

  const unlockAll = () => {
    lockedNodes.forEach(id => {
      try {
        unlockNode(id);
      } catch (error) {
        console.error('Failed to unlock node after witness:', error);
      }
    });
    lockedNodes.clear();
  };

  const pruneChildren = async (nodeId: string): Promise<void> => {
    while (!shouldStop()) {
      const parentNode = liveTree().nodes.get(nodeId);
      if (!parentNode) return;

      let children = parentNode.childIds.filter(childId => liveTree().nodes.has(childId));
      if (children.length === 0) {
        return;
      }

      // Check if any child or their descendants are bookmarked
      const bookmarkedSet = new Set(liveTree().bookmarkedNodeIds);
      const hasBookmarked = children.some(childId =>
        hasBookmarkedDescendant(liveTree(), childId, bookmarkedSet)
      );
      if (hasBookmarked) {
        // Can't safely prune this level - exit early
        return;
      }

      // Lock parent and current children
      safeLock(nodeId);
      children.forEach(safeLock);

      // Prune each child subtree before comparing siblings
      for (const childId of children) {
        if (shouldStop()) return;
        await pruneChildren(childId);
      }
      if (shouldStop()) return;

      children = (liveTree().nodes.get(nodeId)?.childIds || []).filter(childId => liveTree().nodes.has(childId));
      if (children.length === 0) {
        return;
      }
      children.forEach(safeLock);

      if (children.length === 1) {
        const onlyChildId = children[0];

        await pruneChildren(onlyChildId);
        if (shouldStop()) return;

        if (!liveTree().nodes.has(onlyChildId)) {
          continue;
        }

        safeLock(onlyChildId);
        mergeWithParent(onlyChildId, actor);

        // mergeWithParent leaves bookmarked nodes and nodes locked by other agents in place,
        // and retrying would loop without ever yielding, freezing the app
        if (liveTree().nodes.has(onlyChildId)) {
          return;
        }
        continue;
      }

      const chunkSize = Math.max(2, config.range);

      while (children.length > 1 && !shouldStop()) {
        const chunk = children.slice(0, chunkSize);

        if (chunk.length < 2) {
          children = children.slice(1).concat(chunk);
          continue;
        }

        const decision = await unlessStopped(witnessDecision(liveTree(), nodeId, chunk, config, apiKey, settings), shouldStop);
        if (!decision) return;
        if (onOutput && decision.response) {
          onOutput(decision.response);
        }

        const winnerId =
          decision.selectedChildId && chunk.includes(decision.selectedChildId)
            ? decision.selectedChildId
            : chunk[0];

        for (const childId of chunk) {
          if (childId === winnerId) continue;
          if (shouldStop()) break;
          deleteNode(childId, actor);
        }

        const updatedParent = liveTree().nodes.get(nodeId);
        if (!updatedParent) {
          children = [];
          break;
        }

        const remainingChildren = updatedParent.childIds.filter(childId => liveTree().nodes.has(childId));
        if (remainingChildren.length >= children.length) {
          // No loser could be culled (bookmarked or locked by another agent), so stop comparing
          return;
        }
        children = remainingChildren;
        children.forEach(safeLock);

        if (children.includes(winnerId)) {
          children = [winnerId, ...children.filter(id => id !== winnerId)];
        }
      }
    }
  };

  const processUpwards = async (nodeId: string, remainingDepth: number): Promise<void> => {
    if (shouldStop() || remainingDepth <= 0) return;

    const node = liveTree().nodes.get(nodeId);
    if (!node || !node.parentId) return;

    const parentId = node.parentId;
    const parentNode = liveTree().nodes.get(parentId);
    if (!parentNode) return;

    safeLock(parentId);

    let siblings = parentNode.childIds.filter(childId => liveTree().nodes.has(childId));
    if (siblings.length === 0) {
      await processUpwards(parentId, remainingDepth - 1);
      return;
    }

    // Prune children of each sibling before comparison
    for (const siblingId of siblings) {
      if (shouldStop()) break;
      await pruneChildren(siblingId);
    }
    if (shouldStop()) return;

    siblings = parentNode.childIds.filter(childId => liveTree().nodes.has(childId));

    // Check if any sibling or their descendants are bookmarked
    const bookmarkedSet = new Set(liveTree().bookmarkedNodeIds);
    const hasBookmarked = siblings.some(siblingId =>
      hasBookmarkedDescendant(liveTree(), siblingId, bookmarkedSet)
    );
    if (hasBookmarked) {
      // Can't safely compare siblings - skip to next level
      await processUpwards(parentId, remainingDepth - 1);
      return;
    }

    siblings.forEach(safeLock);

    const chunkSize = Math.max(2, config.range);

    while (siblings.length > 1 && !shouldStop()) {
      const chunk = siblings.slice(0, chunkSize);

      if (chunk.length < 2) {
        siblings = siblings.slice(1).concat(chunk);
        continue;
      }

      const decision = await unlessStopped(witnessDecision(liveTree(), parentId, chunk, config, apiKey, settings), shouldStop);
      if (!decision) return;
      if (onOutput && decision.response) {
        onOutput(decision.response);
      }

      const winnerId =
        decision.selectedChildId && chunk.includes(decision.selectedChildId)
          ? decision.selectedChildId
          : chunk[0];

      for (const childId of chunk) {
        if (childId === winnerId) continue;
        if (shouldStop()) break;
        deleteNode(childId, actor);
      }

      const updatedParent = liveTree().nodes.get(parentId);
      if (!updatedParent) {
        siblings = [];
        break;
      }

      const remainingSiblings = updatedParent.childIds.filter(childId => liveTree().nodes.has(childId));
      if (remainingSiblings.length >= siblings.length) {
        // No loser could be culled (bookmarked or locked by another agent), so stop comparing
        break;
      }
      siblings = remainingSiblings;
      siblings.forEach(safeLock);

      if (siblings.includes(winnerId)) {
        siblings = [winnerId, ...siblings.filter(id => id !== winnerId)];
      }
    }

    if (shouldStop()) return;

    const refreshedParent = liveTree().nodes.get(parentId);
    if (!refreshedParent) return;

    const survivingChildren = refreshedParent.childIds.filter(childId => liveTree().nodes.has(childId));
    if (survivingChildren.length !== 1) {
      await processUpwards(parentId, remainingDepth - 1);
      return;
    }

    const [soleChildId] = survivingChildren;
    await pruneChildren(soleChildId);
    if (shouldStop()) return;

    if (liveTree().nodes.has(soleChildId)) {
      safeLock(soleChildId);
      mergeWithParent(soleChildId, actor);
    }

    await processUpwards(parentId, remainingDepth - 1);
  };

  try {
    if (config.depth <= 0) {
      return;
    }

    await pruneChildren(startNodeId);
    if (shouldStop()) return;

    await processUpwards(startNodeId, config.depth);
  } catch (error) {
    if (onOutput) {
      onOutput(`Witness stopped: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    throw error;
  } finally {
    unlockAll();
  }
}

// Copilot process for a single node
export async function runCopilotOnNode(
  tree: Tree,
  nodeId: string,
  config: CopilotConfig,
  apiKey: string,
  settings: Settings,
  lockNode: (id: string, reason: 'copilot-deciding') => boolean,
  unlockNode: (id: string) => void,
  addNode: AddNode,
  deleteNode: (id: string, actor: Actor) => void,
  shouldStop: () => boolean,
  getTree?: () => Tree,
  onOutput?: (output: string) => void
): Promise<void> {
  const actor: Actor = 'copilot';
  let failed = false;

  const processNode = async (currentNodeId: string, depth: number) => {
    if (failed || shouldStop() || depth > config.depth) return;

    const acquired = lockNode(currentNodeId, 'copilot-deciding');
    if (!acquired) {
      return;
    }

    try {
      // Get fresh tree reference if available
      const currentTree = getTree ? getTree() : tree;

      // Check if this is the current branch (user's current view)
      const wasCurrent = currentTree.currentNodeId === currentNodeId;
      const judgedText = liveNode(currentNodeId)?.text;

      // Make decision
      const result = await unlessStopped(copilotDecision(currentTree, currentNodeId, config, apiKey, settings), shouldStop);
      if (!result) return;

      // Store the output if callback provided
      if (onOutput && result.response) {
        onOutput(result.response);
      }

      if (shouldStop()) return;

      // Don't cull the current branch, whether the user was on it from the start or went to it during the decision
      const isCurrent = wasCurrent || useStore.getState().currentTree?.currentNodeId === currentNodeId;
      if (result.decision === 'cull' && !isCurrent) {
        cullJudged(currentNodeId, judgedText, deleteNode, actor);
      } else if (result.decision === 'expand' && config.expansionEnabled && depth < config.depth) {
        // Get fresh tree before expanding
        const freshTree = getTree ? getTree() : tree;

        // Expand if enabled
        const childIds = await expandNode(
          freshTree,
          currentNodeId,
          config.range,
          apiKey,
          settings,
          (id) => lockNode(id, 'copilot-deciding'),
          unlockNode,
          addNode,
          actor
        );

        if (shouldStop()) {
          // Stopping keeps what was already generated; only the locks are released
          return;
        }

        // Process children
        for (const childId of childIds) {
          if (shouldStop()) break;
          await processNode(childId, depth + 1);
        }
      }
    } catch (error) {
      console.error('Error in copilot process:', error);
      if (!failed && onOutput) {
        onOutput(`Copilot stopped: ${error instanceof Error ? error.message : String(error)}`);
      }
      failed = true;
    } finally {
      if (acquired) {
        unlockNode(currentNodeId);
      }
    }
  };

  await processNode(nodeId, 1);
}

// Helper to find the deepest node in a subtree and return its depth relative to root
function findDeepestNode(
  tree: Tree,
  rootId: string
): { nodeId: string; depth: number } {
  let deepestNode = rootId;
  let maxDepth = 0;

  const traverse = (nodeId: string, depth: number) => {
    if (depth > maxDepth) {
      maxDepth = depth;
      deepestNode = nodeId;
    }

    const node = tree.nodes.get(nodeId);
    if (node) {
      node.childIds.forEach(childId => traverse(childId, depth + 1));
    }
  };

  traverse(rootId, 0);
  return { nodeId: deepestNode, depth: maxDepth };
}

// Campaign agent: runs Scout->Witness cycles
const DEFAULT_CAMPAIGN_SCOUT_INSTRUCTIONS = 'Choose to expand nodes that are interesting, and cull nodes that are boring.';
const DEFAULT_CAMPAIGN_WITNESS_INSTRUCTIONS =
  'Choose the most interesting continuation.';

export async function runCampaign(
  tree: Tree,
  startNodeId: string,
  config: ScoutConfig,
  apiKey: string,
  settings: Settings,
  lockNode: (id: string, reason: 'scout-active' | 'witness-active') => boolean,
  unlockNode: (id: string) => void,
  addNode: AddNode,
  deleteNode: (id: string, actor: Actor) => void,
  mergeWithParent: (id: string, actor: Actor) => void,
  shouldStop: () => boolean,
  onOutput?: OnOutput,
  getTree?: () => Tree
): Promise<void> {
  const baseInstructions = (config.instructions ?? '').trim();
  const hasBaseInstructions = baseInstructions.length > 0;
  const fallbackScoutInstructions = hasBaseInstructions
    ? config.instructions
    : DEFAULT_CAMPAIGN_SCOUT_INSTRUCTIONS;
  const fallbackWitnessInstructions = hasBaseInstructions
    ? config.instructions
    : DEFAULT_CAMPAIGN_WITNESS_INSTRUCTIONS;

  const campaignScoutInstructions =
    config.campaignScoutInstructions && config.campaignScoutInstructions.trim().length > 0
      ? config.campaignScoutInstructions
      : fallbackScoutInstructions;

  const campaignWitnessInstructions =
    config.campaignWitnessInstructions && config.campaignWitnessInstructions.trim().length > 0
      ? config.campaignWitnessInstructions
      : fallbackWitnessInstructions;

  try {
    const cycles = config.cycles || 1;

    if (onOutput) {
      onOutput(`Campaign starting: ${cycles} cycle${cycles !== 1 ? 's' : ''} planned`);
    }

    for (let cycle = 0; cycle < cycles; cycle++) {
      if (shouldStop()) {
        if (onOutput) {
          onOutput(`Campaign stopped by user at cycle ${cycle + 1}/${cycles}`);
        }
        break;
      }

      if (onOutput) {
        onOutput(`Campaign cycle ${cycle + 1}/${cycles} starting...`);
      }

      // Get Scout-specific settings (use campaign overrides if available)
      const scoutVision = config.campaignScoutVision ?? config.vision;
      const scoutRange = config.campaignScoutRange ?? config.range;
      const scoutDepth = config.campaignScoutDepth ?? config.depth;

      // Create a private Scout config (not saved to user's scout list)
      const privateScoutConfig: ScoutConfig = {
        id: `campaign_scout_${Date.now()}`,
        name: `${config.name} (campaign scout)`, // the training log's actor: scout:<this name>
        type: 'Scout',
        instructions: campaignScoutInstructions,
        vision: scoutVision,
        range: scoutRange,
        depth: scoutDepth,
        active: true,
        activeNodeId: startNodeId,
        outputs: [],
        shotgunEnabled: config.shotgunEnabled,
        shotgunLayers: config.shotgunLayers,
        shotgunRanges: config.shotgunRanges,
      };

      // Run Scout phase with normal scout locking
      if (onOutput) {
        onOutput(`  Scout phase: exploring with vision=${scoutVision}, range=${scoutRange}, depth=${scoutDepth}`);
      }

      await runScout(
        tree,
        startNodeId,
        privateScoutConfig,
        apiKey,
        settings,
        (id) => lockNode(id, 'scout-active'),
        unlockNode,
        addNode,
        deleteNode,
        shouldStop,
        onOutput,
        getTree
      );

      if (shouldStop()) break;

      // Recalculate the deepest node after Scout completes
      // Get fresh tree reference after Scout has modified it
      const freshTree = getTree ? getTree() : tree;
      const { nodeId: deepestNodeId, depth: maxDepth } = findDeepestNode(freshTree, startNodeId);

      if (maxDepth === 0) {
        // No children were created, skip Witness phase
        if (onOutput) {
          onOutput(`  Witness phase: skipped (no children to merge)`);
        }
        continue;
      }

      if (onOutput) {
        onOutput(`  Witness phase: starting from deepest node at depth=${maxDepth}`);
      }

      // Get Witness-specific settings (use campaign overrides if available)
      const witnessVision = config.campaignWitnessVision ?? config.vision;
      const witnessRange = config.campaignWitnessRange ?? config.range;
      // Witness depth is automatically determined by Scout phase depth
      const witnessDepth = maxDepth;

      // Create a private Witness config
      const privateWitnessConfig: ScoutConfig = {
        id: `campaign_witness_${Date.now()}`,
        name: `${config.name} (campaign witness)`,
        type: 'Witness',
        instructions: campaignWitnessInstructions,
        vision: witnessVision,
        range: witnessRange,
        depth: witnessDepth,
        active: true,
        activeNodeId: deepestNodeId,
        outputs: [],
      };

      // Run Witness phase with normal witness locking
      // Use the fresh tree for Witness as well
      await runWitness(
        freshTree,
        deepestNodeId,
        privateWitnessConfig,
        apiKey,
        settings,
        (id) => lockNode(id, 'witness-active'),
        unlockNode,
        deleteNode,
        mergeWithParent,
        shouldStop,
        onOutput
      );

      if (shouldStop()) {
        if (onOutput) {
          onOutput(`Campaign stopped by user after Witness at cycle ${cycle + 1}/${cycles}`);
        }
        break;
      }

      if (onOutput) {
        onOutput(`Campaign cycle ${cycle + 1}/${cycles} completed.`);
      }
    }

    if (onOutput) {
      onOutput(`✓ Campaign finished: ${cycles} cycle${cycles !== 1 ? 's' : ''} completed.`);
    }
  } catch (error) {
    console.error('Error in campaign process:', error);
    if (onOutput) {
      onOutput(`Campaign error: ${error}`, true);
    }
  }
}
