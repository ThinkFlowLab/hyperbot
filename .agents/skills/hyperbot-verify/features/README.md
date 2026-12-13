# Chat journeys

Use the launch, doctor and drive commands in [hyperbot-verify](../SKILL.md).
The browser and Chat are real. The tests use synthetic files and a fixture
runtime or model. Keep these results separate from live provider checks.

| User action | Test name starts with | Observable result |
| --- | --- | --- |
| [Attach files](attachments.md) | the chat composer uploads | Both files survive delivery |
| [Approve a follow-up](follow-up.md) | Chat previews and approves | A schedule belongs to the original conversation |
| [Check a specialist](specialist.md) | Chat shows private specialist | Progress survives reload and the private finding stays hidden |
