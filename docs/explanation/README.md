# Explanation

- **What happens to a message?** [Core concepts](../concepts.md) traces the
  route from a conversation to a delivered reply. The [example timeline](../concepts.md#example-timeline) shows what to read if an approval response disappears.
- **Which interface fits my application?** Compare [integration options](../concepts.md#choose-an-integration-boundary) by the state your application owns.
- **Which package owns a change?** [Architecture](../architecture.md)
  maps runtime responsibilities to packages. The
  [recovery model](../architecture.md#execution-and-recovery) explains how
  a run resumes without repeating completed work.
- **Why does the host check permissions at execution?** The
  [decision record](../decisions/D-001-execution-grants.md) explains the
  boundary between discovery and authorization.
- **Where is development headed?** Read the [development goal](../development-goal.md)
  and [recurring failures](../development/lessons.md) for project priorities
  and the checks that protect them.
