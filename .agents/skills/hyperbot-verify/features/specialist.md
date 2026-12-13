# Check a private specialist

Reload Chat while a specialist works on the report.

## Sub-features

Progress recovery and private result isolation.

## How to get to it (user POV)

Select Analyst and send “Research this report”.

## Driving it with Playwright

The specialist test waits for “Waiting for specialist” before reloading.
Look for “atlas (research)” and **Add instruction**. After the specialist
finishes, expect “The report is ready.” and no “Private finding” in Chat.

## Gotchas

The fixture holds the specialist until the reload checks finish.
Waiting for the final answer before reloading would stall the test.
