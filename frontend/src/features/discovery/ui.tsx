/** The 0–100 ranking score; "Not ranked" when a strategy has too few trades to judge. */
export function ScoreBadge({ score }: { score: number | null }) {
  if (score === null)
    return (
      <span className="shrink-0 rounded border border-[var(--border)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]" title="Too few trades to rank">
        Not ranked
      </span>
    );
  const tone = score >= 70 ? 'var(--good-text)' : score >= 45 ? 'var(--text-primary)' : 'var(--text-secondary)';
  return (
    <span className="flex shrink-0 flex-col items-end leading-none" title="Ranking score (0–100): return over drawdown, profit factor, ROI, consistency, worst trade, win rate and sample size">
      <span className="text-lg font-semibold tabular" style={{ color: tone }}>
        {score.toFixed(0)}
      </span>
      <span className="text-[9px] uppercase tracking-wide text-[var(--text-muted)]">score</span>
    </span>
  );
}
