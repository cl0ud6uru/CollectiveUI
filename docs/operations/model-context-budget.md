# Model context budgets

Every CollectiveUI model step gets a bounded copy of conversation history. The default context window is 16,384 tokens; administrators can set **Model context window** on a model app when they know its supported size. The existing **Max output tokens** setting is reserved for generation, with a 2,048-token default when unset. If an app's output reserve is larger, the default window grows enough to leave 1,024 input tokens. The remaining window is available for system instructions, tool definitions, and input messages.

The harness checks the budget before each model request, including tool and approval continuations and each speaker in a group reply. When the prompt fits, the model receives the complete input. When it exceeds the budget, the harness makes room in this order.

1. Shorten earlier tool output, starting with the oldest result the model has already had a turn to read.
2. Omit whole older conversation turns, starting with the oldest. The instructions tell the model how many turns were omitted.
3. If the latest tool exchange still exceeds the budget, send excerpts from its tool results. For example, a page returned by `fetch_url` may contain 30,000 characters. The model can use the beginning and end of the page to answer the original question, even on the default window.

Each excerpt marks the omitted middle. Text within MCP results can be shortened alongside intact file parts. Common JSON results keep their fields, while large nested results or arrays can become a labeled excerpt of the serialized JSON. Tool errors retain their error type. The latest user request, tool call IDs and arguments, approvals, and configured instructions and tools stay intact. If those records and the remaining evidence still exceed the budget, the harness stops before dispatching the model request.

The chat receives a transient notice when retained tool output is shortened or whole turns are omitted. These adjustments affect the input sent to the model. The original result remains in the conversation record, and making an excerpt requires no model call or tool execution.

The estimator is intentionally conservative, not provider-exact: it counts UTF-8 text bytes, message framing, serialized provider metadata, and a fixed allowance for inline images. Unknown or remote multimodal content fails closed. Providers tokenize text, images, and tool schemas differently, so the configured window should be the provider's documented context size; this guard reduces oversized requests but is not a tokenizer-level guarantee.

Attachment lookup remains scoped to the conversation owner's attachment records. Compaction only changes the model-bound copy; the full persisted branch remains available for later turns.
