# Conversation recovery and context

## Desktop follow-up disconnects

The desktop status bridge used a TCP probe of `/ready` with an 800 ms read timeout. The FastAPI handler checked the application database and used the same LangGraph SQLite saver as active runs to look up a probe checkpoint. The saver serializes that lookup with checkpoint writes. A regression test holds the saver lock, shows the lookup used by the old probe timing out, and verifies that `/ready` can now answer independently. The historical native log also contained an isolated process exit with code `-1`. The available log does not tie that exit to the reported follow-up.

The readiness handler now reads the checkpoint database through a separate read-only connection. Two consecutive transport misses in the desktop bridge put a supervised process into **Reconnecting**. An explicit storage error shows **Degraded**. A dead process remains actionable in Desktop Settings. Restarting the runtime preserves the open conversation in the window.

The chat frontend follows the durable turn ID after an interrupted HTTP response. It queries the saved turn before considering a retry, uses bounded backoff with jitter, and submits the original payload and turn ID only if the runtime reports it missing. **Reconnect** retries the same lookup. A Stop request that arrives before admission reserves a cancelled turn ID in the database. The existing run recovery rules reconcile committed results and close interrupted execution where replay cannot be proven safe.

## DeepSeek research diagnostics

The reported DeepSeek Flash run is present in the local database. Its three `web_search` tool results all recorded success. The last progress event was the third `model_called` with 14 messages and 15 available tools. The next event was `run_failed` with `provider_failure`. There is no HTTP status, request ID or exception category in that historical record, so the exact provider-side outcome is unknown.

**Inspector → Execution → Provider diagnostics** reports the inference round, selected provider and model, request phase, response status and provider request ID when available, duration, configured I/O timeout, retry count, message and tool counts, and reasoning presence. The runtime allowlists these fields and generates user-facing error text from known categories. API keys, prompts, tool inputs and results, and reasoning text stay out of the diagnostic records.

The DeepSeek integration retains private reasoning across tool checkpoints and for completed assistant turns reused in later requests. Only DeepSeek thinking-mode requests receive it. A deterministic test reproduces the 14-message, 15-tool request with three Tavily results and separately injects a connect failure and a read timeout. One retry is allowed before a connection is established. Once the request may have reached the provider, the run reports the failure instead of starting a second generation or replaying tools. [DeepSeek thinking mode documentation](https://api-docs.deepseek.com/guides/thinking_mode/)

## Compact conversation history

Open **Context → Conversation history → Compact context now**. Kuractus extracts a bounded local summary from older messages and retains the latest six turns in full under the normal working-history limit. The summary and its cutoff are stored with the session. Future model requests use the summary and recent messages. The full transcript stays visible. Before and after counts estimate conversation text and exclude provider usage, tools, selected files and private reasoning state.

Compaction is unavailable while a run is active or waiting for approval or routing confirmation. The database serializes compaction with run admission. Two identical compaction requests leave a single checkpoint. A failed request can be checked and retried from Context.

## Branch from a saved message

Choose **Branch from here** on a saved chat message or Board turn. A branch is an independent conversation containing a snapshot through the selected message. Repeating a fork at the same point opens the same branch. **Open branch conversation** on the Board opens the saved thread. **Delete branch** asks for confirmation and deletes that conversation and its Board objects and links. An original conversation and any separate child branches remain available.

Branches inherit visible text, inline rich content and the source routing assignment at creation. Source-owned artifacts and tool approvals stay with the original run.
