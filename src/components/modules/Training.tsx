import React, { useEffect, useRef, useState } from 'react';
import { useStore } from '../../store';
import { useShallow } from 'zustand/react/shallow';
import { saveTree } from '../../utils/fileSystem';
import {
  TrainingStats,
  trainingStats,
  treesWithTrainingLogs,
  onTrainingLogChange,
  exportTrainingData,
  trainingLogAvailable,
} from '../../utils/trainingLog';

const ROWS: { key: keyof TrainingStats; label: string }[] = [
  { key: 'generations', label: 'Generations' },
  { key: 'continuations', label: 'Continuations' },
  { key: 'pairs', label: 'Kept vs culled pairs' },
  { key: 'culls', label: 'Your culls' },
  { key: 'bookmarks', label: 'Your bookmarks' },
  { key: 'edits', label: 'Edits' },
  { key: 'ownNodes', label: 'Nodes you wrote' },
];

const sumStats = (all: TrainingStats[]): TrainingStats => {
  const total: TrainingStats = { generations: 0, continuations: 0, pairs: 0, culls: 0, bookmarks: 0, edits: 0, ownNodes: 0 };
  all.forEach((s) => ROWS.forEach(({ key }) => { total[key] += s[key]; }));
  return total;
};

const Training: React.FC = () => {
  const { training, setTrainingRecord, currentTree } = useStore(useShallow((state) => ({
    training: state.training,
    setTrainingRecord: state.setTrainingRecord,
    currentTree: state.currentTree,
  })));
  const treeId = currentTree?.id ?? null;
  const [treeStats, setTreeStats] = useState<TrainingStats | null>(null);
  const [allStats, setAllStats] = useState<{ stats: TrainingStats; trees: number } | null>(null);
  const [exportMessage, setExportMessage] = useState('');
  const [exportFolder, setExportFolder] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const exportResultRef = useRef<HTMLDivElement>(null);
  const available = trainingLogAvailable();

  useEffect(() => {
    if (!available) return;
    let cancelled = false;

    const refreshTree = () => {
      if (!treeId) { setTreeStats(null); return; }
      trainingStats(treeId).then((s) => { if (!cancelled) setTreeStats(s); }).catch(() => {});
    };
    const refreshAll = async () => {
      try {
        const trees = await treesWithTrainingLogs();
        const stats = await Promise.all(trees.map((t) => trainingStats(t)));
        if (!cancelled) setAllStats({ stats: sumStats(stats), trees: trees.length });
      } catch {
        // counts are only a view
      }
    };

    refreshTree();
    refreshAll();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = onTrainingLogChange(() => {
      // Agents can record many events a second; count again once they pause
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { refreshTree(); refreshAll(); }, 500);
    });
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [treeId, available]);

  // The result shows below the button, out of sight in a short panel
  useEffect(() => {
    if (exportMessage) exportResultRef.current?.scrollIntoView({ block: 'nearest' });
  }, [exportMessage]);

  const handleExport = async () => {
    setExportMessage('');
    setExportFolder(null);
    const destination = await window.electronAPI.chooseFolder('Export training data into');
    if (!destination) return;
    setExporting(true);
    try {
      // The export carries each tree as it is now, so save the open one first
      await useStore.getState().flushTraining();
      const tree = useStore.getState().currentTree;
      if (tree) await saveTree(tree);
      const { folder, trees } = await exportTrainingData(destination);
      setExportFolder(folder);
      setExportMessage(trees.length === 0 ? 'Nothing recorded yet: the folder only has a manifest.' : `Exported ${trees.length} tree${trees.length === 1 ? '' : 's'}.`);
    } catch (error) {
      setExportMessage(`Export failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setExporting(false);
    }
  };

  const openTreeFolder = async () => {
    if (!treeId) return;
    const userData = await window.electronAPI.getUserDataPath();
    await window.electronAPI.openPath(await window.electronAPI.joinPath(userData, 'trees', treeId));
  };

  return (
    <div className="h-full flex flex-col bg-sky-light overflow-y-auto">
      <div className="p-3">
        <h3 className="text-sm font-semibold mb-3 text-gray-800">Training Data</h3>

        {!available ? (
          <p className="text-xs text-gray-600">Training data is recorded only in the desktop app.</p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <label className="text-xs font-medium text-gray-700">Record Training Data</label>
              <button
                onClick={() => setTrainingRecord(!training.record)}
                className={`px-3 py-1 rounded-lg text-xs transition-colors ${
                  training.record
                    ? 'bg-sky-medium hover:bg-sky-dark text-gray-800'
                    : 'bg-sky-accent hover:bg-sky-dark text-gray-800'
                }`}
              >
                {training.record ? 'ON' : 'OFF'}
              </button>
            </div>
            <p className="text-xs text-gray-500">
              While on, every tree keeps a log of what's generated and what you expand, cull, bookmark, edit and write, with
              the exact text each model was given, for training a model (Inkling on Tinker) on your choices later. Agents'
              actions are logged too, marked as theirs. The log stays in the tree's folder; nothing is sent anywhere.
            </p>

            <div className="bg-white rounded-lg border border-sky-medium p-2">
              <div className="grid grid-cols-[1fr_auto_auto] gap-x-3 text-xs">
                <div />
                <div className="text-right font-medium text-gray-700">This tree</div>
                <div className="text-right font-medium text-gray-700">All trees</div>
                {ROWS.map(({ key, label }) => (
                  <React.Fragment key={key}>
                    <div className="text-gray-700 py-0.5">{label}</div>
                    <div className="text-right text-gray-800 py-0.5">{treeStats ? treeStats[key] : '–'}</div>
                    <div className="text-right text-gray-800 py-0.5">{allStats ? allStats.stats[key] : '–'}</div>
                  </React.Fragment>
                ))}
              </div>
              <p className="text-xs text-gray-500 mt-2">
                A pair is two continuations from one generation on Tinker, where you went on with one (expanded, bookmarked
                or wrote under it) and culled the other.
              </p>
            </div>

            <div className="space-y-2">
              <button
                onClick={handleExport}
                disabled={exporting}
                className="w-full px-3 py-2 text-xs rounded bg-sky-medium hover:bg-sky-dark text-gray-800 transition-colors shadow-sm disabled:opacity-50"
              >
                {exporting ? 'Exporting…' : 'Export Training Data…'}
              </button>
              <p className="text-xs text-gray-500 px-1">
                Copies every tree's log, with the tree as it is now, into a new folder where you choose: everything needed
                to train elsewhere.
              </p>
              {exportMessage && (
                <div ref={exportResultRef} className="space-y-2">
                  <p className="text-xs text-gray-700 px-1">{exportMessage}</p>
                  {exportFolder && (
                    <button
                      onClick={() => window.electronAPI.openPath(exportFolder)}
                      className="w-full px-3 py-1 text-xs rounded bg-sky-accent hover:bg-sky-dark text-gray-800 transition-colors"
                    >
                      Open Exported Folder
                    </button>
                  )}
                </div>
              )}
              {treeId && (
                <button
                  onClick={openTreeFolder}
                  className="w-full px-3 py-1 text-xs rounded bg-sky-accent hover:bg-sky-dark text-gray-800 transition-colors"
                >
                  Open This Tree's Folder
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default Training;
