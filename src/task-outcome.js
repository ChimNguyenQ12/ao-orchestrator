// An agent's successful process exit is not evidence that its assigned goal was
// achieved. This optional final declaration preserves that distinction without
// guessing from arbitrary error words in a conversation or a test transcript.
export function taskOutcome(text) {
  const match = /(?:^|\n)<!--\s*ao-task-outcome\s+(\{[^\r\n]*\})\s*-->\s*$/.exec(String(text));
  if (!match) return null;
  try {
    const value = JSON.parse(match[1]);
    if (!['complete', 'partial', 'blocked'].includes(value.status)) return null;
    return { status: value.status, reason: String(value.reason || '').slice(0, 2000), text: text.slice(0, match.index).trimEnd() };
  } catch { return null; }
}

export const OUTCOME_HANDOFF = `## Report the actual outcome
Only report completion when the assigned goal and its requested verification are achieved. Passing unit tests does not establish that installation, application startup, a visible window or packaging succeeded. A shell wrapper exiting 0 does not override failed inner commands. Report concrete blockers and missing checks honestly.
End your final answer with exactly one machine-readable comment on its own line:
<!-- ao-task-outcome {"status":"complete","reason":"Brief verified result"} -->
Use status "partial" when only some requested work succeeded, or "blocked" when you cannot achieve the goal. This records the outcome; it does not grant approval or authorize any action.
Judge the outcome against what you were asked to do, not against the user's wider aim. If you were asked to explain, advise, plan or write a guide, a complete and accurate answer or guide is "complete" even though the user has not yet carried out its steps.`;
