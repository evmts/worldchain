// Failure reports for browser tests.

/** Each read gets this, so a closed or unrendered page cannot hold up the report. */
const QUICK = { timeout: 1_000 };

/** Prints what the reads return, then throws `error`. A read that fails is reported in its place. */
export async function failWith(error, label, reads, ...rest) {
  const results = await Promise.allSettled(reads.map(async (read) => read(QUICK)));
  console.error(label, ...results.map((r) => (r.status === 'fulfilled' ? r.value : `unreadable: ${r.reason?.message ?? r.reason}`)), ...rest);
  throw error;
}
