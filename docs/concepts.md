# Core concepts

A Bot can answer a message, pause for authorization, generate a file and deliver it after the browser has closed. Each stage has its own identity and a durable record. An application can reconstruct the experience by querying these records.

| Object | What it identifies | When to reuse it |
| --- | --- | --- |
| Bot | Instructions, model selection, scoped memory, tool grants and a logical Computer | Across conversations about different tasks |
| Conversation | A private message history associated with a Bot | For follow-ups, quoted messages and files belonging to the current discussion |
| Group | A shared conversation with explicit human and Bot members | For group-visible messages, routed replies and handoffs |
| Run | One unit of execution with input, events and a result | After a disconnect, approval or desktop handback |
| Attempt | One execution attempt of a run | With commands acting on the currently observed execution |
| Action | A durable request for a decision, clarification or human intervention | To resolve the exact pending request from an authorized client |
| Artifact | Stored bytes with ownership, sharing and delivery metadata | By ID when attaching, referencing or downloading files |
| Event cursor | A position in one event stream | On reconnect to that same stream |
| Idempotency key | The identity of one user submission or supported mutation | When retrying that operation with its original payload |

## Follow one message

1. A client submits a message to a conversation. Save the returned message and run identifiers. For eligible follow-up text, the client can request steering and receive a receipt for the active run.
2. The execution plugin prepares the authorized context and calls the Worker. Agent Core can invoke tools, search Bot memory or pause for input. A user decision resumes the pending work.
3. The client can display progress from the event stream. On reconnect, fetch a conversation snapshot and continue from its cursor. Keep terminal output associated with the run that produced it.
4. Generated artifacts have independent access and delivery records. If publishing a saved result fails, inspect the delivery record before requesting another execution.

### Example timeline

Imagine that Editor has proposed saving `release-check.md`. You refresh the page just after choosing **Allow once**. The names below are illustrative. The server supplies the actual IDs.

```mermaid
sequenceDiagram
    participant C as Chat or SDK
    participant H as Hyperbot host
    participant W as Agent Core Worker
    C->>H: Send checklist request with key K
    H-->>C: Run R, attempt 0
    H->>W: Start with the allowed context and tools
    W->>H: Request a file write
    H-->>C: Action A needs review
    C->>H: Approve A
    Note over C,H: Client loses the response
    C->>H: Get R and list pending actions
    alt A is still pending
        H-->>C: Show A for review
    else Decision recorded
        H-->>C: Current state of R
        C->>H: Once complete, list artifacts of R
        H-->>C: Downloadable artifact F
    end
```

The request key **K** helps when the initial response is missing. The run ID **R** is enough to look up a known task. The action ID **A** names one decision, and the artifact ID **F** names the saved bytes. After a refresh, the client can reconstruct the screen without asking the model to generate another file. See [Recover a run](how-to/recover-a-run.md) for a working inspector.

## What persists

Conversation history supplies the immediate context of a discussion. Agent Core can compact earlier turns to fit the model's input budget. Bot memory stores selected facts or preferences across conversations and applies visibility rules when recalling them. An application can inspect a run's selected context and separately manage versioned Bot notes. See the [SDK guide](sdk-guide.md#memory-and-context).

A Bot's Computer has its own persistent desktop environment when a backend is configured. The calculation Sandbox runs isolated commands using explicitly supplied inputs and outputs. A downloaded desktop file becomes a chat attachment through artifact export and delivery. See [Computers](computers.md) and [Sandbox](sandbox.md).

### Which record should I use?

| User request | Record to keep | What can change |
| --- | --- | --- |
| “Make the second bullet shorter.” | Original conversation, optionally a quoted message | The new turn has its own submission key. |
| “Use British spelling in future drafts.” | A saved Bot preference with the intended visibility | A new conversation starts a fresh thread while eligible memory remains available. |
| “Give me the file from yesterday.” | Artifact ID or the originating task | A browser download can be repeated while the original bytes and access remain available. |
| “Pick up my script after a restart.” | A saved artifact or a deliberately configured persistent workspace | Managed local shell scratch space is removed when the host closes. See [workspace lifetime](sandbox.md#continue-a-private-project). |

## Choose an integration boundary

| Your application owns | Integration | First thing to verify |
| --- | --- | --- |
| A Node.js service or web backend | [TypeScript SDK](sdk-first-app.md) | Submit a message and load the conversation snapshot. |
| A Python job or notebook | [Async Python client](tutorials/python-run.md) | Submit once, then retrieve a run by ID from another process. |
| Its own network client | [HTTP and SSE](api.md) | Check identity, discover capabilities and save a stream cursor. |
| Its own history, model routing and tools | [Trusted host](../examples/trusted-host/README.md) | Submit the versioned context and granted catalog with the host request. |
| A trusted Node process that loads plugins directly | [Embedded platform](architecture.md#embed-the-standard-runtime) | Open a profile, resolve the required services and close the runtime. |

The [architecture diagram](architecture.md) maps the deployed processes. The [plugin guide](extensions.md#profiles) explains how to change the capabilities available to those clients.
