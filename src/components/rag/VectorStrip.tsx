/**
 * An embedding drawn as one thin bar per dimension (384 for gte-small): pink above zero, blue below, darker = larger.
 * Two strips that look alike point in the same direction, which is what cosine similarity measures.
 */
export function VectorStrip({ values, label, height = 18, scale }: { values: number[]; label: string; height?: number; scale?: number }) {
  const max = scale ?? Math.max(...values.map(Math.abs), 1e-6);
  return (
    <svg
      viewBox={`0 0 ${values.length} 10`}
      preserveAspectRatio="none"
      className="block w-full rounded-sm border border-neutral-200 bg-white"
      style={{ height }}
      role="img"
      aria-label={`${label}: ${values.length} numbers`}
    >
      {values.map((v, i) => {
        const a = Math.min(1, Math.abs(v) / max);
        return <rect key={i} x={i} y={0} width={1} height={10} fill={v >= 0 ? '#C8104F' : '#1F5F8B'} fillOpacity={0.08 + 0.92 * a} />;
      })}
    </svg>
  );
}

/** Shared colour scale so strips drawn side by side are comparable. */
export function vectorScale(...vectors: number[][]): number {
  let max = 1e-6;
  for (const v of vectors) for (const x of v) max = Math.max(max, Math.abs(x));
  return max;
}
