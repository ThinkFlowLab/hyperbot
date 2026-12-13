# Recurring failures

On the second occurrence of the same failure, add a check at the earliest
boundary that can prevent it. Prefer a type or contract, then an automated
test or lint check, then a review rule or skill, then documentation.

Append an entry for each fix with the trigger, evidence from both occurrences,
and a link to the check and the command that exercises it.
