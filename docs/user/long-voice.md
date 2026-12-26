# Long voice messages with a local Codex installation

Record and send a voice message as usual. When the recordings in one message
total 15 minutes or more, T3 sends them to temporary listening sessions on
the same Codex account and model. The main conversation receives the words,
timing, audible cues and uncertain passages in recording order. It keeps the
original file paths for targeted replay. Corrections later in a recording
can change the meaning of an earlier passage.

Each session hears a single clip of up to 15 minutes. T3 looks for a quiet
boundary near each cut and keeps the pauses. Up to two sessions can listen at
once. This consumes additional model usage and can delay the main response.
The listeners cannot use the conversation's tools or act on spoken requests.
T3 removes temporary clips when listening finishes or stops. The original
attachments and the main conversation's transcript follow their usual storage
and retention settings.

The transcript and timestamps are model estimates. Check the original audio
for consequential instructions or unclear words. T3 stops the turn if a listener
fails or reports incomplete coverage. Retry after resolving the error. A retry
can use more model capacity.

This prototype applies to user messages recorded in T3 with an audio-capable
local Codex CLI. Uploaded audio in other formats, mixed audio sources, managed
Codex and other providers keep their existing behavior. The threshold applies
to a single message. It does not count earlier audio in the thread.

Set `T3CODE_CODEX_LONG_VOICE_MINUTES` in the server environment and restart
the server to change the threshold. Use a positive number up to 20, or `0`
to disable isolated listening. A lower threshold sends more recordings
through the listeners. Shorter messages still go directly to the main model.
