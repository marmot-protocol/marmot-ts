/** A missing or unrecognized sub-second tag leaves Marmot chat at second precision. */
export function chatTimeMs(row: { createdAt: number; tags: string[][] }) {
  const ms = row.tags.find(([name]) => name === "ms")?.[1];
  return (
    row.createdAt * 1000 +
    (ms && /^(0|[1-9][0-9]{0,2})$/.test(ms) ? Number(ms) : 0)
  );
}
