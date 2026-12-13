# Attach files

Send a note and an image together and retry the note preview.

## Sub-features

Upload, inline thumbnail, preview recovery and message history.

## How to get to it (user POV)

Create Reader and choose **Attach files** in the composer.

## Driving it with Playwright

The upload test selects `notes.txt` and `sample.png`, then clicks **Send**.
Check that the image decodes. Use **Preview notes.txt** and **Retry preview**
twice. Expect “Review this note.” and both filenames in the SDK message.

## Gotchas

The fixture injects an unreadable response and a rate limit. Neither
error may expose the upstream response text.
