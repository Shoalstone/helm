import { useStore } from '../store';
import { runScout, runWitness, runCampaign, runTrident, isOpen } from './agents';

// Every agent run under way, with the flag that stops it (an agent can be running on several nodes at once). Kept
// outside the Agents panel, which comes and goes as panels are switched while the runs carry on
const runsByAgent = new Map<string, Set<{ stop: boolean }>>();

// Start an agent on the current node
export async function startAgent(agentId: string): Promise<void> {
  const store = useStore.getState();
  const { currentTree, settings, lockNode, unlockNode, addNode, deleteNode, mergeWithParent, updateScout, addScoutOutput } = store;
  if (!currentTree) {
    alert('No tree selected');
    return;
  }

  const agent = store.scouts.find((s) => s.id === agentId);
  if (!agent) return;

  // A cleared number field is NaN: a Witness would then collapse the whole tree (depth) or hang (range)
  if (![agent.vision, agent.range, agent.depth].every((value) => Number.isFinite(value) && value >= 1)) {
    alert('Vision, Range and Depth must be at least 1');
    return;
  }

  const nodeId = currentTree.currentNodeId;
  const currentNode = currentTree.nodes.get(nodeId);
  if (!currentNode || currentNode.locked) {
    alert('Current node is locked');
    return;
  }

  const stopFlag = { stop: false };
  const runs = runsByAgent.get(agentId) ?? new Set<{ stop: boolean }>();
  runs.add(stopFlag);
  runsByAgent.set(agentId, runs);

  updateScout(agentId, { active: true, activeNodeId: nodeId, problem: undefined });

  // An agent works in the tree it was started in: another one, a copy with the same node ids included, isn't its to change
  const hold = store.holdTree();
  // Leaving the tree stops it for good, however soon the user comes back
  const shouldStop = () => (stopFlag.stop ||= !isOpen(hold));
  const onOutput = (output: string, problem?: boolean) => {
    addScoutOutput(agentId, output);
    if (problem) updateScout(agentId, { problem: output });
  };
  // Always the tree as it is now, not as it was when the run started
  const getTree = () => useStore.getState().currentTree!;

  try {
    if (agent.type === 'Campaign') {
      await runCampaign(currentTree, nodeId, agent, settings.apiKey, settings, lockNode, unlockNode, addNode, deleteNode, mergeWithParent, shouldStop, onOutput, getTree);
    } else if (agent.type === 'Witness') {
      await runWitness(currentTree, nodeId, agent, settings.apiKey, settings, lockNode, unlockNode, deleteNode, mergeWithParent, shouldStop, onOutput);
    } else if (agent.type === 'Trident') {
      await runTrident(currentTree, nodeId, agent, settings.apiKey, settings, lockNode, unlockNode, addNode, deleteNode, shouldStop, onOutput, getTree);
    } else {
      await runScout(currentTree, nodeId, agent, settings.apiKey, settings, lockNode, unlockNode, addNode, deleteNode, shouldStop, onOutput, getTree);
    }
  } catch (error) {
    console.error('Agent error:', error);
  } finally {
    // A stopped run can outlive its Stop click; only the agent's last run marks it inactive
    store.releaseTree(hold);
    runs.delete(stopFlag);
    if (runs.size === 0) {
      runsByAgent.delete(agentId);
      updateScout(agentId, { active: false, activeNodeId: null });
    }
  }
}

export function stopAgent(agentId: string) {
  runsByAgent.get(agentId)?.forEach((stopFlag) => {
    stopFlag.stop = true;
  });
  useStore.getState().updateScout(agentId, { active: false, activeNodeId: null });
}

export function stopAllAgents() {
  useStore.getState().scouts.filter((agent) => agent.active).forEach((agent) => stopAgent(agent.id));
}
