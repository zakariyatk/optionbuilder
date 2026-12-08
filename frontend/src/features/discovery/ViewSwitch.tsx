import { useDiscovery } from './store';

/** Strategy Builder | New Discovery, above the builder. Shows a running discovery's progress from either side. */
export function BuilderViewSwitch() {
  const view = useDiscovery((s) => s.view);
  const setView = useDiscovery((s) => s.setView);
  const job = useDiscovery((s) => s.job);
  const running = job.status === 'running' || job.status === 'loading';
  const pct = job.progress?.total ? Math.floor((job.progress.done / job.progress.total) * 100) : 0;
  return (
    <div role="group" aria-label="Builder view" className="inline-flex w-fit rounded-lg bg-[var(--surface-sunken)] p-0.5 text-xs font-semibold">
      {(
        [
          ['builder', 'Strategy Builder'],
          ['discovery', 'New Discovery'],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          aria-pressed={view === id}
          onClick={() => setView(id)}
          className={`flex items-center gap-1.5 rounded-md px-3 py-1 transition-colors pointer-coarse:min-h-9 ${
            view === id ? 'bg-[var(--surface-raised)] text-[var(--text-primary)] shadow-[0_1px_2px_#0000001f]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          {label}
          {id === 'discovery' && running && (
            <span className="rounded bg-[var(--accent)] px-1 text-[10px] text-[var(--accent-text)] tabular" aria-label={`Discovery running, ${pct}% done`}>
              {pct}%
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
