# Approve a follow-up

Review a proposed schedule before creating it.

## Sub-features

Schedule preview, approval and conversation binding.

## How to get to it (user POV)

Select Planner and send “Schedule a review”.

## Driving it with Playwright

The approval test checks the **Schedule follow-up** region for “Review
draft”, the draft request and a one-time UTC schedule. Choose **Create
schedule**. Expect “Review scheduled.” and a matching Bot and conversation
from the SDK.

## Gotchas

The fixture enables conversation schedules for Planner. A preview alone
cannot prove the schedule was saved.
